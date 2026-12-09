import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/mask.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';

void main() {
  // RGB at the centre of the sanitized region, and well outside it, for every
  // frame handed to the native encoder.
  final inside = <List<int>>[];
  final outside = <List<int>>[];

  setUp(() {
    inside.clear();
    outside.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async {
      if (call.method != 'encodeFrame') return null;
      final args = call.arguments as Map<Object?, Object?>;
      final rgba = args['rgba']! as Uint8List;
      final width = args['width']! as int;
      final height = args['height']! as int;
      List<int> rgbAt(int x, int y) {
        final i = (y * width + x) * 4;
        return rgba.sublist(i, i + 3);
      }

      // The app below masks the top-left quarter of the screen.
      inside.add(rgbAt(width ~/ 4, height ~/ 4));
      outside.add(rgbAt(width * 3 ~/ 4, height * 3 ~/ 4));
      return <String, Object?>{
        'bytes': Uint8List.fromList([1, 2, 3]),
        'hash': inside.length,
      };
    });
  });

  /// A white screen whose top-left quarter is a sanitized green box.
  const app = OpenReplayWidget(
    child: Directionality(
      textDirection: TextDirection.ltr,
      child: ColoredBox(
        color: Color(0xFFFFFFFF),
        child: FractionallySizedBox(
          alignment: Alignment.topLeft,
          widthFactor: 0.5,
          heightFactor: 0.5,
          child: ORSanitizedView(
            child: ColoredBox(color: Color(0xFF00FF00)),
          ),
        ),
      ),
    ),
  );

  Future<void> captureOnce(WidgetTester tester, OROptions options) async {
    ScreenshotManager.shared
      ..setOptions(options)
      ..setSettings(ORCaptureSettings.fromServer(fps: 1, quality: 'low'));
    try {
      await tester.pumpWidget(app);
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
  }

  final solid = [
    (kSolidMaskFill.r * 255).round(),
    (kSolidMaskFill.g * 255).round(),
    (kSolidMaskFill.b * 255).round(),
  ];

  testWidgets('isBlur: false covers a sanitized region with the solid fill',
      (tester) async {
    await captureOnce(
        tester, const OROptions(dedupeFrames: false, isBlur: false));
    expect(inside, [solid]);
    expect(outside, [
      [255, 255, 255]
    ]);
  });

  testWidgets('by default a sanitized region is blurred, not filled',
      (tester) async {
    await captureOnce(tester, const OROptions(dedupeFrames: false));
    expect(inside, hasLength(1));
    expect(inside.single, isNot(solid));
    expect(outside, [
      [255, 255, 255]
    ]);
  });
}
