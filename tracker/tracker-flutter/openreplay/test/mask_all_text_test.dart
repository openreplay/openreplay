import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/mask.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';

/// Reads a pixel of a captured frame: RGB at fractions of its width and
/// height.
typedef Frame = List<int> Function(double x, double y);

void main() {
  // Every frame handed to the native encoder.
  final frames = <Frame>[];

  setUp(() {
    frames.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async {
      if (call.method != 'encodeFrame') return null;
      final args = call.arguments as Map<Object?, Object?>;
      final rgba = args['rgba']! as Uint8List;
      final width = args['width']! as int;
      final height = args['height']! as int;
      frames.add((x, y) {
        final i = ((height * y).floor() * width + (width * x).floor()) * 4;
        return rgba.sublist(i, i + 3);
      });
      return <String, Object?>{
        'bytes': Uint8List.fromList([1, 2, 3]),
        'hash': frames.length,
      };
    });
  });

  // The test font draws every glyph as a solid square: two of them fill most
  // of a quarter of the screen with black.
  const style = TextStyle(fontSize: 200, color: Color(0xFF000000));
  const quarterText = Align(
    alignment: Alignment.topLeft,
    child: FractionallySizedBox(
      widthFactor: 0.5,
      heightFactor: 0.5,
      alignment: Alignment.topLeft,
      child: Text('XX', style: style),
    ),
  );
  final controller = TextEditingController(text: 'XX');
  final focusNode = FocusNode();
  tearDownAll(() {
    controller.dispose();
    focusNode.dispose();
  });

  /// Captures one frame of [screen] on a white background. [then] runs after
  /// the first pump, to change the screen before the capture.
  Future<Frame> captureOnce(
    WidgetTester tester,
    OROptions options,
    Widget screen, {
    Future<void> Function()? then,
  }) async {
    ScreenshotManager.shared
      ..setOptions(options)
      ..setSettings(ORCaptureSettings.fromServer(fps: 1, quality: 'low'));
    try {
      await tester.pumpWidget(OpenReplayWidget(
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: ColoredBox(color: const Color(0xFFFFFFFF), child: screen),
        ),
      ));
      await then?.call();
      // The throttle reads the wall clock and the manager is a singleton, so
      // step past the interval of whichever test captured before this one.
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 1100)));
      ScreenshotManager.shared.start(startTs: 0);
      tester.binding.scheduleFrame();
      await tester.pump();
      // Pixel readback and the channel reply do not complete under the test's
      // fake clock.
      for (var i = 0; i < 6; i++) {
        await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 10)));
        await tester.idle();
      }
    } finally {
      ScreenshotManager.shared.stop();
    }
    expect(frames, hasLength(1));
    return frames.single;
  }

  final grey = [
    (kTextMaskFill.r * 255).round(),
    (kTextMaskFill.g * 255).round(),
    (kTextMaskFill.b * 255).round(),
  ];
  const black = [0, 0, 0];
  const white = [255, 255, 255];
  const masked = OROptions(dedupeFrames: false, maskAllText: true);

  /// Text in the top-left quarter, a text field in the bottom-left one.
  Widget textAndField() => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Expanded(
            child: FractionallySizedBox(
              alignment: Alignment.topLeft,
              widthFactor: 0.5,
              child: Text('XX', style: style),
            ),
          ),
          Expanded(
            child: FractionallySizedBox(
              alignment: Alignment.topLeft,
              widthFactor: 0.5,
              child: EditableText(
                controller: controller,
                focusNode: focusNode,
                style: style,
                cursorColor: const Color(0xFF000000),
                backgroundCursorColor: const Color(0xFF000000),
              ),
            ),
          ),
        ],
      );

  testWidgets('maskAllText covers text and text fields with an opaque box',
      (tester) async {
    // isBlur is on by default: text gets the box regardless.
    final frame = await captureOnce(tester, masked, textAndField());
    expect(frame(0.25, 0.25), grey);
    expect(frame(0.25, 0.75), grey);
    expect(frame(0.75, 0.75), white);
  });

  testWidgets('by default text is recorded as is', (tester) async {
    final frame = await captureOnce(
        tester, const OROptions(dedupeFrames: false), textAndField());
    expect(frame(0.25, 0.25), black);
    expect(frame(0.25, 0.75), black);
    expect(frame(0.75, 0.75), white);
  });

  testWidgets('nothing is masked for a route covered by an opaque one',
      (tester) async {
    final navigator = GlobalKey<NavigatorState>();
    Route<void> route(Widget page) => PageRouteBuilder<void>(
          pageBuilder: (_, __, ___) => page,
          transitionDuration: Duration.zero,
        );
    final frame = await captureOnce(
      tester,
      const OROptions(dedupeFrames: false, maskAllText: true, isBlur: false),
      Navigator(
        key: navigator,
        onGenerateRoute: (_) =>
            route(const ORSanitizedView(child: quarterText)),
      ),
      then: () async {
        // The first route stays in the overlay, laid out but not painted.
        unawaited(navigator.currentState!
            .push(route(const ColoredBox(color: Color(0xFFFFFFFF)))));
        await tester.pumpAndSettle();
      },
    );
    expect(frame(0.25, 0.25), white);
  });

  testWidgets('nothing is masked for children that are not painted',
      (tester) async {
    final frame = await captureOnce(
      tester,
      masked,
      const Stack(children: [
        IndexedStack(index: 1, children: [quarterText, SizedBox()]),
        Offstage(child: quarterText),
        Opacity(opacity: 0, child: quarterText),
      ]),
    );
    expect(frame(0.25, 0.25), white);
  });

  testWidgets('text is masked only where its scroll view shows it',
      (tester) async {
    final frame = await captureOnce(
      tester,
      masked,
      Align(
        alignment: Alignment.topLeft,
        child: FractionallySizedBox(
          heightFactor: 0.5,
          // The second item starts below the list, in its cache extent: laid
          // out and painted, but clipped by the viewport.
          child: ListView(children: [
            const SizedBox(height: 200),
            const Text('XX', style: style),
          ]),
        ),
      ),
    );
    expect(frame(0.1, 0.4), grey);
    expect(frame(0.1, 0.6), white);
  });

  testWidgets('an ORSanitizedView inside a WidgetSpan is masked',
      (tester) async {
    final frame = await captureOnce(
      tester,
      const OROptions(dedupeFrames: false, isBlur: false),
      const Text.rich(
        WidgetSpan(
          child: SizedBox(
            width: 400,
            height: 200,
            child: ORSanitizedView(
              child: ColoredBox(color: Color(0xFF00FF00)),
            ),
          ),
        ),
      ),
    );
    expect(frame(0.1, 0.1), [
      (kSolidMaskFill.r * 255).round(),
      (kSolidMaskFill.g * 255).round(),
      (kSolidMaskFill.b * 255).round(),
    ]);
  });

  testWidgets('an ORSanitizedView under a clear pinned header is masked',
      (tester) async {
    final scroll = ScrollController();
    addTearDown(scroll.dispose);
    final frame = await captureOnce(
      tester,
      const OROptions(dedupeFrames: false, isBlur: false),
      CustomScrollView(
        controller: scroll,
        slivers: [
          const SliverPersistentHeader(pinned: true, delegate: _ClearHeader()),
          SliverList.list(children: const [
            SizedBox(
              height: 600,
              child: ORSanitizedView(
                child: ColoredBox(color: Color(0xFF00FF00)),
              ),
            ),
            SizedBox(height: 600),
          ]),
        ],
      ),
      then: () async {
        // The item scrolls under the header, which paints nothing over it.
        scroll.jumpTo(300);
        await tester.pump();
      },
    );
    expect(frame(0.5, 0.1), [
      (kSolidMaskFill.r * 255).round(),
      (kSolidMaskFill.g * 255).round(),
      (kSolidMaskFill.b * 255).round(),
    ]);
  });
}

/// A 200px pinned header with nothing in it.
class _ClearHeader extends SliverPersistentHeaderDelegate {
  const _ClearHeader();

  @override
  double get minExtent => 200;

  @override
  double get maxExtent => 200;

  @override
  Widget build(BuildContext context, double shrinkOffset, bool overlaps) =>
      const SizedBox.expand();

  @override
  bool shouldRebuild(_ClearHeader oldDelegate) => false;
}
