import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:openreplay/openreplay.dart';
import 'package:openreplay/src/listeners/labels.dart';

/// The label the tracker would attach to a touch at [position].
String labelAt(WidgetTester tester, Offset position, {bool readText = true}) {
  final result = HitTestResult();
  tester.binding.hitTestInView(result, position, tester.view.viewId);
  return labelForHitTest(result.path, readText: readText);
}

void main() {
  testWidgets('visible text labels a touch', (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(body: Center(child: Text('Pay'))),
    ));
    expect(labelAt(tester, tester.getCenter(find.text('Pay'))), 'Pay');
  });

  testWidgets('text inside ORSanitizedView is not used as a label',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(
        body: Center(
          child: ORSanitizedView(child: Text('4242 4242 4242 4242')),
        ),
      ),
    ));
    final label =
        labelAt(tester, tester.getCenter(find.text('4242 4242 4242 4242')));
    expect(label, 'View');
  });

  testWidgets('a touch next to an ORSanitizedView does not pick up its text',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(
        body: Column(
          children: [
            ORSanitizedView(child: Text('Balance 1,234,567')),
            SizedBox(
              key: Key('target'),
              width: 80,
              height: 80,
              child: ColoredBox(color: Colors.red),
            ),
            Text('Details'),
          ],
        ),
      ),
    ));
    final label =
        labelAt(tester, tester.getCenter(find.byKey(const Key('target'))));
    // The search over the shared ancestor skips the sanitized subtree and
    // carries on to the next text.
    expect(label, 'Details');
  });

  testWidgets('an explicit ORTrackedView name still labels a sanitized region',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(
        body: Center(
          child: ORTrackedView(
            screenName: 'checkout',
            viewName: 'card-number',
            child: ORSanitizedView(child: Text('4242 4242 4242 4242')),
          ),
        ),
      ),
    ));
    await tester.pump();
    final label =
        labelAt(tester, tester.getCenter(find.text('4242 4242 4242 4242')));
    expect(label, 'card-number');
  });

  testWidgets('with maskAllText, visible text is not used as a label',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(body: Center(child: Text('Balance 1,234,567'))),
    ));
    final label = labelAt(
        tester, tester.getCenter(find.text('Balance 1,234,567')),
        readText: false);
    expect(label, 'View');
  });

  testWidgets('with maskAllText, an ORTrackedView name still labels a touch',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(
        body: Center(
          child: ORTrackedView(
            screenName: 'home',
            viewName: 'balance',
            child: Text('Balance 1,234,567'),
          ),
        ),
      ),
    ));
    await tester.pump();
    final label = labelAt(
        tester, tester.getCenter(find.text('Balance 1,234,567')),
        readText: false);
    expect(label, 'balance');
  });
}
