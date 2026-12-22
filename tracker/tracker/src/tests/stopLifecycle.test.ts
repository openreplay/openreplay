// @ts-nocheck
import { describe, expect, test, jest, beforeEach, afterEach } from '@jest/globals'
import App from '../main/app/index.js'

const NOT_ACTIVE = 0
const COLD_START = 3

const START_OK = {
  token: 'tok',
  userUUID: 'uuid',
  sessionID: 'sid',
  delay: 0,
  beaconSizeLimit: 1000,
}

const okResponse = (body: any = START_OK) => ({
  status: 200,
  json: async () => body,
  text: async () => '',
})

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('stop() is final for pending starts and restarts', () => {
  let app: any
  let fetchMock: jest.Mock
  let workerMsgs: any[]

  const startRequests = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/web/start'))
  const workerAuths = () => workerMsgs.filter((m) => m?.type === 'auth')

  const startActive = async () => {
    const pending = app.start()
    await jest.advanceTimersByTimeAsync(100)
    expect((await pending).success).toBe(true)
    expect(app.active()).toBe(true)
    fetchMock.mockClear()
  }

  beforeEach(() => {
    jest.useFakeTimers()
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    fetchMock = jest.fn(async () => okResponse())
    window.fetch = fetchMock
    app = new App(
      'key',
      undefined,
      { ingestPoint: 'https://ingest.test', __debug_report_edp: null } as any,
      () => {},
      false,
    ) as any
    workerMsgs = []
    app.worker = { postMessage: (m: any) => workerMsgs.push(m), terminate() {} }
    app.allowAppStart()
    jest.spyOn(app.observer, 'observe').mockImplementation(() => {})
    jest.spyOn(app.ticker, 'start').mockImplementation(() => {})
  })

  afterEach(() => {
    app.stop()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('start()', () => {
    test('stop() puts what was sent since the last commit into the final batch', async () => {
      await startActive()
      // a real postMessage clones the batch before the app empties it
      app.worker.postMessage = (m: any) => workerMsgs.push(Array.isArray(m) ? [...m] : m)
      app.send([27, 'logout', '{}'])
      app.stop()

      const stopAt = workerMsgs.indexOf('stop')
      const eventAt = workerMsgs.findIndex(
        (m) => Array.isArray(m) && m.some((msg) => Array.isArray(msg) && msg[1] === 'logout'),
      )
      expect(eventAt).toBeGreaterThanOrEqual(0)
      expect(eventAt).toBeLessThan(stopAt)
    })

    test('a batch the worker cannot take is dropped, and the tracker stops and starts again', async () => {
      await startActive()
      const post = app.worker.postMessage
      app.worker.postMessage = (m: any) => {
        if (Array.isArray(m)) throw new Error('DataCloneError')
        post(m)
      }
      app.send([27, 'unclonable', '{}'])
      app.commit()
      await jest.advanceTimersByTimeAsync(100)
      expect(workerMsgs).toContain('stop')
      expect(app.active()).toBe(false)

      app.worker.postMessage = post
      await jest.advanceTimersByTimeAsync(1000)
      expect(app.active()).toBe(true)
    })

    test('a start response arriving after stop() does not activate the tracker', async () => {
      const res = deferred<any>()
      fetchMock.mockImplementation((url) =>
        String(url).endsWith('/v1/web/start') ? res.promise : Promise.resolve(okResponse()),
      )
      const startCb = jest.fn()
      app.attachStartCallback(startCb)

      const pending = app.start()
      await jest.advanceTimersByTimeAsync(100)
      expect(startRequests()).toHaveLength(1)

      app.stop()
      res.resolve(okResponse())

      expect(await pending).toEqual({ success: false, reason: 'canceled' })
      expect(app.active()).toBe(false)
      expect(app.activityState).toBe(NOT_ACTIVE)
      expect(startCb).not.toHaveBeenCalled()
      expect(app.observer.observe).not.toHaveBeenCalled()
      expect(workerAuths()).toHaveLength(0)
    })

    test('stop() while start() waits for the tab handshake cancels it', async () => {
      app.canStart = false
      const pending = app.start()
      app.stop()
      app.allowAppStart()
      await jest.advanceTimersByTimeAsync(100)

      expect(await pending).toEqual({ success: false, reason: 'canceled' })
      expect(startRequests()).toHaveLength(0)
    })

    test('stop() while the page is hidden cancels the start once it becomes visible', async () => {
      let hidden = true
      const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden')
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
      try {
        const pending = app.start()
        app.stop()
        hidden = false
        document.dispatchEvent(new Event('visibilitychange'))
        await jest.advanceTimersByTimeAsync(100)

        expect(await pending).toEqual({ success: false, reason: 'canceled' })
        expect(startRequests()).toHaveLength(0)
      } finally {
        delete (document as any).hidden
        if (desc) Object.defineProperty(Document.prototype, 'hidden', desc)
      }
    })

    test('startNow() starts in a hidden tab, start() waits for it to become visible', async () => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      try {
        void app.start()
        await jest.advanceTimersByTimeAsync(100)
        expect(startRequests()).toHaveLength(0)

        const pending = app.startNow()
        await jest.advanceTimersByTimeAsync(100)
        expect((await pending).success).toBe(true)
        expect(app.active()).toBe(true)
        expect(startRequests()).toHaveLength(1)
      } finally {
        delete (document as any).hidden
      }
    })

    test('an explicit start() after a canceled one still works', async () => {
      const res = deferred<any>()
      fetchMock.mockImplementationOnce(() => res.promise)
      const canceled = app.start()
      await jest.advanceTimersByTimeAsync(100)
      app.stop()

      const restarted = app.start()
      await jest.advanceTimersByTimeAsync(100)
      res.resolve(okResponse({ ...START_OK, token: 'stale' }))

      expect(await canceled).toEqual({ success: false, reason: 'canceled' })
      expect(await restarted).toMatchObject({ success: true, sessionToken: 'tok' })
      expect(app.active()).toBe(true)
      expect(workerAuths()).toEqual([expect.objectContaining({ token: 'tok' })])
    })
  })

  describe('a refused start', () => {
    const refused = { status: 403, text: async () => 'capture rate miss' }

    test.each([
      ['start()', async () => {}],
      ['coldStart() and start()', () => app.coldStart()],
    ])('%s: nothing is kept or tried again, start() can be called again', async (_, before) => {
      fetchMock.mockImplementation(async () => refused)
      await before()
      const pending = app.start()
      await jest.advanceTimersByTimeAsync(100)
      expect((await pending).success).toBe(false)
      app.send([27, 'late', '{}'])
      await jest.advanceTimersByTimeAsync(5 * 60_000)

      expect(app.activityState).toBe(NOT_ACTIVE)
      expect([...app.messages, ...app.bufferedMessages1, ...app.bufferedMessages2]).toEqual([])
      expect(startRequests()).toHaveLength(1)
      expect(workerMsgs.at(-1)).toBe('stop')

      fetchMock.mockImplementation(async () => okResponse())
      await startActive()
    })

    test('a refused conditional start does not begin to buffer', async () => {
      fetchMock.mockImplementation(async () => refused)
      await app.coldStart({}, true)
      expect(app.activityState).toBe(NOT_ACTIVE)
      expect(app.observer.observe).not.toHaveBeenCalled()
    })
  })

  describe('a restart while the ingest is down', () => {
    test('is tried again and goes on with the same session', async () => {
      await startActive()
      app.session.setUserID('someone')
      fetchMock.mockImplementation(async () => {
        throw new TypeError('Failed to fetch')
      })
      app.handleWorkerMsg('a_stop')
      app.handleWorkerMsg('a_start')
      await jest.advanceTimersByTimeAsync(60_000)
      expect(startRequests().length).toBeGreaterThan(1)
      expect(app.active()).toBe(false)

      fetchMock.mockClear()
      fetchMock.mockImplementation(async () => okResponse())
      await jest.advanceTimersByTimeAsync(60_000)
      expect(app.active()).toBe(true)
      expect(JSON.parse(startRequests()[0][1].body)).toMatchObject({ token: 'tok', userID: 'someone' })
    })

    test('stop() ends it, also when the request in flight fails afterwards', async () => {
      await startActive()
      let fail!: (e: Error) => void
      fetchMock.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
      app.handleWorkerMsg('a_stop')
      app.handleWorkerMsg('a_start')
      await jest.advanceTimersByTimeAsync(1000)
      app.stop()
      fail(new TypeError('Failed to fetch'))
      await jest.advanceTimersByTimeAsync(5 * 60_000)

      expect(startRequests()).toHaveLength(1)
      expect(app.active()).toBe(false)
    })
  })

  describe('worker restart (a_stop -> a_start)', () => {
    test('stop() between a_stop and a_start prevents the restart', async () => {
      await startActive()
      app.handleWorkerMsg('a_stop')
      app.stop()
      app.handleWorkerMsg('a_start')
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(0)
      expect(app.active()).toBe(false)
    })

    test('a_stop arriving after stop() does not arm a restart', async () => {
      await startActive()
      app.stop()
      app.handleWorkerMsg('a_stop')
      app.handleWorkerMsg('a_start')
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(0)
      expect(app.active()).toBe(false)
    })

    test('stop() after a later explicit start() does not fire the stale restart', async () => {
      await startActive()
      app.handleWorkerMsg('a_stop')
      await startActive()
      app.handleWorkerMsg('a_start')
      app.stop()
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(0)
      expect(app.active()).toBe(false)
    })

    test('without stop() the worker restart still starts a new session', async () => {
      await startActive()
      app.handleWorkerMsg('a_stop')
      app.handleWorkerMsg('a_start')
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(1)
      expect(app.active()).toBe(true)
    })
  })

  describe('internal restarts', () => {
    test('stop() cancels the retry after a commit error', async () => {
      await startActive()
      app.onCommitError(new Error('boom'))
      app.stop()
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(0)
      expect(app.active()).toBe(false)
    })

    test('a commit error without stop() still retries', async () => {
      await startActive()
      app.onCommitError(new Error('boom'))
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(1)
      expect(app.active()).toBe(true)
    })

    test('restart() leaves a stopped tracker alone', async () => {
      await startActive()
      app.stop()
      app.restart()
      await jest.advanceTimersByTimeAsync(1000)

      expect(startRequests()).toHaveLength(0)
      expect(app.active()).toBe(false)
    })

    test('cold start does not resume buffering after stop()', async () => {
      await app.coldStart()
      expect(app.activityState).toBe(COLD_START)
      expect(app.observer.observe).toHaveBeenCalledTimes(1)

      app.stop()
      await jest.advanceTimersByTimeAsync(61_000)

      expect(app.activityState).toBe(NOT_ACTIVE)
      expect(app.observer.observe).toHaveBeenCalledTimes(1)
    })

    test('a cold start after stop() does not carry over what the stopped one buffered', async () => {
      const stale = [27, 'stale', '{}']
      await app.coldStart()
      app.send(stale)
      app.stop()
      await app.coldStart()
      app.send([27, 'fresh', '{}'])

      expect([...app.bufferedMessages1, ...app.bufferedMessages2]).not.toContainEqual(stale)
      expect(app.bufferedMessages1).toContainEqual([27, 'fresh', '{}'])
    })

    test('cold start keeps the previous cycle in one buffer', async () => {
      const previous = [27, 'previous', '{}']
      await app.coldStart()
      app.send(previous)
      await jest.advanceTimersByTimeAsync(30_000)

      expect([...app.bufferedMessages1, ...app.bufferedMessages2]).toContainEqual(previous)
    })

    test('cold start keeps cycling until stopped', async () => {
      await app.coldStart()
      await jest.advanceTimersByTimeAsync(30_000)

      expect(app.activityState).toBe(COLD_START)
      expect(app.observer.observe).toHaveBeenCalledTimes(2)
    })

    test('stop() during the conditional start request prevents the cold start', async () => {
      const res = deferred<any>()
      fetchMock.mockImplementation((url) =>
        String(url).endsWith('/v1/web/start') ? res.promise : Promise.resolve(okResponse({})),
      )
      const startCb = jest.fn()
      app.attachStartCallback(startCb)

      const pending = app.coldStart({}, true)
      await jest.advanceTimersByTimeAsync(0)
      app.stop()
      res.resolve(okResponse({ token: 'cond', projectID: '1' }))
      await pending
      await jest.advanceTimersByTimeAsync(31_000)

      expect(startCb).not.toHaveBeenCalled()
      expect(app.activityState).toBe(NOT_ACTIVE)
      expect(app.observer.observe).not.toHaveBeenCalled()
    })
  })
})
