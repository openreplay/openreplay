# @openreplay/react-native — setup and usage

Records sessions of a React Native app on iOS and Android (screen, taps and swipes, inputs, network, crashes, logs, performance) and product analytics events and user profiles through the native OpenReplay iOS and Android SDKs, and sends them to OpenReplay (cloud or self-hosted).
Method and option reference: [api.md](./api.md). Full docs: https://docs.openreplay.com/en/rn-sdk

## 1. Install

```bash
npm i @openreplay/react-native
```

The package ships native code (an iOS pod and an Android library), so it is autolinked and the app must be rebuilt:

- **iOS**: `cd ios && pod install`, then rebuild. The pod needs iOS 16.0+ (`platform :ios, '16.0'` or higher in the Podfile). It adds the OpenReplay iOS SDK (`github.com/openreplay/ios-tracker`) to the Pods project as a Swift package, so the Podfile's `post_install` must call `react_native_post_install` (the React Native and Expo templates do). If Xcode is open, reopen the workspace after `pod install`.
- **Android**: rebuild. The library pulls `com.github.openreplay:android-tracker` from JitPack.
- **Expo**: Expo Go cannot load it. Use a development build: `npx expo prebuild`, or `npx expo run:ios` / `npx expo run:android`. Autolinking registers the package. The bundled config plugin (`app.plugin.js`) only edits a Java `MainApplication` that contains `return packages;`; current Expo templates are Kotlin, where it changes nothing, so don't add it to `app.json` unless the package is not linked.

Peer dependencies are `react` and `react-native` 0.75+ (the version that can add Swift packages to the Pods project). Both architectures work: the module is loaded through `TurboModuleRegistry` with a `NativeModules` fallback, and the views are legacy view managers that the new architecture mounts through its interop layer.

## 2. Start

Start once, from the root component, and wrap the app in `ORTouchTrackingView`:

```tsx
// App.tsx
import * as React from 'react';
import Openreplay from '@openreplay/react-native';

let started = false;

export default function App() {
  React.useEffect(() => {
    if (started) return; // StrictMode runs effects twice in development
    started = true;
    Openreplay.tracker.startSession(
      'YOUR_PROJECT_KEY', // dashboard: Preferences → Projects
      {},                 // options, see below
      // 'https://openreplay.example.com/ingest', // self-hosted only; defaults to https://api.openreplay.com/ingest
    );
    Openreplay.patchNetwork(global, () => false, {});
  }, []);

  return (
    <Openreplay.ORTouchTrackingView style={{ flex: 1 }}>
      {/* the rest of the app: navigation container, providers, screens */}
    </Openreplay.ORTouchTrackingView>
  );
}
```

Rules:

- Call `startSession` from a component (for example in `useEffect`), not at module load. On Android it needs the current Activity: it returns a Promise that rejects with `NO_ACTIVITY` when there is none, and resolves once the tracker has started. On iOS it returns nothing, so `await` it only if you handle both cases.
- Taps and swipes are recorded only inside `ORTouchTrackingView`. Put it at the root, around navigation, and give it `flex: 1`.
- On iOS a tap is recorded with the label `"React-Native View"`; on Android the label comes from the tapped view's accessibility label or text. Set `accessibilityLabel` on important buttons.
- Keep the project key in the app's existing config mechanism (env file, `app.config.js` extra). It identifies the project; it is not a secret.

### Options

All options are optional; pass `{}` for the defaults. Several are read only by the Android SDK, and two defaults differ by platform:

| Option | Type | Android | iOS | |
|---|---|---|---|---|
| `crashes` | boolean | `true` | `true` | Crash reporting |
| `analytics` | boolean | `true` | `true` | `ORTrackedView` events (product analytics is always on, see section 7) |
| `performances` | boolean | `true` | `true` | Performance listener |
| `logs` | boolean | **`false`** | **`true`** | Logs listener |
| `screen` | boolean | `true` | `true` | Screen recording |
| `debugLogs` | boolean | `false` | `false` | SDK logs in Xcode console / logcat |
| `wifiOnly` | boolean | **`true`** | ignored (always `false`) | Upload only over Wi-Fi |
| `debugImages` | boolean | `false` | ignored | |
| `fps` | number | `1` | ignored | Screen capture rate |
| `screenshotFrequency` | `'low' \| 'standard' \| 'high'` | `'low'` | ignored | |
| `screenshotQuality` | `'low' \| 'standard' \| 'high'` | `'low'` | ignored | |

Decision point: on Android, `wifiOnly` defaults to `true`, so a device on mobile data uploads nothing. Pass `wifiOnly: false` if sessions from mobile data matter (and while testing). Pass `logs: true` to get logs on Android too.

## 3. Identify users

```ts
Openreplay.tracker.setUserID(user.id);
Openreplay.tracker.userAnonymousID(anonymousId);
Openreplay.tracker.setMetadata('plan', 'pro'); // add the key in project metadata settings first
```

`setUserID` and `setMetadata` are also named exports: `import { setUserID, setMetadata } from '@openreplay/react-native'`. Call them after `startSession`.

`setUserID` also identifies the product analytics user, and replaces `/` with `_` (as the web tracker does) so the session and the profile share one id.

On logout, call `Openreplay.analytics.reset()`: it ends the session and records the rest of the run as a new, anonymous one (see section 7).

## 4. Privacy

Mask sensitive UI with `ORSanitizedView`. It renders a `View` (accepts `style` and other `View` props) and masks its region in the recording:

```tsx
<Openreplay.ORSanitizedView style={styles.card}>
  <CardDetails />
</Openreplay.ORSanitizedView>
```

Record input values with `ORTrackedInput`:

```tsx
<Openreplay.ORTrackedInput
  style={styles.input}
  placeholder="Search"
  trackingLabel="Search field" // Android only; iOS uses placeholder as the label
/>
```

- `ORTrackedInput` is a bare native text field (`EditText` / `UITextField`), not a `TextInput`. Only `placeholder`, `trackingLabel` and `View` props reach it; `value`, `onChangeText`, `secureTextEntry` and other `TextInput` props do nothing. Don't swap it in for a controlled `TextInput` in an existing form; use it only where an uncontrolled field is acceptable.
- The value is sent when editing ends (focus lost on Android, `editingDidEnd` on iOS). Android skips empty and unchanged values.
- Regular `TextInput`s are not reported as input events, but they are part of the screen recording like any other view. Wrap the ones that show sensitive data in `ORSanitizedView`.
- Never use `ORTrackedInput` for passwords or card numbers: the value is sent as typed. Wrap those fields in `ORSanitizedView` instead.

Network defaults: bodies are not recorded, and `cookie`, `set-cookie` and `authorization` headers are dropped (see below).

## 5. Network capture

`patchNetwork(context, isServiceUrl, options)` wraps `fetch` and `XMLHttpRequest` (axios uses XHR) and records URL, method, status, duration and headers. Only the first call has an effect.

```ts
Openreplay.patchNetwork(
  global,
  (url) => url.startsWith('https://openreplay.example.com'), // true = skip this request
  {
    capturePayload: true, // record bodies (default false)
    ignoreHeaders: ['cookie', 'set-cookie', 'authorization', 'x-api-key'], // or true to drop all headers
    sanitizer: (data) => {
      if (data.url.includes('/auth')) data.request.body = null;
      if (data.response.body && typeof data.response.body === 'object') delete data.response.body.token;
      return data; // must return the data; there is no drop option
    },
  }
);
```

- `mode`: `'fetch' | 'xhr' | 'all'`, default `'all'` through `patchNetwork`. React Native's `fetch` is built on `XMLHttpRequest`, so `'all'` can record a fetch request twice. If replays show duplicates, pass `mode: 'xhr'` (records both fetch and XHR traffic through the XHR layer) or `mode: 'fetch'` (misses direct XHR/axios calls).
- `sanitizer` receives `{ url, method, status, request: { headers, body }, response: { headers, body } }`; a JSON response body arrives parsed. Bodies are already removed when `capturePayload` is `false`.
- Requests that bypass JS (native SDKs, custom clients) can be recorded manually; nothing is sanitized here:

```ts
Openreplay.tracker.networkRequest(
  url,
  'POST', // 'GET' | 'POST' | 'PUT' | 'DELETE'
  JSON.stringify({ headers: {}, body: requestBody }),
  JSON.stringify({ headers: {}, body: responseBody }),
  status,
  durationMs
);
```

## 6. Events, views and links

```ts
Openreplay.tracker.event('order_placed', JSON.stringify({ orderId, total })); // payload is an optional string

// link replays from other tools (Sentry, support widget, logs)
const sessionId = await Openreplay.tracker.getSessionID();
```

Mark important views; an event is sent when the view appears on screen and when it leaves (needs `analytics: true`, the default):

```tsx
<Openreplay.ORTrackedView screenName="Checkout" viewName="Pay button">
  <PayButton />
</Openreplay.ORTrackedView>
```

Both `screenName` and `viewName` are required.

GraphQL (Relay) operations go through `sendCustomMessage('gql', json)` (also `tracker.sendMessage`, and the named export `sendMessage`). With `@openreplay/tracker-graphql` (peer dependency `@openreplay/tracker`):

```ts
import { createRelayMiddleware } from '@openreplay/tracker-graphql';

const appWrapper = {
  active: () => true,
  timestamp: () => Date.now(),
  send: (gqlMsg: any[]) => {
    Openreplay.sendCustomMessage('gql', JSON.stringify({
      operationKind: gqlMsg[1],
      operationName: gqlMsg[2],
      variables: gqlMsg[3],
      response: gqlMsg[4],
      duration: gqlMsg[5],
    }));
  },
};

// createRelayMiddleware(sanitizer?) returns (app) => middleware
// @ts-ignore - emulating the web tracker App
const openReplayRelayMiddleware = createRelayMiddleware()(appWrapper);
// add it to the Relay network layer's middleware list
```

## 7. Product analytics

`Openreplay.analytics` (also the named export `analytics`) records custom events with super properties, and user profiles, with the same API as the web tracker's `tracker.analytics`. The native SDKs send them to `/v1/sdk/i` under the session's token, so they show up in Product Analytics and on the session. Calls made before `startSession` are queued until the session runs.

```ts
import Openreplay from '@openreplay/react-native';
const { analytics } = Openreplay;

analytics.identify(user.id); // also sets the session's user ID
analytics.people.set({ email: user.email, plan: 'pro' }); // or set('plan', 'pro')
analytics.people.setOnce({ signup_source: 'ad' });
analytics.people.increment('logins'); // increment(key, by = 1)

// Added to every event and kept across app launches.
analytics.events.register({ app_flavor: 'beta' });
analytics.events.registerOnce({ first_open: new Date() });
analytics.events.unregister('app_flavor');

analytics.track('purchase', { sku: 'x1', price: 9.5 });
analytics.track('checkout_failed', { reason }, { send_immediately: true }); // skips the 5 s batch

analytics.reset(); // on logout
```

- `email`, `name`, `first_name`, `last_name`, `phone` and `avatar` fill the profile's fields; other keys become custom properties. Profile changes need an identified user: call `identify()` or `setUserID()` first, or they are dropped.
- `reset()` forgets the user and the super properties, starts a new device id, and ends the running session, because the backend attributes events to the session's user. What was recorded before goes out with that session; the rest of the run is a new, anonymous session. Profiles are deleted from the dashboard; the SDK cannot delete them.
- Properties are sent as JSON: dates become ISO strings, `undefined` and functions are left out. Keys the web SDK fills itself (`os`, `platform`, `user_id`, `timezone`, ...) are dropped from event and super properties.
- The web tracker's method names work too: `events.setProperty`, `events.setPropertiesOnce`, `events.unsetProperties`, `people.setProperties`, `people.setPropertiesOnce`.
- `tracker.event()` stays a replay event (shown in the session); use `analytics.track()` for product analytics.
- Needs iOS SDK 1.0.28+ and Android SDK v1.1.18+ (pulled in by this package). After updating the package, rebuild the app: with an older native build the calls only log a warning.

## 8. Verify

1. Rebuild the native app (`npx react-native run-ios` / `run-android`, or `npx expo run:*`). A Metro reload is not enough after installing.
2. Temporarily pass `debugLogs: true` (and `wifiOnly: false` on Android) and watch the Xcode console or `adb logcat` for OpenReplay output after start.
3. Log `await Openreplay.tracker.getSessionID()` a few seconds after start; it should be a non-empty id.
4. Tap around, then open the project in the OpenReplay dashboard: the session appears under Sessions.
5. Remove `debugLogs: true` before shipping.

## 9. Troubleshooting

- `The package '@openreplay/react-native' doesn't seem to be linked` (thrown when rendering `ORTouchTrackingView` / `ORTrackedInput` / `ORSanitizedView` / `ORTrackedView`): run `pod install`, rebuild the app, and don't use Expo Go.
- Gradle can't resolve `com.github.openreplay:android-tracker`: add `maven { url "https://jitpack.io" }` to the app's repositories (`settings.gradle` `dependencyResolutionManagement`, or `allprojects` in the root `build.gradle`).
- iOS `pod install` fails on the deployment target: raise `platform :ios` to `'16.0'` or higher.
- iOS `pod install` fails with `needs React Native 0.75 or newer`: the iOS SDK is a Swift package, and only React Native 0.75+ can add one to the Pods project.
- iOS build fails with `No such module 'OpenReplay'`: run `pod install` again and reopen the workspace; check that the Podfile's `post_install` calls `react_native_post_install`.
- `startSession` rejects with `NO_ACTIVITY` (Android): it ran before an Activity existed; move it into the root component's `useEffect`.
- No sessions from Android devices: `wifiOnly` defaults to `true`.
- No Android logs in replays: `logs` defaults to `false` on Android.
- Inputs not recorded, or a form broke after switching to `ORTrackedInput`: it is uncontrolled; see section 4.
- Duplicated network requests: set `mode` explicitly, see section 5.
