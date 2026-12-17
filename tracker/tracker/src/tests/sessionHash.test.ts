// @ts-nocheck
import { describe, expect, test, jest, beforeEach, afterEach } from '@jest/globals'
import App from '../main/app/index.js'

const okResponse = (body: any) => ({
  status: 200,
  json: async () => body,
  text: async () => '',
})

describe('start({ sessionHash }) in a fresh tab', () => {
  let fetchMock: jest.Mock
  const apps: any[] = []

  const startBodies = () =>
    fetchMock.mock.calls
      .filter(([url]) => String(url).endsWith('/v1/web/start'))
      .map(([, init]) => JSON.parse(init.body))

  /** sessionStorage belongs to one tab, so a new tab starts with it empty */
  const openTab = (sessionToken?: string) => {
    sessionStorage.clear()
    const app = new App(
      'key',
      sessionToken,
      { ingestPoint: 'https://ingest.test', __debug_report_edp: null } as any,
      () => {},
      false,
    ) as any
    app.worker = { postMessage() {}, terminate() {} }
    app.allowAppStart()
    jest.spyOn(app.observer, 'observe').mockImplementation(() => {})
    jest.spyOn(app.ticker, 'start').mockImplementation(() => {})
    apps.push(app)
    return app
  }

  const start = async (app: any, opts?: any) => {
    const pending = app.start(opts)
    await jest.advanceTimersByTimeAsync(100)
    expect((await pending).success).toBe(true)
  }

  /** the hash of a session whose tab was then closed */
  const hashFromClosedTab = async () => {
    const tabA = openTab()
    await start(tabA)
    const hash = tabA.getSessionHash()
    tabA.stop()
    fetchMock.mockClear()
    return hash
  }

  beforeEach(() => {
    jest.useFakeTimers()
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    fetchMock = jest.fn(async (url: string, init: any) => {
      const { token } = JSON.parse(init.body)
      return okResponse({
        token: token ?? 'tok',
        userUUID: 'uuid',
        sessionID: 'sid',
        delay: 0,
        beaconSizeLimit: 1000,
      })
    })
    window.fetch = fetchMock
  })

  afterEach(() => {
    apps.splice(0).forEach((app) => app.stop())
    sessionStorage.clear()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  test('continues the session the hash belongs to', async () => {
    const hash = await hashFromClosedTab()

    const tabB = openTab()
    await start(tabB, { sessionHash: hash })

    expect(startBodies()).toHaveLength(1)
    expect(startBodies()[0].token).toBe('tok')
  })

  test('a hash from another tracker version starts a new session', async () => {
    const hash = await hashFromClosedTab()
    const tabB = openTab()
    tabB.version = '0.0.0-other'

    await start(tabB, { sessionHash: hash })

    expect(startBodies()[0].token).toBeUndefined()
  })

  test('a hash without a version starts a new session', async () => {
    const hash = await hashFromClosedTab()
    const [pageNo, tokenWithProject] = decodeURI(hash).split('&')
    const [token, project] = tokenWithProject.split('_$_')
    const versionless = encodeURI(`${pageNo}&${token}_$_${project}`)

    const tabB = openTab()
    await start(tabB, { sessionHash: versionless })

    expect(startBodies()[0].token).toBeUndefined()
  })

  test('the hash stays readable for trackers that only know pageNo&token_$_project', async () => {
    const hash = await hashFromClosedTab()
    const parts = decodeURI(hash).split('&')
    const [token, project] = parts[1].split('_$_')

    expect(parts).toHaveLength(2)
    expect(parseInt(parts[0])).toBe(0)
    expect(token).toBe('tok')
    expect(project).toBe('key')
  })

  test('the deprecated sessionToken option continues the session too', async () => {
    const hash = await hashFromClosedTab()
    const tabB = openTab(hash)

    await start(tabB)

    expect(startBodies()[0].token).toBe('tok')
  })
})
