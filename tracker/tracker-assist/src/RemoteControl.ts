import Mouse from './Mouse.js'
import ConfirmWindow from './ConfirmWindow/ConfirmWindow.js'
import { controlConfirmDefault, } from './ConfirmWindow/defaults.js'
import type { Options as AssistOptions, } from './Assist.js'

export enum RCStatus {
  Disabled,
  Requesting,
  Enabled,
}


// Prototype setters skip React's per-instance value tracker; each one only
// accepts its own element type (Illegal invocation otherwise).
const valueSetter = (proto: HTMLInputElement | HTMLTextAreaElement) =>
  Object.getOwnPropertyDescriptor(proto, 'value')?.set
const inputValueSetter = typeof window !== 'undefined' ? valueSetter(window.HTMLInputElement.prototype) : undefined
const textareaValueSetter = typeof window !== 'undefined' ? valueSetter(window.HTMLTextAreaElement.prototype) : undefined

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = el.tagName === 'TEXTAREA' ? textareaValueSetter : inputValueSetter
  if (setter) {
    setter.call(el, value)
  } else {
    el.value = value
  }
}

type TextField = HTMLInputElement | HTMLTextAreaElement
/** what the agent's copy of a field shows, and the real text behind each character of it */
type View = { shown: string, parts: string[], value: string }

/** `removed` characters of `shown` from `start` became `inserted` */
function diff(shown: string, next: string) {
  const max = Math.min(shown.length, next.length)
  let start = 0
  while (start < max && shown[start] === next[start]) start++
  let tail = 0
  while (tail < max - start && shown[shown.length - 1 - tail] === next[next.length - 1 - tail]) tail++
  return { start, removed: shown.length - start - tail, inserted: next.slice(start, next.length - tail) }
}

/** Replays the agent's change from `view.shown` to `next` on the text behind it. */
function applyEdit(view: View, next: string): View {
  const { start, removed, inserted } = diff(view.shown, next)
  const parts = view.parts.slice()
  parts.splice(start, removed, ...inserted.split(''))
  return { shown: next, parts, value: parts.join('') }
}

function maskedView(value: string, stars: number): View {
  // a mask can have fewer stars than characters (randomizeMaskLength): the first star holds the rest
  const first = Math.max(1, value.length - stars + 1)
  const parts = stars > 0 ? [value.slice(0, first), ...value.slice(first).split('')] : []
  return { shown: '*'.repeat(stars), parts, value: parts.join('') }
}

/**
 * What the agent's copy of the field showed: the value, its stars when masked, or nothing when
 * hidden (the agent's text then replaces the value). The agent's text is a small edit of it.
 */
function guessView(value: string, next: string, stars: number): View {
  const views: View[] = [
    { shown: value, parts: value.split(''), value },
    { shown: '', parts: [], value: '' },
    maskedView(value, stars),
  ]
  let best = views[0]
  let bestSize = Infinity
  for (const view of views) {
    const { removed, inserted } = diff(view.shown, next)
    if (removed + inserted.length < bestSize) {
      best = view
      bestSize = removed + inserted.length
    }
  }
  return best
}

export default class RemoteControl {
  private mouse: Mouse | null = null
  public status: RCStatus = RCStatus.Disabled
  private agentID: string | null = null

  constructor(
    private readonly options: AssistOptions,
    private readonly onGrand: (id: string) => string | undefined,
    private readonly onRelease: (id?: string | null, isDenied?: boolean) => void,
    private readonly onBusy: (id?: string) => void,
    private readonly updateState: (activeId?: string) => void,
    /** stars a masked value of this text shows */
    private readonly maskLength: (value: string) => number = (value) => value.length,
  ) {}

  reconnect(ids: string[]) {
    const storedID = sessionStorage.getItem(this.options.session_control_peer_key)
    if (storedID !== null &&  ids.indexOf(storedID) !== -1) {
      this.grantControl(storedID)
    } else {
      sessionStorage.removeItem(this.options.session_control_peer_key)
    }
  }

  private confirm: ConfirmWindow | null = null
  requestControl = (id: string) => {
    if (this.status === RCStatus.Enabled) {
      return this.onBusy(id)
    }

    if (this.agentID !== null) {
      this.releaseControl()
      return
    }
    setTimeout(() => {
      if (this.status === RCStatus.Requesting) {
        this.releaseControl()
      }
    }, 30000)
    this.agentID = id
    this.status = RCStatus.Requesting
    this.confirm = new ConfirmWindow(controlConfirmDefault(this.options.controlConfirm))
    this.confirm.mount().then(allowed => {
      if (allowed) {
        this.grantControl(id)
      } else {
        this.confirm?.remove()
        this.releaseControl(true)
      }
    })
      .then(() => {
        this.confirm?.remove()
      })
      .catch(e => {
        this.confirm?.remove()
        console.error(e)
      })
  }

  releaseControl = (isDenied?: boolean, keepId?: boolean, skipUpdate?: boolean) => {
    if (this.confirm) {
      this.confirm.remove()
      this.confirm = null
    }
    this.resetMouse()
    this.status = RCStatus.Disabled
    if (!keepId) {
      sessionStorage.removeItem(this.options.session_control_peer_key)
    }
    this.onRelease(this.agentID, isDenied)
    this.agentID = null
    if (!skipUpdate) {
      this.updateState();
    }
  }

  grantControl = (id: string, skipUpdate?: boolean) => {
    this.agentID = id
    this.status = RCStatus.Enabled
    sessionStorage.setItem(this.options.session_control_peer_key, id)
    const agentName = this.onGrand(id)
    if (this.mouse) {
      this.resetMouse()
    }
    if (!skipUpdate) {
      this.updateState(id);
    }
    this.mouse = new Mouse(agentName, this.options.onDragCamera)
    this.mouse.mount()
  }

  resetMouse = () => {
    this.mouse?.remove()
    this.mouse = null
  }

  private isAuthorized(id: string): boolean {
    return (
      this.status === RCStatus.Enabled &&
      id === this.agentID &&
      this.mouse !== null
    )
  }

  scroll = (id, d) => {
    if (!this.isAuthorized(id)) return
    this.mouse!.scroll(d)
  }
  move = (id, xy) => {
    if (!this.isAuthorized(id)) return
    return this.mouse!.move(xy)
  }
  private focused: HTMLElement | SVGElement | null = null
  /** the agent's last view of the focused field */
  private view: View | null = null
  private setFocused(el: HTMLElement | SVGElement | null) {
    if (el !== this.focused) this.view = null
    this.focused = el
  }
  click = (id, xy) => {
    if (!this.isAuthorized(id)) return
    this.setFocused(this.mouse!.click(xy))
  }
  focus = (id, el: HTMLElement) => {
    if (!this.isAuthorized(id)) return
    this.setFocused(el)
  }
  startDrag = (id, xy) => {
    if (!this.isAuthorized(id)) return
    this.mouse!.startDrag(xy)
  }
  drag = (id, xydxdy) => {
    if (!this.isAuthorized(id)) return
    this.mouse!.drag(xydxdy);
  }
  stopDrag = (id) => {
    if (!this.isAuthorized(id)) return
    this.mouse!.stopDrag();
  }
  input = (id, value: string) => {
    if (!this.isAuthorized(id) || !this.focused) return
    if (this.focused instanceof HTMLTextAreaElement
      || this.focused instanceof HTMLInputElement
      || this.focused.tagName === 'INPUT'
      || this.focused.tagName === 'TEXTAREA') {
      const el = this.focused as TextField
      setNativeValue(el, this.typedValue(el, value))
      const ev = new Event('input', { bubbles: true, composed: true })
      this.focused.dispatchEvent(ev)
      // @ts-ignore
    } else if (this.focused.isContentEditable) {
      // @ts-ignore
      this.focused.innerText = value
    }
  }
  /** the agent sends its copy's text, which is stars or nothing for a masked field */
  private typedValue(el: TextField, next: string): string {
    if (!this.view || this.view.value !== el.value) {
      this.view = guessView(el.value, next, this.maskLength(el.value))
    }
    this.view = applyEdit(this.view, next)
    return this.view.value
  }
  // Native <select> can't be opened through the agent's mouse (the picker is
  // a browser-native popup), so the agent opens it on the mirrored DOM and we
  // receive the chosen value here to apply on the real element.
  select = (id: string, value: string) => {
    if (!this.isAuthorized(id) || !this.focused) return
    if (this.focused instanceof HTMLSelectElement) {
      this.focused.value = value
      this.focused.dispatchEvent(new Event('input', { bubbles: true }))
      this.focused.dispatchEvent(new Event('change', { bubbles: true }))
    }
  }
}
