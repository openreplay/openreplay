# @openreplay/react-native — API reference

Public API of the OpenReplay React Native connector: session replay, network capture, custom events and product analytics, recorded by the native OpenReplay iOS and Android SDKs.
Setup guide: [usage.md](./usage.md). Full docs: https://docs.openreplay.com/en/rn-sdk

## Entry points

```ts
import Openreplay from '@openreplay/react-native';
import { analytics, setUserID, setMetadata, sendMessage } from '@openreplay/react-native';
import type { Analytics, AnalyticsEvents, AnalyticsPeople } from '@openreplay/react-native';
```

The default export:

| Member | What it is |
|---|---|
| `tracker` | The native module: session lifecycle, user, metadata, events, manual network requests. See [tracker](#tracker). |
| `analytics` | Product analytics. See [analytics](#analytics). |
| `patchNetwork` | Records `fetch` / `XMLHttpRequest` traffic. See [Network](#network). |
| `sendCustomMessage` | Same as `sendMessage`. See [Custom messages](#custom-messages). |
| `ORTouchTrackingView`, `ORSanitizedView`, `ORTrackedInput`, `ORTrackedView` | Components. See [Components](#components). |

Requirements: React Native 0.75+ and iOS 16.0+. The iOS SDK (`github.com/openreplay/ios-tracker` 1.0.28) is added as a Swift package by `pod install`. The Android SDK (`com.github.openreplay:android-tracker` v1.1.18) comes from JitPack. Both architectures work.

When the native code is not linked (no rebuild, or Expo Go):
- `Openreplay.tracker` is `undefined`, so its calls throw a `TypeError`.
- The components throw `The package '@openreplay/react-native' doesn't seem to be linked` when rendered.
- `analytics` calls log one warning and do nothing.

## tracker

### `startSession(projectKey: string, options: Options, projectUrl?: string)`
Starts recording a session. Call it once, from a component (for example in the root component's `useEffect`), not at module load.

- `projectKey`: from the dashboard (Preferences → Projects). It identifies the project and is not a secret.
- `projectUrl`: the ingest URL, default `https://api.openreplay.com/ingest`. Self-hosted: `https://<your domain>/ingest`.
- **Android:** it needs the current Activity. It returns a `Promise<string>` that resolves once the tracker has started, and rejects with `NO_ACTIVITY` when there is no Activity.
- **iOS:** it returns nothing and starts right away.

### `Options`
All optional; pass `{}` for the defaults.

| Option | Type | Android | iOS | |
|---|---|---|---|---|
| `crashes` | boolean | `true` | `true` | Crash reporting |
| `analytics` | boolean | `true` | `true` | `ORTrackedView` events. Product analytics is always on. |
| `performances` | boolean | `true` | `true` | CPU, memory, battery, orientation |
| `logs` | boolean | **`false`** | **`true`** | Logs listener |
| `screen` | boolean | `true` | `true` | Screen recording |
| `debugLogs` | boolean | `false` | `false` | SDK logs in Xcode console / logcat |
| `wifiOnly` | boolean | **`true`** | ignored (always `false`) | Upload only over Wi-Fi |
| `debugImages` | boolean | `false` | ignored | |
| `fps` | number | `1` | ignored | Screen capture rate |
| `screenshotFrequency` | `'low' \| 'standard' \| 'high'` | `'low'` | ignored | |
| `screenshotQuality` | `'low' \| 'standard' \| 'high'` | `'low'` | ignored | |

On iOS the capture rate and quality come from the project's settings on the server.

### `stop(): void`
Stops recording and sends what is queued.

### `getSessionID(): Promise<string>`
The current session's id, or `''` when no session is running. Use it to link replays from other tools.

### `setUserID(userID: string): void`
Sets the session's user ID and identifies the product analytics user (same as `analytics.identify`). `/` is replaced with `_`, as in the web tracker, so the session and the profile share one id. Also a named export.

### `userAnonymousID(id: string): void`
Sets an anonymous user ID on the session.

### `setMetadata(key: string, value: string): void`
Adds metadata to the session. Create the key in the project's metadata settings first. Also a named export.

### `event(name: string, payload?: string): void`
A custom replay event, shown in the session. `payload` is a string, usually `JSON.stringify(...)`. For product analytics use `analytics.track()`.

### `networkRequest(url, method, requestJSON, responseJSON, status, duration): void`
Records a request made outside JS (native SDKs, custom clients). Nothing is sanitized.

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

### `sendMessage(type: string, msg: string): void`
See [Custom messages](#custom-messages).

The module's `analytics*` methods are the bridge behind `analytics`; don't call them directly.

## analytics

`Openreplay.analytics` (also the named export `analytics`): custom events with super properties, and user profiles. It has the same API as the web tracker's `tracker.analytics`.

- The native SDKs send these to `/v1/sdk/i` under the session's token, in batches every 5 s.
- Calls made before `startSession` are queued until the session runs.
- Calls with invalid arguments log `OpenReplay analytics: ...` and are dropped.
- A native build older than the JS logs one warning; rebuild the app.

### `track(name: string, properties?: object, options?: { send_immediately?: boolean }): void`
Queues an event. `properties` are merged over the super properties. `send_immediately: true` sends the queue now. Same as `events.track`.

### `identify(userId: string): void`
Binds this device and its events to `userId`, and sets it as the session's user ID. Same as `people.identify`.

### `reset(): void`
For logout. It forgets the user and the super properties, and starts a new device id. It also ends the running session, because the backend attributes events to the session's user:
- what was recorded so far goes out with the old session;
- the rest of the run is recorded as a new, anonymous session;
- in the background, the new session starts when the app returns to the foreground.

### `events`

| Method | |
|---|---|
| `register(properties)` / `register(name, value)` | Adds super properties, sent with every event and kept across app launches. Alias `setProperty`. |
| `registerOnce(properties)` / `registerOnce(name, value)` | Adds only the super properties that are not set yet. Alias `setPropertiesOnce`. |
| `unregister(names: string \| string[])` | Removes super properties. Alias `unsetProperties`. |
| `reset()` | Removes all super properties. |
| `track(...)` | As above. |

### `people`
Profile changes need an identified user: call `identify()` or `setUserID()` first, or they are dropped.

| Method | |
|---|---|
| `identify(userId)` | As above. |
| `set(properties)` / `set(name, value)` | Sets profile properties, overwriting existing ones. Alias `setProperties`. |
| `setOnce(properties)` / `setOnce(name, value)` | Sets only properties that are not set yet. Alias `setPropertiesOnce`. |
| `increment(key: string, by = 1)` | Adds `by` (negative to subtract) to a numeric property. |

`email`, `name`, `first_name`, `last_name`, `phone` and `avatar` fill the profile's fields; other keys become custom properties. Profiles are deleted from the dashboard; the SDK cannot delete them.

### Properties
Properties are plain objects sent as JSON:
- dates become ISO strings and bigints become strings;
- `undefined` and functions are left out;
- broken UTF-16 (half an emoji) becomes `U+FFFD`.

An object that can't be serialized (a cycle, for example) drops the call. Keys the SDK fills itself (`os`, `platform`, `user_id`, `timezone`, ...) are dropped from event and super properties.

## Components

All four throw on render when the native code is not linked.

### `ORTouchTrackingView`
A `View` (takes `ViewProps`). Taps and swipes are recorded only inside it, so wrap the whole app (around navigation) and give it `flex: 1`.
- **iOS:** taps are labeled `"React-Native View"`.
- **Android:** the label is the tapped view's accessibility label or text.

### `ORSanitizedView`
A `View` (takes `ViewProps`, forwards `ref`). Its region is masked in the recording. Use it for passwords, card numbers and personal data.

### `ORTrackedInput`
A bare native text field (`EditText` / `UITextField`), not a `TextInput`. Only these props reach it:
- `placeholder`;
- `trackingLabel` (Android only; iOS uses `placeholder` as the label);
- `ViewProps`.

`value`, `onChangeText` and other `TextInput` props do nothing. The value is sent as typed when editing ends, so never use it for passwords.

### `ORTrackedView`
A `View` with required `screenName: string` and `viewName: string`. It sends an event when its region appears on screen and when it leaves. Needs the `analytics` start option (default `true`).

## Network

### `patchNetwork(context = global, isServiceUrl = (url) => false, options?: Partial<NetworkOptions>): void`
Wraps `fetch` and `XMLHttpRequest` (axios uses XHR). It records URL, method, status, duration and headers. Only the first call has an effect. `isServiceUrl(url)` returning `true` skips that request.

| Option | Default | |
|---|---|---|
| `capturePayload` | `false` | Record request and response bodies. |
| `ignoreHeaders` | `['cookie', 'set-cookie', 'authorization']` | Headers to drop, or `true` to drop all. |
| `sanitizer` | none | See below. Must return the data; there is no drop option. |
| `mode` | `'all'` | `'fetch' \| 'xhr' \| 'all'`. See below. |

The `sanitizer` function:
- receives `{ url, method, status, request: { headers, body }, response: { headers, body } }`;
- a JSON response body arrives parsed;
- bodies are already removed when `capturePayload` is `false`.

React Native's `fetch` is built on `XMLHttpRequest`, so `'all'` can record a fetch request twice. If replays show duplicates:
- `'xhr'` records everything through the XHR layer;
- `'fetch'` misses direct XHR and axios calls.

`captureInIframes` and `tokenUrlMatcher` are accepted for web tracker compatibility and have no effect.

## Custom messages

### `sendMessage(type: string, msg: string): void`
Sends a message of a type the replay understands. Also available as `sendCustomMessage` and `tracker.sendMessage`.

The only type is `'gql'`, a GraphQL operation:

```ts
sendMessage('gql', JSON.stringify({ operationKind, operationName, variables, response, duration }));
```

For Relay through `@openreplay/tracker-graphql`, see [usage.md](./usage.md#6-events-views-and-links).
