import { createAnalytics } from '../analytics';
import type { AnalyticsBridge } from '../analytics';

function recordingBridge() {
  const calls: unknown[][] = [];
  const bridge = new Proxy({} as AnalyticsBridge, {
    get:
      (_, method) =>
      (...args: unknown[]) =>
        calls.push([method, ...args]),
  });
  return { bridge, calls };
}

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

it('sends properties to the native SDK as JSON', () => {
  const { bridge, calls } = recordingBridge();
  const analytics = createAnalytics(bridge);
  analytics.track('purchase', {
    sku: 'x1',
    at: new Date(Date.UTC(2026, 0, 1)),
    big: BigInt(2),
  });
  analytics.events.track('ping', undefined, { send_immediately: true });
  expect(calls).toEqual([
    [
      'analyticsTrack',
      'purchase',
      '{"sku":"x1","at":"2026-01-01T00:00:00.000Z","big":"2"}',
      false,
    ],
    ['analyticsTrack', 'ping', '{}', true],
  ]);
});

it('takes the web tracker forms and names', () => {
  const { bridge, calls } = recordingBridge();
  const { events, people } = createAnalytics(bridge);
  events.register('plan', 'pro');
  events.setProperty({ a: 1 });
  events.setPropertiesOnce('b', 2);
  events.unregister('plan');
  events.unsetProperties(['a', 'b']);
  people.setProperties('email', 'a@example.com');
  people.setPropertiesOnce({ first_seen: 'today' });
  people.increment('logins');
  people.increment('credits', -2.5);
  expect(calls).toEqual([
    ['analyticsRegister', '{"plan":"pro"}'],
    ['analyticsRegister', '{"a":1}'],
    ['analyticsRegisterOnce', '{"b":2}'],
    ['analyticsUnregister', '["plan"]'],
    ['analyticsUnregister', '["a","b"]'],
    ['analyticsPeopleSet', '{"email":"a@example.com"}'],
    ['analyticsPeopleSetOnce', '{"first_seen":"today"}'],
    ['analyticsPeopleIncrement', 'logins', 1],
    ['analyticsPeopleIncrement', 'credits', -2.5],
  ]);
});

it('drops invalid calls with a warning instead of throwing', () => {
  const { bridge, calls } = recordingBridge();
  const analytics = createAnalytics(bridge);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  analytics.track('');
  analytics.track('e', cyclic);
  analytics.track('e', [] as unknown as Record<string, unknown>);
  analytics.identify('  ');
  analytics.people.set('name');
  analytics.people.increment('n', Number.NaN);
  analytics.track('e', { toJSON: () => undefined });
  analytics.people.set({ toJSON: () => 'text' });
  expect(calls).toEqual([]);
  expect(warn).toHaveBeenCalledTimes(8);
});

it('replaces lone surrogates, which iOS rejects, and keeps pairs', () => {
  const { bridge, calls } = recordingBridge();
  const analytics = createAnalytics(bridge);
  analytics.track('search', { q: '😀x😀'.slice(0, 4), nested: { r: '\udc00a' } });
  expect(calls).toEqual([
    ['analyticsTrack', 'search', '{"q":"😀x\ufffd","nested":{"r":"\ufffda"}}', false],
  ]);
});

it('warns once when the native module is missing or outdated', () => {
  const analytics = createAnalytics(undefined);
  expect(() => {
    analytics.track('e');
    analytics.identify('u');
    analytics.reset();
  }).not.toThrow();
  expect(warn).toHaveBeenCalledTimes(1);
});
