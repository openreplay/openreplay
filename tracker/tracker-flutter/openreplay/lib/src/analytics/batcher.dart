import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';

import '../debug.dart';
import '../transport/network_manager.dart';

typedef ORAnalyticsItem = Map<String, Object?>;

/// Sends a JSON body to `/v1/sdk/i`; returns the HTTP status, or null when
/// there was no session or no response.
typedef ORAnalyticsSend = Future<int?> Function(Uint8List body);

/// Queues events and user actions and sends them to `/v1/sdk/i`. Port of
/// batcher.ts in the web tracker's analytics module.
class ORAnalyticsBatcher {
  ORAnalyticsBatcher({
    ORAnalyticsSend? send,
    @visibleForTesting int maxBodyBytes = 900 * 1024,
  })  : _send = send ?? ORNetworkManager.shared.sendAnalytics,
        _maxBodyBytes = maxBodyBytes;

  static const autosendInterval = Duration(seconds: 5);
  static const _maxQueued = 1000;
  static const _minBodyBytes = 1024;

  /// Ingest rejects a body over `BEACON_SIZE_LIMIT` (1 MB by default, counted
  /// after gzip is undone). Halved on a 413 from a server set lower.
  int _maxBodyBytes;

  final ORAnalyticsSend _send;
  final List<ORAnalyticsItem> _userActions = [];
  final List<ORAnalyticsItem> _events = [];
  Timer? _timer;
  Future<void>? _inFlight;

  /// Set during a cold start: its session is not recorded, so the backend
  /// would drop anything sent under its token.
  bool holding = false;

  void addUserAction(ORAnalyticsItem action) {
    _userActions.add(action);
    _trim(_userActions);
  }

  void addEvent(ORAnalyticsItem event) {
    _events.add(event);
    _trim(_events);
  }

  void start() {
    _timer?.cancel();
    _timer = Timer.periodic(autosendInterval, (_) => unawaited(flush()));
  }

  Future<void> stop() async {
    _timer?.cancel();
    _timer = null;
    await flush();
  }

  /// One send at a time, so a failed batch can go back to the front of the
  /// queue without overtaking anything queued after it. A send in flight
  /// also takes what is queued meanwhile.
  Future<void> flush() {
    final inFlight = _inFlight;
    if (inFlight != null) return inFlight;
    if (holding || (_userActions.isEmpty && _events.isEmpty)) {
      return Future<void>.value();
    }
    return _inFlight =
        _sendFrom(_userActions, _events).whenComplete(() => _inFlight = null);
  }

  /// Logout: what is queued now goes out under the current session, and
  /// what is queued from here on waits for `holding` to be lifted. The cut is
  /// made before the first await, so it falls where this is called.
  Future<void> sendQueuedAndHold() async {
    final actions = List.of(_userActions);
    final events = List.of(_events);
    _userActions.clear();
    _events.clear();
    holding = true;
    await _inFlight;
    final send = _sendFrom(actions, events, whileHolding: true);
    _inFlight = send;
    await send.whenComplete(() => _inFlight = null);
    // Not delivered: better under the next session than not at all.
    _userActions.insertAll(0, actions);
    _events.insertAll(0, events);
    _trim(_userActions);
    _trim(_events);
  }

  Future<void> _sendFrom(
    List<ORAnalyticsItem> userActions,
    List<ORAnalyticsItem> events, {
    bool whileHolding = false,
  }) async {
    while ((whileHolding || !holding) &&
        (userActions.isNotEmpty || events.isNotEmpty)) {
      final squashed = squashUserActions(userActions);
      userActions
        ..clear()
        ..addAll(squashed);

      // Items from the front while the body stays under the limit, and at
      // least one, so an oversized item cannot block the queue.
      var size = 0;
      List<Uint8List> take(List<ORAnalyticsItem> queue) {
        final out = <Uint8List>[];
        for (final item in queue) {
          final bytes = utf8.encode(jsonEncode(item));
          if (size > 0 && size + bytes.length > _maxBodyBytes) break;
          size += bytes.length + 1;
          out.add(bytes);
        }
        return out;
      }

      final actionBytes = take(userActions);
      // Events wait until every user action before them has gone out.
      final eventBytes = actionBytes.length == userActions.length
          ? take(events)
          : const <Uint8List>[];
      final sentActions = userActions.sublist(0, actionBytes.length);
      final sentEvents = events.sublist(0, eventBytes.length);
      userActions.removeRange(0, sentActions.length);
      events.removeRange(0, sentEvents.length);

      void requeue() {
        userActions.insertAll(0, sentActions);
        events.insertAll(0, sentEvents);
        _trim(userActions);
        _trim(events);
      }

      final status = await _send(_body(actionBytes, eventBytes));
      if (status != null && status >= 200 && status <= 299) continue;
      final items = sentActions.length + sentEvents.length;
      if (status == 413 && items > 1 && _maxBodyBytes > _minBodyBytes) {
        _maxBodyBytes ~/= 2;
        requeue();
        continue;
      }
      if (status != null && !_retryable(status)) {
        DebugUtils.error('analytics batch rejected ($status), dropped');
        continue;
      }
      requeue();
      return;
    }
  }

  static Uint8List _body(List<Uint8List> actions, List<Uint8List> events) {
    final b = BytesBuilder(copy: false);
    void list(List<Uint8List> items) {
      for (var i = 0; i < items.length; i++) {
        if (i > 0) b.addByte(0x2c); // ,
        b.add(items[i]);
      }
    }

    b.add(utf8.encode('{"data":{"user_actions":['));
    list(actions);
    b.add(utf8.encode('],"events":['));
    list(events);
    b.add(utf8.encode(']}}'));
    return b.takeBytes();
  }

  /// 401 is retried: the tracker opens a new session and the batch goes out
  /// under its token.
  static bool _retryable(int status) =>
      status == 401 || status == 429 || status >= 500;

  static void _trim(List<ORAnalyticsItem> queue) {
    if (queue.length <= _maxQueued) return;
    queue.removeRange(0, queue.length - _maxQueued);
    DebugUtils.log('analytics queue full, oldest entries dropped');
  }

  @visibleForTesting
  int get queuedEvents => _events.length;
}

/// Merges user actions of the same type and user between identity actions,
/// so a burst of `set` calls goes out as one. Port of `dedupePeopleEvents`.
@visibleForTesting
List<ORAnalyticsItem> squashUserActions(List<ORAnalyticsItem> actions) {
  final out = <ORAnalyticsItem>[];
  final part = <ORAnalyticsItem>[];
  for (final action in actions) {
    if (action['type'] == 'identity') {
      out
        ..addAll(_squash(part))
        ..add(action);
      part.clear();
    } else {
      part.add(action);
    }
  }
  return out..addAll(_squash(part));
}

List<ORAnalyticsItem> _squash(List<ORAnalyticsItem> actions) {
  final squashed = <ORAnalyticsItem>[];
  // Keyed by user as well: merging actions aimed at different users would
  // misattribute them.
  final indexByKey = <String, int>{};
  for (final action in actions) {
    final key = '${action['type']}|${action['user_id'] ?? ''}';
    final prevIndex = indexByKey[key];
    // Merging moves this action back to where the earlier one was queued, so
    // it is skipped when something in between touches the same keys.
    if (prevIndex == null || _touchedAfter(squashed, prevIndex, action)) {
      indexByKey[key] = squashed.length;
      squashed.add(action);
      continue;
    }
    final prev = _payload(squashed[prevIndex]);
    final next = _payload(action);
    final merged = switch (action['type']) {
      'increment_property' => {
          for (final k in {...prev.keys, ...next.keys})
            k: _asNum(prev[k]) + _asNum(next[k]),
        },
      // The backend keeps the first value for a key.
      'set_property_once' => {...next, ...prev},
      _ => {...prev, ...next},
    };
    squashed[prevIndex] = {...action, 'payload': merged};
  }
  return squashed;
}

bool _touchedAfter(
    List<ORAnalyticsItem> actions, int index, ORAnalyticsItem action) {
  final keys = _payload(action).keys;
  for (var i = index + 1; i < actions.length; i++) {
    final other = actions[i];
    if ((other['user_id'] ?? '') != (action['user_id'] ?? '')) continue;
    final payload = other['payload'];
    if (payload is! Map || keys.any(payload.containsKey)) return true;
  }
  return false;
}

Map<String, Object?> _payload(ORAnalyticsItem action) {
  final payload = action['payload'];
  return payload is Map<String, Object?> ? payload : const {};
}

num _asNum(Object? value) => value is num ? value : 0;
