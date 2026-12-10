import 'package:flutter/rendering.dart';

import '../capture/sanitized.dart';

/// Longest label we send; matches nothing in the iOS SDK, which uses whole
/// strings, but keeps message sizes sane for long paragraphs.
const int _maxLabelLength = 80;

/// Best-effort human label for whatever sits under a touch.
///
/// The iOS SDK reads UIKit class names and their text
/// (`getViewDescription`). Flutter has no equivalent that survives release
/// builds: `--obfuscate` renames symbols, so `runtimeType.toString()` returns
/// noise in exactly the builds that ship. Text content, found by walking the
/// hit-tested subtree, is stable instead.
///
/// With [readText] off (`OROptions.maskAllText`), only explicit labels are
/// used.
String labelForHitTest(Iterable<HitTestEntry> path, {bool readText = true}) {
  final targets = [
    for (final entry in path)
      if (entry.target case final RenderObject target) target,
  ];
  // The path runs innermost-first, so an ORTrackedView wrapping a Text would
  // lose to the text unless explicit labels are checked over the whole path.
  for (final target in targets) {
    final explicit = _explicitLabel(target);
    if (explicit != null) return explicit;
  }
  if (!readText) return 'View';
  // Text under an ORSanitizedView is hidden from the recording, so it must not
  // leave the device as a touch label either.
  if (targets.any((target) => target is RenderORSanitized)) return 'View';
  for (final target in targets) {
    final text = _findText(target, 0);
    if (text != null) return text;
  }
  return 'View';
}

/// Set by [ORTrackedView] so authors can name a region explicitly.
final Map<RenderObject, String> annotatedLabels = {};

String? _explicitLabel(RenderObject node) => annotatedLabels[node];

/// Depth-limited search for a paragraph under [node]. Depth is bounded because
/// this runs on every touch, and a deep hit on a large list should not walk the
/// whole subtree.
String? _findText(RenderObject node, int depth) {
  if (depth > 6) return null;
  // An ancestor's search must not descend into a sanitized sibling.
  if (node is RenderORSanitized) return null;
  if (node is RenderParagraph) {
    final plain = node.text.toPlainText().trim();
    if (plain.isNotEmpty) return _truncate(plain);
  }
  String? found;
  node.visitChildren((child) {
    found ??= _findText(child, depth + 1);
  });
  return found;
}

String _truncate(String value) => value.length <= _maxLabelLength
    ? value
    : '${value.substring(0, _maxLabelLength)}...';
