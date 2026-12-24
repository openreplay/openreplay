import type {
  FromWorkerData,
  Options as WebworkerOptions,
  ToWorkerData,
} from '../../common/interaction.js'
import { outageDelay } from '../../common/retry.js'
import AttributeSender from '../modules/attributeSender.js'
import { sanitizeCapture, type CaptureSanitizer } from './captureSanitizer.js'
import ConditionsManager from '../modules/conditionsManager.js'
import type { Options as NetworkOptions } from '../modules/network.js'
import { deviceMemory, jsHeapSizeLimit } from '../modules/performance.js'
import TagWatcher, { WATCHED_TAGS_KEY } from '../modules/tagWatcher.js'
import type TagMatcher from '../modules/tagMatcher.js'
import {
  adjustTimeOrigin,
  canAccessIframe,
  createEventListener,
  deleteEventListener,
  frameStorage,
  generateRandomId,
  getTimezone,
  IN_BROWSER,
  now,
  requestIdleCb,
  simpleMerge,
} from '../utils.js'
import CanvasRecorder, { watchCanvasContexts } from './canvas.js'
import { hasTag } from './guards.js'
import Logger, { ILogLevel, LogLevel } from './logger.js'
import Message, {
  ConsoleLog,
  CreateElementNode,
  CreateIFrameDocument,
  Metadata,
  TabChange,
  TabData,
  TagTrigger,
  Timestamp,
  Type as MType,
  UserID,
  WSChannel,
} from './messages.gen.js'
import Nodes from './nodes/index.js'
import NextNodes from './nodes/next_nodes.js'
import { MASK_LEVEL, MASK_ORDER, pack } from './nodes/idSeq.js'
import { setSheetIDBase } from '../modules/constructedStyleSheets.js'
import { setFakeTextIDBase } from './observer/cssInliner.js'
import type { Options as ObserverOptions } from './observer/top_observer.js'
import Observer, { InlineCssMode } from './observer/top_observer.js'
import NextObserver from './observer/next_observer.js'
import type { Options as SanitizerOptions } from './sanitizer.js'
import Sanitizer, { SanitizeLevel, MASK_KEY } from './sanitizer.js'
import { defaultUrlSanitizer } from '../modules/viewport.js'
import type { Options as ViewportOptions } from '../modules/viewport.js'
import type { Options as SessOptions } from './session.js'
import Session from './session.js'
import Ticker from './ticker.js'
import { MaintainerOptions } from './nodes/maintainer.js'
export { InlineCssMode } from './observer/top_observer.js'

interface TypedWorker extends Omit<Worker, 'postMessage'> {
  postMessage(data: ToWorkerData): void
}

// TODO: Unify and clearly describe options logic
export interface StartOptions {
  userID?: string
  metadata?: Record<string, string>
  forceNew?: boolean
  sessionHash?: string
  assistOnly?: boolean
  /**
   * @deprecated We strongly advise to use .start().then instead.
   *
   * This method is kept for snippet compatibility only
   * */
  startCallback?: (result: StartPromiseReturn) => void
}

interface OnStartInfo {
  sessionID: string
  sessionToken: string
  userUUID: string
}

/**
 * this value is injected during build time via rollup
 * */
// @ts-ignore
const workerBodyFn = global.WEBWORKER_BODY
const CANCELED = 'canceled' as const
const bufferStorageKey = 'or_buffer_1'

type SuccessfulStart = OnStartInfo & {
  success: true
}
type UnsuccessfulStart = {
  reason: typeof CANCELED | string
  success: false
}

type RickRoll = {
  source: string
  context: string
  projectKey: string
} & (
  | {
      line: 'never-gonna-give-you-up'
    }
  | {
      line: 'never-gonna-let-you-down'
      token: string
      version?: string
    }
  | {
      line: 'never-gonna-run-around-and-desert-you'
      token: string
      version?: string
    }
  | {
      line: 'reset-your-session-please'
      token: string
    }
)

const UnsuccessfulStart = (reason: string): UnsuccessfulStart => ({ reason, success: false })
const SuccessfulStart = (body: OnStartInfo): SuccessfulStart => ({ ...body, success: true })
export type StartPromiseReturn = SuccessfulStart | UnsuccessfulStart

type StartCallback = (i: OnStartInfo) => void
type CommitCallback = (messages: Array<Message>) => void

enum ActivityState {
  NotActive,
  Starting,
  Active,
  ColdStart,
}

type AppOptions = {
  captureSanitizer?: CaptureSanitizer
  revID: string
  urls?: Partial<ViewportOptions>
  node_id: string
  session_reset_key: string
  session_token_key: string
  session_pageno_key: string
  session_tabid_key: string
  local_uuid_key: string
  ingestPoint: string
  resourceBaseHref: string | null // resourceHref?
  __is_snippet: boolean
  __debug_report_edp: string | null
  __debug__?: ILogLevel
  __local_debug?: boolean
  localStorage: Storage | null
  sessionStorage: Storage | null
  forceSingleTab?: boolean
  /**
   * When a page is restored from the browser's back-forward cache (bfcache),
   * the tracker resumes the existing session if it was frozen for less than this
   * many milliseconds, and starts a fresh session otherwise (the previous one has
   * likely gone stale server-side). Set to 0 to always restart on restore.
   * @default 1800000 (30 min)
   */
  bfcacheRestartThreshold?: number
  /** Sometimes helps to prevent session breaking due to dict reset */
  disableStringDict?: boolean
  assistSocketHost?: string
  canvas: {
    disableCanvas?: boolean
    /**
     * If you expect HI-DPI users mostly, this will render canvas
     * in 1:1 pixel ratio
     * */
    fixedCanvasScaling?: boolean
    __save_canvas_locally?: boolean
    /**
     * Use with care since it hijacks one frame each time it captures
     * snapshot for every canvas
     * */
    useAnimationFrame?: boolean
    /**
     * Use webp unless it produces too big images
     * @default webp
     * */
    fileExt?: 'webp' | 'png' | 'jpeg' | 'avif'
  }
  crossdomain?: {
    /**
     * @default false
     * */
    enabled?: boolean
    /**
     * iframe only: origin of the page embedding this one, or a list of them.
     * The iframe posts only to that origin and takes commands only from it.
     * @default '*'
     * */
    parentDomain?: string | string[]
    /**
     * parent page only: origins of the child iframes allowed to join this session,
     * e.g. ['https://widget.example.com']. Any child iframe on the page when omitted.
     * */
    childDomains?: string[]
  }

  network?: Partial<NetworkOptions>
  /**
   * use this flag to force angular detection to be offline
   *
   * basically goes around window.Zone api changes to mutation observer
   * and event listeners
   * */
  forceNgOff?: boolean
  /**
   * This option is used to change how tracker handles potentially detached nodes
   *
   * defaults here are tested and proven to be lightweight and easy on cpu
   *
   * consult the docs before changing it
   * */
  nodes?: {
    maintainer: Partial<MaintainerOptions>
  }
  /**
   * DOM core that tracks node liveness structurally instead of with an id map and
   * a periodic Maintainer, uses a single MutationObserver for all documents and shadow roots.
   * Same recording format. Set to `false` to use the previous core.
   * @default true
   * */
  nextObserver?: boolean
} & WebworkerOptions &
  SessOptions

export type Options = AppOptions & ObserverOptions & SanitizerOptions

// TODO: use backendHost only
export const DEFAULT_INGEST_POINT = 'https://api.openreplay.com/ingest'

const delay = (ms: number) => new Promise((res) => setTimeout(res, ms))
const postJSON = (url: string, body: unknown) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const proto = {
  // ask if there are any tabs alive
  ask: 'never-gonna-give-you-up',
  // response from another tab
  resp: 'never-gonna-let-you-down',
  // regenerating id (copied other tab)
  reg: 'never-gonna-run-around-and-desert-you',
  iframeSignal: 'tracker inside a child iframe',
  iframeId: 'getting node id for child iframe',
  iframeBatch: 'batch of messages from an iframe window',
  parentAlive: 'signal that parent is live',
  killIframe: 'stop tracker inside frame',
  startIframe: 'start tracker inside frame',
  // child -> parent, and back with the answer: node id block for a frame inside the child
  frameOrder: 'node id block for a nested iframe',
  // child -> parent: once-per-minute encoded debug snapshot from inside an iframe
  iframeDebug: 'iframe debug snapshot',
  // checking updates
  polling: 'hello-how-are-you-im-under-the-water-please-help-me',
  // happens if tab is old and has outdated token but
  // not communicating with backend to update it (for whatever reason)
  reset: 'reset-your-session-please',
} as const

const toOrigin = (domain: string): string | null => {
  try {
    return new URL(domain).origin
  } catch {
    return null
  }
}

/**
 * Target origins for posts to the parent: the embedding page's origin when it is allowed,
 * none when it is known and not allowed. When it is unknown (no ancestorOrigins, or "null"
 * under a no-referrer policy) and the referrer doesn't tell, every allowed origin is tried
 * until the parent answers.
 */
const parentTargets = (origins: Set<string> | null): string[] => {
  if (!origins) return ['*']
  const ancestor = window.location.ancestorOrigins?.[0]
  if (ancestor && ancestor !== 'null') return origins.has(ancestor) ? [ancestor] : []
  const referrer = document.referrer ? toOrigin(document.referrer) : null
  return referrer && origins.has(referrer) ? [referrer] : [...origins]
}

/** sandboxed frames report origin 'null' and can only be reached with '*' */
const replyTarget = (event: MessageEvent): string =>
  event.origin && event.origin !== 'null' ? event.origin : '*'

/** reverse map proto value -> short readable key, for the crossdomain debug log */
const protoLabel: Record<string, string> = Object.fromEntries(
  Object.entries(proto).map(([k, v]) => [v, k]),
)

export default class App {
  readonly nodes: Nodes
  readonly ticker: Ticker
  readonly projectKey: string
  readonly sanitizer: Sanitizer
  // Registered by input/img/canvas to re-emit a node when its level changes.
  private readonly resanitizeCallbacks: Array<(node: Node, id: number) => void> = []
  readonly debug: Logger
  readonly notify: Logger
  readonly session: Session
  readonly localStorage: Storage
  readonly sessionStorage: Storage
  private readonly messages: Array<Message> = []
  /**
   * we need 2 buffers, so we don't lose anything
   * @read coldStart implementation
   * */
  private bufferedMessages1: Array<Message> = []
  private readonly bufferedMessages2: Array<Message> = []
  /* private */
  readonly observer: Observer // non-private for attachContextCallback
  private readonly startCallbacks: Array<StartCallback> = []
  private readonly stopCallbacks: Array<() => any> = []
  private readonly commitCallbacks: Array<CommitCallback> = []
  public readonly captureSanitizer?: CaptureSanitizer
  private captureBase?: { original: string; approved: string | null }
  public readonly options: Options
  public readonly networkOptions?: Partial<NetworkOptions>
  private readonly revID: string
  private activityState: ActivityState = ActivityState.NotActive
  private readonly version = 'TRACKER_VERSION' // TODO: version compatability check inside each plugin.
  private worker?: TypedWorker
  private disposed = false

  isDisposed(): boolean {
    return this.disposed
  }

  public attributeSender: AttributeSender
  public socketMode = false
  /**
   * Recording batches skip the network and go to commit callbacks only (tracker-assist `singleStream`).
   * Unlike `socketMode` the session stays recorded: the worker stays authorised and gets keepalives.
   */
  public networkPaused = false
  private bc: BroadcastChannel | null = null
  private readonly contextId: string
  /** child: sent to the parent window only, so whoever answers with it can read that window */
  private readonly frameKey = generateRandomId(16)
  /** child side: origins from crossdomain.parentDomain, null when '*' or unset */
  private readonly parentOrigins: Set<string> | null
  private parentTargets: string[]
  /** parent side: crossdomain.childDomains as origins, null when any child is allowed */
  private readonly childOrigins: Set<string> | null
  private canvasRecorder: CanvasRecorder | null = null
  private conditionsManager: ConditionsManager | null = null
  private readonly tagWatcher: TagWatcher

  get tagMatcher(): TagMatcher {
    return this.tagWatcher.matcher
  }

  private canStart = false
  private stopEpoch = 0
  private workerRestartEpoch: number | null = null
  /** the last start request got no answer, or one that asks to come back later */
  private ingestDown = false
  private rootId: number | null = null
  /** child: level of our <iframe> on the parent page, which our document inherits */
  private rootLevel: SanitizeLevel = SanitizeLevel.Plain
  private pageFrames: HTMLIFrameElement[] = []
  private frameOderNumber = 0
  /** the <iframe> and the id block this recording was started with: the parent may assign new ones since */
  private recordedAs: { host?: number; order?: number } = {}
  private frameLevel = 0
  private emptyBatchCounter = 0
  private lastHiddenAt: number | null = null

  constructor(
    projectKey: string,
    sessionToken: string | undefined,
    options: Partial<Options>,
    private readonly signalError: (error: string, apis: string[]) => void,
    public readonly insideIframe: boolean,
  ) {
    this.contextId = Math.random().toString(36).slice(2)
    this.projectKey = projectKey

    this.networkOptions = options.network
    this.captureSanitizer = options.captureSanitizer

    const defaultOptions: Options = {
      revID: '',
      node_id: '__openreplay_id',
      session_token_key: '__openreplay_token',
      session_pageno_key: '__openreplay_pageno',
      session_reset_key: '__openreplay_reset',
      session_tabid_key: '__openreplay_tabid',
      local_uuid_key: '__openreplay_uuid',
      ingestPoint: DEFAULT_INGEST_POINT,
      resourceBaseHref: null,
      __is_snippet: false,
      __debug_report_edp: null,
      __debug__: LogLevel.Silent,
      __local_debug: false,
      localStorage: null,
      sessionStorage: null,
      forceSingleTab: false,
      bfcacheRestartThreshold: 30 * 60 * 1000,
      assistSocketHost: '',
      captureIFrames: true,
      obscureTextEmails: false,
      obscureTextNumbers: false,
      disableStringDict: false,
      crossdomain: {
        parentDomain: '*',
      },
      canvas: {
        disableCanvas: false,
        fixedCanvasScaling: false,
        __save_canvas_locally: false,
        useAnimationFrame: false,
      },
      forceNgOff: false,
      inlineCss: InlineCssMode.Unset,
      disableSprites: false,
      disableThrottling: false,
    }
    this.options = simpleMerge(defaultOptions, options)
    const parentDomains = [this.options.crossdomain?.parentDomain ?? []].flat()
    this.parentOrigins =
      parentDomains.length && !parentDomains.includes('*')
        ? new Set(parentDomains.map(toOrigin).filter((o): o is string => !!o))
        : null
    this.parentTargets = insideIframe ? parentTargets(this.parentOrigins) : []
    const childDomains = this.options.crossdomain?.childDomains
    this.childOrigins = childDomains?.length
      ? new Set(childDomains.map((d) => toOrigin(d) ?? d))
      : null

    if (
      !this.insideIframe &&
      !this.options.forceSingleTab &&
      globalThis &&
      'BroadcastChannel' in globalThis
    ) {
      const host = location.hostname.split('.').slice(-2).join('_')
      this.bc = new BroadcastChannel(`rick_${host}`)
    } else if (this.options.forceSingleTab) {
      this.allowAppStart()
    }

    this.revID = this.options.revID
    this.localStorage =
      this.options.localStorage ??
      (insideIframe ? frameStorage('localStorage') : window.localStorage)
    this.sessionStorage =
      this.options.sessionStorage ??
      (insideIframe ? frameStorage('sessionStorage') : window.sessionStorage)
    this.sanitizer = new Sanitizer({ app: this, options })
    const nodesOptions = {
      node_id: this.options.node_id,
      forceNgOff: Boolean(options.forceNgOff),
      maintainer: this.options.nodes?.maintainer,
      onIdSpaceExhausted: this.ignoreThisFrame,
      // ids are never reused, so a removed node's level would otherwise stay forever
      onUnregister: (id: number) => this.sanitizer.setLevel(id, SanitizeLevel.Plain),
    }
    // the next core indexes nodes and listeners through WeakRef; without it, the previous core
    if (this.options.nextObserver !== false && typeof WeakRef === 'function') {
      if (options.nextObserver === undefined && !insideIframe) {
        console.warn(
          'OpenReplay: the tracker now records the page with the new DOM observer by default. ' +
            'If replays look broken or the page slows down, set `nextObserver: false` in the tracker options ' +
            'to switch back to the previous one, and please report it at https://github.com/openreplay/openreplay/issues',
        )
      }
      // same public surface as Nodes/TopObserver, see next_observer.ts
      this.nodes = new NextNodes(nodesOptions) as unknown as Nodes
      this.observer = new NextObserver({ app: this, options }) as unknown as Observer
    } else {
      this.nodes = new Nodes(nodesOptions)
      this.observer = new Observer({ app: this, options })
    }
    if (IN_BROWSER && !this.captureSanitizer && !this.options.canvas.disableCanvas) {
      // WebGL canvases are captured on draw; that needs their contexts from creation on
      watchCanvasContexts(window)
      this.observer.attachContextCallback(watchCanvasContexts)
    }
    if (
      this.options.crossdomain?.enabled &&
      !this.captureSanitizer &&
      typeof WeakRef === 'function'
    ) {
      this.nodes.attachNodeCallback((node) => {
        if (!hasTag(node, 'iframe')) return
        this.recordedFrames.push(new WeakRef(node))
        this.nodes.attachNodeListener(node, 'load', this.onFrameLoad)
      })
      // cross-domain frames inside a same-origin iframe post to that iframe's window
      this.observer.attachContextCallback((context) =>
        context.addEventListener('message', this.crossDomainIframeListener),
      )
    }
    this.ticker = new Ticker(this)
    this.ticker.attach(() => this.commit())
    this.debug = new Logger(this.options.__debug__)
    if (this.captureSanitizer && !this.options.canvas.disableCanvas) {
      this.debug.warn('OpenReplay: canvas capture is disabled with captureSanitizer')
    }
    if (this.captureSanitizer && this.options.crossdomain?.enabled) {
      this.debug.warn('OpenReplay: cross-domain child capture is disabled with captureSanitizer')
    }
    this.session = new Session({ app: this, options: this.options })
    this.attributeSender = new AttributeSender({
      app: this,
      isDictDisabled: Boolean(this.options.disableStringDict || this.options.crossdomain?.enabled),
    })
    this.tagWatcher = new TagWatcher({
      sessionStorage: this.sessionStorage,
      errLog: this.debug.error,
      onTag: (tag) => this.send(TagTrigger(tag) as Message),
    })
    this.session.attachUpdateCallback(({ userID, metadata }) => {
      if (userID != null) {
        if (!userID || typeof userID !== 'string' || userID.trim().length === 0) {
          this.debug.warn('Invalid userID (must be type string), ignoring.')
          return
        }
        this.send(UserID(userID))
      }
      if (metadata != null) {
        Object.entries(metadata).forEach(([key, value]) => this.send(Metadata(key, value)))
      }
    })

    // @deprecated (use sessionHash on start instead)
    if (sessionToken != null) {
      this.applySessionHash(sessionToken)
    }

    if (this.insideIframe) {
      /**
       * listen for messages from parent window, so we can signal that we're alive
       * */
      window.addEventListener('message', this.parentCrossDomainFrameListener)
      window.addEventListener('message', this.crossDomainIframeListener)
      this.childPollingInterval = setInterval(() => {
        this.postToParent({
          line: proto.polling,
          context: this.contextId,
          nested: this.recentFrames(),
        })
      }, 250)
      // Child-only: once per minute, post an encoded snapshot of our own tracking state
      // (active?, token received, last comms) up to the parent so it lands in the replay.
      if (this.iframeDebugInterval) clearInterval(this.iframeDebugInterval)
      this.iframeDebugInterval = setInterval(this.emitIframeDebug, 60_000)
    } else {
      this.initWorker()
      if (this.options.crossdomain?.enabled && !this.captureSanitizer) {
        /**
         * if we get a signal from child iframes, we check for their node_id and send it back,
         * so they can act as if it was just a same-domain iframe
         * */
        window.addEventListener('message', this.crossDomainIframeListener)
        // Parent-only: once per minute, log an encoded snapshot of every tracked child
        // iframe and the freshness of our two-way comms, to debug iframes that go silent.
        if (this.xdomainDebugInterval) clearInterval(this.xdomainDebugInterval)
        this.xdomainDebugInterval = setInterval(this.emitCrossdomainDebug, 60_000)
      }
    }
    if (this.bc !== null) {
      const ask = () => {
        this.canStart = false
        this.bc?.postMessage({
          line: proto.ask,
          source: this.session.getTabId(),
          context: this.contextId,
          projectKey: this.projectKey,
        })
        this.startTimeout = setTimeout(() => {
          this.allowAppStart()
        }, 250)
      }
      ask()
      this.bc.onmessage = (ev: MessageEvent<RickRoll>) => {
        if (ev.data.context === this.contextId || this.projectKey !== ev.data.projectKey) {
          this.debug.log('same ctx event', ev)
          return
        }
        this.debug.log(ev)
        if (ev.data.line === proto.resp) {
          const sessionToken = ev.data.token
          this.session.setSessionToken(sessionToken, this.projectKey)
          this.adoptSessionVersion(ev.data.version)
          this.allowAppStart()
        }
        if (ev.data.line === proto.reg) {
          const sessionToken = ev.data.token
          this.session.regenerateTabId()
          this.session.setSessionToken(sessionToken, this.projectKey)
          this.adoptSessionVersion(ev.data.version)
          this.allowAppStart()
        }
        if (ev.data.line === proto.ask) {
          const token = this.session.getSessionToken(this.projectKey)
          if (token && this.bc) {
            this.bc.postMessage({
              line: ev.data.source === this.session.getTabId() ? proto.reg : proto.resp,
              token,
              version: this.getSessionVersionHash(),
              source: this.session.getTabId(),
              context: this.contextId,
              projectKey: this.projectKey,
            })
          }
        }
        if (ev.data.line === proto.reset) {
          const newToken = ev.data.token
          if (!newToken || newToken === this.session.getSessionToken(this.projectKey)) {
            return
          }
          this.debug.log('Received reset signal from another tab')
          this.session.setSessionToken(newToken, this.projectKey)
          this.restart()
        }
      }
      // a message to an open channel evicts a page from the back-forward cache
      const { name, onmessage } = this.bc
      window.addEventListener('pagehide', () => {
        this.bc?.close()
        this.bc = null
      })
      window.addEventListener('pageshow', (e) => {
        if (!e.persisted || this.disposed) return
        this.bc = new BroadcastChannel(name)
        this.bc.onmessage = onmessage
        ask()
      })
    }
  }

  /** used by child iframes for crossdomain only */
  parentActive = false
  /** child iframe that ran out of its node id block: silent for the rest of its lifetime */
  private frameIgnored = false
  private childPollingInterval: ReturnType<typeof setInterval> | null = null
  private ignoreThisFrame = () => {
    if (this.frameIgnored) return
    this.frameIgnored = true
    this.debug.error('OpenReplay: crossdomain iframe exhausted its node id space, ignoring it')
    if (this.childPollingInterval) {
      clearInterval(this.childPollingInterval)
      this.childPollingInterval = null
    }
    // deferred: we are inside a commit that is still walking nodes
    setTimeout(() => this.stop(false))
  }
  checkStatus = () => {
    return this.parentActive
  }

  /** child-side crossdomain debug state (only meaningful when insideIframe) */
  private lastTokenReceived: { tok: string; at: number } | null = null
  private lastParentMsgAt = 0
  private lastSentToParentAt = 0
  private iframeDebugInterval: ReturnType<typeof setInterval> | null = null
  /** stamp every outbound post to the parent window, for the child debug snapshot */
  private postToParent(message: Record<string, unknown>) {
    const keyed = { ...message, key: this.frameKey }
    for (const origin of this.parentTargets) window.parent.postMessage(keyed, origin)
    this.lastSentToParentAt = Date.now()
  }

  /**
   * Child-side counterpart of emitCrossdomainDebug: once per minute an iframe posts an
   * encoded snapshot of its own tracking state up to the parent, which records it as a
   * console log. Posted directly (not via this.send) so it is reported even when the
   * child is NOT active — an inactive/orphaned child is exactly what we want to catch.
   */
  private emitIframeDebug = () => {
    if (!this.insideIframe || !this.options.crossdomain?.enabled) return
    const now = Date.now()
    const rel = (t: number) => (t ? now - t : null)
    const payload = {
      ctx: this.contextId,
      active: this.active(),
      state: ActivityState[this.activityState],
      parentActive: this.parentActive,
      rootId: this.rootId,
      frameOrder: this.frameOderNumber,
      // when and what token we last received from the parent (token truncated)
      token: this.lastTokenReceived
        ? { tok: this.lastTokenReceived.tok, agoMs: now - this.lastTokenReceived.at }
        : null,
      // last two-way communication with the parent
      lastParentMsgAgoMs: rel(this.lastParentMsgAt),
      lastSentToParentAgoMs: rel(this.lastSentToParentAt),
    }
    const json = JSON.stringify(payload)
    let encoded: string
    try {
      encoded = btoa(json)
    } catch {
      encoded = json
    }
    try {
      this.postToParent({ line: proto.iframeDebug, context: this.contextId, debug: encoded })
    } catch (e) {
      this.debug.error('iframe debug post failed', e)
    }
  }
  parentCrossDomainFrameListener = (event: MessageEvent) => {
    const { data } = event
    // a frame inside a same-origin iframe is answered by the page around that iframe
    if (!data || (event.source !== window.parent && data.key !== this.frameKey)) return
    if (this.parentOrigins) {
      if (!this.parentOrigins.has(event.origin)) return
      this.parentTargets = [event.origin]
    }
    // Debug: remember the last time the parent talked to us.
    if (
      data.line === proto.startIframe ||
      data.line === proto.parentAlive ||
      data.line === proto.iframeId ||
      data.line === proto.killIframe
    ) {
      this.lastParentMsgAt = Date.now()
    }
    // the parent was discarded: so is this frame (a plain kill only stops it)
    if (data.line === proto.killIframe && data.discard === true) {
      this.discard()
      return
    }
    if (this.frameIgnored) {
      return
    }
    if (data.line === proto.startIframe) {
      try {
        if (this.active()) {
          this.stop()
        }
        if (data.token) {
          this.joinParentSession(data.token as string)
        }
        if (data.id !== undefined) {
          this.rootId = data.id
          this.rootLevel = data.level ?? SanitizeLevel.Plain
        }
        // a start in flight completes, with the node id set above
        if (this.activityState === ActivityState.Starting) return
        this.allowAppStart()
        void this.start()
      } catch (e) {
        console.error('children frame restart failed:', e)
      }
    }
    if (data.line === proto.frameOrder) {
      const assign = this.orderRequests.get(data.frame)
      if (typeof assign === 'function') assign(data.order)
    }
    if (data.line === proto.iframeId) {
      this.parentActive = true
      this.rootId = data.id
      if (!this.active()) this.rootLevel = data.level ?? SanitizeLevel.Plain
      this.joinParentSession(data.token as string)
      this.frameOderNumber = data.frameOrderNumber
      this.frameLevel = data.frameLevel
      this.parentGivesOrders = data.givesOrders === true
      this.debug.log('starting iframe tracking', data)
      this.allowAppStart()
    }
    if (data.line === proto.killIframe) {
      this.stop()
    }
  }

  private joinParentSession(token: string) {
    this.session.setSessionToken(token, this.projectKey)
    // without a version next to it the token counts as another tracker's, and a new session starts
    this.storeSessionVersion(this.getSessionVersionHash())
    this.lastTokenReceived = { tok: String(token).slice(-8), at: Date.now() }
  }

  trackedFrames: string[] = []
  /** every context that has been enrolled at least once, to tell an orphan (re-adopt) apart
   *  from a brand-new child still mid-enrollment (leave alone). */
  private everTrackedFrames: Set<string> = new Set()
  private frameLastSeen: Map<string, number> = new Map()
  /** crossdomain debug diagnostics, reported once per minute as an encoded console log */
  private frameOrigin: Map<string, string> = new Map()
  private frameAnyLastSeen: Map<string, number> = new Map()
  private frameBatchLastSeen: Map<string, number> = new Map()
  private frameLastSent: Map<string, { line: string; t: number }> = new Map()
  private xdomainDebugInterval: ReturnType<typeof setInterval> | null = null
  /** last time we re-adopted a given orphaned context, to avoid restart spam */
  private reAdoptCooldown: Map<string, number> = new Map()
  private readonly RE_ADOPT_COOLDOWN_MS = 2000

  /**
   * Stable, collision-free frame-order allocation. Node ids are partitioned by
   * (frameLevel, frameOrder) via pack() — every (level, order) owns its own id block, so
   * two simultaneously-live frames sharing an order at the same level corrupt each other's
   * node trees and one stops rendering. The previous `trackedFrames.findIndex+1` derived
   * order from a mutable array index, and pruneStaleFrames()'s .filter() shifts those
   * indices, so a newly enrolled frame could be handed an order still in use by a live
   * (but pruned) frame. We instead assign each context a persistent order, unique among all
   * non-recycled contexts at its level, freed only when the context is GC'd (truly gone).
   */
  private frameAlloc: Map<string, { order: number; level: number }> = new Map()
  private usedOrdersByLevel: Map<number, Set<number>> = new Map()
  private readonly orderRequests: Map<string, (order: number) => void> = new Map()
  /** false in the top page, and below a parent with an older tracker */
  private parentGivesOrders = false
  /** The top page hands out the orders, also for frames inside a child: a child only knows its own. */
  private frameOrder(ctx: string, level: number): Promise<number> {
    if (!this.parentGivesOrders || this.frameAlloc.has(ctx)) {
      return Promise.resolve(this.allocateFrameOrder(ctx, level))
    }
    return new Promise((resolve) => {
      this.orderRequests.set(ctx, (order) => {
        this.orderRequests.delete(ctx)
        this.frameAlloc.set(ctx, { order, level })
        resolve(order)
      })
      this.postToParent({ line: proto.frameOrder, context: this.contextId, frame: ctx, level })
    })
  }
  /** child: the frames below it that are alive, so that the top page keeps their orders */
  private recentFrames(): string[] {
    const since = Date.now() - 5000
    return [...this.frameAnyLastSeen].filter(([, seen]) => seen > since).map(([ctx]) => ctx)
  }
  private allocateFrameOrder(ctx: string, level: number): number {
    const existing = this.frameAlloc.get(ctx)
    if (existing !== undefined) return existing.order
    let used = this.usedOrdersByLevel.get(level)
    if (!used) {
      used = new Set()
      this.usedOrdersByLevel.set(level, used)
    }
    let order = -1
    for (let n = 1; n <= MASK_ORDER; n++) {
      if (!used.has(n)) {
        order = n
        break
      }
    }
    if (order === -1) {
      // Overflow (>127 live frames at one level): evict the least-recently-seen context at
      // this level that is not currently tracked, and reuse its slot rather than failing.
      this.pruneStaleFrames()
      let lru: string | null = null
      let lruSeen = Infinity
      const trackedSet = new Set(this.trackedFrames)
      this.frameAlloc.forEach((alloc, c) => {
        if (alloc.level !== level || trackedSet.has(c)) return
        const seen = this.frameAnyLastSeen.get(c) ?? 0
        if (seen < lruSeen) {
          lruSeen = seen
          lru = c
        }
      })
      if (lru !== null) {
        order = this.frameAlloc.get(lru)!.order
        this.frameAlloc.delete(lru)
        this.debug.log('OR: frame order space exhausted, evicting', lru, 'for', ctx)
      } else {
        order = MASK_ORDER
        this.debug.error('OR: frame order overflow, reusing max order for', ctx)
      }
    }
    used.add(order)
    this.frameAlloc.set(ctx, { order, level })
    return order
  }
  private freeFrameOrder(ctx: string) {
    const alloc = this.frameAlloc.get(ctx)
    if (!alloc) return
    this.frameAlloc.delete(ctx)
    this.usedOrdersByLevel.get(alloc.level)?.delete(alloc.order)
  }
  private readonly FRAME_STALE_MS = 1500
  private pruneStaleFrames() {
    const staleAfter = Date.now() - this.FRAME_STALE_MS
    this.trackedFrames = this.trackedFrames.filter((ctx) => {
      const last = this.frameLastSeen.get(ctx)
      if (last !== undefined && last >= staleAfter) return true
      this.frameLastSeen.delete(ctx)
      return false
    })
  }

  /** records the last command/signal we posted to a given child iframe context (debug) */
  private replyToFrame(event: MessageEvent, message: Record<string, unknown>) {
    // @ts-ignore
    event.source?.postMessage({ ...message, key: event.data.key }, replyTarget(event))
  }
  private recordSentToFrame(ctx: string | undefined, line: string) {
    if (!ctx) return
    this.frameLastSent.set(ctx, { line: protoLabel[line] ?? line, t: Date.now() })
  }

  /**
   * Self-heal for the "kill-then-prune orphan" race: a live child can fall out of
   * `trackedFrames` (its 250ms poll was delayed past FRAME_STALE_MS during the parent's
   * stop/start NotActive gap, so pruneStaleFrames evicted it). It keeps polling but the
   * only re-enrollment path is an `iframeSignal`, which a stopped/active-but-orphaned
   * child never re-emits — so it would record nothing forever. When we (the parent) are
   * active and see a poll from an un-tracked context, push a `startIframe` so the child
   * restarts, re-runs the full handshake and re-observes with a fresh rootId. Cooldowned
   * so we don't spam restarts during the child's start window.
   */
  private reAdoptOrphanFrame(event: MessageEvent, ctx: string) {
    const now = Date.now()
    const last = this.reAdoptCooldown.get(ctx) ?? 0
    if (now - last < this.RE_ADOPT_COOLDOWN_MS) return
    this.reAdoptCooldown.set(ctx, now)
    const message: Record<string, any> = {
      line: proto.startIframe,
      token: this.session.getSessionToken(this.projectKey),
    }
    const targetFrame = this.frameOf(event.source)
    if (targetFrame) {
      const nodeId = this.nodes.getID(targetFrame)
      if (nodeId !== undefined) {
        if (this.sanitizer.isHidden(nodeId)) return
        message.id = nodeId
        message.level = this.sanitizer.getLevel(nodeId)
      }
    }
    this.replyToFrame(event, message)
    this.recordSentToFrame(ctx, proto.startIframe)
    this.debug.log('Re-adopting orphaned crossdomain iframe', ctx)
  }

  /** every recorded iframe, also in shadow roots and same-origin iframes */
  private recordedFrames: WeakRef<HTMLIFrameElement>[] = []
  private frameOf(source: MessageEventSource | null): HTMLIFrameElement | undefined {
    let frame = this.pageFrames.find((f) => f.contentWindow === source)
    if (!frame) {
      this.recordedFrames = this.recordedFrames.filter((ref) => ref.deref()?.isConnected)
      this.pageFrames = [
        ...Array.from(document.querySelectorAll('iframe')),
        ...this.recordedFrames.map((ref) => ref.deref() as HTMLIFrameElement),
      ]
      frame = this.pageFrames.find((f) => f.contentWindow === source)
    }
    return frame
  }

  /** per iframe window: the child recorded last, and when any was heard */
  private readonly frameChild: WeakMap<object, { ctx: string; seen: number }> = new WeakMap()
  /** A frame that moves on to a page without a tracker would go on showing its last recorded page. */
  private onFrameLoad = (e: Event) => {
    const frame = e.target as HTMLIFrameElement
    const child = frame.contentWindow && this.frameChild.get(frame.contentWindow)
    if (!child) return
    const loadedAt = Date.now()
    const check = () => {
      if (child.seen >= loadedAt) return
      if (document.hidden) {
        // the timers of a hidden page are too slow to tell
        document.addEventListener('visibilitychange', () => setTimeout(check, 5000), { once: true })
        return
      }
      const id = this.nodes.getID(frame)
      const alloc = this.frameAlloc.get(child.ctx)
      if (id === undefined || !alloc || canAccessIframe(frame)) return
      this.frameChild.delete(frame.contentWindow as Window)
      const root = pack(alloc.level, alloc.order, 0)
      this.send(CreateIFrameDocument(id, root))
      this.send(CreateElementNode(root + 1, root, 0, 'HTML', false))
    }
    setTimeout(check, 5000)
  }

  /**
   * Once per minute: emit an encoded console log from the parent tracker describing every
   * tracked child iframe and the freshness of our two-way communication with it. Lets us
   * see in replay which crossdomain iframe went silent and on which leg of the handshake.
   */
  private forgetFrame(ctx: string) {
    this.frameOrigin.delete(ctx)
    this.frameLastSeen.delete(ctx)
    this.frameAnyLastSeen.delete(ctx)
    this.frameBatchLastSeen.delete(ctx)
    this.frameLastSent.delete(ctx)
    this.reAdoptCooldown.delete(ctx)
    this.everTrackedFrames.delete(ctx)
    this.freeFrameOrder(ctx)
  }
  /** An embedded page can send any number of context names: makes room for a new one, unless all are in use. */
  private hasRoomForFrame(ctx: string): boolean {
    if (this.frameAnyLastSeen.has(ctx) || this.frameAnyLastSeen.size < 1000) return true
    const staleAfter = Date.now() - this.FRAME_STALE_MS
    for (const [known, seen] of this.frameAnyLastSeen) {
      if (seen > staleAfter) continue
      this.forgetFrame(known)
      return true
    }
    return false
  }
  /** drop debug entries for contexts we have neither heard from nor messaged in this long */
  private readonly XDOMAIN_DEBUG_RETENTION_MS = 10 * 60_000
  private emitCrossdomainDebug = () => {
    if (this.insideIframe || !this.options.crossdomain?.enabled || !this.active()) return
    const now = Date.now()
    const rel = (t: number | undefined) => (t === undefined ? null : now - t)
    // Report the union of currently-tracked frames and every context we have any debug
    // record for: a frame that broke and stopped polling gets pruned from trackedFrames,
    // but it is exactly the one we want to surface (with a large lastAnyMsgAgoMs).
    const tracked = new Set(this.trackedFrames)
    const contexts = new Set<string>([
      ...this.trackedFrames,
      ...this.frameAnyLastSeen.keys(),
      ...this.frameLastSent.keys(),
    ])
    const frames = Array.from(contexts).map((ctx, i) => {
      const sent = this.frameLastSent.get(ctx)
      const alloc = this.frameAlloc.get(ctx)
      return {
        // the actual allocated (level, order) node-id partition, else an enumeration index
        n: alloc ? alloc.order : i + 1,
        level: alloc ? alloc.level : null,
        // identify by domain if we have it, otherwise the context id, otherwise the number
        id: this.frameOrigin.get(ctx) || ctx || `#${i + 1}`,
        tracked: tracked.has(ctx),
        lastAnyMsgAgoMs: rel(this.frameAnyLastSeen.get(ctx)),
        lastBatchAgoMs: rel(this.frameBatchLastSeen.get(ctx)),
        lastSent: sent ? { line: sent.line, agoMs: now - sent.t } : null,
      }
    })
    // GC: forget contexts that have been silent and un-messaged past the retention window.
    const cutoff = now - this.XDOMAIN_DEBUG_RETENTION_MS
    for (const ctx of contexts) {
      if (tracked.has(ctx)) continue
      const seen = this.frameAnyLastSeen.get(ctx) ?? 0
      const sentT = this.frameLastSent.get(ctx)?.t ?? 0
      if (Math.max(seen, sentT) < cutoff) {
        this.forgetFrame(ctx)
      }
    }
    const payload = { t: now, count: frames.length, frames }
    const json = JSON.stringify(payload)
    let encoded: string
    try {
      // payload is ASCII (base36 contexts, URL origins, numbers), so plain base64 is safe
      encoded = btoa(json)
    } catch {
      encoded = json
    }
    this.send(ConsoleLog('info', `[OR_XDOMAIN_DEBUG] ${encoded}`))
  }
  crossDomainIframeListener = (event: MessageEvent) => {
    // only the iframes of the window that got the message, not an opener, popup or deeper frame
    const receiver = event.currentTarget
    if (event.source === receiver || (event.source as Window | null)?.parent !== receiver) return
    // a same-origin iframe with a tracker of its own answers its frames itself
    if (receiver !== window && (receiver as any).__OPENREPLAY__) return
    if (this.childOrigins && !this.childOrigins.has(event.origin)) return
    const { data } = event
    if (!data) return
    // Debug: remember when we last heard *anything* from this context, and its domain.
    if (data.context) {
      if (!this.hasRoomForFrame(data.context)) return
      this.frameAnyLastSeen.set(data.context, Date.now())
      if (event.origin && !this.frameOrigin.has(data.context)) {
        this.frameOrigin.set(data.context, event.origin)
      }
      const child = this.frameChild.get(event.source as Window)
      if (child) child.seen = Date.now()
      if (Array.isArray(data.nested)) {
        data.nested.forEach((ctx: string) => {
          if (this.frameAlloc.has(ctx)) this.frameAnyLastSeen.set(ctx, Date.now())
        })
      }
    }
    if (data.line === proto.frameOrder) {
      // frames below a child of the top page are on levels 2 and 3
      if (data.level !== 2 && data.level !== MASK_LEVEL) return
      if (!this.hasRoomForFrame(data.frame)) return
      this.frameAnyLastSeen.set(data.frame, Date.now())
      void this.frameOrder(data.frame, data.level).then((order) => {
        this.replyToFrame(event, { line: proto.frameOrder, frame: data.frame, order })
      })
      return
    }
    // Record liveness regardless of our own active state so the queue can prune
    // stale contexts reliably once we resume dispatching commands after a cycle.
    if ((data.line === proto.polling || data.line === proto.iframeSignal) && data.context) {
      this.frameLastSeen.set(data.context, Date.now())
      // a discarded parent answers every child that polls or signals with a discard; the child
      // stops polling once it has discarded
      if (this.disposed) {
        this.replyToFrame(event, { line: proto.killIframe, discard: true })
        return
      }
    }
    if (!this.active()) {
      // stop() queued a kill for the children; they only get it in reply to a poll
      if (data.line === proto.polling && this.pollingQueue[proto.killIframe]) {
        this.sendNextCommand(event, data.context)
      }
      return
    }
    if (data.line === proto.iframeDebug) {
      // A child posted its once-per-minute snapshot; surface it in our recorded console.
      this.send(ConsoleLog('info', `[OR_XDOMAIN_IFRAME_DEBUG] ${data.debug as string}`))
      return
    }
    if (data.line === proto.iframeSignal) {
      this.replyToFrame(event, { ping: true, line: proto.parentAlive })
      this.recordSentToFrame(data.context, proto.parentAlive)
      const signalId = async () => {
        if (event.source === null) {
          return console.error('Couldnt connect to event.source for child iframe tracking')
        }
        if (!(await this.waitStarted())) return
        const id = await this.checkNodeId(event.source)
        if (!id || this.sanitizer.isHidden(id)) {
          this.debug.log('Couldnt get node id for iframe', event.source)
          return
        }
        try {
          if (this.trackedFrames.includes(data.context)) {
            this.debug.log('Trying to observe already added iframe; ignore if its a restart')
          } else {
            this.trackedFrames.push(data.context)
          }
          this.everTrackedFrames.add(data.context)
          const token = this.session.getSessionToken(this.projectKey)
          // Persistent, collision-free order (NOT the shifting array index). A restart of the
          // same context keeps its order/id-block for continuity; distinct live frames at the
          // same level never share one.
          const frameLevel = this.frameLevel + 1
          const order = await this.frameOrder(data.context, frameLevel)
          const iframeData = {
            line: proto.iframeId,
            id,
            level: this.sanitizer.getLevel(id),
            token,
            frameOrderNumber: order,
            frameLevel,
            givesOrders: true,
          }
          this.debug.log('Got child frame signal; nodeId', id, event.source, iframeData)
          this.replyToFrame(event, iframeData)
          this.recordSentToFrame(data.context, proto.iframeId)
        } catch (e) {
          console.error(e)
        }
      }
      void signalId()
    }
    /**
     * proxying messages from iframe to main body, so they can be in one batch (same indexes, etc)
     * plus we rewrite some of the messages to be relative to the main context/window
     * */
    if (data.line === proto.iframeBatch) {
      if (data.context) {
        this.frameBatchLastSeen.set(data.context, Date.now())
      }
      const frame = this.frameOf(event.source)
      const frameId = frame && this.nodes.getID(frame)
      // not recorded (under a hidden ancestor) or hidden
      if (!frame || frameId === undefined || this.sanitizer.isHidden(frameId)) return
      const masked = data.level !== undefined && data.level < this.sanitizer.getLevel(frameId)
      // recorded for the page before our last restart, or with node ids another frame has now
      const outdated =
        data.host !== undefined &&
        (data.host !== frameId || data.order !== this.frameAlloc.get(data.context)?.order)
      if (masked || outdated) {
        if (data.context) this.reAdoptOrphanFrame(event, data.context)
        return
      }
      if (data.context) {
        const child = this.frameChild.get(event.source as Window)
        if (child) child.ctx = data.context
        else this.frameChild.set(event.source as Window, { ctx: data.context, seen: Date.now() })
      }
      const msgBatch = data.messages
      // pushed one by one: spreading a large child snapshot into push() overflows the call stack
      const mappedMessages = this.messages
      msgBatch.forEach((msg: Message) => {
        if (msg[0] === MType.MouseMove) {
          const [type, x, y] = msg
          const { left, top } = this.frameRect(frame)
          mappedMessages.push([type, x + left, y + top])
        } else if (msg[0] === MType.MouseClick) {
          const [type, id, hesitationTime, label, selector, normX, normY] = msg
          const { left, top, width, height } = this.frameRect(frame)
          // normalized to 0..10000, of the frame's visible area and of this whole page
          const x = left + (normX / 1e4) * width
          const y = top + (normY / 1e4) * height
          const { scrollWidth, scrollHeight } = document.documentElement
          mappedMessages.push([
            type,
            id,
            hesitationTime,
            label,
            selector,
            Math.round(
              (this.insideIframe ? x / window.innerWidth : (x + window.scrollX) / scrollWidth) * 1e4,
            ),
            Math.round(
              (this.insideIframe ? y / window.innerHeight : (y + window.scrollY) / scrollHeight) *
                1e4,
            ),
          ])
        } else if (![MType.UserID, MType.UserAnonymousID, MType.Metadata].includes(msg[0])) {
          mappedMessages.push(msg)
        }
      })
    }
    if (data.line === proto.polling) {
      // Self-heal: a live child that was enrolled before but fell out of trackedFrames
      // (pruned during a stop/start gap) keeps polling yet never re-signals. Re-adopt it
      // so it restarts and re-enrolls. We require everTrackedFrames so a brand-new child
      // still mid-enrollment (iframeSignal/checkNodeId in flight) is left alone.
      if (
        data.context &&
        this.everTrackedFrames.has(data.context) &&
        !this.trackedFrames.includes(data.context)
      ) {
        this.reAdoptOrphanFrame(event, data.context)
        return
      }
      this.sendNextCommand(event, data.context)
    }
  }

  /** Position in this page's viewport, also for a frame inside same-origin iframes. */
  private frameRect(frame: HTMLIFrameElement) {
    const { left, top, width, height } = frame.getBoundingClientRect()
    const [x, y] = this.observer.getDocumentOffset(frame.ownerDocument)
    return { left: left + x, top: top + y, width, height }
  }

  private sendNextCommand(event: MessageEvent, context: string) {
    if (!this.pollingQueue.order.length) {
      return
    }
    this.pruneStaleFrames()
    const liveSet = new Set(this.trackedFrames)
    while (this.pollingQueue.order.length > 0) {
      const head = this.pollingQueue.order[0]
      this.pollingQueue[head] = this.pollingQueue[head].filter((ctx: string) => liveSet.has(ctx))
      if (this.pollingQueue[head].length === 0) {
        delete this.pollingQueue[head]
        this.pollingQueue.order.shift()
      } else {
        break
      }
    }
    if (!this.pollingQueue.order.length) {
      return
    }
    const nextCommand = this.pollingQueue.order[0]
    if (this.pollingQueue[nextCommand].includes(context)) {
      this.pollingQueue[nextCommand] = this.pollingQueue[nextCommand].filter(
        (c: string) => c !== context,
      )
      const message: Record<string, any> = { line: nextCommand }
      if (nextCommand === proto.startIframe) {
        message.token = this.session.getSessionToken(this.projectKey)
        const targetFrame = this.frameOf(event.source)
        if (targetFrame) {
          const nodeId = this.nodes.getID(targetFrame)
          if (nodeId !== undefined) {
            message.id = nodeId
            message.level = this.sanitizer.getLevel(nodeId)
          }
        }
      }
      if (message.level !== SanitizeLevel.Hidden) {
        this.replyToFrame(event, message)
        this.recordSentToFrame(context, nextCommand)
      }
      if (this.pollingQueue[nextCommand].length === 0) {
        delete this.pollingQueue[nextCommand]
        this.pollingQueue.order.shift()
      }
    }
  }

  /**
   * { command : [remaining iframes] }
   * + order of commands
   **/
  pollingQueue: Record<string, any> = {
    order: [],
  }
  private readonly addCommand = (cmd: string) => {
    this.pruneStaleFrames()
    // a child ends in the state of the parent's last start or stop: a command still queued
    // from before (stop, start, stop, start between two polls) would undo the newer one
    this.pollingQueue.order = this.pollingQueue.order.filter((queued: string) => {
      if (queued === cmd) return true
      this.pollingQueue[queued] = this.pollingQueue[queued].filter(
        (ctx: string) => !this.trackedFrames.includes(ctx),
      )
      if (this.pollingQueue[queued].length) return true
      delete this.pollingQueue[queued]
      return false
    })
    if (this.pollingQueue[cmd]) {
      this.pollingQueue[cmd] = Array.from(
        new Set([...this.pollingQueue[cmd], ...this.trackedFrames]),
      )
      return
    }
    this.pollingQueue.order.push(cmd)
    this.pollingQueue[cmd] = [...this.trackedFrames]
  }

  public bootChildrenFrames = async () => {
    if (!(await this.waitStarted())) return
    this.addCommand(proto.startIframe)
  }

  public killChildrenFrames = () => {
    this.addCommand(proto.killIframe)
  }

  /** Repeated until the parent takes the frame in: its tracker may start much later than ours. */
  signalIframeTracker = () => {
    const epoch = this.stopEpoch
    const signal = (nextIn: number) => {
      this.postToParent({
        line: proto.iframeSignal,
        source: this.session.getTabId(),
        context: this.contextId,
      })
      setTimeout(() => {
        if (this.checkStatus() || this.disposed || epoch !== this.stopEpoch) return
        signal(Math.min(nextIn * 1.5, 5000))
      }, nextIn)
    }
    signal(250)
  }

  startTimeout: ReturnType<typeof setTimeout> | null = null
  public allowAppStart() {
    this.canStart = true
    if (this.startTimeout) {
      clearTimeout(this.startTimeout)
      this.startTimeout = null
    }
  }

  private async checkNodeId(source: MessageEventSource): Promise<number | null> {
    const targetFrame = this.frameOf(source)
    if (!targetFrame) {
      return null
    }
    /**
     * Here we're trying to get node id from the iframe (which is kept in observer)
     * because of async nature of dom initialization, we give 100 retries with 100ms delay each
     * which equals to 10 seconds. This way we have a period where we give app some time to load
     * and tracker some time to parse the initial DOM tree even on slower devices
     * */
    let tries = 0
    while (tries < 100) {
      const potentialId = this.nodes.getID(targetFrame)
      if (potentialId !== undefined) {
        tries = 100
        return potentialId
      } else {
        tries++
        await delay(100)
      }
    }

    return null
  }

  private initWorker() {
    try {
      this.worker = new Worker(
        URL.createObjectURL(new Blob([workerBodyFn], { type: 'text/javascript' })),
      )
      this.worker.onerror = (e) => {
        this._debug('webworker_error', e)
      }
      this.worker.onmessage = ({ data }: MessageEvent<FromWorkerData>) => {
        this.handleWorkerMsg(data)
      }

      let closing = false
      const alertWorker = () => {
        if (closing) {
          return
        }
        closing = true
        setTimeout(() => {
          closing = false
        }, 500)

        if (this.worker) {
          // the page may be gone before the next commit task runs
          try {
            this.postPendingNow()
          } catch (e) {
            this._debug('worker_commit', e)
          }
          this.worker.postMessage('closing')
        }
      }
      this.attachEventListener(document.body, 'mouseleave', alertWorker, false, false)
      this.attachEventListener(window, 'online', () => this.worker?.postMessage('online'), false, false)
      this.attachEventListener(
        window,
        'pagehide',
        () => {
          // pagehide is the entry point into the back-forward cache; remember when
          // it fired so pageshow can measure how long the page stayed frozen.
          this.lastHiddenAt = Date.now()
          alertWorker()
        },
        false,
        false,
      )
      // Detect restores from the back-forward cache. Registered through
      // attachEventListener so it's removed on stop (no leak) and a tracker that was
      // intentionally stopped does not resurrect itself on a back/forward restore.
      this.attachEventListener(
        window,
        'pageshow',
        this.handlePageShow as EventListener,
        false,
        false,
      )
      // TODO: stop session after inactivity timeout (make configurable)
      this.attachEventListener(
        document,
        'visibilitychange',
        (e) => document.visibilityState === 'hidden' && alertWorker(),
        false,
      )
    } catch (e) {
      this._debug('worker_start', e)
    }
  }

  private restart = (forceNew = false) => {
    if (this.activityState === ActivityState.NotActive) {
      return
    }
    this.stop(false)
    const epoch = this.stopEpoch
    this.waitStatus(ActivityState.NotActive).then(() => {
      if (epoch !== this.stopEpoch) return
      // Force a brand-new session when asked (e.g. a stale bfcache restore) without
      // letting forceNew leak into later restarts through prevOpts.
      const startOpts = forceNew ? { ...this.prevOpts, forceNew: true } : this.prevOpts
      this.restartSession(startOpts)
        .then((r) => {
          if (forceNew) {
            this.prevOpts = { ...this.prevOpts, forceNew: false }
          }
          this.debug.info('Session restart', r)
        })
        .catch((e) => {
          this.debug.error('Session restart failed', e)
        })
    })
  }

  /** Brings a running recording back: tried again while the ingest is down, not once it refuses. */
  private async restartSession(opts: StartOptions, attempt = 0): Promise<StartPromiseReturn> {
    return this.retryStart(await this.start(opts, true), opts, attempt)
  }

  private async retryStart(r: StartPromiseReturn, opts: StartOptions, attempt: number) {
    if (
      !('reason' in r) ||
      r.reason === CANCELED ||
      !this.ingestDown ||
      this.activityState !== ActivityState.NotActive ||
      // it may be this frame's own CSP
      (this.insideIframe && attempt >= 10)
    ) {
      return r
    }
    const epoch = this.stopEpoch
    await delay(outageDelay(attempt))
    return epoch === this.stopEpoch ? this.restartSession(opts, attempt + 1) : r
  }

  private handlePageShow = (e: PageTransitionEvent): void => {
    // Only back-forward cache restores set persisted === true; a normal navigation is false.
    if (!e || !e.persisted) {
      return
    }
    // Don't resurrect a tracker that was intentionally stopped, nor start a buffering one.
    if (!this.active()) {
      return
    }
    try {
      const frozenMs = this.lastHiddenAt != null ? Date.now() - this.lastHiddenAt : null
      this.lastHiddenAt = null
      const threshold = this.options.bfcacheRestartThreshold ?? 30 * 60 * 1000
      // If we couldn't measure the freeze, or it outlasted the threshold, the session has
      // likely expired server-side - start a fresh one (forceNew). Otherwise continue the
      // existing one with a new snapshot: the pages visited meanwhile replaced this one in the replay.
      if (frozenMs === null || frozenMs >= threshold) {
        this.debug.info('OpenReplay: restarting session after bfcache restore', { frozenMs })
        this.restart(true)
      } else {
        this.debug.info('OpenReplay: resuming session after bfcache restore', { frozenMs })
        // those pages may also have moved this tab to another session
        this.session.dropCachedToken()
        this.restart()
      }
    } catch (err) {
      this._debug('bfcache_restore', err)
    }
  }

  private handleWorkerMsg(data: FromWorkerData) {
    // handling 401 auth restart (new token assignment)
    if (data === 'a_stop') {
      // the worker may have begun this restart before it got our 'stop'
      const wasRunning = this.activityState !== ActivityState.NotActive
      this.stop(false)
      this.workerRestartEpoch = wasRunning ? this.stopEpoch : null
    } else if (data === 'a_start') {
      const epoch = this.workerRestartEpoch
      this.workerRestartEpoch = null
      if (epoch === null) return
      this.waitStatus(ActivityState.NotActive).then(() => {
        if (epoch !== this.stopEpoch) return
        this.allowAppStart()
        this.restartSession(this.prevOpts)
          .then((r) => {
            this.debug.info('Worker restart', r)
          })
          .catch((e) => {
            this.debug.error('Worker restart failed', e)
          })
      })
    } else if (data === 'not_init') {
      this.debug.warn('OR WebWorker: writer not initialised. Restarting tracker')
    } else if (data.type === 'failure') {
      this.stop(false)
      this.debug.error('worker_failed', data.reason)
      this._debug('worker_failed', data.reason)
    } else if (data.type === 'local_save') {
      const blob = new Blob([data.batch as BlobPart], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = data.name
      a.click()
      URL.revokeObjectURL(url)
    } else if (data.type === 'queue_empty') {
      this.onSessionSent()
    }
  }

  private _debug(context: string, e: any) {
    if (this.disposed) return
    if (this.options.__debug_report_edp !== null) {
      void postJSON(this.options.__debug_report_edp, {
        context,
        error: `${e as unknown as string}`,
      })
    }
    this.debug.error('OpenReplay error: ', context, e)
  }

  /** a page URL as the recording sends it: privateMode / urls.urlSanitizer applied */
  sanitizeURL(url: string): string {
    if (!url) return ''
    if (this.sanitizer.privateMode) return this.sanitizer.wipe(url)
    try {
      return (this.options.urls?.urlSanitizer ?? defaultUrlSanitizer)(url)
    } catch (e) {
      // a throwing urlSanitizer must not drop what the URL belongs to or stall start()
      this._debug('url_sanitizer', e)
      return ''
    }
  }

  send = (message: Message, urgent = false): void => {
    if (this.disposed || this.activityState === ActivityState.NotActive) {
      return
    }
    // ids past the frame's block would corrupt a sibling frame in replay
    if (this.frameIgnored) {
      return
    }
    if (this.captureSanitizer && message[0] === MType.ResourceTiming) {
      const url = sanitizeCapture(this.captureSanitizer, {
        kind: 'resource',
        resourceType: 'timing',
        value: message[7],
        node: null,
      })
      if (url === null) return
      message = [...message]
      message[7] = url
    }
    // ====================================================
    if (this.activityState === ActivityState.ColdStart) {
      this.bufferedMessages1.push(message)
      if (!this.singleBuffer) {
        this.bufferedMessages2.push(message)
      }
      this.conditionsManager?.processMessage(message)
    } else {
      this.messages.push(message)
    }
    // TODO: commit on start if there were `urgent` sends;
    // Clarify where urgent can be used for;
    // Clarify workflow for each type of message in case it was sent before start
    //      (like Fetch before start; maybe add an option "preCapture: boolean" or sth alike)
    // Careful: `this.delay` is equal to zero before start so all Timestamp-s will have to be updated on start
    if (this.activityState === ActivityState.Active && urgent) {
      this.commit()
    }
  }

  /**
   * Normal workflow: add timestamp and tab data to batch, then commit it
   * every ~30ms
   * */
  private _nCommit(): void {
    if (this.socketMode || this.networkPaused) {
      if (this.networkPaused) {
        this.postKeepalive()
      }
      this.messages.unshift(Timestamp(this.timestamp()), TabData(this.session.getTabId()))
      this.commitCallbacks.forEach((cb) => cb(this.messages))
      this.messages.length = 0
      return
    }

    if (this.insideIframe) {
      // liveness is signalled by the 250ms poll; an empty batch would only cost a cross-window message
      if (!this.messages.length) {
        return
      }
      this.postToParent({
        line: proto.iframeBatch,
        messages: this.messages,
        context: this.contextId,
        level: this.rootLevel,
        ...this.recordedAs,
      })
      this.commitCallbacks.forEach((cb) => cb(this.messages))
      this.messages.length = 0
      return
    }

    if (this.worker === undefined) {
      return
    }

    if (!this.messages.length) {
      this.postKeepalive()
      return
    }

    this.emptyBatchCounter = 0

    try {
      requestIdleCb(this.postPending, this.onCommitError)
    } catch (e) {
      this.onCommitError(e)
    }
  }

  /** Every ~30s (1000 * 30ms) sends just Timestamp + TabData so the backend keeps the session open */
  private postKeepalive() {
    if (this.emptyBatchCounter < 1000) {
      this.emptyBatchCounter++
      return
    }
    this.emptyBatchCounter = 0
    try {
      this.worker?.postMessage([Timestamp(this.timestamp()), TabData(this.session.getTabId())])
    } catch (e) {
      this._debug('worker_keepalive', e)
    }
  }

  /**
   * Pauses or resumes sending recording batches to the backend; commit callbacks keep receiving them.
   * Resume with a tracker restart: the backend needs a full snapshot after the gap.
   */
  setNetworkPaused(paused: boolean): void {
    if (this.networkPaused && !paused) {
      // what waits for the next commit belongs to the paused period
      this.messages.length = 0
    }
    this.networkPaused = paused
    this.emptyBatchCounter = 0
  }

  private postPending = () => {
    if (!this.messages.length) {
      return
    }
    this.messages.unshift(Timestamp(this.timestamp()), TabData(this.session.getTabId()))
    this.worker?.postMessage(this.messages)
    this.commitCallbacks.forEach((cb) => cb(this.messages))
    this.messages.length = 0
  }

  private onCommitError = (e: unknown) => {
    this._debug('worker_commit', e)
    this.stop(true)
    const epoch = this.stopEpoch
    setTimeout(() => {
      if (epoch === this.stopEpoch) void this.start()
    }, 500)
  }

  coldStartCommitN = 0

  /**
   * Cold start: add timestamp and tab data to both batches
   * every 2nd tick, ~60ms
   * this will make batches a bit larger and replay will work with bigger jumps every frame
   * but in turn we don't overload batch writer on session start with 1000 batches
   * */
  private _cStartCommit(): void {
    this.coldStartCommitN += 1
    if (this.coldStartCommitN === 2) {
      const payload = [Timestamp(this.timestamp()), TabData(this.session.getTabId())]
      this.bufferedMessages1.push(...payload)
      this.bufferedMessages2.push(...payload)
      this.coldStartCommitN = 0
    }
  }

  private commit(): void {
    if (this.activityState === ActivityState.ColdStart) {
      this._cStartCommit()
    } else {
      this._nCommit()
    }
  }

  private postToWorker(messages: Array<Message>) {
    this.worker?.postMessage(messages)
    this.commitCallbacks.forEach((cb) => cb(messages))
  }

  private delay = 0

  timestamp(): number {
    return now() + this.delay
  }

  safe<T extends (this: any, ...args: any[]) => void>(fn: T): T {
    const app = this
    return function (this: any, ...args: any[]) {
      try {
        fn.apply(this, args)
      } catch (e) {
        app._debug('safe_fn_call', e)
        // time: this.timestamp(),
        // name: e.name,
        // message: e.message,
        // stack: e.stack
      }
    } as T // TODO: correct typing
  }

  attachCommitCallback(cb: CommitCallback): void {
    this.commitCallbacks.push(cb)
  }

  attachStartCallback = (cb: StartCallback, useSafe = false): void => {
    if (useSafe) {
      cb = this.safe(cb)
    }
    this.startCallbacks.push(cb)
  }

  attachStopCallback = (cb: () => any, useSafe = false): void => {
    if (useSafe) {
      cb = this.safe(cb)
    }
    this.stopCallbacks.push(cb)
  }

  attachEventListener = (
    target: EventTarget,
    type: string,
    listener: EventListener,
    useSafe = true,
    useCapture = true,
  ): void => {
    if (useSafe) {
      listener = this.safe(listener)
    }

    const createListener = () =>
      target
        ? createEventListener(target, type, listener, useCapture, this.options.forceNgOff)
        : null
    const deleteListener = () =>
      target
        ? deleteEventListener(target, type, listener, useCapture, this.options.forceNgOff)
        : null

    this.attachStartCallback(createListener, useSafe)
    this.attachStopCallback(deleteListener, useSafe)
  }

  // TODO: full correct semantic
  checkRequiredVersion(version: string): boolean {
    const reqVer = version.split(/[.-]/)
    const ver = this.version.split(/[.-]/)
    for (let i = 0; i < 3; i++) {
      if (isNaN(Number(ver[i])) || isNaN(Number(reqVer[i]))) {
        return false
      }
      if (Number(ver[i]) > Number(reqVer[i])) {
        return true
      }
      if (Number(ver[i]) < Number(reqVer[i])) {
        return false
      }
    }
    return true
  }

  private getTrackerInfo() {
    return {
      userUUID: this.localStorage.getItem(this.options.local_uuid_key),
      projectKey: this.projectKey,
      revID: this.revID,
      trackerVersion: this.version,
      isSnippet: this.options.__is_snippet,
    }
  }

  getSessionInfo() {
    return {
      ...this.session.getInfo(),
      ...this.getTrackerInfo(),
    }
  }

  /** document.title as the recording sends it: privateMode / urls.titleSanitizer applied */
  getSanitizedTitle(): string {
    const title = document.title
    if (this.sanitizer.privateMode) return this.sanitizer.wipe(title)
    return this.options.urls?.titleSanitizer?.(title) ?? title
  }

  getSessionToken(): string | undefined {
    return this.session.getSessionToken(this.projectKey)
  }

  getSessionID(): string | undefined {
    return this.session.getInfo().sessionID || undefined
  }

  getSessionURL(options?: { withCurrentTime?: boolean }): string | undefined {
    const { projectID, sessionID, timestamp } = this.session.getInfo()
    if (!projectID || !sessionID) {
      this.debug.error('OpenReplay error: Unable to build session URL')
      return undefined
    }
    const ingest = this.options.ingestPoint
    const isSaas = /api\.openreplay\.com/.test(ingest)

    const projectPath = isSaas ? 'https://app.openreplay.com/ingest' : ingest

    const url = projectPath.replace(/ingest$/, `${projectID}/session/${sessionID}`)

    if (options?.withCurrentTime) {
      const jumpTo = now() - timestamp
      return `${url}?jumpto=${jumpTo}`
    }

    return url
  }

  getHost(): string {
    return new URL(this.options.ingestPoint).host
  }

  getProjectKey(): string {
    return this.projectKey
  }

  getBaseHref(): string | null {
    const value =
      typeof this.options.resourceBaseHref === 'string'
        ? this.options.resourceBaseHref
        : document.baseURI ||
          document.head?.getElementsByTagName('base')[0]?.getAttribute('href') ||
          location.origin + location.pathname
    if (!this.captureSanitizer) return value
    if (this.captureBase?.original !== value) {
      const approved = sanitizeCapture(this.captureSanitizer, {
        kind: 'resource',
        resourceType: 'base',
        value,
        node: null,
      })
      this.captureBase = { original: value, approved }
    }
    return this.captureBase.approved
  }

  resolveResourceURL(resourceURL: string): string {
    const baseHref = this.getBaseHref()
    if (!baseHref) return ''
    const base = new URL(baseHref)
    base.pathname += '/' + new URL(resourceURL).pathname
    base.pathname.replace(/\/+/g, '/')
    return base.toString()
  }

  isServiceURL(url: string): boolean {
    return url.startsWith(this.options.ingestPoint)
  }

  active(): boolean {
    return this.activityState === ActivityState.Active
  }

  resetNextPageSession(flag: boolean) {
    if (flag) {
      this.sessionStorage.setItem(this.options.session_reset_key, 't')
    } else {
      this.sessionStorage.removeItem(this.options.session_reset_key)
    }
  }

  coldInterval: ReturnType<typeof setInterval> | null = null
  orderNumber = 0
  coldStartTs = 0
  singleBuffer = false

  private getSessionVersionHash() {
    const PROTO_VERSION = '2'
    return `${PROTO_VERSION}x${this.version}`
  }

  private get sessionVersionKey() {
    return `${this.options.session_token_key}_version`
  }

  private storeSessionVersion(version: string) {
    this.sessionStorage.setItem(this.sessionVersionKey, version)
  }

  getSessionHash(): string | undefined {
    return this.session.getSessionHash(this.getSessionVersionHash())
  }

  /** a tab continuing a session from its hash inherits its version too */
  private applySessionHash(hash: string) {
    this.adoptSessionVersion(this.session.applySessionHash(hash))
  }

  /** a tab adopting a session over BroadcastChannel inherits its version too */
  private adoptSessionVersion(version?: string) {
    if (version) {
      this.storeSessionVersion(version)
    }
  }

  private checkSessionToken(forceNew?: boolean) {
    const versionHash = this.getSessionVersionHash()
    const needReset = this.sessionStorage.getItem(this.options.session_reset_key) !== null
    let needNewSessionID = Boolean(forceNew || needReset)
    const sessionToken = this.session.getSessionToken(this.projectKey)
    if (sessionToken) {
      const storedVersion = this.sessionStorage.getItem(this.sessionVersionKey)
      if (!storedVersion || storedVersion !== versionHash) {
        needNewSessionID = true
      }
      this.storeSessionVersion(versionHash)
    }
    return needNewSessionID || !sessionToken
  }

  /**
   * start buffering messages without starting the actual session, which gives
   * user 30 seconds to "activate" and record session by calling `start()` on conditional trigger,
   * and we will then send buffered batch, so it won't get lost
   * */
  public async coldStart(startOpts: StartOptions = {}, conditional?: boolean) {
    if (this.disposed) return
    // stop() keeps the buffers
    if (this.activityState === ActivityState.NotActive) {
      this.clearBuffers()
    }
    this.singleBuffer = false
    const second = 1000
    const isNewSession = this.checkSessionToken(startOpts.forceNew)
    let epoch = this.stopEpoch
    let conditionalStartInfo: OnStartInfo | undefined
    if (conditional) {
      conditionalStartInfo = await this.setupConditionalStart(startOpts)
      if (!conditionalStartInfo || epoch !== this.stopEpoch) return
    }
    const cycle = () => {
      this.orderNumber += 1
      adjustTimeOrigin()
      this.coldStartTs = now()
      if (this.orderNumber % 2 === 0) {
        this.bufferedMessages1.length = 0
        this.bufferedMessages1.push(Timestamp(this.timestamp()))
        this.bufferedMessages1.push(TabData(this.session.getTabId()))
      } else {
        this.bufferedMessages2.length = 0
        this.bufferedMessages2.push(Timestamp(this.timestamp()))
        this.bufferedMessages2.push(TabData(this.session.getTabId()))
      }
      const stopsCallbacks = this.activityState !== ActivityState.NotActive
      this.stop(false)
      epoch = this.stopEpoch
      this.activityState = ActivityState.ColdStart
      if (startOpts.sessionHash) {
        this.applySessionHash(startOpts.sessionHash)
      }
      if (startOpts.forceNew) {
        this.session.reset()
      }
      this.session.assign({
        userID: startOpts.userID,
        metadata: startOpts.metadata,
      })
      if (!isNewSession) {
        this.debug.log('continuing session on new tab', this.session.getTabId())
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
        this.send(TabChange(this.session.getTabId()))
      }
      // the stop above removed what the conditions listen to (clicks, errors, timers)
      if (conditionalStartInfo && stopsCallbacks) {
        this.startCallbacks.forEach((cb) => cb(conditionalStartInfo))
      }
      this.observer.observe()
      this.ticker.start()
    }
    const interval = setInterval(() => {
      if (epoch !== this.stopEpoch) {
        clearInterval(interval)
        return
      }
      cycle()
    }, 30 * second)
    this.coldInterval = interval
    cycle()
    // setup ran the start callbacks and the first cycle doesn't, so the duration timers start
    // here, once there is a buffer for them to start recording from
    if (conditional) this.conditionsManager?.startDurations()
  }

  /** `extra` goes after the common fields, keeping the body's key order */
  private fetchStart(
    timestamp: number,
    doNotRecord: boolean,
    bufferDiff: number,
    token: string | undefined,
    extra?: Record<string, unknown>,
  ) {
    return postJSON(this.options.ingestPoint + '/v1/web/start', {
      ...this.getTrackerInfo(),
      timestamp,
      doNotRecord,
      bufferDiff,
      userID: this.session.getInfo().userID,
      token,
      deviceMemory,
      jsHeapSizeLimit,
      timezone: getTimezone(),
      ...extra,
    })
  }

  private async setupConditionalStart(startOpts: StartOptions): Promise<OnStartInfo | undefined> {
    const epoch = this.stopEpoch
    if (!this.conditionsManager) {
      this.attachStartCallback(() => this.conditionsManager?.startDurations())
      this.attachStopCallback(() => this.conditionsManager?.clearDurations())
    }
    // the callbacks above only reach the current manager
    this.conditionsManager?.clearDurations()
    this.conditionsManager = new ConditionsManager(this, startOpts)
    const r = await this.fetchStart(now(), true, 0, undefined, {
      width: window.screen.width,
      height: window.screen.height,
    }).catch((e) => this._debug('conditional_start', e))
    if (!r || r.status !== 200) return
    const {
      // this token is needed to fetch conditions and flags,
      // but it can't be used to record a session
      token,
      userBrowser,
      userCity,
      userCountry,
      userDevice,
      userOS,
      userState,
      projectID,
    } = await r.json()
    if (epoch !== this.stopEpoch) return
    this.session.assign({ projectID })
    this.session.setUserInfo({
      userBrowser,
      userCity,
      userCountry,
      userDevice,
      userOS,
      userState,
    })
    const onStartInfo = { sessionToken: token, userUUID: '', sessionID: '' }
    this.startCallbacks.forEach((cb) => cb(onStartInfo))
    await this.conditionsManager?.fetchConditions(projectID as string, token as string)
    await this.tagWatcher.fetchTags(this.options.ingestPoint, token as string)
    return onStartInfo
  }

  onSessionSent = () => {
    return
  }

  /**
   * Starts offline session recording
   * @param {Object} startOpts - options for session start, same as .start()
   * @param {Function} onSessionSent - callback that will be called once session is fully sent
   * */
  public offlineRecording(startOpts: StartOptions = {}, onSessionSent: () => void) {
    if (this.disposed) return
    this.onSessionSent = onSessionSent
    this.singleBuffer = true
    const isNewSession = this.checkSessionToken(startOpts.forceNew)
    adjustTimeOrigin()
    this.coldStartTs = now()
    const saverBuffer = this.localStorage.getItem(bufferStorageKey)
    if (saverBuffer) {
      const data = JSON.parse(saverBuffer)
      this.bufferedMessages1 = Array.isArray(data) ? data : this.bufferedMessages1
      this.localStorage.removeItem(bufferStorageKey)
    }
    this.bufferedMessages1.push(Timestamp(this.timestamp()))
    this.bufferedMessages1.push(TabData(this.session.getTabId()))
    this.activityState = ActivityState.ColdStart
    if (startOpts.sessionHash) {
      this.applySessionHash(startOpts.sessionHash)
    }
    if (startOpts.forceNew) {
      this.session.reset()
    }
    this.session.assign({
      userID: startOpts.userID,
      metadata: startOpts.metadata,
    })
    const onStartInfo = { sessionToken: '', userUUID: '', sessionID: '' }
    this.startCallbacks.forEach((cb) => cb(onStartInfo))
    if (!isNewSession) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      this.send(TabChange(this.session.getTabId()))
    }
    this.observer.observe()
    this.ticker.start()

    return {
      saveBuffer: this.saveBuffer,
      getBuffer: this.getBuffer,
      setBuffer: this.setBuffer,
    }
  }

  /**
   * Saves the captured messages in localStorage (or whatever is used in its place)
   *
   * Then, when this.offlineRecording is called, it will preload this messages and clear the storage item
   *
   * Keeping the size of local storage reasonable is up to the end users of this library
   * */
  public saveBuffer() {
    this.localStorage.setItem(bufferStorageKey, JSON.stringify(this.bufferedMessages1))
  }

  /**
   * @returns buffer with stored messages for offline recording
   * */
  public getBuffer() {
    return this.bufferedMessages1
  }

  /**
   * Used to set a buffer with messages array
   * */
  public setBuffer(buffer: Message[]) {
    this.bufferedMessages1 = buffer
  }

  /**
   * Uploads the stored session buffer to backend
   * @returns promise that resolves once messages are loaded, it has to be awaited
   * so the session can be uploaded properly
   * @resolve - if messages were loaded in service worker successfully
   * @reject {string} - error message
   * */
  public async uploadOfflineRecording() {
    if (this.disposed) return
    this.stop(false)
    const timestamp = now()
    this.worker?.postMessage({
      type: 'start',
      pageNo: this.session.incPageNo(),
      ingestPoint: this.options.ingestPoint,
      timestamp: this.coldStartTs,
      url: this.sanitizeURL(document.URL),
      connAttemptCount: this.options.connAttemptCount,
      connAttemptGap: this.options.connAttemptGap,
      flushInterval: this.options.flushInterval,
      tabId: this.session.getTabId(),
      localDebug: this.options.__local_debug,
    })
    const r = await this.fetchStart(timestamp, false, timestamp - this.coldStartTs, undefined)
    const {
      token,
      userBrowser,
      userCity,
      userCountry,
      userDevice,
      userOS,
      userState,
      beaconSizeLimit,
      projectID,
      protocolVersion: offlineProtocolVersion,
    } = await r.json()
    this.worker?.postMessage({
      type: 'auth',
      token,
      beaconSizeLimit,
      protocolVersion: offlineProtocolVersion,
    })
    this.session.assign({ projectID })
    this.session.setUserInfo({
      userBrowser,
      userCity,
      userCountry,
      userDevice,
      userOS,
      userState,
    })
    while (this.bufferedMessages1.length > 0) {
      await this.flushBuffer(this.bufferedMessages1)
    }
    this.postToWorker([[-1]] as unknown as Message[])
    this.clearBuffers()
  }

  prevOpts: StartOptions = {}
  private userStartCallback?: NonNullable<StartOptions['startCallback']>
  private async _start(
    startOpts: StartOptions = {},
    resetByWorker = false,
    conditionName?: string,
  ): Promise<StartPromiseReturn> {
    const epoch = this.stopEpoch
    if (Object.keys(startOpts).length !== 0) {
      this.prevOpts = startOpts
    }
    if (startOpts.startCallback) {
      this.userStartCallback = startOpts.startCallback
    }
    const isColdStart = this.activityState === ActivityState.ColdStart
    if (isColdStart && this.coldInterval) {
      clearInterval(this.coldInterval)
    }
    if (!this.worker && !this.insideIframe) {
      const reason = 'No worker found: perhaps, CSP is not set.'
      this.signalError(reason, [])
      return Promise.resolve(UnsuccessfulStart(reason))
    }
    if (
      this.activityState === ActivityState.Active ||
      this.activityState === ActivityState.Starting
    ) {
      const reason =
        'OpenReplay: trying to call `start()` on the instance that has been started already.'
      return Promise.resolve(UnsuccessfulStart(reason))
    }
    this.activityState = ActivityState.Starting
    if (!isColdStart) {
      adjustTimeOrigin()
    }

    if (startOpts.sessionHash) {
      this.applySessionHash(startOpts.sessionHash)
    }
    if (startOpts.forceNew) {
      // Reset session metadata only if requested directly
      this.session.reset()
    }
    const userId = startOpts.userID ? startOpts.userID.trim() : undefined
    this.session.assign({
      // MBTODO: maybe it would make sense to `forceNew` if the `userID` was changed
      userID: userId || undefined,
      metadata: startOpts.metadata,
    })

    const timestamp = now()
    this.worker?.postMessage({
      type: 'start',
      pageNo: this.session.incPageNo(),
      ingestPoint: this.options.ingestPoint,
      timestamp: isColdStart ? this.coldStartTs : timestamp,
      url: this.sanitizeURL(document.URL),
      connAttemptCount: this.options.connAttemptCount,
      connAttemptGap: this.options.connAttemptGap,
      flushInterval: this.options.flushInterval,
      tabId: this.session.getTabId(),
      localDebug: this.options.__local_debug,
    })

    const sessionToken = this.session.getSessionToken(this.projectKey)
    const isNewSession = this.checkSessionToken(startOpts.forceNew)
    this.sessionStorage.removeItem(this.options.session_reset_key)

    this.debug.log(
      'OpenReplay: starting session; need new session id?',
      isNewSession,
      'session token: ',
      sessionToken,
    )
    this.ingestDown = true
    try {
      const r = await this.fetchStart(
        timestamp,
        false,
        this.coldStartTs ? timestamp - this.coldStartTs : 0,
        isNewSession ? undefined : sessionToken,
        {
          condition: conditionName,
          assistOnly: startOpts.assistOnly ?? this.socketMode,
          width: window.screen.width,
          height: window.screen.height,
          referrer: this.sanitizeURL(document.referrer),
        },
      )
      if (epoch !== this.stopEpoch) {
        return UnsuccessfulStart(CANCELED)
      }
      this.ingestDown = r.status >= 500 || r.status === 429
      if (r.status !== 200) {
        const error = await r.text()
        if (epoch !== this.stopEpoch) return UnsuccessfulStart(CANCELED)
        const reason = error === CANCELED ? CANCELED : `Server error: ${r.status}. ${error}`
        return this.refuseStart(reason, isColdStart)
      }
      if (!this.worker && !this.insideIframe) {
        const reason = 'no worker found after start request (this should not happen in real world)'
        this.signalError(reason, [])
        return UnsuccessfulStart(reason)
      }
      const {
        token,
        userUUID,
        projectID,
        beaconSizeLimit,
        compressionThreshold, // how big the batch should be before we decide to compress it
        delay, //  derived from token
        sessionID, //  derived from token
        startTimestamp, // real startTS (server time), derived from sessionID
        userBrowser,
        userCity,
        userCountry,
        userDevice,
        userOS,
        userState,
        canvasEnabled,
        canvasQuality,
        canvasFPS,
        framesSupport,
        assistOnly: socketOnly,
        protocolVersion,
      } = await r.json()
      if (epoch !== this.stopEpoch) {
        return UnsuccessfulStart(CANCELED)
      }
      if (
        typeof token !== 'string' ||
        typeof userUUID !== 'string' ||
        (typeof startTimestamp !== 'number' && typeof startTimestamp !== 'undefined') ||
        typeof sessionID !== 'string' ||
        typeof delay !== 'number' ||
        (typeof beaconSizeLimit !== 'number' && typeof beaconSizeLimit !== 'undefined')
      ) {
        const reason = `Incorrect server response: ${JSON.stringify(r)}`
        this.signalError(reason, [])
        return this.refuseStart(reason, isColdStart)
      }

      this.delay = delay
      this.session.setSessionToken(token, this.projectKey)
      this.storeSessionVersion(this.getSessionVersionHash())
      if (sessionToken && sessionToken !== token) {
        this.bc?.postMessage({
          line: proto.reset,
          token: token,
          context: this.contextId,
          projectKey: this.projectKey,
        })
      }
      this.session.setUserInfo({
        userBrowser,
        userCity,
        userCountry,
        userDevice,
        userOS,
        userState,
      })
      this.session.assign({
        sessionID,
        timestamp: startTimestamp || timestamp,
        projectID,
      })

      if (socketOnly) {
        this.socketMode = true
        this.worker?.postMessage('stop')
      } else {
        this.worker?.postMessage({
          type: 'auth',
          token,
          beaconSizeLimit,
          protocolVersion,
          compressionThreshold,
        })
      }

      if (!isNewSession && token === sessionToken) {
        this.debug.log('continuing session on new tab', this.session.getTabId())
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
        this.send(TabChange(this.session.getTabId()))
      }
      // (Re)send Metadata for the case of a new session
      Object.entries(this.session.getInfo().metadata).forEach(([key, value]) =>
        this.send(Metadata(key, value)),
      )
      this.localStorage.setItem(this.options.local_uuid_key, userUUID)

      const onStartInfo = { sessionToken: token, userUUID, sessionID }
      // TODO: start as early as possible (before receiving the token)
      /** after start */
      // MBTODO: callbacks after DOM "mounted" (observed)
      for (const cb of this.startCallbacks) {
        cb(onStartInfo)
        // a start callback may have called stop() or discard()
        if (epoch !== this.stopEpoch) return UnsuccessfulStart(CANCELED)
      }
      this.userStartCallback?.(SuccessfulStart(onStartInfo))
      if (epoch !== this.stopEpoch) return UnsuccessfulStart(CANCELED)
      this.activityState = ActivityState.Active
      if (this.options.crossdomain?.enabled) {
        void this.bootChildrenFrames()
      }

      if (canvasEnabled && !this.captureSanitizer && !this.options.canvas.disableCanvas) {
        this.canvasRecorder =
          this.canvasRecorder ??
          new CanvasRecorder(this, {
            fps: canvasFPS,
            quality: canvasQuality,
            isDebug: this.options.canvas.__save_canvas_locally,
            fixedScaling: this.options.canvas.fixedCanvasScaling,
            useAnimationFrame: this.options.canvas.useAnimationFrame,
            framesSupport: !!framesSupport,
          })
      }

      /** --------------- COLD START BUFFER ------------------*/
      if (isColdStart) {
        const biggestBuffer =
          this.bufferedMessages1.length > this.bufferedMessages2.length
            ? this.bufferedMessages1
            : this.bufferedMessages2
        while (biggestBuffer.length > 0) {
          await this.flushBuffer(biggestBuffer)
        }
        this.clearBuffers()
        this.commit()
        /** --------------- COLD START BUFFER ------------------*/
        if (epoch !== this.stopEpoch) {
          return UnsuccessfulStart(CANCELED)
        }
      }
      if (this.insideIframe && this.rootId) {
        const idBlock = pack(this.frameLevel, this.frameOderNumber, 0)
        setSheetIDBase(idBlock)
        setFakeTextIDBase(idBlock)
        this.recordedAs = { host: this.rootId, order: this.frameOderNumber }
        this.observer.crossdomainObserve(
          this.rootId,
          this.frameOderNumber,
          this.frameLevel,
          this.rootLevel,
        )
      } else {
        this.observer.observe()
      }
      this.ticker.start()
      this.canvasRecorder?.startTracking()
      void this.tagWatcher.fetchTags(this.options.ingestPoint, token)

      return SuccessfulStart(onStartInfo)
    } catch (reason) {
      if (epoch !== this.stopEpoch) return UnsuccessfulStart(CANCELED)
      this.stop()
      this.clearBuffers()
      // a restart that can't reach the ingest is tried again and goes on with the same session
      if (!resetByWorker && !this.insideIframe) this.session.reset()
      if (!reason) {
        console.error('Unknown error during start')
        this.signalError('Unknown error', [])
        return UnsuccessfulStart('Unknown error')
      }
      if (reason === CANCELED) {
        this.signalError(CANCELED, [])
        return UnsuccessfulStart(CANCELED)
      }

      this._debug('session_start', reason)
      const errorMessage = reason instanceof Error ? reason.message : reason.toString()
      this.signalError(errorMessage, [])
      return UnsuccessfulStart(errorMessage)
    }
  }

  /** The server didn't start a session: back to NotActive, with nothing kept for one. */
  private refuseStart(reason: string, isColdStart: boolean): UnsuccessfulStart {
    if (isColdStart) {
      this.stop()
    } else {
      // not stop(): its callbacks would end analytics too, which has a token of its own
      this.activityState = ActivityState.NotActive
      this.messages.length = 0
      this.worker?.postMessage('stop')
    }
    this.clearBuffers()
    return UnsuccessfulStart(reason)
  }

  restartCanvasTracking = () => {
    this.canvasRecorder?.restartTracking()
  }

  attachResanitizeCallback = (cb: (node: Node, id: number) => void): void => {
    this.resanitizeCallbacks.push(cb)
  }

  callResanitizeCallbacks = (node: Node, id: number): void => {
    this.resanitizeCallbacks.forEach((cb) => cb(node, id))
  }

  resanitize = (el?: Element): void => {
    const root = el ?? (IN_BROWSER ? document.documentElement : undefined)
    if (!root) {
      return
    }
    this.observer.resanitizeSubtree(root)
  }

  checkSanitization = (el: Node): SanitizeLevel | undefined => {
    const id = this.nodes.getID(el)
    if (id === undefined) {
      return undefined
    }
    return this.sanitizer.getLevel(id)
  }

  flushBuffer = async (buffer: Message[]) => {
    return new Promise((res, reject) => {
      if (buffer.length === 0) {
        res(null)
        return
      }

      // Since the first element is always a Timestamp, include it by default.
      let endIndex = 1
      while (endIndex < buffer.length && buffer[endIndex][0] !== MType.Timestamp) {
        endIndex++
      }

      requestIdleCb(() => {
        try {
          const messagesBatch = buffer.splice(0, endIndex)

          // Cast out potential proxy objects (produced from vue.js deep reactivity, for example) to a regular array.
          this.postToWorker(messagesBatch.map((x) => [...x]))

          res(null)
        } catch (e) {
          this._debug('flushBuffer', e)
          reject(new Error('flushBuffer failed'))
        }
      })
    })
  }

  async waitStart() {
    return new Promise((resolve) => {
      const int = setInterval(() => {
        if (this.canStart || this.disposed) {
          clearInterval(int)
          resolve(true)
        }
      }, 100)
    })
  }

  async waitStarted() {
    return this.waitStatus(ActivityState.Active)
  }

  async waitStatus(status: ActivityState) {
    return new Promise((resolve) => {
      const check = () => {
        if (this.activityState === status) {
          resolve(true)
        } else if (this.disposed) {
          resolve(false)
        } else {
          setTimeout(check, 25)
        }
      }
      check()
    })
  }

  /**
   * basically we ask other tabs during constructor
   * and here we just apply 10ms delay just in case
   * */
  async start(...args: Parameters<App['_start']>): Promise<StartPromiseReturn> {
    const r = await this.startApp(true, args)
    // the page around it is recorded and doesn't start the frame again
    if (this.insideIframe && !args[1]) void this.retryStart(r, args[0] ?? {}, 0)
    return r
  }

  /** start() that does not wait for a hidden tab to become visible: for restarting a session that is already recorded. */
  async startNow(...args: Parameters<App['_start']>): Promise<StartPromiseReturn> {
    return this.startApp(false, args)
  }

  private async startApp(
    waitVisible: boolean,
    args: Parameters<App['_start']>,
  ): Promise<StartPromiseReturn> {
    if (this.disposed) return UnsuccessfulStart('Tracker discarded')
    if (
      this.activityState === ActivityState.Active ||
      this.activityState === ActivityState.Starting
    ) {
      const reason =
        'OpenReplay: trying to call `start()` on the instance that has been started already.'
      return Promise.resolve(UnsuccessfulStart(reason))
    }

    if (this.insideIframe) {
      this.signalIframeTracker()
    }

    const epoch = this.stopEpoch
    if (!waitVisible || !document.hidden) {
      await this.waitStart()
      if (epoch !== this.stopEpoch) return UnsuccessfulStart(CANCELED)
      return this._start(...args)
    } else {
      return new Promise((resolve) => {
        const onVisibilityChange = async () => {
          if (!document.hidden) {
            await this.waitStart()
            // eslint-disable-next-line
            document.removeEventListener('visibilitychange', onVisibilityChange)
            resolve(epoch !== this.stopEpoch ? UnsuccessfulStart(CANCELED) : this._start(...args))
          }
        }
        // eslint-disable-next-line
        document.addEventListener('visibilitychange', onVisibilityChange)
      })
    }
  }

  /** Hands messages still waiting for the next commit to the worker (assist-only and iframe batches go elsewhere). */
  private postPendingNow() {
    if (
      this.activityState === ActivityState.Active &&
      !this.socketMode &&
      !this.networkPaused &&
      !this.insideIframe
    ) {
      this.postPending()
    }
  }

  forceFlushBatch() {
    // Hand over messages still waiting for the next commit first, so that
    // event(); forceFlushBatch() includes the event.
    this.postPendingNow()
    this.worker?.postMessage('forceFlushBatch')
  }

  getTabId() {
    return this.session.getTabId()
  }

  clearBuffers() {
    this.bufferedMessages1.length = 0
    this.bufferedMessages2.length = 0
  }

  /**
   * Creates a named hook that expects event name, data string and msg direction (up/down),
   * it will skip any message bigger than 5 mb or event name bigger than 255 symbols
   * @returns {(msgType: string, data: string, dir: "up" | "down") => void}
   * */
  trackWs(channelName: string): (msgType: string, data: string, dir: 'up' | 'down') => void {
    const channel = channelName
    return (msgType: string, data: string, dir: 'up' | 'down' = 'down') => {
      if (
        typeof msgType !== 'string' ||
        typeof data !== 'string' ||
        data.length > 5 * 1024 * 1024 ||
        msgType.length > 255
      ) {
        return
      }
      this.send(WSChannel('websocket', channel, data, this.timestamp(), dir, msgType))
    }
  }

  /**
   * Ends capture for good, without sending what is buffered: the worker is terminated, timers and
   * stored session/device ids are cleared, and start() refuses. Patched browser APIs stay inert.
   */
  discard(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopEpoch++
    this.worker?.terminate()
    this.worker = undefined
    this.commitCallbacks.length = 0
    this.messages.length = 0
    this.clearBuffers()
    this.canvasRecorder?.discard()
    this.tagWatcher.discard()
    for (const timer of [
      this.startTimeout,
      this.coldInterval,
      this.childPollingInterval,
      this.iframeDebugInterval,
      this.xdomainDebugInterval,
    ]) {
      if (timer !== null) clearInterval(timer)
    }
    // another tab could hand this one a session token again
    this.bc?.close()
    try {
      this.session.reset()
      for (const key of [
        this.options.session_pageno_key,
        this.options.session_tabid_key,
        this.options.session_reset_key,
        this.sessionVersionKey,
        WATCHED_TAGS_KEY,
      ]) {
        this.sessionStorage.removeItem(key)
      }
      this.localStorage.removeItem(this.options.local_uuid_key)
      this.localStorage.removeItem(bufferStorageKey)
      this.localStorage.removeItem(MASK_KEY)
    } catch (e) {
      this.debug.error('OpenReplay: could not clear tracker storage', e)
    }
    // a capture callback may be running (a sanitizer, a start callback): tear down after it returns
    void Promise.resolve().then(() => this.stop(false))
  }

  stop(stopWorker = true): void {
    this.stopEpoch++
    if (this.activityState !== ActivityState.NotActive) {
      try {
        if (this.options.crossdomain?.enabled) {
          this.killChildrenFrames()
        }
        this.attributeSender.clear()
        this.sanitizer.clear()
        this.observer.disconnect()
        this.nodes.clear()
        this.ticker.stop()
        this.stopCallbacks.forEach((cb) => cb())
        this.tagWatcher.clear()
        if (this.worker && stopWorker) {
          // what was sent since the last commit goes into the final batch; if that is what
          // failed to post (onCommitError), it is dropped and the stop goes on
          try {
            this.postPendingNow()
          } catch (e) {
            this._debug('worker_commit', e)
          }
          this.worker.postMessage('stop')
        }
        this.canvasRecorder?.clear()
        this.messages.length = 0
        this.parentActive = false
        this.pageFrames = []
        this.recordedFrames = []
      } finally {
        this.activityState = ActivityState.NotActive
        this.debug.log('OpenReplay tracking stopped.')
      }
    }
  }
}
