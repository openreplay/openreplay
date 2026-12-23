const DEPRECATED_ATTRS = { htmlmasked: 'hidden', masked: 'obscured' }

export const IN_BROWSER = !(typeof window === 'undefined')

export const IS_FIREFOX = IN_BROWSER && navigator.userAgent.match(/firefox|fxios/i)

export const MAX_STR_LEN = 1e5

// Buggy to use `performance.timeOrigin || performance.timing.navigationStart`
// https://github.com/mdn/content/issues/4713
// Maybe move to timer/ticker
let timeOrigin: number = IN_BROWSER ? Date.now() - performance.now() : 0
export function adjustTimeOrigin() {
  timeOrigin = Date.now() - performance.now()
}

export function getTimeOrigin() {
  return timeOrigin
}

export const now: () => number =
  IN_BROWSER && !!performance.now
    ? () => Math.round(performance.now() + timeOrigin)
    : () => Date.now()

export const stars: (str: string) => string =
  'repeat' in String.prototype
    ? (str: string): string => '*'.repeat(str.length)
    : (str: string): string => str.replace(/./g, '*')

export function normSpaces(str: string): string {
  return str ? str.trim().replace(/\s+/g, ' ') : ''
}

// isAbsoluteUrl regexp:  /^([a-z][a-z\d\+\-\.]*:)?\/\//i.test(url)
export function isURL(s: string): boolean {
  return s.startsWith('https://') || s.startsWith('http://')
}

// TODO: JOIN IT WITH LOGGER somehow (use logging decorators?); Don't forget about index.js loggin when there is no logger instance.

export const DOCS_HOST = 'https://docs.openreplay.com'

const warnedFeatures: { [key: string]: boolean } = {}
export function deprecationWarn(nameOfFeature: string, useInstead: string, docsPath = '/'): void {
  if (warnedFeatures[nameOfFeature]) {
    return
  }
  console.warn(
    `OpenReplay: ${nameOfFeature} is deprecated. ${
      useInstead ? `Please, use ${useInstead} instead.` : ''
    } Visit ${DOCS_HOST}${docsPath} for more information.`,
  )
  warnedFeatures[nameOfFeature] = true
}

export function getCustomAttributeLabel(e: Element, customAttributes?: string[]): string {
  if (!customAttributes || customAttributes.length === 0) return ''
  const parts: string[] = []
  for (const attr of customAttributes) {
    const value = e.getAttribute(attr)
    if (value !== null) {
      parts.push(`[${attr}=${value}]`)
    }
  }
  return parts.join('')
}

export function getClassSelector(e: Element): string {
  if (!e.classList || e.classList.length === 0) return ''
  return '.' + Array.from(e.classList).join('.')
}

export const cssEscape: (str: string) => string =
  (typeof CSS !== 'undefined' && CSS.escape) || ((str: string) => str)

/** escape a value that goes inside a quoted css attribute selector */
export function cssAttrValue(value: string): string {
  return value.replace(/(["\\])/g, '\\$1')
}

export function getCustomAttributeSelector(e: Element, customAttributes?: string[]): string {
  if (!customAttributes || customAttributes.length === 0) return ''
  for (const attr of customAttributes) {
    const value = e.getAttribute(attr)
    if (value !== null) {
      return `[${attr}="${cssAttrValue(value)}"]`
    }
  }
  return ''
}

const TEXT_LABEL_ATTRIBUTES = ['aria-label', 'title', 'alt', 'placeholder']
const VALUE_INPUT_TYPES = ['button', 'submit', 'reset']

function cleanLabel(str: string): string {
  const label = normSpaces(str)
  return /[a-z0-9]/i.test(label) ? label.slice(0, 100) : ''
}

function getOwnTextLabel(
  e: Element,
  getInnerText: (el: HTMLElement) => string,
  isMasked: (el: Element) => boolean,
  isAncestor: boolean,
): string {
  const tag = e.tagName.toUpperCase()
  if (tag !== 'SELECT') {
    const rawText = getInnerText(e as HTMLElement) || ''
    // truncated or multiline text belongs to a container, not to this element
    if (rawText.length <= 100 && !(isAncestor && /[\r\n]/.test(rawText))) {
      const text = cleanLabel(rawText)
      if (text) return text
    }
  }
  if (isMasked(e)) return ''
  for (const attr of TEXT_LABEL_ATTRIBUTES) {
    const value = e.getAttribute(attr)
    if (value) {
      const label = cleanLabel(value)
      if (label) return label
    }
  }
  if (tag === 'INPUT' && VALUE_INPUT_TYPES.includes((e as HTMLInputElement).type)) {
    const label = cleanLabel((e as HTMLInputElement).value)
    if (label) return label
  }
  // icon-only elements carry their meaning on a child
  const describedChild = e.querySelector('[aria-label], img[alt], [title]')
  if (describedChild && !isMasked(describedChild)) {
    for (const attr of TEXT_LABEL_ATTRIBUTES) {
      const value = describedChild.getAttribute(attr)
      if (value) {
        const label = cleanLabel(value)
        if (label) return label
      }
    }
  }
  return ''
}

/**
 * human readable label of a clicked element: its own text/description,
 * then the same for a few ancestors (a click on an icon inside a card)
 * */
export function getTextualLabel(
  e: Element,
  getInnerText: (el: HTMLElement) => string,
  isMasked: (el: Element) => boolean,
  maxAncestors = 2,
): string {
  let el: Element | null = e
  for (let depth = 0; el !== null && depth <= maxAncestors; depth++) {
    const label = getOwnTextLabel(el, getInnerText, isMasked, depth > 0)
    if (label) return label
    el = el.parentElement
  }
  return ''
}

export function getLabelAttribute(e: Element): string | null {
  let value = e.getAttribute('data-openreplay-label')
  if (value !== null) {
    return value
  }
  value = e.getAttribute('data-asayer-label')
  if (value !== null) {
    deprecationWarn('"data-asayer-label" attribute', '"data-openreplay-label" attribute', '/')
  }
  return value
}

export function hasOpenreplayAttribute(e: Element, attr: string): boolean {
  const newName = `data-openreplay-${attr}`
  if (e.hasAttribute(newName)) {
    // @ts-ignore
    if (DEPRECATED_ATTRS[attr]) {
      deprecationWarn(
        `"${newName}" attribute`,
        // @ts-ignore
        `"${DEPRECATED_ATTRS[attr] as string}" attribute`,
        '/en/sdk/sanitize-data',
      )
    }
    return true
  }

  return false
}

/**
 * checks if iframe is accessible
 **/
export function canAccessIframe(iframe: HTMLIFrameElement) {
  try {
    return Boolean(iframe.contentDocument)
  } catch (e) {
    return false
  }
}

export function canAccessTarget(target: EventTarget): boolean {
  try {
    if (target instanceof HTMLIFrameElement) {
      void target.contentDocument
    } else if (target instanceof Window) {
      void target.document
    } else if (target instanceof Document) {
      void target.defaultView
    } else if ('nodeType' in target) {
      void (target as Node).nodeType
    } else if ('addEventListener' in target) {
      void (target as EventTarget).addEventListener
    }
    return true
  } catch (e) {
    if (e instanceof DOMException && e.name === 'SecurityError') {
      return false
    }
  }

  return true
}

function dec2hex(dec: number) {
  return dec.toString(16).padStart(2, '0')
}

export function generateRandomId(len?: number) {
  const arr: Uint8Array = new Uint8Array((len || 40) / 2)
  // msCrypto = IE11
  // @ts-ignore
  const safeCrypto = window.crypto || window.msCrypto
  if (safeCrypto) {
    safeCrypto.getRandomValues(arr)
  } else {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256)
  }
  return Array.from(arr, dec2hex).join('')
}

/** e.g. `UTC+05:30` */
export function getTimezone() {
  const offset = new Date().getTimezoneOffset() * -1
  const sign = offset >= 0 ? '+' : '-'
  const hours = Math.floor(Math.abs(offset) / 60)
  const minutes = Math.abs(offset) % 60
  return `UTC${sign}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
}

export function inIframe() {
  try {
    return window.self && window.top && window.self !== window.top
  } catch (e) {
    return true
  }
}

/**
 * Because angular devs decided that its a good idea to override a browser apis
 * we need to use this to achieve safe behavior
 * */
export function ngSafeBrowserMethod(method: string): string {
  // @ts-ignore
  return window.Zone && '__symbol__' in window.Zone
    ? // @ts-ignore
      window['Zone']['__symbol__'](method)
    : method
}

export function createMutationObserver(cb: MutationCallback, forceNgOff?: boolean) {
  if (!forceNgOff) {
    const mObserver = ngSafeBrowserMethod('MutationObserver') as 'MutationObserver'
    return new window[mObserver](cb)
  } else {
    return new MutationObserver(cb)
  }
}

export function createEventListener(
  target: EventTarget,
  event: string,
  cb: EventListenerOrEventListenerObject,
  capture?: boolean,
  forceNgOff?: boolean,
) {
  // we need to check if target is crossorigin frame or no and if we can access it
  if (!canAccessTarget(target)) {
    return
  }
  let safeAddEventListener = 'addEventListener' as unknown as 'addEventListener'
  if (!forceNgOff) {
    safeAddEventListener = ngSafeBrowserMethod('addEventListener') as 'addEventListener'
  }
  try {
    // parent has angular, but child frame don't
    if (target[safeAddEventListener]) {
      target[safeAddEventListener](event, cb, capture)
    } else {
      // @ts-ignore
      target.addEventListener(event, cb, capture)
    }
  } catch (e) {
    const msg = e.message
    console.error(
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      `Openreplay: ${msg}; if this error is caused by an IframeObserver, ignore it`,
      event,
      target,
    )
  }
}

export function deleteEventListener(
  target: EventTarget,
  event: string,
  cb: EventListenerOrEventListenerObject,
  capture?: boolean,
  forceNgOff?: boolean,
) {
  if (!canAccessTarget(target)) {
    return
  }
  let safeRemoveEventListener = 'removeEventListener' as unknown as 'removeEventListener'
  if (!forceNgOff) {
    safeRemoveEventListener = ngSafeBrowserMethod('removeEventListener') as 'removeEventListener'
  }
  try {
    if (target[safeRemoveEventListener]) {
      target[safeRemoveEventListener](event, cb, capture)
    } else {
      // @ts-ignore
      target.removeEventListener(event, cb, capture)
    }
  } catch (e) {
    const msg = e.message
    console.error(
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      `Openreplay: ${msg}; if this error is caused by an IframeObserver, ignore it`,
      event,
      target,
    )
  }
}

/**
 * Wraps a method other libraries may wrap too. The returned function turns the wrapper off, and
 * takes it out unless something was put on top of it since.
 */
export function patchMethod<T extends object, K extends keyof T>(
  owner: T,
  name: K,
  wrap: (original: T[K], isOn: () => boolean) => T[K],
): () => void {
  const original = owner[name]
  let on = true
  const wrapper = wrap(original, () => on)
  owner[name] = wrapper
  return () => {
    on = false
    if (owner[name] === wrapper) owner[name] = original
  }
}

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>()
  get length() {
    return this.items.size
  }
  key = (i: number) => [...this.items.keys()][i] ?? null
  getItem = (key: string) => this.items.get(key) ?? null
  setItem = (key: string, value: string) => void this.items.set(key, String(value))
  removeItem = (key: string) => void this.items.delete(key)
  clear = () => this.items.clear()
}

/** Reading window.localStorage throws in a sandboxed iframe, or when third-party storage is blocked. */
export function frameStorage(name: 'localStorage' | 'sessionStorage'): Storage {
  try {
    return window[name]
  } catch {
    return new MemoryStorage()
  }
}

class FIFOTaskScheduler {
  taskQueue: any[]
  isRunning: boolean
  /** the step waiting for an animation frame, if any */
  private pendingStep: (() => void) | null = null
  private watchingVisibility = false
  constructor() {
    this.taskQueue = []
    this.isRunning = false
  }

  // rAF never fires in a background tab: a step already waiting for one when the tab
  // gets hidden would hold the queue (and every commit) until it is shown again
  private watchVisibility() {
    if (this.watchingVisibility || typeof document === 'undefined') return
    this.watchingVisibility = true
    document.addEventListener('visibilitychange', () => {
      const step = this.pendingStep
      if (document.hidden && step) setTimeout(step, 0)
    })
  }

  // Adds a task to the queue
  addTask(task: () => any, onError?: (e: unknown) => void) {
    this.taskQueue.push({ task, onError })
    this.runTasks()
  }

  // Runs tasks from the queue
  runTasks() {
    if (this.isRunning || this.taskQueue.length === 0) {
      return
    }

    this.isRunning = true

    const executeNextTask = (sync: boolean) => {
      if (this.taskQueue.length === 0) {
        this.isRunning = false
        return
      }

      // Get the next task and execute it. A task that throws (or rejects) must
      // still schedule the next one: leaving `isRunning` true strands the queue
      // for the lifetime of the page, and since commits run through here that
      // silently ends the recording. See #4836.
      const { task, onError } = this.taskQueue.shift()
      const scheduleNext = () => {
        let done = false
        const step = () => {
          if (done) return
          done = true
          if (this.pendingStep === step) this.pendingStep = null
          executeNextTask(false)
        }
        if (typeof document !== 'undefined' && document.hidden) {
          setTimeout(step, 0)
        } else {
          this.pendingStep = step
          this.watchVisibility()
          requestAnimationFrame(step)
        }
      }
      let result: any
      try {
        result = task()
      } catch (e) {
        scheduleNext()
        // only the synchronous first task still has its caller on the stack
        if (sync) throw e
        onError?.(e)
        return
      }
      Promise.resolve(result).then(scheduleNext, scheduleNext)
    }

    executeNextTask(true)
  }
}

const scheduler = new FIFOTaskScheduler()
export function requestIdleCb(callback: () => void, onError?: (e: unknown) => void) {
  // performance improvement experiment;
  scheduler.addTask(callback, onError)
  /**
   * This is a brief polyfill that suits our needs
   * I took inspiration from Microsoft Clarity polyfill on this one
   * then adapted it a little bit
   *
   * I'm very grateful for their bright idea
   * */
  // const taskTimeout = 3000
  // if (window.requestIdleCallback) {
  //   return window.requestIdleCallback(callback, { timeout: taskTimeout })
  // } else {
  //   const channel = new MessageChannel()
  //   const incoming = channel.port1
  //   const outgoing = channel.port2
  //
  //   incoming.onmessage = (): void => {
  //     callback()
  //   }
  //   requestAnimationFrame((): void => {
  //     outgoing.postMessage(1)
  //   })
  // }
}

export function simpleMerge<T>(defaultObj: T, givenObj: Partial<T>): T {
  const result = { ...defaultObj }

  for (const key in givenObj) {
    // eslint-disable-next-line no-prototype-builtins
    if (givenObj.hasOwnProperty(key)) {
      const userOptionValue = givenObj[key]
      const defaultOptionValue = defaultObj[key]

      if (
        typeof userOptionValue === 'object' &&
        !Array.isArray(userOptionValue) &&
        userOptionValue !== null
      ) {
        result[key] = simpleMerge(defaultOptionValue || {}, userOptionValue) as any
      } else {
        result[key] = userOptionValue as any
      }
    }
  }

  return result
}

export function throttleWithTrailing<K, Args extends any[]>(
  fn: (key: K, ...args: Args) => void,
  interval: number
): ((key: K, ...args: Args) => void) & { clear: () => void } {
  const lastCalls = new Map<K, number>();
  const timeouts = new Map<K, ReturnType<typeof setTimeout>>();
  const lastArgs = new Map<K, Args>();
  let sweptAt = 0;

  const throttled = function (key: K, ...args: Args) {
    const now = Date.now();
    // a leading call with no follow-up leaves an entry no trailing call removes
    if (now - sweptAt >= interval) {
      sweptAt = now;
      for (const [k, t] of lastCalls) {
        if (now - t >= interval) lastCalls.delete(k);
      }
    }
    const lastCall = lastCalls.get(key) ?? 0;
    const remaining = interval - (now - lastCall);

    lastArgs.set(key, args);

    if (remaining <= 0) {
      if (timeouts.has(key)) {
        clearTimeout(timeouts.get(key)!);
        timeouts.delete(key);
      }
      lastCalls.set(key, now);
      // args are consumed now; don't retain them keyed by every id we ever saw
      lastArgs.delete(key);
      fn(key, ...args);
    } else if (!timeouts.has(key)) {
      const timeoutId = setTimeout(() => {
        timeouts.delete(key);
        const finalArgs = lastArgs.get(key)!;
        // Trailing call closes the throttle window for this key: drop its
        // bookkeeping so the maps don't grow one permanent entry per key.
        lastArgs.delete(key);
        lastCalls.delete(key);
        fn(key, ...finalArgs);
      }, remaining);
      timeouts.set(key, timeoutId);
    }
  };

  throttled.clear = () => {
    for (const timeout of timeouts.values()) {
      clearTimeout(timeout);
    }
    timeouts.clear();
    lastArgs.clear();
    lastCalls.clear();
  };

  return throttled;
}
