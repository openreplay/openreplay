import 'dart:async';
import 'dart:io';
import 'dart:isolate';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

import '../debug.dart';
import '../native.dart';
import '../options.dart';
import '../proto/writer.dart';
import '../transport/message_collector.dart';
import '../transport/network_manager.dart';
import 'mask.dart';
import 'sanitized.dart';

/// Port of ScreenshotManager in ScreenCapture.swift, rebuilt around Flutter's
/// rendering model.
///
/// The iOS SDK polls a timer regardless of what is on screen. Flutter does not
/// need to: an idle UI schedules no frames, so the post-frame callback simply
/// does not fire and a static screen costs nothing. A frame skipped by the
/// throttle is picked up by a one-shot timer when the interval ends, and a
/// slow heartbeat provides a floor so long-lived sessions still get periodic
/// frames.
class ScreenshotManager {
  ScreenshotManager._();
  static final ScreenshotManager shared = ScreenshotManager._();

  static const _maxBufferedFrames = 500;
  static const _heartbeat = Duration(seconds: 10);

  /// Upload cadence floor.
  ///
  /// The iOS SDK relies on the batch-size trigger alone, which is fine there
  /// because it captures on a fixed timer. Capture here follows repaints, so an
  /// idle screen would take minutes to reach a full batch - hence a time-based
  /// flush as well.
  static const _flushInterval = Duration(seconds: 5);

  /// How long a scroll has to be still before it is captured, with
  /// [OROptions.captureWhileScrolling] off.
  static const _scrollSettle = Duration(milliseconds: 250);

  /// Longest a scroll holds capture back. A scroll that never settles (a
  /// marquee, a chat that auto-scrolls while text streams in, fling after
  /// fling) still gets a frame this often, the heartbeat included.
  static const _maxScrollHold = Duration(seconds: 3);

  /// Monotonic, so a wall clock change cannot stretch the hold.
  static final Stopwatch _scrollClock = Stopwatch()..start();

  /// Set by [OpenReplayWidget]; the boundary wrapping the host app.
  GlobalKey? boundaryKey;

  final Set<RenderORSanitized> _sanitized = {};
  final List<(Uint8List, int)> _frames = [];
  final List<(Uint8List, int)> _framesBackup = [];

  OROptions _options = OROptions.defaults;
  ORCaptureSettings _settings =
      ORCaptureSettings(const Duration(milliseconds: 333), 0.5);

  Timer? _heartbeatTimer;
  Timer? _flushTimer;
  Timer? _bufferTimer;
  Timer? _trailingTimer;
  bool _running = false;
  bool _capturing = false;

  /// Bumped by [stop]; a capture that was mid-await when the session ended
  /// must not enqueue into the next one.
  int _generation = 0;
  int _lastCaptureMs = 0;
  int _scrollSettledAtMs = 0;
  int? _scrollHoldStartMs;
  int _lastTs = 0;
  int _tick = 0;
  int? _previousHash;

  /// True while the tracker is buffering for a cold start.
  bool bufferingMode = false;

  bool get isRunning => _running;

  void setSettings(ORCaptureSettings settings) => _settings = settings;
  void setOptions(OROptions options) => _options = options;

  /// Called by [OpenReplayWidget] for every scroll notification in the app.
  void noteScroll() {
    if (_options.captureWhileScrolling) return;
    _scrollSettledAtMs =
        _scrollClock.elapsedMilliseconds + _scrollSettle.inMilliseconds;
  }

  void addSanitized(RenderORSanitized node) => _sanitized.add(node);
  void removeSanitized(RenderORSanitized node) => _sanitized.remove(node);

  void start({required int startTs}) {
    if (_running) return;
    _running = true;
    _lastTs = startTs;
    _scheduleNextCapture();
    _heartbeatTimer =
        Timer.periodic(_heartbeat, (_) => unawaited(_timerCapture()));
    _flushTimer =
        Timer.periodic(_flushInterval, (_) => unawaited(sendFrames()));
  }

  /// Backgrounding: stop capturing and get what is buffered out, but keep the
  /// buffers. Anything that misses the window goes out on [resume].
  ///
  /// [stop] is the full teardown and discards buffers, because whatever it
  /// still holds belongs to a session that is over.
  Future<void> pause() async {
    _running = false;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
    _flushTimer?.cancel();
    _flushTimer = null;
    _bufferTimer?.cancel();
    _bufferTimer = null;
    _trailingTimer?.cancel();
    _trailingTimer = null;
    await sendFrames();
  }

  void resume({required int startTs}) {
    if (_running) return;
    // Anything the last pause could not get out before suspension.
    unawaited(sendFrames());
    _lastTs = _lastTs == 0 ? startTs : _lastTs;
    _running = true;
    _scheduleNextCapture();
    _heartbeatTimer =
        Timer.periodic(_heartbeat, (_) => unawaited(_timerCapture()));
    _flushTimer =
        Timer.periodic(_flushInterval, (_) => unawaited(sendFrames()));
    // pause() cancels the rolling-buffer timer; a cold start that is still
    // waiting for its trigger needs it back.
    if (bufferingMode) cycleBuffer();
  }

  void stop() {
    _running = false;
    _generation++;
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
    _flushTimer?.cancel();
    _flushTimer = null;
    _bufferTimer?.cancel();
    _bufferTimer = null;
    _trailingTimer?.cancel();
    _trailingTimer = null;
    _frames.clear();
    _framesBackup.clear();
    _previousHash = null;
    _scrollSettledAtMs = 0;
    _scrollHoldStartMs = null;
    _lastTs = 0;
    _tick = 0;
    bufferingMode = false;
  }

  /// Re-arms the post-frame callback. Registering again from inside the
  /// callback is what makes capture follow actual repaints.
  void _scheduleNextCapture() {
    if (!_running) return;
    SchedulerBinding.instance.addPostFrameCallback((_) async {
      try {
        await _capture();
      } on Object catch (e) {
        // Re-arming in `finally` matters: anything escaping _capture (an
        // unmounted boundary, say) would otherwise stop capture silently for
        // the rest of the session.
        DebugUtils.error('capture tick failed: $e');
      } finally {
        _scheduleNextCapture();
      }
    });
  }

  /// Looks again once the throttle interval is over.
  ///
  /// A frame that lands inside the interval is skipped, and if the UI then
  /// goes idle no post-frame callback comes back for it: the recording would
  /// keep showing the screen from before the change until the heartbeat.
  void _scheduleTrailingCapture(int delayMs) {
    _trailingTimer ??= Timer(Duration(milliseconds: delayMs), () {
      _trailingTimer = null;
      unawaited(_timerCapture());
    });
  }

  /// An error escaping a timer callback is uncaught, and the crash listener
  /// would report it as an app crash.
  Future<void> _timerCapture() async {
    try {
      await _capture();
    } on Object catch (e) {
      DebugUtils.error('capture failed: $e');
    }
  }

  Future<void> _capture() async {
    if (!_running) return;

    final now = DateTime.now().millisecondsSinceEpoch;
    final rate = _settings.captureRate.inMilliseconds;
    final sinceLast = now - _lastCaptureMs;
    if (_capturing || sinceLast < rate) {
      _scheduleTrailingCapture(sinceLast < rate ? rate - sinceLast : rate);
      return;
    }
    // Still scrolling: the trailing capture records where it stops, unless
    // the hold has run for _maxScrollHold.
    final clock = _scrollClock.elapsedMilliseconds;
    final settlesIn = _scrollSettledAtMs - clock;
    if (settlesIn > 0) {
      final heldFor = clock - (_scrollHoldStartMs ??= clock);
      if (heldFor < _maxScrollHold.inMilliseconds) {
        _scheduleTrailingCapture(settlesIn);
        return;
      }
    }
    _scrollHoldStartMs = null;

    final boundary = boundaryKey?.currentContext?.findRenderObject();
    if (boundary is! RenderRepaintBoundary) {
      DebugUtils.log('no repaint boundary yet - is the app wrapped in '
          'OpenReplayWidget?');
      return;
    }
    // debugNeedsPaint only assigns its result inside an assert, so reading it
    // with asserts off (release and profile builds) throws
    // LateInitializationError and no frame is ever captured.
    var needsPaint = false;
    assert(() {
      needsPaint = boundary.debugNeedsPaint;
      return true;
    }());
    if (needsPaint) return;

    final size = boundary.size;
    if (size.isEmpty) return;

    _capturing = true;
    _lastCaptureMs = now;
    final generation = _generation;
    try {
      final ratio = _pixelRatio(size);
      // toImageSync rasterises the existing layer without waiting for a frame.
      var image = boundary.toImageSync(pixelRatio: ratio);
      try {
        final masks = _maskRects(boundary, ratio);
        image = maskFrame(
          source: image,
          sensitive: masks.sensitive,
          platformViews: masks.platformViews,
          text: masks.text,
          blurMode: _options.isBlur,
          debugOutlines: _options.debugImages,
        );

        final raw = await image.toByteData(format: ui.ImageByteFormat.rawRgba);
        if (raw == null) return;

        final encoded = await ORNative.shared.encodeFrame(
          rgba: raw.buffer.asUint8List(),
          width: image.width,
          height: image.height,
          quality: _settings.imgCompression,
          previousHash: _options.dedupeFrames ? _previousHash : null,
        );
        if (encoded == null) return;
        _previousHash = encoded.hash;

        final bytes = encoded.bytes;
        if (bytes == null) {
          // Identical to the previous frame; the player holds the last
          // snapshot at or before the current time, so dropping it is
          // invisible on playback.
          DebugUtils.log('frame unchanged, skipped');
          return;
        }
        if (generation != _generation) return;
        _enqueue(bytes, DateTime.now().millisecondsSinceEpoch);
        DebugUtils.log('frame ${image.width}x${image.height} '
            '-> ${bytes.length} bytes, buffered ${_frames.length}');
      } finally {
        // ui.Image holds memory outside the Dart heap; the GC will not reclaim
        // it promptly. This is the standard Flutter screenshot leak.
        image.dispose();
      }
    } on Object catch (e) {
      DebugUtils.error('capture failed: $e');
    } finally {
      _capturing = false;
    }
  }

  /// Scale that puts the longest edge at [OROptions.targetLongEdge].
  ///
  /// toImage rasterises the scene at this scale rather than downscaling a
  /// full-resolution bitmap, so a lower ratio cuts raster, readback, encode and
  /// peak memory together - and text stays sharp because glyphs are rendered
  /// at the target resolution.
  double _pixelRatio(Size size) {
    final longEdge = size.longestSide;
    if (longEdge <= 0) return 1;
    return (_options.targetLongEdge / longEdge).clamp(0.1, 3.0);
  }

  /// Regions to mask, in the captured image's pixel space, from one walk of
  /// the render tree: [ORSanitizedView]s, platform views (with
  /// [OROptions.maskPlatformViews]) and text (with [OROptions.maskAllText]).
  ///
  /// The walk only enters children that were painted, and clips each rect to
  /// the clips of its ancestors. A route below an opaque one, the hidden
  /// children of an `IndexedStack`, and list items in a scroll view's cache
  /// extent are laid out but not on screen, and their rects would land on top
  /// of what is.
  ///
  /// Matched with `is` checks, never on type names: `--obfuscate` renames
  /// symbols, so `runtimeType.toString()` would return noise in exactly the
  /// builds that ship.
  ({List<Rect> sensitive, List<Rect> platformViews, List<Rect> text})
      _maskRects(RenderRepaintBoundary boundary, double ratio) {
    final sensitive = <Rect>[];
    final platformViews = <Rect>[];
    final text = <Rect>[];
    final findSanitized = _sanitized.isNotEmpty;
    final findPlatformViews = _options.maskPlatformViews;
    final findText = _options.maskAllText;
    if (!findSanitized && !findPlatformViews && !findText) {
      return (sensitive: sensitive, platformViews: platformViews, text: text);
    }

    void add(List<Rect> out, RenderBox node, Rect? clip) {
      final rect = _rectIn(node, boundary, clip);
      if (rect == null) return;
      out.add(Rect.fromLTRB(rect.left * ratio, rect.top * ratio,
          rect.right * ratio, rect.bottom * ratio));
    }

    void visit(RenderObject node, Rect? clip) {
      if (node is RenderBox && node.hasSize) {
        if (findSanitized && node is RenderORSanitized) {
          add(sensitive, node, clip);
        }
        // Platform views come back blank from toImage, so they get covered.
        final isPlatformView = node is PlatformViewRenderBox ||
            node is RenderAndroidView ||
            node is RenderUiKitView ||
            node is TextureBox;
        if (isPlatformView) {
          if (findPlatformViews) add(platformViews, node, clip);
          return;
        }
        // No return: WidgetSpan children hang off the paragraph, and an
        // ORSanitizedView or platform view can be among them.
        if (findText && (node is RenderParagraph || node is RenderEditable)) {
          add(text, node, clip);
        }
      }
      _visitPaintedChildren(node, (child) {
        var childClip = clip;
        // A viewport's described clip leaves out what a pinned header
        // overlaps, but it paints slivers under its own box only: content
        // under a translucent header still shows.
        final local = node is RenderViewportBase
            ? (node.clipBehavior == Clip.none || !node.hasSize
                ? null
                : Offset.zero & node.size)
            : node.describeApproximatePaintClip(child);
        if (local != null) {
          try {
            final inBoundary =
                MatrixUtils.transformRect(node.getTransformTo(boundary), local);
            childClip = clip?.intersect(inBoundary) ?? inBoundary;
          } on Object {
            // No common ancestor: keep the outer clip, which masks more.
          }
          // Nothing of this child is on screen.
          if (childClip != null && childClip.isEmpty) return;
        }
        visit(child, childClip);
      });
    }

    visit(boundary, null);
    return (sensitive: sensitive, platformViews: platformViews, text: text);
  }

  /// Calls [visitor] on each child of [node] that was painted.
  ///
  /// `paintsChild` covers `Offstage`, `Opacity(0)` and kept-alive list items.
  /// Two common parents paint fewer children than they report there:
  /// `IndexedStack` paints only the one at `index`, and the `Overlay` skips the
  /// entries below the topmost opaque route (`MaterialPageRoute` keeps them by
  /// default). The Overlay's render object is private; it is the only
  /// framework parent that lays children out with [StackParentData] without
  /// being a [RenderStack], and it leaves the skipped entries out of
  /// `visitChildrenForSemantics`.
  static void _visitPaintedChildren(
      RenderObject node, RenderObjectVisitor visitor) {
    if (node is RenderIndexedStack) {
      final index = node.index;
      if (index == null) return;
      RenderBox? child = node.firstChild;
      for (var i = 0; i < index && child != null; i++) {
        child = node.childAfter(child);
      }
      if (child != null) visitor(child);
      return;
    }
    final isOverlay = node is! RenderStack &&
        node is ContainerRenderObjectMixin<RenderBox, StackParentData>;
    void visitIfPainted(RenderObject child) {
      // The Overlay also visits OverlayPortal children, whose render parent
      // is elsewhere; paintsChild asserts on those.
      if (child.parent != node || node.paintsChild(child)) visitor(child);
    }

    if (isOverlay) {
      node.visitChildrenForSemantics(visitIfPainted);
    } else {
      node.visitChildren(visitIfPainted);
    }
  }

  /// Rect of [node] in [boundary]'s logical coordinates, cut to [clip].
  ///
  /// Computed in the same frame as the snapshot: stale rects smear during
  /// scrolling.
  Rect? _rectIn(RenderBox node, RenderRepaintBoundary boundary, Rect? clip) {
    try {
      final transform = node.getTransformTo(boundary);
      final local = Rect.fromLTWH(0, 0, node.size.width, node.size.height);
      var rect = MatrixUtils.transformRect(transform, local);
      if (clip != null) rect = rect.intersect(clip);
      return rect.isEmpty ? null : rect;
    } on Object {
      // Detached mid-walk, or no common ancestor.
      return null;
    }
  }

  void _enqueue(Uint8List jpeg, int ts) {
    if (bufferingMode) _framesBackup.add((jpeg, ts));
    _frames.add((jpeg, ts));

    if (_frames.length > _maxBufferedFrames) {
      _frames.removeRange(0, _frames.length - _maxBufferedFrames);
    }
    if (_framesBackup.length > _maxBufferedFrames) {
      _framesBackup.removeRange(0, _framesBackup.length - _maxBufferedFrames);
    }

    if (!bufferingMode &&
        _frames.length >= _options.screenshotBatchSize.value) {
      unawaited(sendFrames());
    }
  }

  /// Packs the buffered frames into the `.frames` container and hands them to
  /// the collector. Layout is `[u64 LE ts][u32 LE size][jpeg]` repeated, gzipped
  /// - see backend/pkg/images/api/handlers.go.
  ///
  /// Calls run one after another, so `await sendFrames()` also waits for a
  /// batch an earlier call is still packing (pause() and the logout restart
  /// rely on that), and batches reach the collector in order. An error is
  /// logged and does not hold up the calls after it.
  Future<void> sendFrames() => _sending = _sending
      .then((_) => _sendFrames())
      .catchError((Object e) => DebugUtils.error('could not send frames: $e'));

  Future<void> _sending = Future<void>.value();

  Future<void> _sendFrames() async {
    // A cold start only buffers; the flush timer must not drain the rolling
    // window that triggerRecording exists to ship.
    if (bufferingMode) return;
    final sessionId = ORNetworkManager.shared.sessionId;
    if (sessionId == null) {
      DebugUtils.log('no session id yet, holding ${_frames.length} frames');
      return;
    }
    if (_frames.isEmpty) return;

    final batch = List.of(_frames);
    _frames.clear();
    final generation = _generation;

    final name = '$sessionId-$_lastTs.gz';
    final w = MessageWriter();
    for (final (bytes, ts) in batch) {
      w
        ..writeUint64LE(ts)
        ..writeUint32LE(bytes.length)
        ..writeBytes(bytes, sizePrefix: false);
      _lastTs = ts;
    }

    try {
      final archive = await _gzipInBackground(w.takeBytes());
      // stop() discards what the ended session still holds.
      if (generation != _generation) return;
      DebugUtils.log('packed ${batch.length} frames -> ${archive.length} '
          'bytes as $name');
      await MessageCollector.shared.sendImagesBatch(archive, name);
    } on Object catch (e) {
      DebugUtils.error('could not pack frames: $e');
    }
  }

  /// A batch is a few hundred KB of JPEG, and gzip over that takes several
  /// milliseconds even on a fast CPU: on the UI isolate, a dropped frame or
  /// two on every flush. Static, so the closure sent to the isolate
  /// captures [raw] and nothing else.
  static Future<Uint8List> _gzipInBackground(Uint8List raw) =>
      Isolate.run(() => Uint8List.fromList(gzip.encode(raw)));

  // MARK: - cold start buffering

  void cycleBuffer() {
    _bufferTimer?.cancel();
    _bufferTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      if (!bufferingMode) return;
      if (_tick.isEven) {
        _frames.clear();
      } else {
        _framesBackup.clear();
      }
      _tick++;
    });
  }

  Future<void> syncBuffers() async {
    _bufferTimer?.cancel();
    _bufferTimer = null;
    _tick = 0;
    if (_frames.length > _framesBackup.length) {
      _framesBackup.clear();
    } else {
      _frames
        ..clear()
        ..addAll(_framesBackup);
      _framesBackup.clear();
    }
    await sendFrames();
  }

  @visibleForTesting
  int get bufferedFrameCount => _frames.length;
}
