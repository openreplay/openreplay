import Message, { NetworkRequest, Type } from '../../common/messages.gen.js'
import App, { StartOptions } from '../app/index.js'
import type { UserInfo } from '../app/session.js'
import { uaParse } from './analytics/utils.js'

export interface IFeatureFlag {
  key: string
  is_persist: boolean
  value: string | boolean
  payload: string
}

interface Filter {
  operator: string
  value: string[]
  filters?: Filter[]
  /** legacy shape, from EE backends before the filter rework */
  type?: string
  source?: string
  /** current shape: an event (or session filter) by name, its properties as nested filters */
  name?: string
  isEvent?: boolean
  autoCaptured?: boolean
  propertyOrder?: string
  dataType?: string
}

interface ApiResponse {
  capture_rate: number
  name: string
  filters: Filter[]
}

export default class ConditionsManager {
  conditions: Condition[] = []
  hasStarted = false

  /** the landing page: an SPA may drop the campaign params while the conditions load */
  private readonly landing = { search: location.search, referrer: document.referrer }

  constructor(
    private readonly app: App,
    private readonly startParams: StartOptions,
  ) {}

  setConditions(conditions: Condition[]) {
    this.conditions = conditions
  }

  async fetchConditions(projectId: string, token: string) {
    try {
      const r = await fetch(`${this.app.options.ingestPoint}/v1/web/conditions/${projectId}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      })
      const { conditions } = (await r.json()) as { conditions: ApiResponse[] }
      const mappedConditions: Condition[] = []
      const known = knownSessionValues(this.app, this.landing)
      conditions.forEach((c) => {
        if (c.filters?.length && c.filters.every((f) => f.type === undefined)) {
          const set = mapSet(c.filters, known)
          if (set.unchecked) {
            this.app.debug.warn(
              `OpenReplay: recording condition "${c.name}" is not used: the tracker can't check its "${set.unchecked}" filter`,
            )
          }
          set.conditions.forEach((cond) => mappedConditions.push({ ...cond, name: c.name }))
          return
        }
        c.filters?.forEach((filter) => {
          let cond: Condition | undefined
          if (filter.type === undefined) {
            cond = mapFilter(filter)
          } else if (filter.type === 'fetch') {
            cond = {
              type: 'network_request',
              subConditions: (filter.filters ?? [])
                .map((f) => this.createConditionFromFilter(f))
                .filter(Boolean) as unknown as SubCondition[],
              name: c.name,
            }
          } else {
            cond = this.createConditionFromFilter(filter)
          }
          if (cond) {
            mappedConditions.push({ ...cond, name: c.name })
          }
        })
      })
      // duration timers are armed once buffering starts (coldStart), so one can't start
      // recording that the first buffer cycle would stop
      this.conditions = mappedConditions
    } catch (e) {
      this.app.debug.error('Critical: cannot fetch start conditions')
    }
  }

  createConditionFromFilter = (filter: Filter) => {
    const resultCondition = mapCondition(filter)
    if (resultCondition.type) {
      return resultCondition
    }
  }

  trigger(conditionName: string) {
    if (this.hasStarted) return
    try {
      this.hasStarted = true
      void this.app.start(this.startParams, undefined, conditionName)
    } catch (e) {
      this.app.debug.error(e)
    }
  }

  processMessage(message: Message) {
    if (this.hasStarted) return

    switch (message[0]) {
      case Type.JSException:
        // name, message, payload
        this.check('exception', [message[1], message[2], message[3]])
        return this.checkEvent('exception', () => ({
          name: message[1],
          message: message[2],
          payload: message[3],
        }))
      case Type.CustomEvent:
        // name, payload
        this.check('custom_event', [message[1], message[2]])
        return this.checkEvent('custom_event', () => parsePayload(message[2]), message[1])
      case Type.MouseClick:
        // label, selector
        this.check('click', [message[3], message[4]])
        return this.checkEvent('click', () => ({
          label: message[3],
          selector: message[4],
          hesitation_time: message[2],
          normalized_x: message[5],
          normalized_y: message[6],
        }))
      case Type.SetPageLocation: {
        const fields = urlFields(message[1])
        this.check('visited_url', [fields.url_path])
        return this.checkEvent('visited_url', () => fields)
      }
      case Type.NetworkRequest:
        this.networkRequest(message)
        return this.checkEvent('network_request', () => ({
          ...urlFields(message[3]),
          method: message[2],
          status: message[6],
          duration: message[8],
        }))
    }
  }

  processFlags(flag: IFeatureFlag[]) {
    this.check(
      'feature_flag',
      flag.map((f) => f.key),
    )
  }

  /**
   * Legacy conditions match against several fields at once (a click's label and selector):
   * a positive operator needs one field to match, a negated one needs all of them to.
   */
  private check(type: Condition['type'], values: unknown[]) {
    for (const cond of this.conditions) {
      if (cond.type !== type) continue
      const { operator: op, value } = cond as CommonCondition
      const operator = operators[op] as (a: unknown, b: unknown) => boolean
      if (!operator) continue
      const test = (v: unknown) => operator(v, value)
      if (NEGATED.has(op) ? values.every(test) : values.some(test)) {
        this.trigger(cond.name)
      }
    }
  }

  private checkEvent(
    kind: EventCondition['kind'],
    getFields: () => Record<string, unknown>,
    eventName?: string,
  ) {
    let fields: Record<string, unknown> | undefined
    for (const cond of this.conditions) {
      if (cond.type !== 'event' || cond.kind !== kind) continue
      if (cond.event !== undefined && cond.event !== eventName) continue
      fields ??= getFields()
      if (matchProps(cond, fields) && this.passesGate(cond)) this.trigger(cond.name)
    }
  }

  /** the session filters read when a condition matches rather than when it loads */
  private passesGate(cond: { gate?: SessionTest[] }) {
    if (!cond.gate) return true
    const late: Record<string, unknown> = { userId: this.app.session.getInfo().userID }
    return cond.gate.every((test) => passes(test, late[test.key]))
  }

  durationInts: Array<ReturnType<typeof setInterval>> = []

  /** (re)armed on every start callback: a cold-start cycle stops and starts the tracker */
  startDurations() {
    this.clearDurations()
    if (this.hasStarted) return
    for (const cond of this.conditions) {
      if (cond.type !== 'session_duration') continue
      const durationMs = Number(cond.value[0])
      const int = setInterval(() => {
        if (performance.now() > durationMs && this.passesGate(cond)) {
          this.clearDurations()
          this.trigger(cond.name)
        }
      }, 1000)
      this.durationInts.push(int)
    }
  }

  clearDurations() {
    this.durationInts.forEach(clearInterval)
    this.durationInts = []
  }

  networkRequest(message: NetworkRequest) {
    const reqConds = this.conditions.filter(
      (c) => c.type === 'network_request',
    ) as NetworkRequestCondition[]
    if (!reqConds.length) return
    reqConds.forEach((reqCond) => {
      const validSubConditions = reqCond.subConditions.filter((c) => c.operator !== 'isAny')
      if (validSubConditions.length) {
        const allPass = validSubConditions.every((subCond) => {
          const value = message[REQUEST_FIELDS[subCond.key]]
          const operator = operators[subCond.operator] as (a: string, b: string[]) => boolean
          // @ts-ignore
          if (operator && operator(value, subCond.value)) {
            return true
          }
        })
        if (allPass) {
          this.trigger(reqCond.name)
        }
      } else if (validSubConditions.length === 0 && reqCond.subConditions.length) {
        this.trigger(reqCond.name)
      }
    })
  }
}
// duration,
type CommonCondition = {
  type: 'visited_url' | 'click' | 'custom_event'
  operator: keyof typeof operators
  value: string[]
  name: string
}

type ExceptionCondition = {
  type: 'exception'
  operator: 'contains' | 'startsWith' | 'endsWith'
  value: string[]
  name: string
}
type FeatureFlagCondition = {
  type: 'feature_flag'
  operator: 'is'
  value: string[]
  name: string
}
type SessionDurationCondition = {
  type: 'session_duration'
  value: number[]
  name: string
  gate?: SessionTest[]
}
type SubCondition = {
  type: 'network_request'
  key: 'url' | 'status' | 'method' | 'duration'
  operator: keyof typeof operators
  value: string[]
}
type NetworkRequestCondition = {
  type: 'network_request'
  subConditions: SubCondition[]
  name: string
}
/** an event condition from the current filter model; props are checked on named fields */
type EventCondition = {
  type: 'event'
  kind: 'click' | 'visited_url' | 'network_request' | 'exception' | 'custom_event'
  /** custom event name */
  event?: string
  props: { key: string; operator: string; value: string[] }[]
  anyProp: boolean
  name: string
  gate?: SessionTest[]
}
type Condition =
  | CommonCondition
  | ExceptionCondition
  | FeatureFlagCondition
  | SessionDurationCondition
  | NetworkRequestCondition
  | EventCondition

const str = (v: unknown) => (v == null ? '' : String(v))
const list = (t: unknown): unknown[] => (Array.isArray(t) ? t : [t])
const num = (t: unknown) => Number(list(t)[0])
const eq = (val: unknown, t: unknown) => {
  if (typeof val === 'number' || typeof t === 'number') {
    const n = Number(t)
    if (str(t).trim() !== '' && !Number.isNaN(n)) return Number(val) === n
  }
  return str(val) === str(t)
}

const blank = (v: unknown) => v == null || str(v) === ''
const items = (v: unknown): unknown[] => (Array.isArray(v) ? v : blank(v) ? [] : [v])

/**
 * Dashboard patterns run on the visitor's main thread, in a backtracking engine. Only shapes
 * that stay fast are run: no quantified group (`(a+)+`, `(a|aa)+`), no backreference, at most
 * two quantifiers that leave a choice (`?`, `*`, `+`, `{m,n}`; `a?a?a?…` is as slow as a nested
 * one). A regex condition of another shape is skipped.
 */
const MAX_QUANTIFIERS = 2
const safePattern = (pattern: string) => {
  let quantifiers = 0
  let afterQuantifier = false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    let quantifier = false
    if (c === '\\') {
      // \1 or \k<name>
      if (/[1-9k]/.test(pattern[i + 1] ?? '')) return false
      i++
    } else if (c === '[') {
      for (i++; i < pattern.length && pattern[i] !== ']'; i++) if (pattern[i] === '\\') i++
    } else if (c === '(') {
      // the ? of (?: (?= (?<name> is group syntax
      if (pattern[i + 1] === '?') i++
    } else if (c === ')') {
      if (/[*+?{]/.test(pattern[i + 1] ?? '')) return false
    } else if (c === '*' || c === '+' || c === '?') {
      // a ? right after a quantifier only makes it lazy
      quantifier = !(c === '?' && afterQuantifier)
    } else if (c === '{') {
      const range = /^\{\d+(,\d*)?\}/.exec(pattern.slice(i))
      if (range) {
        // {n} leaves no choice
        quantifier = range[1] !== undefined
        i += range[0].length - 1
        if (!quantifier) continue
      }
    }
    if (quantifier) quantifiers++
    afterQuantifier = quantifier
  }
  return quantifiers <= MAX_QUANTIFIERS
}
const patterns = new Map<string, RegExp | null>()
/** null for a pattern that doesn't compile or could hang the page */
const compile = (pattern: string) => {
  if (!patterns.has(pattern)) {
    let re: RegExp | null = null
    if (safePattern(pattern)) {
      try {
        re = new RegExp(pattern)
      } catch (e) {
        re = null
      }
    }
    patterns.set(pattern, re)
  }
  return patterns.get(pattern) ?? null
}
// with two quantifiers the work grows at most with the cube of the length; a longer value doesn't
// match (a shortened one could match where the whole one doesn't)
const MAX_REGEX_INPUT = 300
const regex = (val: unknown, target: unknown) => {
  const value = str(val)
  if (value.length > MAX_REGEX_INPUT) return false
  return list(target).some((t) => compile(str(t))?.test(value) ?? false)
}

/** ms since epoch from a number, a numeric string or a date string; NaN otherwise */
const time = (v: unknown) => {
  if (typeof v === 'number') return v
  const s = str(v).trim()
  return /^\d+$/.test(s) ? Number(s) : Date.parse(s)
}
/** dates as the backend compares them: one value is an instant, two are a range */
const onDate = (val: unknown, target: unknown) => {
  const [from, to] = list(target).map(time)
  const v = time(val)
  if (Number.isNaN(v)) return false
  return to === undefined || Number.isNaN(to) ? v === from : v >= from && v <= to
}
const compareDate = (test: (v: number, t: number) => boolean) => (val: unknown, target: unknown) => {
  const v = time(val)
  const t = time(list(target)[0])
  return !Number.isNaN(v) && !Number.isNaN(t) && test(v, t)
}

const operators = {
  is: (val: unknown, target: unknown) => list(target).some((t) => eq(val, t)),
  isAny: () => true,
  isNot: (val: unknown, target: unknown) => !list(target).some((t) => eq(val, t)),
  contains: (val: unknown, target: unknown) => list(target).some((t) => str(val).includes(str(t))),
  notContains: (val: unknown, target: unknown) =>
    !list(target).some((t) => str(val).includes(str(t))),
  startsWith: (val: unknown, target: unknown) =>
    list(target).some((t) => str(val).startsWith(str(t))),
  endsWith: (val: unknown, target: unknown) => list(target).some((t) => str(val).endsWith(str(t))),
  greaterThan: (val: unknown, target: unknown) => Number(val) > num(target),
  greaterOrEqual: (val: unknown, target: unknown) => Number(val) >= num(target),
  lessOrEqual: (val: unknown, target: unknown) => Number(val) <= num(target),
  lessThan: (val: unknown, target: unknown) => Number(val) < num(target),
  regex,
  isTrue: (val: unknown) => val === true || str(val) === 'true',
  isFalse: (val: unknown) => val === false || str(val) === 'false',
  isBlank: (val: unknown) => blank(val),
  isNotBlank: (val: unknown) => !blank(val),
  hasAny: (val: unknown, target: unknown) =>
    list(target).some((t) => items(val).some((v) => eq(v, t))),
  hasAll: (val: unknown, target: unknown) =>
    list(target).every((t) => items(val).some((v) => eq(v, t))),
  isEmpty: (val: unknown) => items(val).length === 0,
  isNotEmpty: (val: unknown) => items(val).length > 0,
  onDate,
  notOnDate: (val: unknown, target: unknown) => !onDate(val, target),
  before: compareDate((v, t) => v < t),
  after: compareDate((v, t) => v > t),
  onOrBefore: compareDate((v, t) => v <= t),
  onOrAfter: compareDate((v, t) => v >= t),
  /** a duration range as the dashboard saves it: [min, max] in ms, 0 leaves that side open */
  between: (val: unknown, target: unknown) => {
    const [min, max] = list(target).map(Number)
    const v = Number(val)
    return (!(min > 0) || v >= min) && (!(max > 0) || v <= max)
  },
}

const NEGATED = new Set<string>(['isNot', 'notContains'])

const REQUEST_FIELDS = { method: 2, url: 3, status: 6, duration: 8 } as const

const OP_MAP: Record<string, string> = {
  on: 'is',
  notOn: 'isNot',
  '\u003e': 'greaterThan',
  '\u003c': 'lessThan',
  '\u003d': 'is',
  '\u003c=': 'lessOrEqual',
  '\u003e=': 'greaterOrEqual',
  '!=': 'isNot',
  selectorIs: 'is',
  selectorIsAny: 'isAny',
  selectorIsNot: 'isNot',
  selectorContains: 'contains',
  selectorNotContains: 'notContains',
  selectorStartsWith: 'startsWith',
  selectorEndsWith: 'endsWith',
}

// filter type -> [condition type, network request key, operator needs mapping]
const CONDITION_TYPES: Record<string, [string, string, boolean]> = {
  click: ['click', '', true],
  location: ['visited_url', '', false],
  custom: ['custom_event', '', false],
  error: ['exception', '', false],
  fetchUrl: ['network_request', 'url', false],
  fetchStatusCode: ['network_request', 'status', true],
  fetchMethod: ['network_request', 'method', true],
  fetchDuration: ['network_request', 'duration', true],
}

const own = <T>(map: Record<string, T>, key: string) =>
  Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined

const mapCondition = (condition: Filter): Condition => {
  const { type, operator, value } = condition
  let con: Record<string, unknown>
  if (type === 'duration') {
    con = { type: 'session_duration', value, key: '', operator: 'is' }
  } else if (type === 'metadata') {
    con = {
      type: condition.source === 'featureFlag' ? 'feature_flag' : type,
      operator,
      value,
      key: '',
    }
  } else {
    const t = own(CONDITION_TYPES, type ?? '')
    con = t
      ? { type: t[0], operator: t[2] ? own(OP_MAP, operator) : operator, value, key: t[1] }
      : { type: '', operator: '', value, key: '' }
  }
  return con as unknown as Condition
}

// dashboard event names the tracker can watch; custom events are matched by their own name
const EVENT_KINDS: Record<string, EventCondition['kind']> = {
  CLICK: 'click',
  LOCATION: 'visited_url',
  REQUEST: 'network_request',
  ERROR: 'exception',
}

const mapFilter = (filter: Filter): Condition | undefined => {
  if (!filter.name) return
  if (!filter.isEvent) {
    // a session filter; only the duration can be watched from the page. It starts recording at
    // its lower bound: an upper one can't be known when recording starts
    if (filter.name !== 'duration' || filter.operator === '<' || filter.operator === '<=') return
    const durationMs = Number(filter.value?.[0])
    if (!(durationMs > 0)) return
    return { type: 'session_duration', value: [durationMs], name: '' }
  }
  // a custom event may be named CLICK too
  const kind = filter.autoCaptured ? own(EVENT_KINDS, filter.name) : 'custom_event'
  if (!kind) return
  const fields = own(EVENT_FIELDS, kind)
  const props = (filter.filters ?? []).map((p) => {
    // the catalog names built-in properties in camelCase (urlPath), the tracker reads url_path
    const key = fields ? toSnake(p.name ?? '') : (p.name ?? '')
    return { key, operator: propOperator(p, key, !!fields), value: p.value ?? [] }
  })
  // an operator the tracker can't run, a pattern it won't, or a property it doesn't read
  if (props.some((p) => !runnable(p))) return
  if (fields && props.some((p) => p.operator !== 'isAny' && !fields.includes(p.key))) return
  return {
    type: 'event',
    kind,
    event: kind === 'custom_event' ? filter.name : undefined,
    props,
    anyProp: filter.propertyOrder === 'or',
    name: '',
  }
}

const DATE_TYPES = new Set(['date', 'timestamp', 'datetime'])

const propOperator = (p: Filter, key: string, builtIn: boolean) => {
  // the dashboard edits a request duration as a range: '=' with [min, max]
  if (builtIn && key === 'duration' && p.operator === '=') return 'between'
  // on a date, on/notOn compare days; on an event they are the old is/isNot
  if (DATE_TYPES.has((p.dataType ?? '').toLowerCase())) {
    if (p.operator === 'on') return 'onDate'
    if (p.operator === 'notOn') return 'notOnDate'
  }
  return own(OP_MAP, p.operator) ?? p.operator
}

const runnable = (test: { operator: string; value: string[] }) =>
  !!own(operators, test.operator) &&
  (test.operator !== 'regex' || test.value.every((v) => compile(str(v)) !== null))

// the fields processMessage reads for each built-in event
const EVENT_FIELDS: Record<string, string[]> = {
  click: ['label', 'selector', 'hesitation_time', 'normalized_x', 'normalized_y'],
  visited_url: ['url', 'url_host', 'url_path'],
  network_request: ['url', 'url_host', 'url_path', 'method', 'status', 'duration'],
  exception: ['name', 'message', 'payload'],
}

const toSnake = (key: string) => key.replace(/[A-Z]/g, (c, i) => (i ? '_' : '') + c.toLowerCase())

type SessionTest = { key: string; operator: string; value: string[] }

const passes = (test: SessionTest, value: unknown) => {
  const operator = own(operators, test.operator) as ((a: unknown, b: unknown) => boolean) | undefined
  return !!operator && operator(value, test.value)
}

// the backend's device type follows the OS family it parsed (uaparser.go)
const DESKTOP_OS = ['Chrome OS', 'Fedora', 'FreeBSD', 'Linux', 'Mac OS X', 'NetBSD', 'Ubuntu', 'Windows']
const MOBILE_OS = ['Android', 'BlackBerry OS', 'BlackBerry Tablet OS', 'iOS', 'Windows Phone']
const deviceType = (os: string) =>
  DESKTOP_OS.includes(os) ? 'desktop' : MOBILE_OS.includes(os) ? 'mobile' : 'other'

/** major.minor.patch, as the backend stores it */
const browserVersion = () => {
  try {
    return uaParse(window).browserVersion.split('.').slice(0, 3).join('.') || undefined
  } catch (e) {
    return undefined
  }
}

/** session filters known when the conditions load: the doNotRecord start answer and the landing page */
const knownSessionValues = (
  app: App,
  landing: { search: string; referrer: string },
): Record<string, string | undefined> => {
  const info: Partial<UserInfo> = app.session.userInfo ?? {}
  const query = new URLSearchParams(landing.search)
  const param = (key: string) => query.get(key) ?? undefined
  return {
    userCountry: info.userCountry,
    userCity: info.userCity,
    userState: info.userState,
    userOs: info.userOS,
    userBrowser: info.userBrowser,
    userDevice: info.userDevice,
    userDeviceType: info.userOS ? deviceType(info.userOS) : undefined,
    userBrowserVersion: browserVersion(),
    utmSource: param('utm_source'),
    utmMedium: param('utm_medium'),
    utmCampaign: param('utm_campaign'),
    referrer: landing.referrer || undefined,
    revId: app.options.revID || undefined,
  }
}

// checked when a condition matches: setUserID() usually comes after the conditions load
const LATE_SESSION_FILTERS = new Set(['userId'])

/**
 * One condition set. Its session filters gate it: every one has to match this session. Its
 * events and duration trigger it. A filter the tracker can't check drops the whole set, so it
 * records less rather than more; `unchecked` names it.
 */
const mapSet = (
  filters: Filter[],
  known: Record<string, string | undefined>,
): { conditions: Condition[]; unchecked?: string } => {
  const triggers: Condition[] = []
  const gate: SessionTest[] = []
  for (const filter of filters) {
    const name = filter.name ?? ''
    const test = {
      key: name,
      operator: own(OP_MAP, filter.operator) ?? filter.operator,
      value: filter.value ?? [],
    }
    if (!filter.isEvent && LATE_SESSION_FILTERS.has(name)) {
      if (!runnable(test)) return { conditions: [], unchecked: name }
      gate.push(test)
      continue
    }
    if (!filter.isEvent && Object.prototype.hasOwnProperty.call(known, name)) {
      if (!runnable(test)) return { conditions: [], unchecked: name }
      if (!passes(test, known[name])) return { conditions: [] }
      continue
    }
    const cond = mapFilter(filter)
    if (!cond) return { conditions: [], unchecked: name }
    triggers.push(cond)
  }
  // only session filters: the session matches from the start (or once its user id does)
  const conditions: Condition[] = triggers.length
    ? triggers
    : [{ type: 'session_duration', value: [0], name: '' }]
  return { conditions: gate.length ? conditions.map((c) => ({ ...c, gate })) : conditions }
}

const matchProps = (cond: EventCondition, fields: Record<string, unknown>) => {
  const props = cond.props.filter((p) => p.operator !== 'isAny')
  if (!props.length) return true
  const test = (p: EventCondition['props'][number]) => {
    const operator = own(operators, p.operator) as ((a: unknown, b: unknown) => boolean) | undefined
    return !!operator && operator(fields[p.key], p.value)
  }
  return cond.anyProp ? props.some(test) : props.every(test)
}

const urlFields = (url: string) => {
  try {
    const u = new URL(url)
    return { url, url_host: u.host, url_path: u.pathname }
  } catch (e) {
    return { url, url_host: '', url_path: url }
  }
}

const parsePayload = (payload: string): Record<string, unknown> => {
  try {
    const parsed = JSON.parse(payload)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (e) {
    return {}
  }
}
