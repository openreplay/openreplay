// @ts-nocheck
import ConditionsManager from '../main/modules/conditionsManager'
import App from '../main/app/index.js'
import { describe, expect, jest, afterEach, beforeEach, test } from '@jest/globals'

const Type = {
  JSException: 78,
  CustomEvent: 27,
  MouseClick: 68,
  SetPageLocation: 122,
  NetworkRequest: 83,
}

const netMsg = (method: string, url: string, status: number, duration = 100) => [
  Type.NetworkRequest,
  'xhr',
  method,
  url,
  'Request',
  'Response',
  status,
  Date.now(),
  duration,
  1024,
]

const respond = (conditions: any[]) =>
  jest.fn(() => Promise.resolve({ json: () => Promise.resolve({ conditions }) }))

describe('ConditionsManager', () => {
  let appMock
  let startOptionsMock
  let stopCallbacks
  const realFetch = globalThis.fetch

  beforeEach(() => {
    stopCallbacks = []
    appMock = {
      start: jest.fn(),
      debug: { error: jest.fn(), warn: jest.fn() },
      options: { ingestPoint: 'https://example.com' },
      attachStopCallback: jest.fn((cb) => stopCallbacks.push(cb)),
      session: {
        // what the doNotRecord start answered
        userInfo: { userCountry: 'US', userOS: 'Mac OS X', userBrowser: 'Chrome' },
        userID: undefined,
        getInfo() {
          return { userID: this.userID }
        },
      },
    }
    startOptionsMock = { forceNew: false }
    globalThis.fetch = respond([
      {
        name: 'Condition Set',
        filters: [
          {
            filters: [],
            is_event: true,
            operator: 'is',
            source: null,
            sourceOperator: null,
            type: 'custom',
            value: ['event'],
          },
          {
            filters: [],
            is_event: true,
            operator: 'is',
            source: ['js_exception'],
            sourceOperator: null,
            type: 'error',
            value: ['err msg'],
          },
        ],
        capture_rate: 100,
      },
    ])
  })

  afterEach(() => {
    jest.restoreAllMocks()
    jest.useRealTimers()
    globalThis.fetch = realFetch
  })

  const make = (conditions?: any[]) => {
    const manager = new ConditionsManager(appMock, startOptionsMock)
    if (conditions) manager.setConditions(conditions)
    return manager
  }

  test('fetchConditions requests the project conditions with the token', async () => {
    const manager = make()
    await manager.fetchConditions('42', 'token')
    expect(globalThis.fetch).toHaveBeenCalledWith('https://example.com/v1/web/conditions/42', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    })
    expect(manager.conditions).toEqual([
      {
        type: 'custom_event',
        operator: 'is',
        value: ['event'],
        key: '',
        name: 'Condition Set',
      },
      { type: 'exception', operator: 'is', value: ['err msg'], key: '', name: 'Condition Set' },
    ])
  })

  test('fetchConditions logs instead of throwing on a failed request', async () => {
    globalThis.fetch = jest.fn(() => Promise.reject(new Error('offline')))
    const manager = make()
    await expect(manager.fetchConditions('42', 'token')).resolves.toBeUndefined()
    expect(appMock.debug.error).toHaveBeenCalled()
    expect(manager.conditions).toEqual([])
  })

  test('trigger starts the app once with the condition name', () => {
    const manager = make()
    manager.trigger('test')
    manager.trigger('other')
    expect(manager.hasStarted).toBeTruthy()
    expect(appMock.start).toHaveBeenCalledTimes(1)
    expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'test')
  })

  describe('exception', () => {
    const msg = [Type.JSException, 'TypeError', 'An Error occurred', 'Payload', 'Metadata']

    // each needle is in one field only
    test.each(['TypeError', 'occurred', 'Payload'])('matches %s in name, message or payload', (needle) => {
      make([
        { type: 'exception', operator: 'contains', value: [needle], name: 'exc' },
      ]).processMessage(msg)
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'exc')
    })

    test('does not match unrelated exceptions', () => {
      make([
        { type: 'exception', operator: 'contains', value: ['Network'], name: 'exc' },
      ]).processMessage(msg)
      make([
        { type: 'exception', operator: 'contains', value: ['Metadata'], name: 'exc' },
      ]).processMessage(msg)
      make([{ type: 'exception', operator: 'is', value: ['Error'], name: 'exc' }]).processMessage(
        msg,
      )
      expect(appMock.start).not.toHaveBeenCalled()
    })
  })

  describe('custom event', () => {
    test('matches by event name', () => {
      make([
        { type: 'custom_event', operator: 'is', value: ['eventName'], name: 'ev' },
      ]).processMessage([Type.CustomEvent, 'eventName', 'Payload'])
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'ev')
    })

    test('is means equality, not substring', () => {
      make([{ type: 'custom_event', operator: 'is', value: ['event'], name: 'ev' }]).processMessage(
        [Type.CustomEvent, 'eventName', 'Payload'],
      )
      expect(appMock.start).not.toHaveBeenCalled()
    })
  })

  describe('click', () => {
    const click = [Type.MouseClick, 123, 200, 'clickLabel', '#selector']

    test('matches by label or selector', () => {
      make([{ type: 'click', operator: 'is', value: ['#selector'], name: 'cl' }]).processMessage(
        click,
      )
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'cl')
    })

    test('does not match other clicks', () => {
      make([{ type: 'click', operator: 'is', value: ['otherLabel'], name: 'cl' }]).processMessage(
        click,
      )
      make([
        { type: 'click', operator: 'isNot', value: ['clickLabel', '#selector'], name: 'cl' },
      ]).processMessage(click)
      expect(appMock.start).not.toHaveBeenCalled()
    })

    test('a negated operator needs every field to pass', () => {
      make([{ type: 'click', operator: 'isNot', value: ['clickLabel'], name: 'cl' }]).processMessage(
        click,
      )
      make([
        { type: 'click', operator: 'notContains', value: ['selector'], name: 'cl' },
      ]).processMessage(click)
      expect(appMock.start).not.toHaveBeenCalled()
    })
  })

  describe('visited url', () => {
    const loc = (url: string) => [Type.SetPageLocation, url, 'referrer', Date.now(), 'title']

    test('is matches the pathname, ignoring query and hash', () => {
      make([
        { type: 'visited_url', operator: 'is', value: ['/checkout'], name: 'url' },
      ]).processMessage(loc('https://example.com/checkout?step=2#pay'))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'url')
    })

    test('host and query are not part of the match', () => {
      const m = make([
        { type: 'visited_url', operator: 'contains', value: ['example.com'], name: 'host' },
        { type: 'visited_url', operator: 'contains', value: ['step=2'], name: 'query' },
        { type: 'visited_url', operator: 'is', value: ['https://example.com/checkout'], name: 'full' },
      ])
      m.processMessage(loc('https://example.com/checkout?step=2'))
      expect(appMock.start).not.toHaveBeenCalled()
    })

    test('startsWith matches a path prefix', () => {
      make([
        { type: 'visited_url', operator: 'startsWith', value: ['/docs/'], name: 'docs' },
      ]).processMessage(loc('https://example.com/docs/intro'))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'docs')
    })

    test('does not match other pages', () => {
      const m = make([
        { type: 'visited_url', operator: 'is', value: ['/checkout'], name: 'a' },
        { type: 'visited_url', operator: 'isNot', value: ['/cart'], name: 'b' },
        { type: 'visited_url', operator: 'contains', value: ['pay'], name: 'c' },
      ])
      m.processMessage(loc('https://example.com/cart'))
      expect(appMock.start).not.toHaveBeenCalled()
    })

    test('isNot triggers on a different page', () => {
      make([
        { type: 'visited_url', operator: 'isNot', value: ['/cart'], name: 'b' },
      ]).processMessage(loc('https://example.com/home'))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'b')
    })
  })

  describe('network request', () => {
    test('all sub conditions must pass', () => {
      const m = make([
        {
          type: 'network_request',
          name: 'net',
          subConditions: [
            { type: 'network_request', key: 'status', operator: 'greaterThan', value: ['200'] },
            {
              type: 'network_request',
              key: 'url',
              operator: 'contains',
              value: ['api.example.com'],
            },
          ],
        },
      ])
      m.processMessage(netMsg('GET', 'https://api.example.com/x', 200))
      m.processMessage(netMsg('GET', 'https://other.com/x', 500))
      expect(appMock.start).not.toHaveBeenCalled()
      m.processMessage(netMsg('GET', 'https://api.example.com/x', 201))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'net')
    })

    test('server "fetch" filter with "=" status code does not throw and matches exactly', async () => {
      globalThis.fetch = respond([
        {
          name: 'Errors',
          capture_rate: 100,
          filters: [
            {
              type: 'fetch',
              operator: 'is',
              value: [],
              filters: [
                { type: 'fetchStatusCode', operator: '=', value: ['404'] },
                { type: 'fetchMethod', operator: 'on', value: ['POST'] },
                { type: 'fetchUrl', operator: 'contains', value: ['/api/'] },
                { type: 'fetchDuration', operator: '>=', value: ['50'] },
              ],
            },
          ],
        },
      ])
      const m = make()
      await m.fetchConditions('1', 't')
      expect(m.conditions[0].subConditions).toHaveLength(4)

      expect(() => m.processMessage(netMsg('POST', 'https://x.io/api/a', 4040))).not.toThrow()
      m.processMessage(netMsg('GET', 'https://x.io/api/a', 404))
      m.processMessage(netMsg('POST', 'https://x.io/api/a', 404, 10))
      m.processMessage(netMsg('POST', 'https://x.io/static/a', 404))
      expect(appMock.start).not.toHaveBeenCalled()

      m.processMessage(netMsg('POST', 'https://x.io/api/a', 404, 60))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'Errors')
    })

    test('only isAny sub conditions trigger on any request', () => {
      make([
        {
          type: 'network_request',
          name: 'any',
          subConditions: [{ type: 'network_request', key: 'url', operator: 'isAny', value: [] }],
        },
      ]).processMessage(netMsg('GET', 'https://a.io', 200))
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'any')
    })
  })

  describe('feature flags', () => {
    test('processFlags triggers when an enabled flag matches', () => {
      const m = make([{ type: 'feature_flag', operator: 'is', value: ['new-ui'], name: 'ff' }])
      m.processFlags([{ key: 'other', is_persist: false, value: true, payload: '' }])
      expect(appMock.start).not.toHaveBeenCalled()
      m.processFlags([{ key: 'new-ui', is_persist: false, value: true, payload: '' }])
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'ff')
    })

    test('metadata filter with featureFlag source maps to a feature flag condition', async () => {
      globalThis.fetch = respond([
        {
          name: 'FF',
          capture_rate: 100,
          filters: [
            {
              type: 'metadata',
              source: 'featureFlag',
              operator: 'is',
              value: ['beta'],
              filters: [],
            },
          ],
        },
      ])
      const m = make()
      await m.fetchConditions('1', 't')
      m.processFlags([{ key: 'beta', is_persist: false, value: true, payload: '' }])
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'FF')
    })
  })

  describe('duration', () => {
    test('starts only once performance.now() passes the threshold (ms)', () => {
      jest.useFakeTimers()
      let perfNow = 0
      jest.spyOn(performance, 'now').mockImplementation(() => perfNow)
      const m = make([{ type: 'session_duration', value: [5000], name: 'long' }])
      m.startDurations()

      perfNow = 4000
      jest.advanceTimersByTime(3000)
      expect(appMock.start).not.toHaveBeenCalled()

      perfNow = 5001
      jest.advanceTimersByTime(1000)
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'long')
      expect(m.durationInts).toEqual([])
    })

  })

  // the shape /v1/web/conditions returns: filters re-marshalled by the backend's model.Filter
  describe('current filter model', () => {
    const f = (name: string, extra: any = {}) => ({
      name,
      operator: 'is',
      value: [],
      propertyOrder: 'and',
      isEvent: true,
      autoCaptured: true,
      dataType: 'string',
      filters: [],
      isAction: false,
      isSegment: false,
      ...extra,
    })
    const prop = (name: string, operator: string, value: string[], extra: any = {}) =>
      f(name, { operator, value, isEvent: false, autoCaptured: false, ...extra })
    const sets = [
      { name: 'Buy click', filters: [f('CLICK', { filters: [prop('label', 'is', ['Buy'])] })] },
      {
        name: 'API errors',
        filters: [
          f('REQUEST', {
            filters: [prop('status', '>=', ['500']), prop('urlPath', 'startsWith', ['/api/'])],
          }),
        ],
      },
      { name: 'Checkout page', filters: [f('LOCATION', { filters: [prop('urlPath', 'is', ['/checkout'])] })] },
      { name: 'Type errors', filters: [f('ERROR', { filters: [prop('name', 'is', ['TypeError'])] })] },
      {
        name: 'Pro signup',
        filters: [f('signup', { autoCaptured: false, filters: [prop('plan', 'is', ['pro'])] })],
      },
      { name: 'Long', filters: [f('duration', { isEvent: false, operator: '>=', value: ['60000'] })] },
      { name: 'Slow API', filters: [f('REQUEST', { filters: [prop('duration', '=', ['1000', '5000'])] })] },
      { name: 'Order page', filters: [f('LOCATION', { filters: [prop('urlPath', 'regex', ['^/orders/\\d+$'])] })] },
      { name: 'Custom CLICK', filters: [f('CLICK', { autoCaptured: false })] },
      {
        name: 'January renewals',
        filters: [
          f('renew', {
            autoCaptured: false,
            filters: [
              prop('renews_on', 'on', [String(Date.UTC(2027, 0, 1)), String(Date.UTC(2027, 0, 31))], {
                dataType: 'date',
              }),
            ],
          }),
        ],
      },
      // could backtrack for minutes on the visitor's page
      { name: 'Unsafe regex', filters: [f('LOCATION', { filters: [prop('url', 'regex', ['^(a|aa)+$'])] })] },
      {
        name: 'Chained optionals',
        filters: [f('CLICK', { filters: [prop('label', 'regex', [`${'a?'.repeat(30)}b`])] })],
      },
      { name: 'Unsupported', filters: [f('CLICK'), f('INPUT')] },
      { name: 'Unknown operator', filters: [f('CLICK', { filters: [prop('label', 'soundsLike', ['x'])] })] },
      { name: 'Unreadable', filters: [f('ERROR', { filters: [prop('level', 'isNot', ['warn'])] })] },
      { name: 'Unknown session', filters: [f('CLICK'), f('issue', { isEvent: false, value: ['crash'] })] },
      {
        name: 'Other country',
        filters: [f('CLICK'), f('userCountry', { isEvent: false, value: ['DE'] })],
      },
      {
        name: 'US syntax errors',
        filters: [
          f('ERROR', { filters: [prop('name', 'is', ['SyntaxError'])] }),
          f('userCountry', { isEvent: false, value: ['US', 'CA'] }),
          f('userBrowser', { isEvent: false, operator: 'isNot', value: ['Safari'] }),
        ],
      },
    ].map((c) => ({ ...c, captureRate: 100 }))

    const fetched = async () => {
      globalThis.fetch = respond(sets)
      const m = make()
      await m.fetchConditions('1', 't')
      return m
    }

    test('a set with a filter it cannot check, or that this session fails, is dropped whole', async () => {
      const m = await fetched()
      const names = m.conditions.map((c) => c.name)
      for (const dropped of [
        'Unsupported',
        'Unknown operator',
        'Unsafe regex',
        'Chained optionals',
        'Unreadable',
        'Unknown session',
        'Other country',
      ]) {
        expect(names).not.toContain(dropped)
      }
      expect(names).toContain('US syntax errors')
      expect(appMock.debug.warn).toHaveBeenCalledWith(expect.stringContaining('"issue"'))
    })

    test('session values from the page and the user agent gate a set, the user id once it matches', async () => {
      history.replaceState(null, '', '/?utm_source=newsletter')
      jest.spyOn(document, 'referrer', 'get').mockReturnValue('https://www.google.com/')
      const chrome =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.109 Safari/537.36'
      jest.spyOn(navigator, 'userAgent', 'get').mockReturnValue(chrome)
      jest.spyOn(navigator, 'appVersion', 'get').mockReturnValue(chrome.slice(8))
      const session = (name: string, value: string[], operator = 'is') =>
        f(name, { isEvent: false, operator, value })
      globalThis.fetch = respond([
        { name: 'Newsletter clicks', captureRate: 100, filters: [f('CLICK'), session('utmSource', ['newsletter'])] },
        { name: 'Spring campaign', captureRate: 100, filters: [f('CLICK'), session('utmCampaign', ['spring'])] },
        // userOS 'Mac OS X' from the start answer
        { name: 'Mobile clicks', captureRate: 100, filters: [f('CLICK'), session('userDeviceType', ['mobile'])] },
        {
          name: 'Chrome 120 on desktop',
          captureRate: 100,
          filters: [f('CLICK'), session('userDeviceType', ['desktop']), session('userBrowserVersion', ['120.0.6099'])],
        },
        {
          name: 'VIP errors',
          captureRate: 100,
          filters: [f('ERROR'), session('referrer', ['google'], 'contains'), session('userId', ['vip'])],
        },
      ])
      const m = make()
      // the app drops the campaign params while the conditions load
      history.replaceState(null, '', '/')
      await m.fetchConditions('1', 't')
      expect(m.conditions.map((c) => c.name)).toEqual(['Newsletter clicks', 'Chrome 120 on desktop', 'VIP errors'])

      const error = [Type.JSException, 'Error', 'x', '[]', '{}']
      m.processMessage(error)
      expect(appMock.start).not.toHaveBeenCalled()
      appMock.session.userID = 'vip'
      m.processMessage(error)
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'VIP errors')
    })

    test('a set of session filters only records a matching session from the start', async () => {
      jest.useFakeTimers()
      globalThis.fetch = respond([
        { name: 'From US', captureRate: 100, filters: [f('userCountry', { isEvent: false, value: ['US'] })] },
      ])
      const m = make()
      await m.fetchConditions('1', 't')
      // armed by coldStart once buffering starts
      m.startDurations()
      jest.advanceTimersByTime(1000)
      expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, 'From US')
    })

    test.each([
      ['Buy click', [Type.MouseClick, 1, 0, 'Buy', 'button.buy']],
      [null, [Type.MouseClick, 1, 0, 'Cancel', 'Buy']],
      ['API errors', netMsg('GET', 'https://x.io/api/users?q=1', 502)],
      [null, netMsg('GET', 'https://x.io/static/app.js', 502)],
      [null, netMsg('GET', 'https://x.io/api/users', 404)],
      ['Checkout page', [Type.SetPageLocation, 'https://shop.io/checkout?step=2', '', 0]],
      ['Type errors', [Type.JSException, 'TypeError', 'x is undefined', '[]', '{}']],
      ['US syntax errors', [Type.JSException, 'SyntaxError', 'x', '[]', '{}']],
      [null, [Type.JSException, 'RangeError', 'TypeError', '[]', '{}']],
      ['Pro signup', [Type.CustomEvent, 'signup', '{"plan":"pro"}']],
      ['Slow API', netMsg('GET', 'https://x.io/v2/report', 200, 2000)],
      [null, netMsg('GET', 'https://x.io/v2/report', 200, 6000)],
      ['Order page', [Type.SetPageLocation, 'https://shop.io/orders/42', '', 0]],
      [null, [Type.SetPageLocation, 'https://shop.io/orders/new', '', 0]],
      // too long to test safely, and a shortened one could match where the whole doesn't
      [null, [Type.SetPageLocation, `https://shop.io/orders/${'1'.repeat(1200)}x`, '', 0]],
      ['Custom CLICK', [Type.CustomEvent, 'CLICK', '{}']],
      ['January renewals', [Type.CustomEvent, 'renew', '{"renews_on":"2027-01-15"}']],
      [null, [Type.CustomEvent, 'renew', '{"renews_on":"2027-03-01"}']],
      [null, [Type.CustomEvent, 'signup', '{"plan":"free"}']],
      [null, [Type.CustomEvent, 'plan', '{"plan":"pro"}']],
    ])('triggers %s', async (expected, message) => {
      const m = await fetched()
      m.processMessage(message)
      if (expected) expect(appMock.start).toHaveBeenCalledWith(startOptionsMock, undefined, expected)
      else expect(appMock.start).not.toHaveBeenCalled()
      m.clearDurations()
    })
  })
})

describe('conditional cold start', () => {
  let app: any

  beforeEach(() => {
    jest.useFakeTimers()
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.fetch = jest.fn(async (url: string) => ({
      status: 200,
      json: async () =>
        url.includes('/v1/web/conditions/')
          ? {
              conditions: [
                {
                  name: 'Long',
                  captureRate: 100,
                  filters: [{ name: 'duration', isEvent: false, operator: '>=', value: ['45000'] }],
                },
              ],
            }
          : url.includes('/tags')
            ? { tags: [] }
            : { token: 'tok', projectID: '1' },
      text: async () => '',
    })) as any
    app = new App(
      'key',
      undefined,
      { ingestPoint: 'https://ingest.test', __debug_report_edp: null } as any,
      () => {},
      false,
    ) as any
    app.worker = { postMessage() {}, terminate() {} }
    jest.spyOn(app.observer, 'observe').mockImplementation(() => {})
    jest.spyOn(app.ticker, 'start').mockImplementation(() => {})
  })

  afterEach(() => {
    app.stop()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  test('listeners and duration timers survive the 30s buffer cycle', async () => {
    let perfNow = 0
    jest.spyOn(performance, 'now').mockImplementation(() => perfNow)
    const clicks = jest.fn()
    app.attachEventListener(document, 'click', clicks, false)
    const start = jest.spyOn(app, 'start').mockImplementation(async () => ({ success: true }))

    await app.coldStart({}, true)
    perfNow = 31000
    await jest.advanceTimersByTimeAsync(31000)

    document.dispatchEvent(new MouseEvent('click'))
    expect(clicks).toHaveBeenCalledTimes(1)
    // the backend sends the duration in ms
    expect(start).not.toHaveBeenCalled()

    perfNow = 46000
    await jest.advanceTimersByTimeAsync(15000)
    expect(start).toHaveBeenCalledWith({}, undefined, 'Long')
  })

  test('a condition starts recording only once buffering has, however long setup takes', async () => {
    const answers: Record<string, unknown> = {
      conditions: {
        conditions: [
          {
            name: 'US',
            captureRate: 100,
            filters: [{ name: 'userCountry', isEvent: false, operator: 'is', value: ['US'] }],
          },
        ],
      },
      tags: { tags: [] },
      start: { token: 'tok', projectID: '1', userCountry: 'US' },
    }
    window.fetch = jest.fn((url: string) => {
      const key = url.includes('/v1/web/conditions/') ? 'conditions' : url.includes('/tags') ? 'tags' : 'start'
      const json = async () => answers[key]
      // a slow tags request keeps setup going
      return new Promise((r) => setTimeout(() => r({ status: 200, json, text: async () => '' }), key === 'tags' ? 2000 : 0))
    }) as any
    const start = jest.spyOn(app, 'start').mockImplementation(async () => ({ success: true }))

    void app.coldStart({}, true)
    await jest.advanceTimersByTimeAsync(1500)
    expect(start).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(2000)
    expect(start).toHaveBeenCalledWith({}, undefined, 'US')
  })
})
