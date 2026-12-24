// @ts-nocheck
import {
  describe,
  expect,
  test,
  jest,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from '@jest/globals'
import Tracker, { Options } from '../main/index.js'

jest.mock('@openreplay/network-proxy', () => ({
  default: jest.fn(() => 'mocked network-proxy content'),
}))

const TOKEN_KEY = '__openreplay_token'
const VERSION_KEY = '__openreplay_token_version'
const RESET_KEY = '__openreplay_reset'
const PROJECT_KEY = 'test-project-key'

const RESP = 'never-gonna-let-you-down'
const ASK = 'never-gonna-give-you-up'
const REG = 'never-gonna-run-around-and-desert-you'
const RESET = 'reset-your-session-please'

const options = {
  projectKey: PROJECT_KEY,
  ingestPoint: 'test-ingest-point',
  respectDoNotTrack: false,
  network: {},
  mouse: {},
  __DISABLE_SECURE_MODE: true,
}

/** what another tab of the same build would have stored */
const currentVersion = (app: any) => app.getSessionVersionHash()

const storeToken = (token: string) =>
  sessionStorage.setItem(TOKEN_KEY, `${token}_$_${PROJECT_KEY}`)

describe('session continuation across tabs', () => {
  // the tracker is a singleton, so one instance is shared by every test
  let app: any
  // tab id captured by the handshake listener at construction
  let initialTabId: string

  beforeAll(() => {
    Object.defineProperty(window, 'performance', {
      value: { timing: {}, now: jest.fn(() => 1000) },
    })
    Object.defineProperty(window, 'Worker', {
      value: jest.fn(() => 'mocked worker content'),
    })
    globalThis.IntersectionObserver = jest.fn(() => ({
      observe: jest.fn(),
      unobserve: jest.fn(),
      disconnect: jest.fn(),
    }))
    // jsdom has no BroadcastChannel, and without one the app skips the
    // cross-tab handshake entirely
    globalThis.BroadcastChannel = class {
      onmessage: ((ev: any) => void) | null = null
      postMessage = jest.fn()
      close = jest.fn()
      constructor(public name: string) {}
    }
    app = new Tracker(options as unknown as Options).app
    initialTabId = app.session.getTabId()
  })

  afterAll(() => {
    delete window.performance
    delete window.Worker
    delete globalThis.IntersectionObserver
  })

  beforeEach(() => {
    sessionStorage.clear()
    // Session caches the token in memory as well as in storage
    app.session.token = undefined
  })

  test('no token at all starts a new session', () => {
    expect(app.checkSessionToken()).toBe(true)
  })

  test('token without a stored version starts a new session', () => {
    storeToken('tok')
    expect(app.checkSessionToken()).toBe(true)
  })

  test('token from a different tracker version starts a new session', () => {
    storeToken('tok')
    sessionStorage.setItem(VERSION_KEY, '1xold-build')
    expect(app.checkSessionToken()).toBe(true)
  })

  test('token from the same version continues', () => {
    storeToken('tok')
    sessionStorage.setItem(VERSION_KEY, currentVersion(app))
    expect(app.checkSessionToken()).toBe(false)
  })

  // the version branch used to overwrite the flag instead of adding to it
  test('forceNew wins over a matching version', () => {
    storeToken('tok')
    sessionStorage.setItem(VERSION_KEY, currentVersion(app))
    expect(app.checkSessionToken(true)).toBe(true)
  })

  test('a pending reset wins over a matching version', () => {
    storeToken('tok')
    sessionStorage.setItem(VERSION_KEY, currentVersion(app))
    sessionStorage.setItem(RESET_KEY, 't')
    expect(app.checkSessionToken()).toBe(true)
  })

  describe('BroadcastChannel handshake', () => {
    const send = (data: any) =>
      app.bc.onmessage({
        data: { source: 'other-tab', context: 'other-ctx', projectKey: PROJECT_KEY, ...data },
      })

    test('a tab answering an ask sends its version alongside the token', () => {
      storeToken('tok')
      app.bc.postMessage.mockClear()

      send({ line: ASK })

      expect(app.bc.postMessage).toHaveBeenCalledTimes(1)
      expect(app.bc.postMessage.mock.calls[0][0]).toMatchObject({
        token: 'tok',
        version: currentVersion(app),
      })
    })

    // a fresh tab has empty sessionStorage: without the version riding along
    // it can never continue, it can only ever start a new session
    test('adopting a same-version session lets a fresh tab continue', () => {
      expect(sessionStorage.getItem(TOKEN_KEY)).toBe(null)

      send({ line: RESP, token: 'tok', version: currentVersion(app) })

      expect(app.checkSessionToken()).toBe(false)
    })

    test('adopting a different-version session still starts new', () => {
      send({ line: RESP, token: 'tok', version: '1xold-build' })

      expect(app.checkSessionToken()).toBe(true)
    })

    test('a versionless answer from an old tracker still starts new', () => {
      send({ line: RESP, token: 'tok' })

      expect(app.checkSessionToken()).toBe(true)
    })

    test('the channel is closed while the page is cached, and works again after a restore', () => {
      const cached = app.bc
      window.dispatchEvent(new Event('pagehide'))
      expect(cached.close).toHaveBeenCalled()
      expect(app.bc).toBe(null)

      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      expect(app.bc.name).toBe(cached.name)
      expect(app.bc.postMessage.mock.calls[0][0]).toMatchObject({ line: ASK })
      storeToken('tok')
      send({ line: ASK })
      expect(app.bc.postMessage.mock.calls[1][0]).toMatchObject({ line: RESP, token: 'tok' })
    })

    test('an ask from a duplicated tab (same tab id) is answered with reg', () => {
      storeToken('tok')
      app.bc.postMessage.mockClear()

      send({ line: ASK, source: initialTabId })

      expect(app.bc.postMessage).toHaveBeenCalledTimes(1)
      expect(app.bc.postMessage.mock.calls[0][0]).toMatchObject({ line: REG, token: 'tok' })
    })

    test('reg regenerates the tab id and adopts the token', () => {
      const regen = jest.spyOn(app.session, 'regenerateTabId')
      const before = app.session.getTabId()

      send({ line: REG, token: 'tok', version: currentVersion(app) })

      expect(regen).toHaveBeenCalledTimes(1)
      expect(app.session.getTabId()).not.toBe(before)
      expect(app.session.getSessionToken(PROJECT_KEY)).toBe('tok')
      regen.mockRestore()
    })

    describe('reset', () => {
      let restart: jest.Mock
      let realRestart: any

      beforeEach(() => {
        realRestart = app.restart
        restart = jest.fn()
        app.restart = restart
      })

      afterEach(() => {
        app.restart = realRestart
      })

      test('restarts with the new token from another tab', () => {
        storeToken('old')
        send({ line: RESET, token: 'new' })

        expect(restart).toHaveBeenCalledTimes(1)
        expect(app.session.getSessionToken(PROJECT_KEY)).toBe('new')
      })

      test('ignores a reset carrying the current token', () => {
        storeToken('same')
        send({ line: RESET, token: 'same' })

        expect(restart).not.toHaveBeenCalled()
      })

      test('ignores a reset without a token', () => {
        storeToken('old')
        send({ line: RESET })

        expect(restart).not.toHaveBeenCalled()
        expect(app.session.getSessionToken(PROJECT_KEY)).toBe('old')
      })

      test('ignores messages for another project', () => {
        storeToken('old')
        send({ line: RESET, token: 'new', projectKey: 'other-project' })

        expect(restart).not.toHaveBeenCalled()
        expect(app.session.getSessionToken(PROJECT_KEY)).toBe('old')
      })

      test('ignores messages from its own context', () => {
        storeToken('old')
        send({ line: RESET, token: 'new', context: app.contextId })

        expect(restart).not.toHaveBeenCalled()
        expect(app.session.getSessionToken(PROJECT_KEY)).toBe('old')
      })
    })
  })
})
