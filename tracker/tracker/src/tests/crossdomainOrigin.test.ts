import { describe, expect, test, jest, beforeEach, afterEach } from '@jest/globals'
import App from '../main/app/index.js'
import { SanitizeLevel } from '../main/app/sanitizer.js'
import { Type } from '../common/messages.gen.js'

const SIGNAL = 'tracker inside a child iframe'
const START = 'start tracker inside frame'
const ASSIGN = 'getting node id for child iframe'
const BATCH = 'batch of messages from an iframe window'

/** the window of an iframe on this page */
const childWindow = () => ({ postMessage: jest.fn(), parent: window })

function makeApp(crossdomain: Record<string, any> | undefined, insideIframe = false) {
  return new App('key', undefined, { crossdomain } as any, () => {}, insideIframe) as any
}

describe('crossdomain message origins', () => {
  let addListener: ReturnType<typeof jest.spyOn>

  beforeEach(() => {
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(global as any).Worker = class {
      postMessage() {}
      terminate() {}
      addEventListener() {}
    }
    addListener = jest.spyOn(window, 'addEventListener')
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const messageListeners = () =>
    addListener.mock.calls.filter((c: any[]) => c[0] === 'message').map((c: any[]) => c[1])

  test('a parent without crossdomain.enabled does not answer child iframes', () => {
    const app = makeApp(undefined)
    expect(messageListeners()).not.toContain(app.crossDomainIframeListener)
  })

  test('a parent with crossdomain.enabled listens for child iframes', () => {
    const app = makeApp({ enabled: true })
    expect(messageListeners()).toContain(app.crossDomainIframeListener)
  })

  test('childDomains drops messages from other origins before any reply', () => {
    const app = makeApp({ enabled: true, childDomains: ['https://widget.example.com/'] })
    jest.spyOn(app, 'active').mockReturnValue(true)
    const source = childWindow()

    app.crossDomainIframeListener({
      currentTarget: window,
      source,
      origin: 'https://ads.example.net',
      data: { line: SIGNAL, context: 'x' },
    })
    expect(source.postMessage).not.toHaveBeenCalled()

    app.crossDomainIframeListener({
      currentTarget: window,
      source,
      origin: 'https://widget.example.com',
      data: { line: SIGNAL, context: 'y' },
    })
    expect(source.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ line: 'signal that parent is live' }),
      'https://widget.example.com',
    )
  })

  test('replies to a sandboxed frame (origin "null") still go out', () => {
    const app = makeApp({ enabled: true })
    jest.spyOn(app, 'active').mockReturnValue(true)
    const source = childWindow()

    app.crossDomainIframeListener({ currentTarget: window, source, origin: 'null', data: { line: SIGNAL, context: 'z' } })

    expect(source.postMessage).toHaveBeenCalledWith(expect.anything(), '*')
  })

  test('a parent takes messages only from its own iframes', () => {
    const app = makeApp({ enabled: true })
    jest.spyOn(app, 'active').mockReturnValue(true)
    const forged = [[27, 'forged', '{}']]
    // a popup or opener is a top window; a nested frame's parent is the child frame
    const popup: any = { postMessage: jest.fn() }
    popup.parent = popup
    const nested = { postMessage: jest.fn(), parent: childWindow() }
    const post = (source: any, data: any) =>
      app.crossDomainIframeListener({ currentTarget: window, source, origin: 'https://w.example', data })
    for (const source of [popup, nested, null]) {
      post(source, { line: SIGNAL, context: 'x' })
      post(source, { line: BATCH, messages: forged })
    }
    expect(popup.postMessage).not.toHaveBeenCalled()
    expect(nested.postMessage).not.toHaveBeenCalled()
    expect(app.messages).toEqual([])

    const messages = [[27, 'child', '{}']]
    const child = childWindow()
    // in a part of the page that isn't recorded
    post(child, { line: BATCH, messages })
    expect(app.messages).toEqual([])

    app.frameOf = () => document.createElement('iframe')
    app.nodes.getID = () => 5
    post(child, { line: BATCH, messages })
    expect(app.messages).toEqual(messages)
  })

  test('a child ignores commands that do not come from its parent window', () => {
    const app = makeApp({ enabled: true }, true)
    const setToken = jest.spyOn(app.session, 'setSessionToken')

    app.parentCrossDomainFrameListener({
      source: {},
      origin: 'https://evil.example',
      data: { line: START, token: 'attacker-token' },
    })

    expect(setToken).not.toHaveBeenCalled()
  })

  test('an ancestor above the parent is obeyed only with the key the parent window got', () => {
    const page = {}
    const parent = { parent: page, postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    const app = makeApp({ enabled: true }, true)
    const setToken = jest.spyOn(app.session, 'setSessionToken')
    app.postToParent({ line: SIGNAL })
    const { key } = (parent.postMessage as any).mock.calls[0][0]
    const command = (data: object) =>
      app.parentCrossDomainFrameListener({
        source: page,
        origin: 'https://shop.example',
        data: { line: ASSIGN, id: 1, token: 'tok', ...data },
      })

    command({})
    command({ key: 'guess' })
    expect(setToken).not.toHaveBeenCalled()
    command({ key })
    expect(setToken).toHaveBeenCalledWith('tok', 'key')
  })

  test('an embedded page cannot make the parent remember any number of frames', () => {
    jest.useFakeTimers()
    const app = makeApp({ enabled: true })
    const child = childWindow()
    const poll = (context: string) =>
      app.crossDomainIframeListener({
        currentTarget: window,
        source: child,
        origin: 'https://w.example',
        data: { line: 'polling', context },
      })
    for (let i = 0; i < 3000; i++) poll(`flood-${i}`)
    expect(app.frameAnyLastSeen.size).toBe(1000)
    jest.advanceTimersByTime(2000)
    poll('real')
    expect(app.frameAnyLastSeen.has('real')).toBe(true)
    expect(app.frameAnyLastSeen.size).toBe(1000)
    jest.useRealTimers()
  })

  test('a child with parentDomain only takes its token from that origin', () => {
    const parent = {}
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    const app = makeApp({ enabled: true, parentDomain: 'https://shop.example.com' }, true)
    const setToken = jest.spyOn(app.session, 'setSessionToken')
    const assign = { line: ASSIGN, id: 1, token: 'tok' }

    app.parentCrossDomainFrameListener({ source: parent, origin: 'https://evil.example', data: assign })
    expect(setToken).not.toHaveBeenCalled()

    app.parentCrossDomainFrameListener({ source: parent, origin: 'https://shop.example.com', data: assign })
    expect(setToken).toHaveBeenCalledWith('tok', 'key')
  })

  const LIST = ['https://a.example.com', 'https://b.example.com/app']
  const targets = (post: ReturnType<typeof jest.fn>) => post.mock.calls.map((c: any[]) => c[1])

  test('a child with a parentDomain list posts to each listed origin until its parent answers', () => {
    const parent = { postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    const app = makeApp({ enabled: true, parentDomain: LIST }, true)
    const setToken = jest.spyOn(app.session, 'setSessionToken')
    const assign = { line: ASSIGN, id: 1, token: 'tok' }

    app.postToParent({ line: SIGNAL })
    expect(targets(parent.postMessage)).toEqual(['https://a.example.com', 'https://b.example.com'])

    app.parentCrossDomainFrameListener({ source: parent, origin: 'https://c.example.com', data: assign })
    expect(setToken).not.toHaveBeenCalled()
    app.parentCrossDomainFrameListener({ source: parent, origin: 'https://b.example.com', data: assign })
    expect(setToken).toHaveBeenCalledWith('tok', 'key')

    parent.postMessage.mockClear()
    app.postToParent({ line: SIGNAL })
    expect(targets(parent.postMessage)).toEqual(['https://b.example.com'])
  })

  test('a child with a parentDomain list posts only to a listed referrer', () => {
    const parent = { postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    jest.spyOn(document, 'referrer', 'get').mockReturnValue('https://b.example.com/app/page')
    const app = makeApp({ enabled: true, parentDomain: LIST }, true)

    app.postToParent({ line: SIGNAL })
    expect(targets(parent.postMessage)).toEqual(['https://b.example.com'])
  })

  test('a child whose ancestor origin is hidden tries each listed origin', () => {
    const parent = { postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    Object.defineProperty(window.location, 'ancestorOrigins', { value: ['null'], configurable: true })
    try {
      const app = makeApp({ enabled: true, parentDomain: LIST }, true)
      app.postToParent({ line: SIGNAL })
      expect(targets(parent.postMessage)).toEqual(['https://a.example.com', 'https://b.example.com'])
    } finally {
      delete (window.location as any).ancestorOrigins
    }
  })

  test('a child embedded by an origin it does not list posts nothing', () => {
    const parent = { postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    Object.defineProperty(window.location, 'ancestorOrigins', {
      value: ['https://c.example.com'],
      configurable: true,
    })
    try {
      const app = makeApp({ enabled: true, parentDomain: LIST }, true)
      app.postToParent({ line: SIGNAL })
      expect(parent.postMessage).not.toHaveBeenCalled()
    } finally {
      delete (window.location as any).ancestorOrigins
    }
  })
})

describe('crossdomain child frames follow the level of their iframe on the parent page', () => {
  const ORIGIN = 'https://pay.example.com'
  const FRAME_ID = 7
  let app: any
  let source: any

  beforeEach(() => {
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(global as any).Worker = class {
      postMessage() {}
      terminate() {}
      addEventListener() {}
    }
    app = makeApp({ enabled: true })
    jest.spyOn(app, 'active').mockReturnValue(true)
    jest.spyOn(app, 'waitStarted').mockReturnValue(Promise.resolve(true))
    source = childWindow()
    const frame = { contentWindow: source }
    app.pageFrames = [frame]
    jest
      .spyOn(app.nodes, 'getID')
      .mockImplementation((n: any) => (n === frame ? FRAME_ID : undefined))
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  const fromChild = (data: Record<string, any>) =>
    app.crossDomainIframeListener({ currentTarget: window, source, origin: ORIGIN, data: { context: 'c', ...data } })
  const sentToChild = (line: string) =>
    source.postMessage.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m.line === line)
  const batch = (level?: SanitizeLevel) =>
    fromChild({ line: BATCH, messages: [[Type.SetNodeData, 1, 'card 4111']], level })
  const settle = () => new Promise((r) => setTimeout(r, 0))

  test('the child of a masked iframe gets its level, the child of a hidden one is not enrolled', async () => {
    app.sanitizer.setLevel(FRAME_ID, SanitizeLevel.Obscured)
    fromChild({ line: SIGNAL })
    await settle()
    expect(sentToChild(ASSIGN)).toEqual([
      expect.objectContaining({ id: FRAME_ID, level: SanitizeLevel.Obscured }),
    ])

    app.sanitizer.setLevel(FRAME_ID, SanitizeLevel.Hidden)
    fromChild({ line: SIGNAL, context: 'd' })
    await settle()
    expect(sentToChild(ASSIGN)).toHaveLength(1)
  })

  test('batches of a hidden iframe are dropped, a child masked after it joined starts over', () => {
    batch(SanitizeLevel.Plain)
    expect(app.messages).toHaveLength(1)

    app.sanitizer.setLevel(FRAME_ID, SanitizeLevel.Obscured)
    batch(SanitizeLevel.Plain)
    expect(app.messages).toHaveLength(1)
    expect(sentToChild(START)).toEqual([
      expect.objectContaining({ id: FRAME_ID, level: SanitizeLevel.Obscured }),
    ])
    batch(SanitizeLevel.Obscured)
    expect(app.messages).toHaveLength(2)

    app.sanitizer.setLevel(FRAME_ID, SanitizeLevel.Hidden)
    batch(SanitizeLevel.Obscured)
    batch()
    expect(app.messages).toHaveLength(2)

    // an iframe that is not recorded (next core: under a hidden ancestor)
    app.sanitizer.setLevel(FRAME_ID, SanitizeLevel.Plain)
    app.nodes.getID.mockReturnValue(undefined)
    batch(SanitizeLevel.Plain)
    expect(app.messages).toHaveLength(2)
  })

  test('a child records at the level it was given and reports it with its batches', () => {
    const parent = { postMessage: jest.fn() }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parent as any)
    const child = makeApp({ enabled: true }, true)
    const fromParent = (data: Record<string, any>) =>
      child.parentCrossDomainFrameListener({ source: parent, origin: ORIGIN, data })
    fromParent({ line: ASSIGN, id: FRAME_ID, token: 'tok', level: SanitizeLevel.Obscured })
    // a late answer to an earlier signal doesn't change the level of a running recording
    jest.spyOn(child, 'active').mockReturnValue(true)
    fromParent({ line: ASSIGN, id: FRAME_ID, token: 'tok', level: SanitizeLevel.Plain })
    child.messages.push([Type.SetNodeData, 1, '**** ****'])
    child._nCommit()
    expect(parent.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ line: BATCH, level: SanitizeLevel.Obscured }),
      '*',
    )
  })
})

describe('stopping a crossdomain parent', () => {
  const POLL = 'hello-how-are-you-im-under-the-water-please-help-me'
  const KILL = 'stop tracker inside frame'

  beforeEach(() => {
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(global as any).Worker = class {
      postMessage() {}
      terminate() {}
      addEventListener() {}
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('the kill gets past a start still queued for an iframe that was removed', () => {
    const app = makeApp({ enabled: true })
    const source = childWindow()
    app.trackedFrames = ['gone', 'c']
    app.frameLastSeen.set('gone', Date.now() - 5000)
    app.frameLastSeen.set('c', Date.now())
    app.pollingQueue = { order: [START], [START]: ['gone'] }
    app.activityState = 2 // Active

    app.stop()
    app.crossDomainIframeListener({
      currentTarget: window,
      source,
      origin: 'https://child.example',
      data: { line: POLL, context: 'c' },
    })

    expect(source.postMessage).toHaveBeenCalledWith({ line: KILL }, 'https://child.example')
  })
})

describe('restarting a crossdomain parent', () => {
  const POLL = 'hello-how-are-you-im-under-the-water-please-help-me'
  const FRAME_ID = 5
  let parent: any
  let child: any
  let observed: any

  const poll = () => child.postToParent({ line: POLL, context: child.contextId })
  const wait = () => jest.advanceTimersByTimeAsync(300)

  beforeEach(() => {
    jest.useFakeTimers()
    ;(global as any).IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.fetch = jest.fn(async () => ({
      status: 200,
      json: async () => ({ token: 'tok', userUUID: 'u', sessionID: 's', delay: 0, beaconSizeLimit: 1000 }),
      text: async () => '',
    })) as any
    const options = {
      ingestPoint: 'https://ingest.test',
      __debug_report_edp: null,
      crossdomain: { enabled: true },
    } as any

    parent = new App('key', undefined, options, () => {}, false) as any
    parent.worker = { postMessage() {}, terminate() {} }
    parent.allowAppStart()
    jest.spyOn(parent.observer, 'observe').mockImplementation(() => {})
    jest.spyOn(parent.ticker, 'start').mockImplementation(() => {})

    // the two windows talk through each other's listeners
    const childWin = {
      parent: window,
      postMessage: (data: any) =>
        child.parentCrossDomainFrameListener({ source: parentWin, origin: 'https://parent.example', data }),
    }
    const parentWin = {
      postMessage: (data: any) =>
        parent.crossDomainIframeListener({ currentTarget: window, source: childWin, origin: 'https://child.example', data }),
    }
    jest.spyOn(window, 'parent', 'get').mockReturnValue(parentWin as any)
    child = new App('key', undefined, options, () => {}, true) as any
    // polled by hand below
    clearInterval(child.childPollingInterval)
    observed = jest.spyOn(child.observer, 'crossdomainObserve').mockImplementation(() => {})
    jest.spyOn(child.ticker, 'start').mockImplementation(() => {})

    jest.spyOn(parent, 'checkNodeId').mockResolvedValue(FRAME_ID)
    jest.spyOn(parent, 'frameOf').mockReturnValue({ contentWindow: childWin })
  })

  afterEach(() => {
    child.stop()
    parent.stop()
    jest.clearAllTimers()
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const startBoth = async () => {
    void parent.start()
    await wait()
    void child.start()
    await wait()
    expect(child.active()).toBe(true)
    expect(observed).toHaveBeenCalledTimes(1)
  }

  test('a child stopped with its parent starts again and re-attaches when the parent starts again', async () => {
    await startBoth()

    parent.stop()
    poll()
    expect(child.active()).toBe(false)

    void parent.start()
    await wait()
    poll()
    await wait()
    expect(child.active()).toBe(true)
    expect(observed).toHaveBeenCalledTimes(2)
    expect(observed.mock.calls[1][0]).toBe(FRAME_ID)
  })

  test('a child ends in the state of the last parent start, whatever was queued between its polls', async () => {
    await startBoth()
    parent.stop()
    poll()

    void parent.start()
    await wait()
    parent.stop()
    void parent.start()
    await wait()
    poll()
    await wait()
    poll()
    await wait()

    expect(parent.active()).toBe(true)
    expect(child.active()).toBe(true)
  })

  test("a child's first start joins the session of the parent", async () => {
    const stored = new Map<string, string>()
    child.sessionStorage = {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    }
    await startBoth()
    const starts = (window.fetch as any).mock.calls.filter(([url]: any[]) => url.endsWith('/start'))
    expect(JSON.parse(starts[1][1].body).token).toBe('tok')
  })

  test('id blocks of frames that are gone are used again, never one of a live frame', async () => {
    await startBoth()
    const signal = (context: string) =>
      parent.crossDomainIframeListener({
        currentTarget: window,
        source: { parent: window, postMessage() {} },
        origin: 'https://child.example',
        data: { line: 'tracker inside a child iframe', context },
      })
    for (let i = 0; i < 200; i++) {
      signal(`gone-${i}`)
      poll()
      await jest.advanceTimersByTimeAsync(250)
    }
    const live = parent.frameAlloc.get(child.contextId).order
    const recent = [...Array(5)].map((_, i) => parent.frameAlloc.get(`gone-${195 + i}`).order)
    expect(new Set([live, ...recent]).size).toBe(6)
  })
})
