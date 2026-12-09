import 'dart:async';
import 'dart:convert';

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
  ORAnalyticsBatcher({ORAnalyticsSend? send})
      : _send = send ?? ORNetworkManager.shared.sendAnalytics;

  static const autosendInterval = Duration(seconds: 5);
  static const _maxQueued = 1000;

  /// Ingest caps a request body at about 1 MB.
  static const _maxEventsPerRequest = 200;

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
    return _inFlight = _sendQueued().whenComplete(() => _inFlight = null);
  }

  Future<void> _sendQueued() async {
    while (_userActions.isNotEmpty || _events.isNotEmpty) {
      final actions = squashUserActions(_userActions);
      final eventCount = _events.length.clamp(0, _maxEventsPerRequest);
      final events = _events.sublist(0, eventCount);
      _userActions.clear();
      _events.removeRange(0, eventCount);

      final body = utf8.encode(jsonEncode({
        'data': {'user_actions': actions, 'events': events},
      }));
      final status = await _send(body);
      if (status != null && status >= 200 && status <= 299) continue;
      if (status != null && !_retryable(status)) {
        DebugUtils.error('analytics batch rejected ($status), dropped');
        continue;
      }
      _userActions.insertAll(0, actions);
      _events.insertAll(0, events);
      _trim(_userActions);
      _trim(_events);
      return;
    }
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
