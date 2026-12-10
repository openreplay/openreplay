# @openreplay/react-native

Openreplay React-native connector for mobile applications.

## Installation

```sh
npm install @openreplay/react-native
cd ios && pod install
```

Needs React Native 0.75+: on iOS, `pod install` adds the OpenReplay iOS SDK as a Swift package.

Please see [the documentation](https://docs.openreplay.com/en/rn-sdk/) for more information about usage.

Setting it up with an AI coding agent? Point it at [docs/usage.md](./docs/usage.md) (step-by-step setup) and [docs/api.md](./docs/api.md) (methods and options). Both are written for agents and ship with the package in `node_modules/@openreplay/react-native/docs/`.

### Product analytics

`Openreplay.analytics` sends custom events and user profiles with the same API as the web tracker's `tracker.analytics`:

```js
import Openreplay from '@openreplay/react-native';

Openreplay.analytics.identify('user-42');
Openreplay.analytics.people.set({ plan: 'pro' });
Openreplay.analytics.track('purchase', { sku: 'x1', price: 9.5 });
Openreplay.analytics.reset(); // on logout
```

See [docs/usage.md](./docs/usage.md#7-product-analytics) for the full API.

### React Native and GraphQL

You can use [@openreplay/tracker-graphql](https://www.npmjs.com/package/@openreplay/tracker-graphql) to handle graphql events in react-native applications as well, via

```js
import { createRelayMiddleware } from '@openreplay/tracker-graphql';

const appWrapper = {
  active: () => true,
  timestamp: () => Date.now(),
  send: (gqlMsg) => {
    const type = 'gql';
    const msg = JSON.stringify({
      operationKind: gqlMsg[1],
      operationName: gqlMsg[2],
      variables: gqlMsg[3],
      response: gqlMsg[4],
      duration: gqlMsg[5],
    });
    Openreplay.sendCustomMessage(type, msg);
  },
};

// @ts-ignore - emulating web tracker here for middleware
// createRelayMiddleware(sanitizer?) returns (app) => middleware
const middleware = createRelayMiddleware()(appWrapper);

// .. connect to relay network layer
```
