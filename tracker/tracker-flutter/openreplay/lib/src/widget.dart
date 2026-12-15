import 'package:flutter/widgets.dart';

import 'capture/screenshot_manager.dart';
import 'options.dart';

/// Wraps the app in the repaint boundary the recorder captures from, and
/// tells it when the app scrolls (see [OROptions.captureWhileScrolling]).
///
/// A boundary is required: `toImage` reads a layer, and only a
/// [RepaintBoundary] gives the app's own subtree one. Sentry and PostHog's
/// Flutter SDKs take the same approach.
///
/// ```dart
/// void main() => runApp(OpenReplayWidget(child: MyApp()));
/// ```
class OpenReplayWidget extends StatefulWidget {
  const OpenReplayWidget({required this.child, super.key});

  final Widget child;

  @override
  State<OpenReplayWidget> createState() => _OpenReplayWidgetState();
}

class _OpenReplayWidgetState extends State<OpenReplayWidget> {
  final GlobalKey _boundaryKey = GlobalKey();

  @override
  void initState() {
    super.initState();
    ScreenshotManager.shared.boundaryKey = _boundaryKey;
  }

  @override
  void dispose() {
    if (ScreenshotManager.shared.boundaryKey == _boundaryKey) {
      ScreenshotManager.shared.boundaryKey = null;
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => RepaintBoundary(
        key: _boundaryKey,
        child: NotificationListener<ScrollNotification>(
          onNotification: (_) {
            ScreenshotManager.shared.noteScroll();
            return false;
          },
          child: widget.child,
        ),
      );
}
