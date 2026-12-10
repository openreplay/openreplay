import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';

import 'analytics/product_analytics.dart';
import 'capture/screenshot_manager.dart';
import 'debug.dart';
import 'listeners/analytics.dart';
import 'listeners/crash.dart';
import 'listeners/logs.dart';
import 'listeners/network.dart';
import 'listeners/network_options.dart';
import 'listeners/performance.dart';
import 'options.dart';
import 'proto/messages.gen.dart';
import 'transport/message_collector.dart';
import 'transport/network_manager.dart';
import 'transport/session.dart';

/// Tracker version reported to ingest as `trackerVersion`.
///
/// Must stay in step with pubspec.yaml, and must not drop below 1.0.9 - the
/// backend rejects anything lower with 426 Upgrade Required.
const String kTrackerVersion = '1.2.0';

/// Entry point of the SDK. Port of `Openreplay` in ORTracker.swift.
///
/// Wrap the app in [OpenReplayWidget] and call [start]:
///
/// ```dart
/// void main() {
///   runApp(OpenReplayWidget(child: MyApp()));
/// }
/// // then, once the first frame is up:
/// await OpenReplay.instance.start(projectKey: 'key');
/// ```
class OpenReplay with WidgetsBindingObserver {
  OpenReplay._() {
    orAnalytics
      ..onReset = _newSessionAfterLogout
      ..sendUserID = _sendUserID;
  }

  /// The shared tracker.
  static final OpenReplay instance = OpenReplay._();

  OROptions options = OROptions.defaults;
  String? projectKey;
  int sessionStartTs = 0;
  bool bufferingMode = false;

  ORSessionResponse? _session;
  bool _observing = false;
  bool _inBackground = false;
  bool _restarting = false;

  /// Set while a logout moves recording to a new session; a user ID set
  /// meanwhile belongs to the new one.
  bool _loggingOut = false;
  String? _userIdAfterLogout;

  /// Ingest base URL. Defaults to OpenReplay cloud.
  String get serverUrl => ORNetworkManager.shared.baseUrl;
  set serverUrl(String value) => ORNetworkManager.shared.baseUrl = value;

  String get sessionId => _session?.sessionId ?? '';

  /// Product analytics: events with super properties, and user profiles.
  /// Same API as the web tracker's `tracker.analytics`.
  ORAnalytics get analytics => orAnalytics;

  /// Starts recording. Safe to call before the first frame; capture only
  /// begins once [OpenReplayWidget] has laid out.
  Future<void> start({
    required String projectKey,
    OROptions options = OROptions.defaults,
    String? serverUrl,
  }) async {
    this.options = options;
    this.projectKey = projectKey;
    DebugUtils.enabled = options.debugLogs;
    if (serverUrl != null) this.serverUrl = serverUrl;

    final session = await ORSessionRequest.create(
      projectKey: projectKey,
      trackerVersion: kTrackerVersion,
      doNotRecord: false,
    );
    if (session == null) {
      DebugUtils.error('no response from /start, not recording');
      return;
    }

    _session = session;
    sessionStartTs = DateTime.now().millisecondsSinceEpoch;
    bufferingMode = false;
    MessageCollector.shared.bufferingMode = false;
    ScreenshotManager.shared.bufferingMode = false;

    _applySettings(session);
    await MessageCollector.shared.start();
    _startListeners();
    await orAnalytics.start(holding: false);
  }

  /// `analytics.reset()` is a logout, and the backend attributes events to
  /// the session's user. What was queued so far goes out with this session;
  /// the rest of the run is recorded as a new, anonymous one.
  Future<void> _newSessionAfterLogout() async {
    final key = projectKey;
    final session = _session;
    if (session == null || key == null || bufferingMode || _restarting) {
      return orAnalytics.flush();
    }
    // Synchronous with reset(): later events are held for the new session.
    final sent = orAnalytics.sendQueuedAndHold();
    _loggingOut = true;
    // A 401 meanwhile needs no restart of its own: this makes a new session.
    _restarting = true;
    try {
      await ScreenshotManager.shared.sendFrames();
      await sent;
      if (_session != session) {
        // The app stopped or started the tracker meanwhile; a start already
        // released the queue, and a stopped tracker sends nothing anyway.
        orAnalytics.release();
        return;
      }
      await stop();
      await start(projectKey: key, options: options);
    } finally {
      _restarting = false;
      _loggingOut = false;
      final userId = _userIdAfterLogout;
      _userIdAfterLogout = null;
      if (userId != null) _sendUserID(userId);
    }
  }

  /// Ingest answered 401: the token is gone, so open a new session and point
  /// the running listeners at it. Port of the restart in NetworkManager.swift.
  Future<void> _restartSession() async {
    final key = projectKey;
    if (_restarting || key == null || bufferingMode) return;
    _restarting = true;
    try {
      final session = await ORSessionRequest.create(
        projectKey: key,
        trackerVersion: kTrackerVersion,
        doNotRecord: false,
      );
      if (session == null) {
        // No new session - a sampling miss, a rejected key, or no network
        // after every retry. The old token is gone, so nothing captured from
        // here on could be delivered and no further 401 would ask for another
        // restart. Shut down, which is where a failed start() leaves things.
        DebugUtils.error('could not restart the session, recording stopped');
        await stop();
        return;
      }
      _session = session;
      _applySettings(session);
      await MessageCollector.shared.start();
    } finally {
      _restarting = false;
    }
  }

  /// Records into a rolling buffer without creating a session, so a later
  /// [triggerRecording] can ship the preceding ~30s. Port of `coldStart`.
  Future<void> coldStart({
    required String projectKey,
    OROptions options = OROptions.defaults,
    String? serverUrl,
  }) async {
    this.options = options;
    this.projectKey = projectKey;
    DebugUtils.enabled = options.debugLogs;
    bufferingMode = true;
    if (serverUrl != null) this.serverUrl = serverUrl;
    orAnalytics.hold();

    final session = await ORSessionRequest.create(
      projectKey: projectKey,
      trackerVersion: kTrackerVersion,
      doNotRecord: true,
    );
    if (session == null) return;

    _session = session;
    sessionStartTs = DateTime.now().millisecondsSinceEpoch;

    _applySettings(session);
    MessageCollector.shared
      ..bufferingMode = true
      ..cycleBuffer();
    ScreenshotManager.shared.bufferingMode = true;
    ScreenshotManager.shared.cycleBuffer();
    _startListeners();
    await orAnalytics.start(holding: true);
  }

  /// Promotes a cold-started session into a real one and flushes the buffers.
  Future<void> triggerRecording({String? condition}) async {
    bufferingMode = false;
    final session = await ORSessionRequest.create(
      projectKey: projectKey ?? '',
      trackerVersion: kTrackerVersion,
      doNotRecord: false,
      condition: condition ?? '',
    );
    if (session == null) return;
    _session = session;

    MessageCollector.shared.bufferingMode = false;
    ScreenshotManager.shared.bufferingMode = false;
    await MessageCollector.shared.syncBuffers();
    await ScreenshotManager.shared.syncBuffers();
    await MessageCollector.shared.start();
    orAnalytics.release();
  }

  Future<void> stop() async {
    ScreenshotManager.shared.stop();
    Crashs.shared.stop();
    PerformanceListener.shared.stop();
    Analytics.shared.stop();
    LogsListener.shared.stop();
    await MessageCollector.shared.stop();
    await orAnalytics.stop();
    if (_observing) {
      WidgetsBinding.instance.removeObserver(this);
      _observing = false;
    }
    ORNetworkManager.shared.reset();
    _session = null;
    bufferingMode = false;
    _inBackground = false;
  }

  void _applySettings(ORSessionResponse session) {
    if (!session.framesSupport) {
      // The legacy tar container is deliberately not implemented; that path
      // needs a backend older than v1.26.0.
      DebugUtils.error(
        'this backend does not support the frames format; '
        'screen recording needs OpenReplay v1.26.0 or newer',
      );
    }
    DebugUtils.log('session ${session.sessionId} fps=${session.fps} '
        'quality=${session.quality} framesSupport=${session.framesSupport}');
    ORNetworkManager.shared
      ..sessionId = session.sessionId
      ..onUnauthorized = () => unawaited(_restartSession());
    MessageCollector.shared.projectKey = projectKey;
    ScreenshotManager.shared
      ..setOptions(options)
      ..setSettings(
        ORCaptureSettings.fromServer(
            fps: session.fps, quality: session.quality),
      );
  }

  void _startListeners() {
    if (!_observing) {
      WidgetsBinding.instance.addObserver(this);
      _observing = true;
    }
    if (options.logs) LogsListener.shared.start();
    if (options.crashes) Crashs.shared.start();
    if (options.performances) unawaited(PerformanceListener.shared.start());
    if (options.analytics) {
      Analytics.shared.start(readText: !options.maskAllText);
    }
    if (options.screen && _session?.framesSupport == true) {
      ScreenshotManager.shared.start(startTs: sessionStartTs);
    }
  }

  // MARK: - lifecycle

  /// Backgrounding delivers both `hidden` and `paused`, and a mere `inactive`
  /// (control centre, permission dialog) comes back through `resumed`, so the
  /// transitions are deduplicated on a background flag rather than mapped 1:1.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.paused:
      case AppLifecycleState.hidden:
        if (_inBackground) return;
        _inBackground = true;
        unawaited(_pause());
      case AppLifecycleState.resumed:
        if (!_inBackground) return;
        _inBackground = false;
        unawaited(_resume());
      case AppLifecycleState.inactive:
      case AppLifecycleState.detached:
        break;
    }
  }

  @override
  void didChangeMetrics() {
    final view = WidgetsBinding.instance.platformDispatcher.views.first;
    Analytics.shared
        .sendScreenChange(view.physicalSize / view.devicePixelRatio);
  }

  /// Flutter's counterpart of `didReceiveMemoryWarningNotification`.
  @override
  void didHaveMemoryPressure() {
    if (options.performances) PerformanceListener.shared.memoryWarning();
  }

  Future<void> _pause() async {
    if (options.performances) {
      PerformanceListener.shared.backgroundStateChange(inBackground: true);
    }
    PerformanceListener.shared.stop();
    LogsListener.shared.stop();
    await ScreenshotManager.shared.pause();
    await MessageCollector.shared.flush();
    await orAnalytics.flush();
  }

  Future<void> _resume() async {
    if (options.performances) {
      PerformanceListener.shared.backgroundStateChange(inBackground: false);
    }
    if (options.logs) LogsListener.shared.start();
    if (options.performances) await PerformanceListener.shared.start();
    if (options.screen && _session?.framesSupport == true) {
      ScreenshotManager.shared.resume(startTs: sessionStartTs);
    }
  }

  /// Starts capturing `dart:io` HTTP traffic, chaining to any HttpOverrides
  /// already installed. Idempotent.
  ///
  /// Bodies are dropped unless [ORNetworkOptions.capturePayload] is set, and
  /// cookie/authorization headers are dropped by default.
  void patchNetwork([ORNetworkOptions options = const ORNetworkOptions()]) =>
      ORHttpOverrides.install(options);

  /// Stops capturing HTTP traffic and restores the previous overrides.
  void unpatchNetwork() => ORHttpOverrides.uninstall();

  // MARK: - public message API

  void setMetadata(String key, String value) => MessageCollector.shared
      .sendMessage(ORMobileMetadata(key: key, value: value));

  /// Sets the session's user ID and identifies the analytics user.
  ///
  /// `/` is replaced with `_`, as in the web tracker, so the session and the
  /// analytics profile get the same id.
  void setUserID(String userId) {
    final id = safeUserID(userId);
    _sendUserID(id);
    orAnalytics.identifyFromTracker(id);
  }

  void _sendUserID(String userId) {
    if (_loggingOut) {
      _userIdAfterLogout = userId;
      return;
    }
    MessageCollector.shared.sendMessage(ORMobileUserID(id: userId));
  }

  void userAnonymousID(String userId) =>
      MessageCollector.shared.sendMessage(ORMobileUserAnonymousID(id: userId));

  /// Custom event. [payload] is JSON-encoded if it is not already a string.
  void event(String name, [Object? payload]) {
    final encoded = switch (payload) {
      null => '',
      final String s => s,
      _ => _tryEncode(payload),
    };
    MessageCollector.shared
        .sendMessage(ORMobileEvent(name: name, payload: encoded));
  }

  static String _tryEncode(Object payload) {
    try {
      return jsonEncode(payload);
    } on Object {
      return payload.toString();
    }
  }

  void log(String severity, String content) =>
      LogsListener.shared.log(severity, content);

  /// Records a network call. Mirrors `sendNetworkMessage`.
  void networkRequest({
    required String url,
    required String method,
    required String requestJson,
    required String responseJson,
    required int status,
    required int duration,
  }) {
    MessageCollector.shared.sendMessage(
      ORMobileNetworkCall(
        type: 'request',
        method: method,
        url: url,
        request: requestJson,
        response: responseJson,
        status: status < 0 ? 0 : status,
        duration: duration,
      ),
    );
  }

  /// Records a GraphQL operation, for use with the OpenReplay gql plugins.
  void graphQL({
    required String operationKind,
    required String operationName,
    required String variables,
    required String response,
    required int duration,
  }) {
    MessageCollector.shared.sendMessage(
      ORMobileGraphQL(
        operationKind: operationKind,
        operationName: operationName,
        variables: variables,
        response: response,
        duration: duration,
      ),
    );
  }

  /// Reports text input, debounced. Port of `observeInput`.
  ///
  /// Attach to a controller:
  /// ```dart
  /// OpenReplay.instance.observeInput(controller, label: 'Email');
  /// ```
  ///
  /// Values are sent masked when [masked] or [OROptions.maskAllText] is set.
  VoidCallback observeInput(
    TextEditingController controller, {
    required String label,
    bool masked = false,
  }) {
    void listener() => Analytics.shared.sendInput(
          value: controller.text,
          label: label,
          masked: masked || options.maskAllText,
        );
    controller.addListener(listener);
    return () => controller.removeListener(listener);
  }
}
