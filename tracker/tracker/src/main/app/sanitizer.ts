import type App from './index.js'
import { hasOpenreplayAttribute } from '../utils.js'
import { isElementNode, isTextNode } from './guards.js'
import { firstChild, nextSibling, parentNode } from './untaintedDom.js'

export enum SanitizeLevel {
  Plain,
  Obscured,
  Hidden,
}

export interface Options {
  /**
   * Sanitize emails in text DOM nodes
   *
   * (for inputs, look for obscureInputEmails)
   * */
  obscureTextEmails: boolean
  /**
   * Sanitize emails in text DOM nodes
   *
   * (for inputs, look for obscureInputNumbers)
   * */
  obscureTextNumbers: boolean
  /**
   * Sanitize the DOM node based on the returned level
   * (Plain = 0, Obscured = 1, Hidden = 2)
   *
   * higher security levels will override other settings or data-params.
   *
   * @param node - the DOM node to sanitize
   * @returns the level of sanitization to apply
   *
   * */
  domSanitizer?: (node: Element) => SanitizeLevel
  /**
   * private by default mode that will mask all elements not marked by data-openreplay-unmask
   * (unmask applies to the marked element and all of its descendants)
   * */
  privateMode?: boolean
  /**
   * Masked text keeps a random share of its stars (none to all) and masked inputs drop up to a
   * third of theirs, so the stars don't give away the length of what they hide. The draw depends
   * only on the length and a random key kept in localStorage, so repeats show the same stars.
   * `<select>` values and their options keep exact lengths, so the choice still shows.
   * */
  randomizeMaskLength?: boolean
}

const UNMASK_SELECTOR = '[data-openreplay-unmask]'
const MASK_SELECTOR = '[data-openreplay-obscured],[data-openreplay-masked]'

// closest() that continues through shadow roots up to their hosts
function closestComposed(el: Element, selector: string): Element | null {
  let current: Element | null = el
  while (current) {
    const match = current.closest(selector)
    if (match) {
      return match
    }
    // nodeType check instead of instanceof: shadow roots inside iframes belong to another realm
    const root = current.getRootNode() as ShadowRoot
    current = root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host ? root.host : null
  }
  return null
}

// Unmask applies to the whole subtree, including content of shadow roots under an unmasked host.
const isUnmasked = (el: Element) => closestComposed(el, UNMASK_SELECTOR) !== null

function composedParentElement(node: Node): Element | null {
  if (node.parentElement) return node.parentElement
  const root = node.parentNode as ShadowRoot | null
  return root && root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host ? root.host : null
}

// Where the root of `node`'s tree takes its level from: a shadow host, or the <iframe> of a recorded document.
function hostOf(node: Node): Element | null {
  const root = node.getRootNode() as ShadowRoot | Document
  if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) return (root as ShadowRoot).host ?? null
  if (root.nodeType !== Node.DOCUMENT_NODE || root === document) return null
  try {
    return (root as Document).defaultView?.frameElement ?? null
  } catch {
    return null
  }
}

const STATE_VALUE_TAGS = new Set(['li', 'meter', 'progress'])

export const isStateAttribute = (el: Element, name: string) =>
  name === 'value'
    ? STATE_VALUE_TAGS.has(el.localName)
    : name.startsWith('data-') && !name.startsWith('data-openreplay-')

function hasStateAttribute(el: Element): boolean {
  const attrs = el.attributes
  for (let i = 0; i < attrs.length; i++) if (isStateAttribute(el, attrs[i].nodeName)) return true
  return false
}

export const stringWiper =(input: string) =>
  input
    .trim()
    .replace(/[^\f\n\r\t\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff\s]/g, '*')

export const MASK_KEY = '__openreplay_mask_key'

// fresh draws on every send would give the length away as the largest of them
function getMaskKey(storage: Storage | undefined): [number, number] {
  const key = crypto.getRandomValues(new Uint32Array(2))
  try {
    const stored = storage?.getItem(MASK_KEY)?.split('.').map(Number)
    if (stored?.length === 2 && stored.every(Number.isInteger)) return [stored[0], stored[1]]
    storage?.setItem(MASK_KEY, `${key[0]}.${key[1]}`)
  } catch {}
  return [key[0], key[1]]
}

const rotl = (x: number, b: number) => (x << b) | (x >>> (32 - b))

/** HalfSipHash-2-4 of two words: a keyed PRF, so the stars can't be mapped back to a length without the key */
function halfSipHash([k0, k1]: [number, number], m0: number, m1: number): number {
  let v0 = k0
  let v1 = k1
  let v2 = 0x6c796765 ^ k0
  let v3 = 0x74656462 ^ k1
  const rounds = (n: number) => {
    for (let i = 0; i < n; i++) {
      v0 = (v0 + v1) | 0
      v1 = rotl(v1, 5) ^ v0
      v0 = rotl(v0, 16)
      v2 = (v2 + v3) | 0
      v3 = rotl(v3, 8) ^ v2
      v0 = (v0 + v3) | 0
      v3 = rotl(v3, 7) ^ v0
      v2 = (v2 + v1) | 0
      v1 = rotl(v1, 13) ^ v2
      v2 = rotl(v2, 16)
    }
  }
  // the two words, then the final block holding the message length (8 bytes)
  for (const m of [m0, m1, 8 << 24]) {
    v3 ^= m
    rounds(2)
    v0 ^= m
  }
  v2 ^= 0xff
  rounds(4)
  return (v1 ^ v3) >>> 0
}

function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const TEXT = 1
const INPUT = 2

export default class Sanitizer {
  // Node id -> level. Plain (0) is never stored; a missing entry means Plain.
  // A map (not the old grow-only Sets) so levels can be raised and lowered.
  private readonly levels: Map<number, SanitizeLevel> = new Map()
  /** elements domSanitizer masked when their level was last computed */
  private readonly sanitizerMasked = new WeakSet<Element>()
  /** privateMode: obscured ids whose data-* were last sent masked */
  private readonly maskedData = new Set<number>()
  private readonly options: Options
  public readonly privateMode: boolean
  /** without one, only data-openreplay-* attributes decide a level */
  public readonly hasDomSanitizer: boolean
  private readonly app: App
  /** randomizeMaskLength: keys the star counts */
  private readonly maskKey: [number, number] | null

  constructor(params: { app: App; options?: Partial<Options> }) {
    this.app = params.app
    const defaultOptions: Options = {
      obscureTextEmails: true,
      obscureTextNumbers: false,
      privateMode: false,
      domSanitizer: undefined,
    }
    this.privateMode = params.options?.privateMode ?? false
    this.options = Object.assign(defaultOptions, params.options)
    this.hasDomSanitizer = this.options.domSanitizer !== undefined
    this.maskKey = this.options.randomizeMaskLength ? getMaskKey(this.app.localStorage) : null
  }

  /** stringWiper(), keeping a random number of the stars with randomizeMaskLength */
  wipe(text: string): string {
    if (this.maskKey === null) return stringWiper(text)
    text = text.trim()
    let left = text.replace(/\s+/g, '').length
    // drawn from the length alone: the result tells no more than stringWiper() would
    const random = mulberry32(halfSipHash(this.maskKey, TEXT, left))
    let keep = Math.floor(random() * (left + 1))
    // keep/left odds per character keep exactly `keep`, spread over the words
    return text.replace(/\S/g, () => (random() * left-- < keep ? (keep--, '*') : '')).trim()
  }

  /** star count of a masked input; with randomizeMaskLength up to a third fewer, so typing still shows */
  inputMask(value: string): number {
    if (this.maskKey === null) return value.length
    const n = value.length
    return n - (halfSipHash(this.maskKey, INPUT, n) % (Math.ceil(n / 3) + 1))
  }

  // Pure recomputation of a node's level from the live DOM + parent level.
  // Reading current state on every call is what lets resanitize() pick up
  // runtime attribute/domSanitizer changes.
  computeLevel(node: Node, parentLevel: SanitizeLevel): SanitizeLevel {
    // privateMode default masking is a floor: hidden rules below still apply
    let privateObscured = false
    if (this.options.privateMode) {
      if (isElementNode(node)) {
        if (!isUnmasked(node)) {
          privateObscured = true
        } else {
          const parent = composedParentElement(node)
          // Root of an unmasked region: its parent is obscured only by privateMode itself,
          // so inherit just explicit masks (or hidden), not the private default.
          if (parentLevel === SanitizeLevel.Obscured && !(parent && isUnmasked(parent))) {
            const from = parent ?? hostOf(node)
            parentLevel =
              from && this.explicitlyMasked(from) ? SanitizeLevel.Obscured : SanitizeLevel.Plain
          }
        }
      } else if (isTextNode(node)) {
        const parent = composedParentElement(node)
        if (!(parent && isUnmasked(parent))) {
          privateObscured = true
        }
      }
    }

    let level: SanitizeLevel = SanitizeLevel.Plain

    if (
      parentLevel >= SanitizeLevel.Obscured ||
      (isElementNode(node) &&
        (hasOpenreplayAttribute(node, 'masked') || hasOpenreplayAttribute(node, 'obscured')))
    ) {
      level = SanitizeLevel.Obscured
    }
    if (
      parentLevel === SanitizeLevel.Hidden ||
      (isElementNode(node) &&
        (hasOpenreplayAttribute(node, 'htmlmasked') || hasOpenreplayAttribute(node, 'hidden')))
    ) {
      level = SanitizeLevel.Hidden
    }

    if (this.options.domSanitizer !== undefined && isElementNode(node)) {
      const sanitizeLevel = this.options.domSanitizer(node)
      if (sanitizeLevel >= SanitizeLevel.Obscured) this.sanitizerMasked.add(node)
      else this.sanitizerMasked.delete(node)
      if (sanitizeLevel === SanitizeLevel.Obscured && level < SanitizeLevel.Obscured) {
        level = SanitizeLevel.Obscured
      }
      if (sanitizeLevel === SanitizeLevel.Hidden) {
        level = SanitizeLevel.Hidden
      }
    }

    if (privateObscured && level < SanitizeLevel.Obscured) {
      level = SanitizeLevel.Obscured
    }
    return level
  }

  getLevel(id: number): SanitizeLevel {
    return this.levels.get(id) ?? SanitizeLevel.Plain
  }

  // Sets a node's level (either direction) and returns the previous one.
  setLevel(id: number, level: SanitizeLevel): SanitizeLevel {
    const prev = this.getLevel(id)
    if (level !== SanitizeLevel.Obscured) this.maskedData.delete(id)
    if (level === SanitizeLevel.Plain) {
      this.levels.delete(id)
    } else {
      this.levels.set(id, level)
    }
    return prev
  }

  handleNode(id: number, parentID: number, node: Node) {
    const level = this.computeLevel(node, this.getLevel(parentID))
    // Escalate-only: commits never lower a level, only resanitize/setLevel do.
    if (level > this.getLevel(id)) {
      this.setLevel(id, level)
    }
  }

  // handleNode() for a shadow root or iframe document, whose host may have moved under a mask
  handleRoot(id: number, root: Node) {
    const host = hostOf(root)
    if (host === null) return
    const level = this.currentLevel(host)
    if (level > this.getLevel(id)) {
      this.setLevel(id, level)
    }
  }

  // from the live tree: the stored levels below a node moved or masked since lag behind
  private currentLevel(el: Element): SanitizeLevel {
    const parent = parentNode(el)
    const above = parent !== null && isElementNode(parent) ? parent : hostOf(el)
    const level = this.computeLevel(el, above ? this.currentLevel(above) : SanitizeLevel.Plain)
    const id = this.app.nodes.getID(el)
    const stored = id === undefined ? SanitizeLevel.Plain : this.getLevel(id)
    return stored > level ? stored : level
  }

  sanitize(id: number, data: string): string {
    if (this.getLevel(id) >= SanitizeLevel.Obscured) {
      // TODO: is it the best place to put trim() ? Might trimmed spaces be considered in layout in certain cases?
      return this.wipe(data)
    }

    if (this.options.obscureTextNumbers) {
      data = data.replace(/\d/g, '0')
    }
    if (this.options.obscureTextEmails && data.includes('@')) {
      // Match every email-like substring anywhere in the text (not just when the
      // whole node is a single email), and preserve every domain label including
      // multi-part TLDs (e.g. .co.uk) so nothing leaks through unmasked.
      data = data.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, (email) => {
        const atIdx = email.lastIndexOf('@')
        const name = email.slice(0, atIdx)
        const domain = email.slice(atIdx + 1)
        const maskedDomain = domain
          .split('.')
          .map((part) => this.wipe(part))
          .join('.')
        return `${this.wipe(name)}@${maskedDomain}`
      })
    }
    return data
  }

  hasMasked(): boolean {
    return this.levels.size > 0
  }

  isObscured(id: number): boolean {
    return this.getLevel(id) >= SanitizeLevel.Obscured
  }

  /**
   * data-* and li/meter/progress values mostly hold UI state that styles select or draw on
   * ([data-state=open], list numbering, gauges): masked under an explicit mask or hide only, not
   * under the page-wide privateMode default.
   */
  masksStateAttributes(id: number, el: Element): boolean {
    const masked = this.stateAttributesMasked(id, el)
    if (this.options.privateMode && this.getLevel(id) === SanitizeLevel.Obscured) {
      if (masked) this.maskedData.add(id)
      else this.maskedData.delete(id)
    }
    return masked
  }

  /** masksStateAttributes() without noting the state for stateMaskChanged() */
  stateAttributesMasked(id: number, el: Element): boolean {
    const level = this.getLevel(id)
    if (level === SanitizeLevel.Hidden) return true
    if (level !== SanitizeLevel.Obscured) return false
    return !this.options.privateMode || this.explicitlyMasked(el)
  }

  /**
   * privateMode: an explicit mask came or went on content the default already obscures. The level
   * stays, so this is what tells the observers to re-send the state attributes (`maskOnly`: new masks only).
   */
  stateMaskChanged(id: number, el: Element, maskOnly = false): boolean {
    if (!this.options.privateMode || this.getLevel(id) !== SanitizeLevel.Obscured) return false
    if (!hasStateAttribute(el)) return false
    const masked = this.explicitlyMasked(el)
    return masked !== this.maskedData.has(id) && (masked || !maskOnly)
  }

  /** domSanitizer masked `el` when its level was last computed */
  maskedBySanitizer(el: Element): boolean {
    return this.hasDomSanitizer && this.sanitizerMasked.has(el)
  }

  /**
   * Masked by data-openreplay-obscured/-masked or domSanitizer on `el` or an ancestor, through
   * shadow hosts and recorded iframes, which pass their level on.
   */
  explicitlyMasked(el: Element): boolean {
    for (let cur: Element | null = el; cur !== null; cur = hostOf(cur)) {
      if (!this.hasDomSanitizer) {
        if (cur.closest(MASK_SELECTOR)) return true
        continue
      }
      for (let a: Element | null = cur; a !== null; a = a.parentElement) {
        if (this.sanitizerMasked.has(a) || a.matches(MASK_SELECTOR)) return true
      }
    }
    return false
  }

  isHidden(id: number) {
    return this.getLevel(id) === SanitizeLevel.Hidden
  }

  /** `node` has non-blank text of a masked or hidden element in it (`masked`: it is inside one) */
  private hasMaskedText(node: Node, masked: boolean): boolean {
    if (isTextNode(node)) return masked && /\S/.test(node.data)
    if (!isElementNode(node)) return false
    if (!masked) {
      const id = this.app.nodes.getID(node)
      masked = id !== undefined && this.isObscured(id)
    }
    for (let c = firstChild(node); c !== null; c = nextSibling(c)) {
      if (this.hasMaskedText(c, masked)) return true
    }
    return false
  }

  getInnerTextSecure(el: HTMLElement): string {
    const id = this.app.nodes.getID(el)
    if (id === undefined) {
      return ''
    }
    if (!this.isObscured(id) && this.hasMasked() && this.hasMaskedText(el, false)) {
      return this.wipe(el.innerText)
    }
    return this.sanitize(id, el.innerText)
  }

  clear(): void {
    this.levels.clear()
    this.maskedData.clear()
  }
}
