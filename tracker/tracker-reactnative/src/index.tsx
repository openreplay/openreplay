import * as React from 'react';
import {
  NativeModules,
  Platform,
  requireNativeComponent,
  StyleSheet,
  TurboModuleRegistry,
  type TextInputProps,
  UIManager,
  View,
  type ViewProps,
} from 'react-native';
import type { TurboModule } from 'react-native';
import network from './network';
import type { Options as NetworkOptions } from './network';
import { createAnalytics } from './analytics';
import type { AnalyticsBridge } from './analytics';

export type {
  Analytics,
  AnalyticsEvents,
  AnalyticsPeople,
} from './analytics';

const LINKING_ERROR =
  `The package '@openreplay/react-native' doesn't seem to be linked. Make sure: \n\n` +
  Platform.select({ ios: "- You have run 'pod install'\n", default: '' }) +
  '- You rebuilt the app after installing the package\n' +
  '- You are not using Expo Go\n';

interface Options {
  crashes?: boolean;
  analytics?: boolean;
  performances?: boolean;
  logs?: boolean;
  screen?: boolean;
  debugLogs?: boolean;
  debugImages?: boolean;
  wifiOnly?: boolean;
  fps?: number;
  screenshotFrequency?: 'low' | 'standard' | 'high';
  screenshotQuality?: 'low' | 'standard' | 'high';
}

interface IORTrackerConnector extends TurboModule, AnalyticsBridge {
  startSession: (
    projectKey: string,
    optionsDict: Options,
    projectUrl?: string
  ) => void;
  /**
   * @param type - type of message (only gql at the moment)
   * @param msg - JSON string containing message to be sent
   * */
  sendMessage: (type: string, msg: string) => void;
  stop: () => void;
  getSessionID: () => Promise<string>;
  setMetadata: (key: string, value: string) => void;
  event: (name: string, payload?: string) => void;
  setUserID: (userID: string) => void;
  userAnonymousID: (userID: string) => void;
  networkRequest: (
    url: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    requestJSON: string,
    responseJSON: string,
    status: number,
    duration: number
  ) => void;
}

// Use TurboModules when available (new architecture), fall back to NativeModules (old architecture)
const ORTrackerConnector: IORTrackerConnector =
  TurboModuleRegistry.get<IORTrackerConnector>('ORTrackerConnector') ??
  NativeModules.ORTrackerConnector;

/**
 * Whether a native view manager is registered.
 *
 * `getViewManagerConfig` is the only probe that works on the old architecture,
 * but on bridgeless it needs the native ViewConfig interop layer
 * (`useNativeViewConfigsInBridgelessMode`, off by default) and otherwise logs a
 * soft error and returns `null`. `hasViewManagerConfig` is the bridgeless
 * answer, but it throws when the component registry global is missing. Try the
 * bridgeless probe first, fall back to the paper one, and treat a throw from
 * both as "not registered" rather than letting it escape at import time.
 */
function hasNativeComponent(name: string): boolean {
  try {
    if (typeof UIManager.hasViewManagerConfig === 'function') {
      return UIManager.hasViewManagerConfig(name);
    }
  } catch {
    // registry global not installed - fall through to the paper probe
  }
  try {
    return UIManager.getViewManagerConfig(name) != null;
  } catch {
    return false;
  }
}

const RnTrackerTouchTrackingView = hasNativeComponent('RnTrackerTouchView')
  ? requireNativeComponent<ViewProps>('RnTrackerTouchView')
  : () => {
      throw new Error('RnTrackerTouchView; ' + LINKING_ERROR);
    };

/**
 * Only `trackingLabel` and `placeholder` reach the native input - it is a plain
 * `EditText`/`UITextField`, not a `TextInput`, so no other `TextInputProps`
 * (`value`, `onChangeText`, `secureTextEntry`, ...) are wired up.
 */
interface ORTrackedInputProps extends ViewProps {
  /**
   * Label reported with the input event.
   *
   * Android only - the iOS SDK derives the label from `placeholder`. Set
   * `placeholder` for a label on both platforms.
   */
  trackingLabel?: string;
  placeholder?: TextInputProps['placeholder'];
}

const ORTrackedInput = hasNativeComponent('RnTrackedInput')
  ? requireNativeComponent<ORTrackedInputProps>('RnTrackedInput')
  : () => {
      throw new Error('RnTrackedInput; ' + LINKING_ERROR);
    };

const RnSanitizedMarker = hasNativeComponent('RnSanitizedView')
  ? requireNativeComponent<ViewProps>('RnSanitizedView')
  : null;

/**
 * Marks its subtree as sensitive so it gets masked in the replay.
 *
 * The native view is rendered as an invisible, absolutely positioned sibling
 * *behind* the children instead of as their parent, and the wrapper is marked
 * `collapsable={false}`.
 *
 * `RnSanitizedView` is a legacy (paper) ViewManager, so on the new architecture
 * RN mounts it through the Fabric interop layer. When one interop view ends up
 * as the direct view-child of another interop view,
 * `RCTLegacyViewManagerInteropComponentView` re-parents the inner paper view
 * into the outer paper view, while the inner view's frame keeps being driven by
 * `layoutMetrics.getContentFrame()` - origin (0, 0) of the outer region, size
 * shrunk by the inner content insets. Everything inside the inner region is
 * then drawn at the wrong offset and with the wrong width. Fabric flattens
 * layout-only `View`s, so an intermediate plain `View` is not enough to keep the
 * two native views apart - hence a childless native view (never an interop
 * parent) plus a non-collapsable wrapper (never flattened away).
 */
const ORSanitizedView = React.forwardRef<View, ViewProps>(
  ({ children, ...rest }, ref) => {
    if (RnSanitizedMarker == null) {
      throw new Error('RnSanitizedView; ' + LINKING_ERROR);
    }
    return (
      <View ref={ref} collapsable={false} {...rest}>
        <RnSanitizedMarker style={styles.marker} pointerEvents="none" />
        {children}
      </View>
    );
  }
);
ORSanitizedView.displayName = 'ORSanitizedView';

// Spelled out instead of `StyleSheet.absoluteFillObject`, which RN removed in
// 0.85 - it silently became `undefined` there, leaving the marker unpositioned.
const styles = StyleSheet.create({
  marker: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  },
});

interface ORTrackedViewProps extends ViewProps {
  screenName: string;
  viewName: string;
}

const RnTrackedViewMarker = hasNativeComponent('RnTrackerView')
  ? requireNativeComponent<Omit<ORTrackedViewProps, 'children'>>(
      'RnTrackerView'
    )
  : null;

/**
 * Reports its region to the tracker as a named, observable view.
 *
 * Rendered the same way as {@link ORSanitizedView} - a childless native marker
 * behind the children instead of around them - because it hits the same Fabric
 * interop layout bug. See the note on `ORSanitizedView`.
 */
const ORTrackedView = React.forwardRef<View, ORTrackedViewProps>(
  ({ children, screenName, viewName, ...rest }, ref) => {
    if (RnTrackedViewMarker == null) {
      throw new Error('RnTrackerView; ' + LINKING_ERROR);
    }
    return (
      <View ref={ref} collapsable={false} {...rest}>
        <RnTrackedViewMarker
          screenName={screenName}
          viewName={viewName}
          style={styles.marker}
          pointerEvents="none"
        />
        {children}
      </View>
    );
  }
);
ORTrackedView.displayName = 'ORTrackedView';

/**
 * Product analytics: custom events with super properties, and user profiles.
 * Same API as the web tracker's `tracker.analytics`. Not the `analytics`
 * start option, which turns on `ORTrackedView` events.
 *
 * Reference: `node_modules/@openreplay/react-native/docs/api.md` (section "analytics").
 */
export const analytics = createAnalytics(ORTrackerConnector);

export function setMetadata(key: string, value: string) {
  ORTrackerConnector.setMetadata(key, value);
}

export function setUserID(userID: string) {
  ORTrackerConnector.setUserID(userID);
}

/**
 * Can be used with OR gql (Relay/Apollo) plugin:
 * ```
 * const appWrapper = {
 *   active: () => true,
 *   send: (gqlMsg) => {
 *     const type = 'gql';
 *     const msg = JSON.stringify({
 *       operationKind: gqlMsg[1],
 *       operationName: gqlMsg[2],
 *       variables: gqlMsg[3],
 *       response: gqlMsg[4],
 *       duration: gqlMsg[5],
 *     })
 *     sendMessage(type, msg);
 *   }
 * }
 * ```
 * */
export function sendMessage(type: string, msg: string) {
  ORTrackerConnector.sendMessage(type, msg);
}

let patched = false;
const patchNetwork = (
  ctx = global,
  isServiceUrl = () => false,
  opts: Partial<NetworkOptions> = {}
) => {
  if (!patched) {
    const rnOpts: Partial<NetworkOptions> = { mode: 'all', ...opts };
    network(
      ctx,
      ORTrackerConnector.networkRequest as any,
      isServiceUrl,
      rnOpts
    );
    patched = true;
  }
};

/**
 * OpenReplay for React Native: `Openreplay.tracker.startSession(projectKey, options)`
 * from the root component, with the app wrapped in `Openreplay.ORTouchTrackingView`.
 *
 * Docs for AI agents and quick reference ship with the package:
 * `node_modules/@openreplay/react-native/docs/usage.md` (setup) and `docs/api.md` (methods, options).
 */
const Openreplay = {
  /**
   * The native module: `startSession`, `stop`, `getSessionID`, `setUserID`,
   * `setMetadata`, `event`, `networkRequest`. Reference:
   * `node_modules/@openreplay/react-native/docs/api.md` (section "tracker").
   */
  tracker: ORTrackerConnector as IORTrackerConnector,
  analytics,
  sendCustomMessage: sendMessage,
  patchNetwork: patchNetwork,
  ORTouchTrackingView: RnTrackerTouchTrackingView,
  ORTrackedInput: ORTrackedInput,
  ORSanitizedView: ORSanitizedView,
  ORTrackedView: ORTrackedView,
};

export default Openreplay;
