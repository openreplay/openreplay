import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/options.dart';
import 'package:openreplay/src/transport/message_collector.dart';
import 'package:openreplay/src/transport/network_manager.dart';
import 'package:openreplay/src/transport/transport.dart';

class _ImagesTransport implements ORTransport {
  final List<(String, Uint8List)> images = [];

  @override
  Future<bool> sendMessages(Uint8List content) async => true;

  @override
  Future<bool> sendLateMessages(Uint8List content) async => true;

  @override
  Future<bool> sendImages({
    required String projectKey,
    required Uint8List archive,
    required String name,
  }) async {
    images.add((name, archive));
    return true;
  }
}

void main() {
  late _ImagesTransport transport;
  late ORTransport previousTransport;

  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async {
      if (call.method != 'encodeFrame') return null;
      return <String, Object?>{
        'bytes': Uint8List.fromList([1, 2, 3]),
        'hash': 1,
      };
    });
    transport = _ImagesTransport();
    previousTransport = MessageCollector.shared.transport;
    MessageCollector.shared
      ..transport = transport
      ..projectKey = 'test-key'
      ..reset();
    ORNetworkManager.shared.sessionId = '42';
    ScreenshotManager.shared
      ..setOptions(const OROptions(dedupeFrames: false))
      // The throttle reads the wall clock and outlives stop(): keep it short
      // so each test gets its frame.
      ..setSettings(ORCaptureSettings.fromServer(fps: 99, quality: 'low'));
  });

  tearDown(() {
    MessageCollector.shared.transport = previousTransport;
    ORNetworkManager.shared.sessionId = null;
  });

  /// Captures one frame. The engine's pixel readback and the channel reply
  /// do not complete under the test's fake clock.
  Future<void> captureOne(WidgetTester tester) async {
    await tester.pumpWidget(const OpenReplayWidget(
      child: Directionality(
        textDirection: TextDirection.ltr,
        child: ColoredBox(color: Color(0xFFFF0000)),
      ),
    ));
    ScreenshotManager.shared.start(startTs: 7);
    tester.binding.scheduleFrame();
    await tester.pump();
    for (var i = 0; i < 6; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 10)));
      await tester.idle();
    }
    expect(ScreenshotManager.shared.bufferedFrameCount, 1);
  }

  testWidgets('a batch is gzipped into the frames container', (tester) async {
    await captureOne(tester);

    await tester.runAsync(ScreenshotManager.shared.sendFrames);
    // Before the test ends: start() leaves periodic timers on the fake clock.
    ScreenshotManager.shared.stop();

    expect(transport.images, hasLength(1));
    final (name, archive) = transport.images.single;
    expect(name, '42-7.gz');
    // [u64 LE ts][u32 LE size][jpeg]
    final raw = Uint8List.fromList(gzip.decode(archive));
    expect(raw, hasLength(8 + 4 + 3));
    expect(ByteData.sublistView(raw).getUint32(8, Endian.little), 3);
    expect(raw.sublist(12), [1, 2, 3]);
  });

  testWidgets('awaiting sendFrames() also waits for a batch still packing',
      (tester) async {
    await captureOne(tester);

    await tester.runAsync(() async {
      // The flush timer, say, takes the frame and starts packing it...
      unawaited(ScreenshotManager.shared.sendFrames());
      // ...and pause() finds nothing left to pack, but must not return before
      // that batch is handed over.
      await ScreenshotManager.shared.sendFrames();
      expect(transport.images, hasLength(1));
    });
    ScreenshotManager.shared.stop();
  });

  testWidgets('a batch still being packed when stop() runs is dropped',
      (tester) async {
    await captureOne(tester);

    await tester.runAsync(() async {
      final sending = ScreenshotManager.shared.sendFrames();
      ScreenshotManager.shared.stop();
      await sending;
    });

    expect(transport.images, isEmpty);
  });
}
