# OpenReplay for Flutter

Session replay for Flutter apps on iOS and Android: screen recording, touches,
navigation, logs, crashes, performance and network calls.

## Install

```yaml
dependencies:
  openreplay: ^1.2.0
```

Requires Flutter 3.41 or newer, and an OpenReplay backend of v1.26.0 or newer.

## Usage

Wrap the app, then start the tracker. The wrapper provides the repaint boundary
frames are captured from, so it is required.

```dart
import 'package:openreplay/openreplay.dart';

void main() {
  runApp(const OpenReplayWidget(child: MyApp()));
}

// once the first frame is up
await OpenReplay.instance.start(
  projectKey: 'your-project-key',
  serverUrl: 'https://your-instance/ingest', // omit for OpenReplay cloud
);
```

Add the navigator observer to record screen transitions:

```dart
MaterialApp(navigatorObservers: [ORNavigatorObserver()], ...)
```

## Running the example

```sh
cd example
cp .env.example .env      # fill in OR_PROJECT_KEY
flutter run --dart-define-from-file=.env
```

Keys are compile-time constants, so changing `.env` needs a full restart rather
than a hot reload. Screen recording needs a backend of v1.26.0 or newer; older
ones report no frames support and only events are recorded.

## Masking

Wrap anything that must not appear in the replay. The region is blurred and
hatched, matching the iOS SDK. Set `isBlur: false` to cover it with an opaque
box instead.

```dart
ORSanitizedView(child: TextField(decoration: ...))
```

Text inside a sanitized region is also kept out of touch labels: a tap there is
labelled `View`, or with the `viewName` of an `ORTrackedView` around it.

To hide all text without wrapping each widget, set `maskAllText: true`. Every
`Text`, `RichText` and text field is covered with an opaque grey box, and touch
labels no longer read text from the screen; `observeInput` values are sent
masked. Icons drawn from an icon font are text too, so they are covered as
well. Text painted straight onto a canvas (a `CustomPainter` using
`TextPainter`, as most chart packages do for axis and value labels) is not
detected, and text that overflows its box (`overflow: TextOverflow.visible`)
shows past the edge: wrap those widgets in `ORSanitizedView`.

```dart
await OpenReplay.instance.start(
  projectKey: 'your-project-key',
  options: const OROptions(maskAllText: true),
);
```

Platform views (WebView, maps, camera preview) are covered with a placeholder
by default: they render in native layers that Flutter cannot read back, so they
would otherwise appear blank. Set `maskPlatformViews: false` to opt out.

## Network

```dart
OpenReplay.instance.patchNetwork(ORNetworkOptions(
  capturePayload: true,                 // bodies are dropped by default
  ignoreHeaders: ['cookie', 'set-cookie', 'authorization'],  // the defaults
  sanitizer: (record) {
    record.url = record.url.replaceAll(RegExp(r'token=[^&]+'), 'token=***');
    return record;                      // return null to drop the call
  },
));
```

This installs an `HttpOverrides`, chaining to any already present, and covers
`dart:io` `HttpClient` — so `package:http`'s `IOClient` and Dio's default
adapter. A custom Dio adapter needs its own interceptor calling
`OpenReplay.instance.networkRequest(...)`.

## Product analytics

`OpenReplay.instance.analytics` has the same API as the web tracker's
`tracker.analytics`: custom events with super properties, and user profiles.
They are sent to `/v1/sdk/i` under the current session's token. Calls made
before `start()` are queued until the session is running.

```dart
final analytics = OpenReplay.instance.analytics;

analytics.identify('user-42'); // also sets the session's user ID
analytics.people.set({'email': 'ada@example.com', 'plan': 'pro'});
analytics.people.setOnce({'signup_source': 'ad'});
analytics.people.increment('logins');

// Added to every event and kept across app launches.
analytics.events.register({'app_flavor': 'beta'});
analytics.track('purchase', properties: {'sku': 'x1', 'price': 9.5});

analytics.reset(); // on logout
```

`reset()` ends the running session, because the backend attributes events to
the session's user: what was recorded until then goes out with it, and the
rest of the run is recorded as a new, anonymous session with a new device id.
Profiles are deleted from the dashboard; the SDK cannot delete them.

`email`, `name`, `first_name`, `last_name`, `phone` and `avatar` fill the
profile's fields; other keys become custom properties. Profile changes need an
identified user, so call `identify()` or `setUserID()` first.
`OpenReplay.instance.event()` stays a replay event; use `track()` for product
analytics.

## Other API

```dart
OpenReplay.instance.setUserID('user-42');
OpenReplay.instance.setMetadata('plan', 'pro');
OpenReplay.instance.event('checkout_started', {'cart': 3});
OpenReplay.instance.observeInput(controller, label: 'Email', masked: false);
await OpenReplay.instance.stop();
```

## Options

| Option | Default | Notes |
|---|---|---|
| `screen` | `true` | Frame capture |
| `analytics` | `true` | Touches, screens, inputs |
| `logs` | `true` | Captures `debugPrint` |
| `crashes` | `true` | Dart errors; native crashes need a native reporter |
| `performances` | `true` | CPU, memory, battery, thermal |
| `targetLongEdge` | `720` | Longest edge of a captured frame, in pixels |
| `dedupeFrames` | `true` | Skips frames identical to the previous one |
| `maskPlatformViews` | `true` | Placeholder over platform views |
| `isBlur` | `true` | Blur masked regions; `false` covers them with a solid box |
| `maskAllText` | `false` | Covers all text with a box and keeps it out of touch labels |
| `captureWhileScrolling` | `true` | `false` skips capture while scrolling (at most 3 s at a time) and records where the scroll stops |
| `screenshotBatchSize` | `normal` | Frames per upload (10/20/30) |
| `wifiOnly` | `true` | Reserved; not yet enforced |
| `debugLogs` | `false` | SDK's own logging |

Frame rate and image quality come from the project settings in the
`/start` response, not from these options.

## Dependencies

None. Everything beyond one platform channel — the wire protocol, batching,
gzip, multipart, UUIDs — is implemented in Dart.
