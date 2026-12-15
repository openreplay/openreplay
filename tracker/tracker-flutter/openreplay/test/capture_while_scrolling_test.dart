import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';

void main() {
  // First pixel of every frame handed to the native encoder.
  final frames = <List<int>>[];

  const colors = [
    Color(0xFFFF0000),
    Color(0xFF00FF00),
    Color(0xFF0000FF),
    Color(0xFFFFFF00),
    Color(0xFF00FFFF),
  ];

  setUp(() {
    frames.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async {
      if (call.method != 'encodeFrame') return null;
      final args = call.arguments as Map<Object?, Object?>;
      frames.add((args['rgba']! as Uint8List).sublist(0, 3));
      return <String, Object?>{
        'bytes': Uint8List.fromList([1, 2, 3]),
        'hash': frames.length,
      };
    });
  });

  /// Lets the engine's pixel readback and the channel reply land. Neither
  /// completes under the test's fake clock.
  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 6; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.idle();
    }
  }

  /// Captures the first screen, then scrolls the list by three 100 px items.
  Future<void> captureThenScroll(WidgetTester tester, OROptions options) async {
    ScreenshotManager.shared
      ..setOptions(options)
      ..setSettings(ORCaptureSettings.fromServer(fps: 99, quality: 'low'));
    await tester.pumpWidget(OpenReplayWidget(
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: ListView(
          children: [
            for (var i = 0; i < 20; i++)
              SizedBox(height: 100, child: ColoredBox(color: colors[i % 5])),
          ],
        ),
      ),
    ));
    ScreenshotManager.shared.start(startTs: 0);
    tester.binding.scheduleFrame();
    await tester.pump();
    await settle(tester);
    expect(frames, [
      [255, 0, 0]
    ]);

    await tester.drag(find.byType(ListView), const Offset(0, -300));
    await tester.pump();
    await settle(tester);
  }

  testWidgets('frames are captured while scrolling by default', (tester) async {
    try {
      await captureThenScroll(tester, const OROptions(dedupeFrames: false));
      expect(frames.length, greaterThan(1));
    } finally {
      ScreenshotManager.shared.stop();
    }
  });

  testWidgets(
      'with captureWhileScrolling off, the scroll is captured once it '
      'settles', (tester) async {
    try {
      await captureThenScroll(
        tester,
        const OROptions(dedupeFrames: false, captureWhileScrolling: false),
      );
      expect(frames, hasLength(1));

      // The settle window reads the wall clock, the trailing capture runs on
      // the test's fake clock: let both pass.
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pump(const Duration(milliseconds: 300));
      await settle(tester);

      // The fourth item (yellow) is now at the top.
      expect(frames, [
        [255, 0, 0],
        [255, 255, 0]
      ]);
    } finally {
      ScreenshotManager.shared.stop();
    }
  });

  testWidgets('a scroll that never settles is still captured every 3 s',
      (tester) async {
    try {
      await captureThenScroll(
        tester,
        const OROptions(dedupeFrames: false, captureWhileScrolling: false),
      );
      expect(frames, hasLength(1));

      // Keep scrolling for 4 s: a notification every ~150 ms, as a marquee
      // or an auto-scrolling chat would send.
      final clock = Stopwatch()..start();
      var heldFor = 0;
      while (clock.elapsedMilliseconds < 4000) {
        ScreenshotManager.shared.noteScroll();
        await tester.runAsync(
            () => Future<void>.delayed(const Duration(milliseconds: 100)));
        await tester.pump(const Duration(milliseconds: 100));
        await settle(tester);
        if (frames.length == 1) heldFor = clock.elapsedMilliseconds;
      }

      expect(heldFor, greaterThan(2000), reason: 'held while scrolling');
      expect(frames.length, greaterThan(1), reason: 'but not past the cap');
    } finally {
      ScreenshotManager.shared.stop();
    }
  });
}
