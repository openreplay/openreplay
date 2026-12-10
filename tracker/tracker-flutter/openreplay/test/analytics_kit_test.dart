import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/analytics/batcher.dart';
import 'package:openreplay/src/analytics/product_analytics.dart';
import 'package:openreplay/src/transport/message_collector.dart';
import 'package:openreplay/src/transport/network_manager.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  // Plain preferences behind the plugin channel.
  final prefs = <String, String>{};
  // Holds the secure-storage write that follows a session start.
  Completer<void>? secureGate;

  setUp(() {
    prefs.clear();
    secureGate = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('openreplay'),
            (call) async {
      final args = call.arguments;
      switch (call.method) {
        case 'prefsGet':
          return prefs[(args as Map)['key']];
        case 'prefsSet':
          final map = args as Map;
          prefs[map['key'] as String] = map['value'] as String;
        case 'secureSet':
          await secureGate?.future;
      }
      return null;
    });
  });

  group('squashUserActions', () {
    Map<String, Object?> action(String type, Map<String, Object?> payload,
            [String user = 'u']) =>
        {'type': type, 'user_id': user, 'payload': payload};

    test('merges a burst of the same action for one user', () {
      final out = squashUserActions([
        action('set_property', {'a': 1, 'b': 1}),
        action('set_property', {'b': 2}),
        action('set_property_once', {'c': 1}),
        action('set_property_once', {'c': 2, 'd': 2}),
        action('increment_property', {'n': 1}),
        action('increment_property', {'n': 2, 'm': 1}),
      ]);
      expect(out.map((a) => a['payload']), [
        {'a': 1, 'b': 2},
        {'c': 1, 'd': 2},
        {'n': 3, 'm': 1},
      ]);
    });

    test('keeps order when something in between touches the same key', () {
      final out = squashUserActions([
        action('set_property', {'a': 1}),
        action('increment_property', {'a': 1}),
        action('set_property', {'a': 5}),
      ]);
      expect(out.map((a) => a['payload']), [
        {'a': 1},
        {'a': 1},
        {'a': 5},
      ]);
    });

    test('does not merge across users or identity actions', () {
      final out = squashUserActions([
        action('set_property', {'a': 1}, 'u1'),
        action('set_property', {'a': 2}, 'u2'),
        {'type': 'identity', 'user_id': 'u1'},
        action('set_property', {'a': 3}, 'u1'),
      ]);
      expect(out.map((a) => [a['type'], a['user_id']]), [
        ['set_property', 'u1'],
        ['set_property', 'u2'],
        ['identity', 'u1'],
        ['set_property', 'u1'],
      ]);
    });
  });

  group('ORAnalyticsBatcher', () {
    late List<Map<String, Object?>> sent;
    late List<int?> statuses;

    ORAnalyticsBatcher batcher() => ORAnalyticsBatcher(send: (body) async {
          sent.add((jsonDecode(utf8.decode(body)) as Map)['data']
              as Map<String, Object?>);
          return statuses.isEmpty ? 200 : statuses.removeAt(0);
        });

    List<Object?> names(Map<String, Object?> data) =>
        (data['events']! as List).map((e) => (e as Map)['name']).toList();

    setUp(() {
      sent = [];
      statuses = [];
    });

    test('a failed send goes back ahead of what was queued since', () async {
      final b = batcher()..addEvent({'name': 'a'});
      statuses.add(null);
      await b.flush();
      b.addEvent({'name': 'b'});
      await b.flush();
      expect(sent.map(names), [
        ['a'],
        ['a', 'b'],
      ]);
    });

    test('a 401 is kept for the next session, a 400 is dropped', () async {
      final b = batcher()..addEvent({'name': 'a'});
      statuses.addAll([401, 400]);
      await b.flush();
      await b.flush();
      await b.flush();
      expect(sent.map(names), [
        ['a'],
        ['a'],
      ]);
    });

    test('a logout cut sends what was queued before it and holds the rest',
        () async {
      final b = batcher()
        ..addEvent({'name': 'a'})
        ..addEvent({'name': 'b'});
      final cut = b.sendQueuedAndHold();
      b.addEvent({'name': 'c'});
      await cut;
      await b.flush();
      expect(sent.map(names), [
        ['a', 'b'],
      ]);
      b.holding = false;
      await b.flush();
      expect(sent.map(names), [
        ['a', 'b'],
        ['c'],
      ]);
    });

    test('holds everything during a cold start', () async {
      final b = batcher()
        ..holding = true
        ..addEvent({'name': 'a'});
      await b.flush();
      expect(sent, isEmpty);
      b.holding = false;
      await b.flush();
      expect(sent, hasLength(1));
    });

    test('splits the queue by body size, keeping order', () async {
      final bodies = <int>[];
      final b = ORAnalyticsBatcher(
        maxBodyBytes: 200,
        send: (body) async {
          bodies.add(body.length);
          sent.add((jsonDecode(utf8.decode(body)) as Map)['data']
              as Map<String, Object?>);
          return 200;
        },
      );
      for (var i = 0; i < 60; i++) {
        b.addEvent({'name': 'e$i'});
      }
      await b.flush();
      expect(sent.length, greaterThan(1));
      expect(bodies.every((n) => n <= 200 + 40), isTrue, reason: '$bodies');
      expect(sent.expand(names), [for (var i = 0; i < 60; i++) 'e$i']);
    });

    test('a 413 halves the request size instead of dropping', () async {
      final b = ORAnalyticsBatcher(send: (body) async {
        if (body.length > 2000) return 413;
        sent.add((jsonDecode(utf8.decode(body)) as Map)['data']
            as Map<String, Object?>);
        return 200;
      });
      for (var i = 0; i < 300; i++) {
        b.addEvent({'name': 'e$i'});
      }
      await b.flush();
      expect(sent.length, greaterThan(1));
      expect(sent.expand(names), [for (var i = 0; i < 300; i++) 'e$i']);
    });
  });

  group('ORAnalytics', () {
    late List<Map<String, Object?>> sent;
    late ORAnalytics analytics;

    setUp(() {
      sent = [];
      analytics = createAnalytics(ORAnalyticsBatcher(send: (body) async {
        sent.add((jsonDecode(utf8.decode(body)) as Map)['data']
            as Map<String, Object?>);
        return 200;
      }));
    });

    Future<Map<String, Object?>> flushed() async {
      await analytics.flush();
      return sent.last;
    }

    test('events carry super properties under their own', () async {
      await analytics.start(holding: false);
      analytics.events.register({'plan': 'pro', 'os': 'spoofed'});
      analytics.track('purchase', properties: {
        'plan': 'team',
        'amount': 10,
        'at': DateTime.utc(2026),
      });
      final event = ((await flushed())['events']! as List).single as Map;
      expect(event['name'], 'purchase');
      expect(event['payload'], {
        'plan': 'team',
        'amount': 10,
        'at': '2026-01-01 00:00:00.000Z',
      });
      expect(analytics.events.superProperties, {'plan': 'pro'});
      await analytics.stop();
    });

    test('changes made before the stored properties load are kept', () async {
      prefs['analyticsSuperProperties'] = jsonEncode({'a': 1, 'b': 2});
      analytics.events
        ..register({'c': 3})
        ..registerOnce({'b': 9, 'd': 4})
        ..unregister(['a']);
      await analytics.start(holding: false);
      expect(analytics.events.superProperties, {'b': 2, 'c': 3, 'd': 4});
      expect(jsonDecode(prefs['analyticsSuperProperties']!),
          {'b': 2, 'c': 3, 'd': 4});
      await analytics.stop();
    });

    test('events tracked before the load get the saved properties', () async {
      prefs['analyticsSuperProperties'] = jsonEncode({'app': 'demo'});
      analytics
        ..track('early')
        ..events.register({'x': 1})
        ..track('early2', properties: {'app': 'own'});
      await analytics.start(holding: false);
      final events = (await flushed())['events']! as List;
      expect(events.map((e) => [(e as Map)['name'], e['payload']]), [
        [
          'early',
          {'app': 'demo'}
        ],
        [
          'early2',
          {'app': 'own', 'x': 1}
        ],
      ]);
      await analytics.stop();
    });

    test('profile changes need an identified user', () async {
      await analytics.start(holding: false);
      analytics.people.set({'name': 'nobody'});
      analytics.identify('team/alice');
      analytics.people
        ..set({'email': 'a@example.com', 'name': 'Alice'})
        ..setOnce({'first_seen': 'today'})
        ..increment('logins')
        ..increment('logins', 2);
      final actions = (await flushed())['user_actions']! as List;
      expect(actions.map((a) => [(a as Map)['type'], a['payload']]), [
        ['identity', null],
        [
          'set_property',
          {'email': 'a@example.com', 'name': 'Alice'}
        ],
        [
          'set_property_once',
          {'first_seen': 'today'}
        ],
        [
          'increment_property',
          {'logins': 3}
        ],
      ]);
      expect(
          actions.every((a) => (a as Map)['user_id'] == 'team_alice'), isTrue);
      await analytics.stop();
    });

    test('profile keys go out as given; event keys follow the web filters',
        () async {
      await analytics.start(holding: false);
      analytics
        ..identify('alice')
        ..track('e', properties: {'platform': 'x', 'timestamp': 1, 'a': 1});
      analytics.people.set({'platform': 'partner', 'timestamp': 1});
      analytics.events
        ..registerOnce({'timestamp': 1, 'b': 2})
        ..unregister(['timestamp']);
      final data = await flushed();
      final set = (data['user_actions']! as List)
          .cast<Map<Object?, Object?>>()
          .firstWhere((a) => a['type'] == 'set_property');
      expect(set['payload'], {'platform': 'partner', 'timestamp': 1});
      expect(((data['events']! as List).single as Map)['payload'],
          {'timestamp': 1, 'a': 1});
      expect(analytics.events.superProperties, {'b': 2});
      await analytics.stop();
    });

    test('reset forgets the user and the super properties', () async {
      await analytics.start(holding: false);
      analytics
        ..identify('alice')
        ..events.register({'plan': 'pro'})
        ..reset();
      expect(analytics.people.userId, isNull);
      expect(analytics.events.superProperties, isEmpty);
      await analytics.stop();
    });
  });

  group('with a running tracker', () {
    late HttpServer server;
    final batches = <(String?, Map<String, Object?>)>[];
    // Replay message batches as text, by token.
    final ingest = <(String?, String)>[];
    var starts = 0;
    // Tokens whose analytics batches are answered with 401.
    final expired = <String>{};

    setUp(() async {
      batches.clear();
      ingest.clear();
      expired.clear();
      starts = 0;
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        final body = await request.fold<List<int>>([], (a, b) => a..addAll(b));
        if (request.uri.path.endsWith(startUrl)) {
          starts++;
          request.response.write(jsonEncode({
            'token': 'token-$starts',
            'sessionID': 'session-$starts',
            'fps': 1,
            'quality': 'low',
            'framesSupport': true,
          }));
        } else if (request.uri.path.endsWith(analyticsUrl)) {
          expect(request.headers.value('content-encoding'), 'gzip');
          final auth = request.headers.value('authorization') ?? '';
          if (expired.any((t) => auth == 'Bearer $t')) {
            request.response.statusCode = 401;
            await request.response.close();
            return;
          }
          batches.add((
            request.headers.value('authorization'),
            jsonDecode(utf8.decode(gzip.decode(body))) as Map<String, Object?>,
          ));
        } else if (request.uri.path.endsWith(ingestUrl)) {
          ingest.add((
            request.headers.value('authorization'),
            utf8.decode(gzip.decode(body), allowMalformed: true),
          ));
        }
        await request.response.close();
      });
    });

    tearDown(() async {
      await OpenReplay.instance.stop();
      await server.close(force: true);
    });

    test('sends to /v1/sdk/i under the session token', () async {
      // Queued before the session exists.
      OpenReplay.instance.analytics.track('app_open');
      await OpenReplay.instance.start(
        projectKey: 'key',
        serverUrl: 'http://127.0.0.1:${server.port}',
        options: const OROptions(
          logs: false,
          crashes: false,
          performances: false,
          analytics: false,
          screen: false,
        ),
      );
      OpenReplay.instance.setUserID('bob');
      OpenReplay.instance.analytics
          .track('purchase', properties: {'sku': 'x1'}, sendImmediately: true);
      await Future<void>.delayed(const Duration(milliseconds: 300));

      final all = batches.expand((b) {
        final data = b.$2['data']! as Map;
        return [
          ...(data['user_actions']! as List),
          ...(data['events']! as List)
        ];
      }).cast<Map<Object?, Object?>>();
      expect(batches.map((b) => b.$1).toSet(), {'Bearer token-1'});
      expect(all.map((e) => e['name'] ?? e['type']),
          containsAll(['app_open', 'identity', 'purchase']));
      expect(OpenReplay.instance.analytics.people.userId, 'bob');
    });

    test('a cold start sends nothing until recording is triggered', () async {
      final options = const OROptions(
        logs: false,
        crashes: false,
        performances: false,
        analytics: false,
        screen: false,
      );
      // As after an earlier session: loaded and not holding.
      await orAnalytics.start(holding: false);
      await orAnalytics.stop();

      // The cold session's token is installed before its secure-storage
      // write; an event sent right then would go out under it.
      secureGate = Completer<void>();
      final cold = OpenReplay.instance.coldStart(
        projectKey: 'key',
        serverUrl: 'http://127.0.0.1:${server.port}',
        options: options,
      );
      while (!ORNetworkManager.shared.hasToken) {
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      OpenReplay.instance.analytics.track('during', sendImmediately: true);
      await Future<void>.delayed(const Duration(milliseconds: 100));
      secureGate!.complete();
      await cold;
      OpenReplay.instance.analytics.track('after', sendImmediately: true);
      await Future<void>.delayed(const Duration(milliseconds: 300));
      expect(batches, isEmpty);

      await OpenReplay.instance.triggerRecording();
      await Future<void>.delayed(const Duration(milliseconds: 300));
      final names = batches
          .expand((b) => ((b.$2['data']! as Map)['events']! as List))
          .map((e) => (e as Map)['name']);
      expect(names, ['during', 'after']);
    });

    test('reset() ends the session: later events go to a new, anonymous one',
        () async {
      await OpenReplay.instance.start(
        projectKey: 'key',
        serverUrl: 'http://127.0.0.1:${server.port}',
        options: const OROptions(
          logs: false,
          crashes: false,
          performances: false,
          analytics: false,
          screen: false,
        ),
      );
      final analytics = OpenReplay.instance.analytics;
      OpenReplay.instance.setUserID('alice');
      analytics
        ..track('before')
        ..reset()
        ..identify('bob')
        ..track('after');
      await Future<void>.delayed(const Duration(milliseconds: 500));

      expect(OpenReplay.instance.sessionId, 'session-2');
      List<Object?> sentWith(String token) => batches
          .where((b) => b.$1 == 'Bearer $token')
          .expand((b) {
            final data = b.$2['data']! as Map;
            return [
              ...(data['user_actions']! as List),
              ...(data['events']! as List),
            ];
          })
          .map((e) => (e as Map)['name'] ?? '${e['type']}:${e['user_id']}')
          .toList();
      expect(sentWith('token-1'), ['identity:alice', 'before']);
      expect(sentWith('token-2'), ['identity:bob', 'after']);

      // bob's user ID message reaches the new session, not the old one.
      await MessageCollector.shared.flush();
      bool hasBob(String token) => ingest
          .where((i) => i.$1 == 'Bearer $token')
          .any((i) => i.$2.contains('bob'));
      expect(hasBob('token-1'), isFalse);
      expect(hasBob('token-2'), isTrue);
    });

    Future<void> startTracker() => OpenReplay.instance.start(
          projectKey: 'key',
          serverUrl: 'http://127.0.0.1:${server.port}',
          options: const OROptions(
            logs: false,
            crashes: false,
            performances: false,
            analytics: false,
            screen: false,
          ),
        );

    test('a 401 during the logout switch does not leave analytics held',
        () async {
      await startTracker();
      expired.add('token-1');
      OpenReplay.instance.analytics
        ..track('before')
        ..reset()
        ..track('after');
      await Future<void>.delayed(const Duration(milliseconds: 500));

      expect(starts, 2, reason: 'one new session, not a second restart');
      expect(OpenReplay.instance.sessionId, 'session-2');
      final delivered = batches
          .where((b) => b.$1 == 'Bearer token-2')
          .expand((b) => ((b.$2['data']! as Map)['events']! as List))
          .map((e) => (e as Map)['name']);
      expect(delivered, containsAll(['before', 'after']));
    });

    test('setUserID sends one id to the session and to analytics', () async {
      await startTracker();
      OpenReplay.instance.setUserID('team/alice');
      await MessageCollector.shared.flush();
      await orAnalytics.flush();

      expect(ingest.any((i) => i.$2.contains('team_alice')), isTrue);
      expect(ingest.any((i) => i.$2.contains('team/alice')), isFalse);
      final ids = batches
          .expand((b) => ((b.$2['data']! as Map)['user_actions']! as List))
          .map((a) => (a as Map)['user_id']);
      expect(ids, ['team_alice']);
    });

    testWidgets('maskAllText keeps screen text out of clicks and inputs',
        (tester) async {
      await tester.pumpWidget(const Directionality(
        textDirection: TextDirection.ltr,
        child: Center(child: Text('Balance 1,234,567')),
      ));
      await tester.runAsync(() => OpenReplay.instance.start(
            projectKey: 'key',
            serverUrl: 'http://127.0.0.1:${server.port}',
            options: const OROptions(
              logs: false,
              crashes: false,
              performances: false,
              screen: false,
              maskAllText: true,
            ),
          ));
      final controller = TextEditingController();
      final unobserve =
          OpenReplay.instance.observeInput(controller, label: 'Card');
      addTearDown(controller.dispose);
      addTearDown(unobserve);

      await tester.tap(find.text('Balance 1,234,567'));
      controller.text = '4242 4242 4242 4242';
      // Past the input debounce.
      await tester.pump(const Duration(seconds: 3));
      await tester.runAsync(MessageCollector.shared.flush);

      final sent = ingest.map((i) => i.$2).join();
      expect(sent, contains('View'));
      expect(sent, contains('****'));
      expect(sent, isNot(contains('Balance')));
      expect(sent, isNot(contains('4242')));
    });
  });
}
