import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';

void main() {
  // First pixel of every frame handed to the native encoder.
  final frames = <List<int>>[];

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
    ScreenshotManager.shared
      ..setOptions(const OROptions(dedupeFrames: false))
      ..setSettings(ORCaptureSettings.fromServer(fps: 1, quality: 'low'));
  });

  /// Lets the engine's pixel readback and the channel reply land. Neither
  /// completes under the test's fake clock, and no Flutter frame is produced.
  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 6; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.idle();
    }
  }

  Widget app(Color color) => OpenReplayWidget(
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: ColoredBox(color: color),
        ),
      );

  testWidgets(
      'a change inside the throttle interval is captured once the interval '
      'ends, even if the UI is idle by then', (tester) async {
    try {
      await tester.pumpWidget(app(const Color(0xFFFF0000)));
      ScreenshotManager.shared.start(startTs: 0);
      tester.binding.scheduleFrame();
      await tester.pump();
      await settle(tester);
      expect(frames, [
        [255, 0, 0]
      ]);

      // The screen changes right after a capture and then stays still: at
      // fps=1 this frame falls inside the 1000 ms throttle interval.
      await tester.pumpWidget(app(const Color(0xFF0000FF)));
      await settle(tester);
      expect(frames, hasLength(1));

      // The throttle reads the wall clock, the trailing timer runs on the
      // test's fake clock: let both pass. No frame is scheduled, so only the
      // timer can produce the second capture.
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 1100)));
      expect(tester.binding.hasScheduledFrame, isFalse);
      await tester.pump(const Duration(seconds: 2));
      await settle(tester);

      expect(frames, [
        [255, 0, 0],
        [0, 0, 255]
      ]);
    } finally {
      ScreenshotManager.shared.stop();
    }
  });
}
