import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/mask.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';

void main() {
  // RGB at the centre of the text, of the text field and of an empty area,
  // for every frame handed to the native encoder.
  final text = <List<int>>[];
  final field = <List<int>>[];
  final blank = <List<int>>[];

  setUp(() {
    text.clear();
    field.clear();
    blank.clear();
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

      // The app below puts the text in the top-left quarter of the screen and
      // the field in the bottom-left one.
      text.add(rgbAt(width ~/ 4, height ~/ 4));
      field.add(rgbAt(width ~/ 4, height * 3 ~/ 4));
      blank.add(rgbAt(width * 3 ~/ 4, height * 3 ~/ 4));
      return <String, Object?>{
        'bytes': Uint8List.fromList([1, 2, 3]),
        'hash': text.length,
      };
    });
  });

  // The test font draws every glyph as a solid square, so the centre of each
  // quarter is covered by black glyphs on white.
  const style = TextStyle(fontSize: 200, color: Color(0xFF000000));
  final controller = TextEditingController(text: 'XX');
  final focusNode = FocusNode();
  tearDownAll(() {
    controller.dispose();
    focusNode.dispose();
  });

  Widget app() => OpenReplayWidget(
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: ColoredBox(
            color: const Color(0xFFFFFFFF),
            child: Column(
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
            ),
          ),
        ),
      );

  Future<void> captureOnce(WidgetTester tester, OROptions options) async {
    ScreenshotManager.shared
      ..setOptions(options)
      ..setSettings(ORCaptureSettings.fromServer(fps: 1, quality: 'low'));
    try {
      await tester.pumpWidget(app());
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

  final grey = [
    (kTextMaskFill.r * 255).round(),
    (kTextMaskFill.g * 255).round(),
    (kTextMaskFill.b * 255).round(),
  ];
  const black = [0, 0, 0];
  const white = [255, 255, 255];

  testWidgets('maskAllText covers text and text fields with an opaque box',
      (tester) async {
    // isBlur is on by default: text gets the box regardless.
    await captureOnce(
        tester, const OROptions(dedupeFrames: false, maskAllText: true));
    expect(text, [grey]);
    expect(field, [grey]);
    expect(blank, [white]);
  });

  testWidgets('by default text is recorded as is', (tester) async {
    await captureOnce(tester, const OROptions(dedupeFrames: false));
    expect(text, [black]);
    expect(field, [black]);
    expect(blank, [white]);
  });
}
