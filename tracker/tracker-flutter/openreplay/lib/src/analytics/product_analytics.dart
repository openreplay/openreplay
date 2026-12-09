import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import '../debug.dart';
import '../native.dart';
import '../proto/messages.gen.dart';
import '../storage.dart';
import '../transport/message_collector.dart';
import 'batcher.dart';

/// `/` would break the profile URL. Same as `safeUserID` in the web tracker,
/// which applies it to `setUserID()` and `identify()` alike.
String safeUserID(String id) => id.replaceAll('/', '_');

/// The instance behind `OpenReplay.instance.analytics`.
final ORAnalytics orAnalytics = ORAnalytics._(ORAnalyticsBatcher());

@visibleForTesting
ORAnalytics createAnalytics(ORAnalyticsBatcher batcher) =>
    ORAnalytics._(batcher);

/// Product analytics: custom events with super properties, and user profiles.
/// Same API and payloads as the web tracker's `tracker.analytics`.
///
/// Sent to `/v1/sdk/i` under the current session's token. Calls made before
/// `OpenReplay.instance.start()` are queued until a session is running.
class ORAnalytics {
  ORAnalytics._(this._batcher)
      : events = ORAnalyticsEvents._(_batcher),
        people = ORAnalyticsPeople._(_batcher) {
    people._owner = this;
  }

  final ORAnalyticsBatcher _batcher;

  /// Custom events and super properties.
  final ORAnalyticsEvents events;

  /// The identified user and their profile properties.
  final ORAnalyticsPeople people;

  /// Shortcut for [ORAnalyticsEvents.track].
  void track(
    String name, {
    Map<String, Object?>? properties,
    bool sendImmediately = false,
  }) =>
      events.track(name,
          properties: properties, sendImmediately: sendImmediately);

  /// Shortcut for [ORAnalyticsPeople.identify].
  void identify(String userId) => people.identify(userId);

  /// Logout: forgets the user and the super properties, and starts a new
  /// device id.
  ///
  /// The backend attributes events to the session's user, so a running
  /// session is ended: what was queued so far goes out with it, and the rest
  /// of the run is recorded as a new, anonymous session.
  void reset() {
    people.reset(hard: true);
    events.reset();
    final onReset = _onReset;
    unawaited(onReset != null ? onReset() : _batcher.flush());
  }

  Future<void> Function()? _onReset;

  /// Sends the session's user ID message; set by the tracker.
  void Function(String userId)? _sendUserID;
}

/// Tracker-side hooks. Not exported, so they stay out of the public API.
extension ORAnalyticsLifecycle on ORAnalytics {
  Future<void> start({required bool holding}) async {
    _batcher.holding = holding;
    await events._load();
    _batcher.start();
    unawaited(_batcher.flush());
  }

  /// Before a cold start asks for its session: the token it installs must
  /// not carry anything.
  void hold() => _batcher.holding = true;

  /// The tracker's part of [ORAnalytics.reset]: switching sessions.
  set onReset(Future<void> Function()? callback) => _onReset = callback;

  /// How [ORAnalytics.identify] sets the session's user ID.
  set sendUserID(void Function(String userId)? callback) =>
      _sendUserID = callback;

  /// See [ORAnalyticsBatcher.sendQueuedAndHold]. Must be called before the
  /// caller's first await.
  Future<void> sendQueuedAndHold() => _batcher.sendQueuedAndHold();

  /// A cold start was promoted to a recorded session.
  void release() {
    _batcher.holding = false;
    unawaited(_batcher.flush());
  }

  Future<void> flush() => _batcher.flush();

  Future<void> stop() => _batcher.stop();

  /// From `OpenReplay.setUserID`, which sends the user ID message itself.
  void identifyFromTracker(String userId) =>
      people._identify(userId, fromTracker: true);
}

/// Custom events, and super properties added to every event.
class ORAnalyticsEvents {
  ORAnalyticsEvents._(this._batcher);

  static const _storageKey = 'analyticsSuperProperties';

  final ORAnalyticsBatcher _batcher;
  Map<String, Object?> _superProperties = {};

  /// Changes and events from before the stored properties were read,
  /// replayed on them in order.
  final List<({bool event, void Function(Map<String, Object?>) apply})>
      _beforeLoad = [];
  int _earlyEvents = 0;
  static const _maxEarlyEvents = 1000;
  Future<void>? _loading;
  bool _loaded = false;

  /// Current super properties.
  Map<String, Object?> get superProperties =>
      Map.unmodifiable(_superProperties);

  /// Queues an event. [properties] are merged over the super properties;
  /// values that are not JSON are sent as their `toString()`.
  ///
  /// [sendImmediately] sends the queue now instead of on the next 5 s tick.
  void track(
    String name, {
    Map<String, Object?>? properties,
    bool sendImmediately = false,
  }) {
    if (name.trim().isEmpty) {
      DebugUtils.error('analytics: track() needs an event name');
      return;
    }
    final own = _clean(properties, drop: _defaultKeys);
    final timestamp = _now();
    void enqueue(Map<String, Object?> superProperties) => _batcher.addEvent({
          'name': name,
          'payload': {...superProperties, ...own},
          'timestamp': timestamp,
        });
    if (_loaded) {
      enqueue(_superProperties);
      if (sendImmediately) unawaited(_batcher.flush());
      return;
    }
    // Built once the super properties saved by an earlier launch are known.
    _beforeLoad.add((event: true, apply: enqueue));
    if (++_earlyEvents > _maxEarlyEvents) {
      _beforeLoad.removeAt(_beforeLoad.indexWhere((op) => op.event));
      _earlyEvents--;
    }
  }

  /// Adds super properties, overwriting existing ones. They are kept across
  /// app launches.
  void register(Map<String, Object?> properties) {
    final clean = _clean(properties, drop: _defaultKeys);
    if (clean.isEmpty) return;
    _change((props) => props.addAll(clean));
  }

  /// Adds the super properties that are not set yet.
  void registerOnce(Map<String, Object?> properties) {
    final clean = _clean(properties, drop: {..._defaultKeys, ..._reservedKeys});
    if (clean.isEmpty) return;
    _change((props) => clean.forEach((k, v) => props.putIfAbsent(k, () => v)));
  }

  /// Removes super properties.
  void unregister(Iterable<String> keys) {
    final list = keys.where((k) => !_reservedKeys.contains(k)).toList();
    if (list.isEmpty) return;
    _change((props) => list.forEach(props.remove));
  }

  /// Removes all super properties.
  void reset() => _change((props) => props.clear());

  void _change(void Function(Map<String, Object?>) change) {
    change(_superProperties);
    if (_loaded) {
      _save();
    } else {
      _beforeLoad.add((event: false, apply: change));
    }
  }

  Future<void> _load() => _loading ??= () async {
        final stored = <String, Object?>{};
        final raw = await ORNative.shared.prefsGet(_storageKey);
        if (raw != null && raw.isNotEmpty) {
          try {
            final decoded = jsonDecode(raw);
            if (decoded is Map<String, Object?>) stored.addAll(decoded);
          } on Object catch (e) {
            DebugUtils.error('analytics: stored super properties: $e');
          }
        }
        _superProperties = stored;
        for (final op in _beforeLoad) {
          op.apply(stored);
        }
        final changed = _beforeLoad.any((op) => !op.event);
        _beforeLoad.clear();
        _earlyEvents = 0;
        _loaded = true;
        if (changed) _save();
      }();

  void _save() => unawaited(
      ORNative.shared.prefsSet(_storageKey, jsonEncode(_superProperties)));
}

/// The identified user and their profile.
///
/// `email`, `name`, `first_name`, `last_name`, `phone` and `avatar` fill the
/// matching profile fields; other keys become custom user properties.
class ORAnalyticsPeople {
  ORAnalyticsPeople._(this._batcher);

  final ORAnalyticsBatcher _batcher;
  late final ORAnalytics _owner;
  String? _userId;

  /// The identified user, or null.
  String? get userId => _userId;

  /// Binds this device and its events to [userId], and sets it as the
  /// session's user ID. Call [reset] on logout.
  void identify(String userId) => _identify(userId, fromTracker: false);

  void _identify(String rawUserId, {required bool fromTracker}) {
    final userId = safeUserID(rawUserId);
    if (userId.trim().isEmpty) {
      DebugUtils.error('analytics: identify() needs a user id');
      return;
    }
    if (_userId != null && _userId != userId) reset();
    _userId = userId;
    if (!fromTracker) {
      final send = _owner._sendUserID;
      if (send != null) {
        send(userId);
      } else {
        MessageCollector.shared.sendMessage(ORMobileUserID(id: userId));
      }
    }
    _batcher.addUserAction(
        {'type': 'identity', 'user_id': userId, 'timestamp': _now()});
  }

  /// Sets profile properties, overwriting existing ones.
  void set(Map<String, Object?> properties) =>
      _action('set_property', _clean(properties));

  /// Sets profile properties that are not set yet.
  void setOnce(Map<String, Object?> properties) =>
      _action('set_property_once', _clean(properties));

  /// Adds [by] (negative to subtract) to an integer profile property.
  void increment(String key, [int by = 1]) =>
      _action('increment_property', _clean({key: by}));

  // Profile keys are not filtered: the web SDK sends them all, and the
  // backend keeps any key as a custom property.

  /// Forgets the identified user. [hard] also starts a new device id, used
  /// from the next session on.
  void reset({bool hard = false}) {
    _userId = null;
    if (hard) unawaited(ORUserDefaults.shared.resetUserUUID());
  }

  void _action(String type, Map<String, Object?> payload) {
    final userId = _userId;
    if (userId == null) {
      // The backend drops profile changes that carry no user.
      DebugUtils.error('analytics: call identify() before people.$type');
      return;
    }
    if (payload.isEmpty) return;
    _batcher.addUserAction({
      'type': type,
      'user_id': userId,
      'payload': payload,
      'timestamp': _now(),
    });
  }
}

/// Keys the web SDK fills in itself. Event and super property values for
/// them are dropped on both platforms, so they keep one meaning.
const _defaultKeys = {
  'os',
  'os_version',
  'browser',
  'browser_version',
  'platform',
  'screen_height',
  'screen_width',
  'initial_referrer',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'user_id',
  'distinct_id',
  'sdk_edition',
  'sdk_version',
  'timezone',
  'search_engine',
};

/// Never set once or removed as super properties (web `reservedProps`).
const _reservedKeys = {'properties', 'token', 'timestamp'};

/// JSON-safe copy without empty keys and the keys in [drop].
Map<String, Object?> _clean(
  Map<String, Object?>? properties, {
  Set<String> drop = const {},
}) {
  if (properties == null) return const {};
  return {
    for (final MapEntry(:key, :value) in properties.entries)
      if (key.isNotEmpty && !drop.contains(key)) key: _jsonSafe(value),
  };
}

/// A value that will encode: anything else would fail the whole batch.
Object? _jsonSafe(Object? value) {
  try {
    return jsonDecode(jsonEncode(value));
  } on Object {
    return value.toString();
  }
}

int _now() => DateTime.now().millisecondsSinceEpoch;
