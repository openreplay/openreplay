import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/capture/screenshot_manager.dart';
import 'package:openreplay/src/transport/message_collector.dart';
import 'package:openreplay/src/transport/network_manager.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late HttpServer server;
  var starts = 0;
  var startStatus = 200;
  var ingestStatus = 200;

  setUp(() async {
    starts = 0;
    startStatus = 200;
    ingestStatus = 200;
    // Device info, storage and frame encoding go through the plugin channel.
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            const MethodChannel('openreplay'), (call) async => null);
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      await request.drain<void>();
      if (request.uri.path.endsWith(startUrl)) {
        starts++;
        request.response.statusCode = startStatus;
        if (startStatus == 200) {
          request.response.write(jsonEncode({
            'token': 'token-$starts',
            'sessionID': 'session-$starts',
            'fps': 1,
            'quality': 'low',
            'framesSupport': true,
          }));
        }
      } else if (request.uri.path.endsWith(ingestUrl)) {
        request.response.statusCode = ingestStatus;
      }
      await request.response.close();
    });
    await OpenReplay.instance.start(
      projectKey: 'key',
      serverUrl: 'http://127.0.0.1:${server.port}',
      options: const OROptions(
        logs: false,
        crashes: false,
        performances: false,
        analytics: false,
      ),
    );
    expect(OpenReplay.instance.sessionId, 'session-1');
    expect(ScreenshotManager.shared.isRunning, isTrue);
  });

  tearDown(() async {
    await OpenReplay.instance.stop();
    await server.close(force: true);
  });

  /// Sends one batch that ingest answers with 401, then gives the restart it
  /// triggers time to finish.
  Future<void> expireToken() async {
    ingestStatus = 401;
    OpenReplay.instance.setUserID('user');
    await MessageCollector.shared.flush();
    ingestStatus = 200;
    await Future<void>.delayed(const Duration(milliseconds: 300));
    expect(starts, 2, reason: 'the 401 asks for one new session');
  }

  test('a 401 from ingest moves recording to a new session', () async {
    await expireToken();

    expect(OpenReplay.instance.sessionId, 'session-2');
    expect(ORNetworkManager.shared.hasToken, isTrue);
    expect(ScreenshotManager.shared.isRunning, isTrue);
  });

  test('a restart the backend rejects stops the tracker', () async {
    // E.g. the project samples sessions and this start misses.
    startStatus = 403;
    await expireToken();

    expect(OpenReplay.instance.sessionId, isEmpty);
    expect(ScreenshotManager.shared.isRunning, isFalse);
  });
}
