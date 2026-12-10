type Properties = Record<string, unknown>;

/** The native methods behind {@link Analytics}; properties travel as JSON strings. */
export interface AnalyticsBridge {
  analyticsTrack: (
    name: string,
    propertiesJSON: string,
    sendImmediately: boolean
  ) => void;
  analyticsIdentify: (userID: string) => void;
  analyticsReset: () => void;
  analyticsRegister: (propertiesJSON: string) => void;
  analyticsRegisterOnce: (propertiesJSON: string) => void;
  analyticsUnregister: (keysJSON: string) => void;
  analyticsResetSuperProperties: () => void;
  analyticsPeopleSet: (propertiesJSON: string) => void;
  analyticsPeopleSetOnce: (propertiesJSON: string) => void;
  analyticsPeopleIncrement: (key: string, by: number) => void;
}

export interface AnalyticsEvents {
  /**
   * Queues an event; `properties` are merged over the super properties.
   * `send_immediately` sends the queue now instead of on the next 5 s tick.
   */
  track(
    name: string,
    properties?: Properties,
    options?: { send_immediately?: boolean }
  ): void;
  /** Adds super properties, sent with every event and kept across app launches. */
  register(propertiesOrName: Properties | string, value?: unknown): void;
  /** Adds the super properties that are not set yet. */
  registerOnce(propertiesOrName: Properties | string, value?: unknown): void;
  /** Removes super properties. */
  unregister(names: string | string[]): void;
  /** Removes all super properties. */
  reset(): void;
  /** Web tracker name of {@link AnalyticsEvents.register}. */
  setProperty(propertiesOrName: Properties | string, value?: unknown): void;
  /** Web tracker name of {@link AnalyticsEvents.registerOnce}. */
  setPropertiesOnce(propertiesOrName: Properties | string, value?: unknown): void;
  /** Web tracker name of {@link AnalyticsEvents.unregister}. */
  unsetProperties(names: string | string[]): void;
}

export interface AnalyticsPeople {
  /** Binds this device and its events to `userId`, and sets it as the session's user ID. */
  identify(userId: string): void;
  /**
   * Sets profile properties, overwriting existing ones. `email`, `name`,
   * `first_name`, `last_name`, `phone` and `avatar` fill the profile's fields;
   * other keys become custom properties. Needs an identified user.
   */
  set(propertiesOrName: Properties | string, value?: unknown): void;
  /** Sets profile properties that are not set yet. */
  setOnce(propertiesOrName: Properties | string, value?: unknown): void;
  /** Adds `by` (default 1, negative to subtract) to a numeric profile property. */
  increment(key: string, by?: number): void;
  /** Web tracker name of {@link AnalyticsPeople.set}. */
  setProperties(propertiesOrName: Properties | string, value?: unknown): void;
  /** Web tracker name of {@link AnalyticsPeople.setOnce}. */
  setPropertiesOnce(propertiesOrName: Properties | string, value?: unknown): void;
}

/**
 * Product analytics: custom events with super properties, and user profiles,
 * recorded by the native SDKs. Same API as the web tracker's `tracker.analytics`.
 */
export interface Analytics {
  readonly events: AnalyticsEvents;
  readonly people: AnalyticsPeople;
  /** Shortcut for `events.track`. */
  track: AnalyticsEvents['track'];
  /** Shortcut for `people.identify`. */
  identify: AnalyticsPeople['identify'];
  /**
   * Logout: forgets the user and the super properties, and starts a new device
   * id. A running session is ended; the rest of the run is recorded as a new,
   * anonymous session.
   */
  reset(): void;
}

function warn(message: string) {
  console.warn(`OpenReplay analytics: ${message}`);
}

function isObject(value: unknown): value is Properties {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A surrogate pair, or a lone surrogate (iOS JSONSerialization rejects the whole JSON for one).
const SURROGATES = /[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g;

function replacer(_: string, v: unknown) {
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'string') {
    return v.replace(SURROGATES, (m) => (m.length === 2 ? m : '\ufffd'));
  }
  return v;
}

/**
 * The properties object as JSON: dates become ISO strings, bigints strings,
 * lone surrogates U+FFFD. Null when it can't be encoded as an object.
 */
function toJSON(value: unknown): string | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(value, replacer);
  } catch (e) {
    warn(`properties are not serializable (${String(e)}), call dropped`);
    return null;
  }
  // A toJSON() method can turn the object into anything, undefined included.
  if (typeof json !== 'string' || !json.startsWith('{')) {
    warn('properties must serialize to an object, call dropped');
    return null;
  }
  return json;
}

function properties(
  method: string,
  propertiesOrName: Properties | string,
  value?: unknown
): string | null {
  if (typeof propertiesOrName === 'string') {
    if (value === undefined) {
      warn(`${method}(name, value) needs a value`);
      return null;
    }
    return toJSON({ [propertiesOrName]: value });
  }
  if (!isObject(propertiesOrName)) {
    warn(`${method}() takes an object of properties`);
    return null;
  }
  return toJSON(propertiesOrName);
}

/**
 * `bridge` is read on every call: it is undefined when the package is not
 * linked, and a native build older than this JS lacks the methods.
 */
export function createAnalytics(bridge: AnalyticsBridge | undefined): Analytics {
  let warnedMissing = false;
  const call = <K extends keyof AnalyticsBridge>(
    method: K,
    ...args: Parameters<AnalyticsBridge[K]>
  ) => {
    const fn = bridge?.[method] as ((...a: unknown[]) => void) | undefined;
    if (typeof fn !== 'function') {
      if (!warnedMissing) {
        warnedMissing = true;
        warn(
          `native ${method}() is missing; rebuild the app after updating @openreplay/react-native`
        );
      }
      return;
    }
    fn.apply(bridge, args);
  };
  const withProperties =
    (
      method: string,
      native: 'analyticsRegister' | 'analyticsRegisterOnce' | 'analyticsPeopleSet' | 'analyticsPeopleSetOnce'
    ) =>
    (propertiesOrName: Properties | string, value?: unknown) => {
      const json = properties(method, propertiesOrName, value);
      if (json !== null) call(native, json);
    };
  const unregister = (names: string | string[]) => {
    const list = (Array.isArray(names) ? names : [names]).filter(
      (name) => typeof name === 'string'
    );
    if (list.length > 0) call('analyticsUnregister', JSON.stringify(list));
  };

  const register = withProperties('register', 'analyticsRegister');
  const registerOnce = withProperties('registerOnce', 'analyticsRegisterOnce');
  const events: AnalyticsEvents = {
    track(name, props, options) {
      if (typeof name !== 'string' || name.trim() === '') {
        warn('track() needs an event name');
        return;
      }
      if (props !== undefined && !isObject(props)) {
        warn('track() properties must be an object');
        return;
      }
      const json = toJSON(props ?? {});
      if (json === null) return;
      call('analyticsTrack', name, json, options?.send_immediately === true);
    },
    register,
    registerOnce,
    unregister,
    reset: () => call('analyticsResetSuperProperties'),
    setProperty: register,
    setPropertiesOnce: registerOnce,
    unsetProperties: unregister,
  };

  const set = withProperties('people.set', 'analyticsPeopleSet');
  const setOnce = withProperties('people.setOnce', 'analyticsPeopleSetOnce');
  const people: AnalyticsPeople = {
    identify(userId) {
      if (typeof userId !== 'string' || userId.trim() === '') {
        warn('identify() needs a user id');
        return;
      }
      call('analyticsIdentify', userId);
    },
    set,
    setOnce,
    increment(key, by = 1) {
      if (typeof key !== 'string' || !Number.isFinite(by)) {
        warn('people.increment() takes a key and a finite number');
        return;
      }
      call('analyticsPeopleIncrement', key, by);
    },
    setProperties: set,
    setPropertiesOnce: setOnce,
  };

  return {
    events,
    people,
    track: events.track,
    identify: people.identify,
    reset: () => call('analyticsReset'),
  };
}
