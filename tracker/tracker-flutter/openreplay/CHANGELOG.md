## Unreleased

- Frame batches are now gzipped on a background isolate. On the UI isolate
  this took several milliseconds every few seconds while the screen was
  changing, enough to drop a frame.
- New `OROptions.captureWhileScrolling` (default `true`). Set it to `false`
  to skip frame capture while a scroll view is scrolling. The frame is
  captured once the scroll has been still for 250 ms, so the replay jumps to
  where it stopped, or every 3 s while a scroll keeps going. Measured on an
  iPhone Air at 120 Hz, a 24 s list scroll uploaded 0.19 MB of frames instead
  of 1.80 MB, with the same frame times either way: on recent phones this
  saves data, not jank. Low-end devices were not measured.

## 1.2.0

- New `OROptions.maskAllText` (default `false`). Covers all text on screen
  (`Text`, `RichText`, `TextField`) with an opaque box and keeps it out of
  touch labels and `observeInput` values, without wrapping each widget in
  `ORSanitizedView`.
- Fixed: masks no longer land on the visible screen for content that is laid
  out but not shown: a route under the current one, the hidden children of an
  `IndexedStack`, `Offstage`, list items scrolled out of view.

## 1.1.0

- New `OpenReplay.instance.analytics`, with the same API as the web tracker's
  `tracker.analytics`. `track()` sends custom events with super properties
  (`events.register()`, `registerOnce()`, `unregister()`); `identify()` and
  `people.set()`, `setOnce()`, `increment()` manage the user's profile;
  `reset()` is for logout: it ends the running session and records the rest
  of the run as a new, anonymous one. Profiles are deleted from the dashboard.
- `setUserID()` also identifies the analytics user, and replaces `/` with `_`
  as the web tracker does, so the session and the profile share one id.

## 1.0.10

- New `OROptions.isBlur` (default `true`). Set it to `false` to cover
  `ORSanitizedView` regions with a solid box instead of a blur, as in the iOS
  SDK.
- Fixed: release and profile builds on Flutter below 3.47 recorded no screen
  and reported a crash every 10 seconds.
- Fixed: when the UI went idle right after a change, the replay could keep
  showing the previous screen for up to 10 seconds.
- Fixed: text inside `ORSanitizedView` no longer appears as a tap or swipe
  label.
- Fixed: an upload that never gets a response now times out after 60 seconds
  instead of holding back everything sent after it.
- Fixed: if the session cannot be renewed after its token expires, the tracker
  stops instead of recording data it cannot send. `sessionId` is then empty,
  so the app can call `start()` again.
- Fixed: an expired token is now renewed when only screen uploads are being
  sent.
- Fixed: a late 401 for a token that a new session has already replaced no
  longer starts yet another session.
- Fixed: a failed screen capture is no longer reported as an app crash.
- The example app now resolves on every Flutter version the package supports
  (3.41 and newer).

## 1.0.9

Initial release.

- Screen recording with change-driven capture, resolution capping and
  frame dedupe
- Touch, swipe, screen and input events
- `debugPrint` capture, Dart crash reporting, performance metrics
- Network capture with header and body sanitization
- Masking for sensitive widgets and platform views

The version starts at 1.0.9 because OpenReplay ingest rejects mobile trackers
below that.
