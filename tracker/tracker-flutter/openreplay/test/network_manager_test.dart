import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/src/transport/network_manager.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late HttpServer server;
  var ingestRequests = 0;
  var answerIngest = false;
  final lateAuthorization = <String?>[];

  setUp(() async {
    ingestRequests = 0;
    answerIngest = false;
    lateAuthorization.clear();
    // Token storage goes through the plugin channel; the token left behind
    // by the previous run is what /late is sent with.
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async => call.method == 'secureGet' ? 'previous' : null);
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      await request.drain<void>();
      if (request.uri.path.endsWith(startUrl)) {
        request.response.write(jsonEncode({'token': 't', 'sessionID': '1'}));
        await request.response.close();
      } else if (request.uri.path.endsWith(lateUrl)) {
        lateAuthorization
            .add(request.headers.value(HttpHeaders.authorizationHeader));
        // The tracker only needs the status; a large body must not matter.
        request.response.add(Uint8List(2 << 20));
        await request.response.close();
      } else if (request.uri.path.endsWith(ingestUrl)) {
        ingestRequests++;
        // Accepted, read, and then never answered unless told to.
        if (answerIngest) await request.response.close();
      }
    });
    ORNetworkManager.shared
      ..baseUrl = 'http://127.0.0.1:${server.port}'
      ..responseTimeout = const Duration(milliseconds: 300);
  });

  tearDown(() async {
    ORNetworkManager.shared
      ..reset()
      ..responseTimeout = const Duration(seconds: 60);
    await server.close(force: true);
  });

  test('late messages are delivered with the previous session token', () async {
    expect(await ORNetworkManager.shared.createSession({}), isNotNull);
    final ok = await ORNetworkManager.shared
        .sendLateMessages(Uint8List.fromList([1, 2, 3]))
        .timeout(const Duration(seconds: 5));
    expect(ok, isTrue);
    expect(lateAuthorization, ['Bearer previous']);
  });

  test('a request the server never answers fails after responseTimeout',
      () async {
    expect(await ORNetworkManager.shared.createSession({}), isNotNull);

    final batch = Uint8List.fromList([1, 2, 3]);
    final sent = await ORNetworkManager.shared
        .sendMessages(batch)
        .timeout(const Duration(seconds: 5));
    expect(sent, isFalse,
        reason: 'reported as failed so the batch is requeued');
    expect(ingestRequests, 1);

    // The transport is usable again once the server recovers.
    answerIngest = true;
    expect(await ORNetworkManager.shared.sendMessages(batch), isTrue);
    expect(ingestRequests, 2);
  });
}
