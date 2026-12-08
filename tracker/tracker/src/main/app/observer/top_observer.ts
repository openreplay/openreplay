import Observer from './observer.js'
import { isElementNode, hasTag } from '../guards.js'

import IFrameObserver from './iframe_observer.js'
import ShadowRootObserver from './shadow_root_observer.js'
import { initUntaintedDom } from '../untaintedDom.js'
import IFrameOffsets, { Offset } from './iframe_offsets.js'

import { CreateDocument, SetNodeAttribute } from '../messages.gen.js'
import App from '../index.js'
import { IN_BROWSER, hasOpenreplayAttribute, canAccessIframe } from '../../utils.js'
import { SanitizeLevel } from '../sanitizer.js'

export enum InlineCssMode {
  Unset = -1,
  /** default behavior -- will parse and cache the css file on backend */
  Disabled = 0,
  /** will attempt to record the linked css file as AdoptedStyleSheet object */
  Inline = 1,
  /** will fetch the file, then simulate AdoptedStyleSheets behavior programmaticaly for the replay */
  InlineFetched = 2,
  /** will fetch the file, then save it as plain css inside <style> node */
  PlainFetched = 3,
}
const localhostStylesDoc = 'https://docs.openreplay.com/en/troubleshooting/localhost/'

export function getInlineOptions(mode: InlineCssMode, logger: (args: any) => void) {
  switch (mode) {
    case InlineCssMode.Inline:
      return {
        inlineRemoteCss: true,
        inlinerOptions: {
          forceFetch: false,
          forcePlain: false,
        },
      }
    case InlineCssMode.InlineFetched:
      return {
        inlineRemoteCss: true,
        inlinerOptions: {
          forceFetch: true,
          forcePlain: false,
        },
      }
    case InlineCssMode.PlainFetched:
      return {
        inlineRemoteCss: true,
        inlinerOptions: {
          forceFetch: true,
          forcePlain: true,
        },
      }
    case InlineCssMode.Unset:
      const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?/.test(
        window.location.href,
      )
      if (isLocalhost) {
        logger(
          `Enabling InlineCssMode.PlainFetched by default on localhost to preserve css styles, refer to ${localhostStylesDoc} for details, set InlineCssMode to 0 to skip this behavior`,
        )
        return {
          inlineRemoteCss: true,
          inlinerOptions: {
            forceFetch: true,
            forcePlain: true,
          },
        }
      } else {
        return {
          inlineRemoteCss: false,
          inlinerOptions: {
            forceFetch: false,
            forcePlain: false,
          },
        }
      }
    case InlineCssMode.Disabled:
    default:
      return {
        inlineRemoteCss: false,
        inlinerOptions: {
          forceFetch: false,
          forcePlain: false,
        },
      }
  }
}

export interface Options {
  captureIFrames: boolean
  disableSprites: boolean
  /**
   * with this option instead of using link element with href to load css,
   * we will try to parse the css text instead and send it as css rules set
   * can (and probably will) affect performance to certain degree,
   * especially if the css itself is crossdomain
   * @default InlineCssMode.None = 0
   * */
  inlineCss: InlineCssMode
  disableThrottling?: boolean
}

/** Send resolved used color-scheme ('dark'|'light'|'normal') for the player to force on replay. */
export function sendColorScheme(app: App): void {
  if (!IN_BROWSER) return
  const root = document.documentElement
  let declared = getComputedStyle(root).colorScheme
  if (!declared || declared === 'normal') {
    const meta = document.querySelector('meta[name="color-scheme" i]')
    const content = meta && meta.getAttribute('content')
    if (content) declared = content
  }
  let used = 'normal'
  if (declared && declared !== 'normal') {
    const prefersDark = !!window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    // resolve declared support against OS preference into the concrete used scheme
    used = declared.includes('dark') && (prefersDark || !declared.includes('light')) ? 'dark' : 'light'
  }
  app.send(SetNodeAttribute(0, '__openreplay_color_scheme', used))
}

type Context = Window & typeof globalThis
type ContextCallback = (context: Context) => void

const attachShadowNativeFn = IN_BROWSER ? Element.prototype.attachShadow : () => new ShadowRoot()

export default class TopObserver extends Observer {
  private readonly options: Options
  private readonly iframeOffsets: IFrameOffsets = new IFrameOffsets()
  readonly app: App

  constructor(params: { app: App; options: Partial<Options> }) {
    const opts = Object.assign(
      {
        captureIFrames: true,
        disableSprites: false,
        inlineCss: 0,
      },
      params.options,
    )
    const observerOptions = {
      disableSprites: opts.disableSprites,
      disableThrottling: opts.disableThrottling,
      ...getInlineOptions(opts.inlineCss, console.warn),
    }
    super(params.app, true, observerOptions)
    this.app = params.app
    this.options = opts
    // IFrames
    this.app.nodes.attachNodeCallback((node) => {
      if (
        hasTag(node, 'iframe') &&
        ((this.options.captureIFrames && !hasOpenreplayAttribute(node, 'obscured')) ||
          hasOpenreplayAttribute(node, 'capture')) &&
        // a hidden iframe (or one under a hidden ancestor) is a placeholder: skip its document
        !this.app.sanitizer.isHidden(this.app.nodes.getID(node) ?? -1)
      ) {
        this.handleIframe(node)
      }
    })

    // ShadowDOM
    this.app.nodes.attachNodeCallback((node) => {
      if (isElementNode(node) && node.shadowRoot !== null) {
        this.handleShadowRoot(node.shadowRoot)
      }
    })
  }

  private readonly contextCallbacks: Array<ContextCallback> = []

  // Attached once per Tracker instance
  private readonly contextsSet: WeakSet<Window> = new WeakSet()
  attachContextCallback(cb: ContextCallback) {
    this.contextCallbacks.push(cb)
  }

  getDocumentOffset(doc: Document): Offset {
    return this.iframeOffsets.getDocumentOffset(doc)
  }

  private iframeObserversArr: IFrameObserver[] = []
  private iframeObservers: WeakMap<HTMLIFrameElement | Document, IFrameObserver> = new WeakMap()
  private docObservers: WeakMap<Document, IFrameObserver> = new WeakMap()
  private handleIframe(iframe: HTMLIFrameElement): void {
    // setTimeout is required. Otherwise some event listeners (scroll, mousemove) applied in modules
    // do not work on the iframe document when it 've been loaded dynamically ((why?))
    const handle = this.app.safe(() =>
      setTimeout(() => {
        const id = this.app.nodes.getID(iframe)
        // also on a later load: the iframe may have been hidden since
        if (id === undefined || this.app.sanitizer.isHidden(id) || !canAccessIframe(iframe)) return
        const currentWin = iframe.contentWindow
        const currentDoc = iframe.contentDocument
        if (!currentDoc) {
          this.app.debug.warn('no doc for iframe found', iframe)
          return
        }
        if (currentDoc && this.docObservers.has(currentDoc)) {
          this.app.debug.info('doc already observed for', id)
          return
        }
        const observer = new IFrameObserver(this.app, false, {
          disableSprites: this.options.disableSprites,
          ...getInlineOptions(this.options.inlineCss, console.warn),
        })
        this.iframeObservers.set(iframe, observer)
        this.docObservers.set(currentDoc, observer)
        this.iframeObserversArr.push(observer)

        observer.observe(iframe)

        this.iframeOffsets.observe(iframe)
        if (
          currentWin &&
          // Sometimes currentWin.window is null (not in specification). Such window object is not functional
          currentWin === currentWin.window &&
          !this.contextsSet.has(currentWin) // for each context callbacks called once per Tracker (TopObserver) instance
          //TODO: more explicit logic
        ) {
          this.contextsSet.add(currentWin)
          this.patchFrameShadow(currentWin as Window & typeof globalThis)
          // @ts-ignore https://github.com/microsoft/TypeScript/issues/41684
          this.contextCallbacks.forEach((cb) => cb(currentWin))
        }
        // we need this delay because few iframes stacked one in another with rapid updates will break the player (or browser engine rather?)
      }, 250),
    )
    iframe.addEventListener('load', handle)
    handle()
  }

  protected releaseFrame(iframe: HTMLIFrameElement): void {
    const observer = this.iframeObservers.get(iframe)
    if (!observer) return
    observer.disconnect()
    this.iframeObservers.delete(iframe)
    this.iframeObserversArr = this.iframeObserversArr.filter((o) => o !== observer)
    const doc = canAccessIframe(iframe) ? iframe.contentDocument : null
    if (doc && this.docObservers.get(doc) === observer) {
      this.docObservers.delete(doc)
      // its nodes stop being polled or re-sent (inputs, nested iframes)
      this.clearSubtreeRegistration(doc)
    }
  }

  protected releaseShadow(host: Element): void {
    const root = host.shadowRoot
    const observer = root && this.shadowRootObservers.get(root)
    if (!root || !observer) return
    observer.disconnect()
    this.shadowRootObservers.delete(root)
    this.clearSubtreeRegistration(root)
  }

  private observing = false
  /** a same-origin iframe has its own Element.prototype; patched once per context, idle while stopped */
  private patchFrameShadow(win: Window & typeof globalThis) {
    const proto = win.Element?.prototype
    const native = proto?.attachShadow
    if (!proto || proto === Element.prototype || !native) return
    const observer = this
    proto.attachShadow = function (this: Element, init: ShadowRootInit) {
      const shadow = native.call(this, init)
      if (observer.observing) observer.handleShadowRoot(shadow)
      return shadow
    }
  }

  private shadowRootObservers: Map<ShadowRoot, ShadowRootObserver> = new Map()
  private handleShadowRoot(shRoot: ShadowRoot) {
    this.shadowRootObservers.forEach((obs, root) => {
      if (root === shRoot || !root.host.isConnected) {
        obs.disconnect()
        this.shadowRootObservers.delete(root)
      }
    })
    const hostId = this.app.nodes.getID(shRoot.host)
    // a hidden host is a placeholder: its shadow root is not recorded
    if (hostId !== undefined && this.app.sanitizer.isHidden(hostId)) return
    const observer = new ShadowRootObserver(this.app, false, {
      disableSprites: this.options.disableSprites,
      ...getInlineOptions(this.options.inlineCss, console.warn),
    })
    this.shadowRootObservers.set(shRoot, observer)
    observer.observe(shRoot.host)
  }

  observe(): void {
    // Protection from several subsequent calls?
    initUntaintedDom()
    this.observing = true

    const observer = this
    Element.prototype.attachShadow = function () {
      // eslint-disable-next-line
      const shadow = attachShadowNativeFn.apply(this, arguments)
      observer.handleShadowRoot(shadow)
      return shadow
    }
    this.resetThrottledSetNodeData()
    this.app.nodes.clear()
    // Can observe documentElement (<html>) here, because it is not supposed to be changing.
    // However, it is possible in some exotic cases and may cause an ignorance of the newly created <html>
    // In this case context.document have to be observed, but this will cause
    // the change in the re-player behaviour caused by CreateDocument message:
    //   the 0-node ("fRoot") will become #document rather than documentElement as it is now.
    // Alternatively - observe(#document) then bindNode(documentElement)
    this.observeRoot(
      window.document,
      () => {
        this.app.send(CreateDocument())
        // it has no node_id here
        this.app.nodes.callNodeCallbacks(document, true)
      },
      window.document.documentElement,
    )

    // Send before `orloaded` so it lands in the initial visual batch (see sendColorScheme).
    sendColorScheme(this.app)

    // "DOM parsed" signal: observeRoot sent the full initial tree synchronously above.
    // The worker keys on this attribute (BatchWriter) to finalize the visual batch.
    this.app.send(SetNodeAttribute(0, 'orloaded', 'true'))

    if (IN_BROWSER && window.matchMedia) {
      this.colorSchemeMQL = window.matchMedia('(prefers-color-scheme: dark)')
      this.colorSchemeListener = this.app.safe(() => sendColorScheme(this.app))
      this.colorSchemeMQL.addEventListener?.('change', this.colorSchemeListener)
    }
  }

  private colorSchemeMQL: MediaQueryList | null = null
  private colorSchemeListener: ((e: MediaQueryListEvent) => void) | null = null


  crossdomainObserve(
    rootNodeId: number,
    frameOder: number,
    frameLevel: number,
    level = SanitizeLevel.Plain,
  ) {
    initUntaintedDom()
    this.observing = true
    const observer = this
    Element.prototype.attachShadow = function () {
      // eslint-disable-next-line
      const shadow = attachShadowNativeFn.apply(this, arguments)
      observer.handleShadowRoot(shadow)
      return shadow
    }
    this.app.nodes.clear()
    this.app.nodes.crossdomainMode(frameLevel, frameOder)
    const iframeObserver = new IFrameObserver(this.app, false, {
      disableSprites: this.options.disableSprites,
      ...getInlineOptions(this.options.inlineCss, console.warn),
    })
    this.iframeObservers.set(window.document, iframeObserver)
    this.iframeObserversArr.push(iframeObserver)
    iframeObserver.syntheticObserve(rootNodeId, window.document, level)
  }

  disconnect() {
    if (this.colorSchemeMQL && this.colorSchemeListener) {
      this.colorSchemeMQL.removeEventListener?.('change', this.colorSchemeListener)
    }
    this.colorSchemeMQL = null
    this.colorSchemeListener = null
    this.iframeOffsets.clear()
    this.observing = false
    Element.prototype.attachShadow = attachShadowNativeFn
    this.iframeObserversArr.forEach((observer) => observer.disconnect())
    this.iframeObserversArr = []
    this.iframeObservers = new WeakMap()
    this.shadowRootObservers.forEach((observer) => observer.disconnect())
    this.shadowRootObservers.clear()
    this.docObservers = new WeakMap()
    super.disconnect()
  }
}
