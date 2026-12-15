import type { TFunction } from 'i18next';

import type { Filter } from 'App/mstore/types/filterConstants';

import { entryFromFilter } from 'Shared/FilterEditor/catalogue';
import type { CatalogueEntry } from 'Shared/FilterEditor/types';

import type { LogWindow } from '../logs-logic';
import {
  KIND_LABEL,
  STATUS_LABEL,
  type Span,
  type SpanKind,
  type SpanStatus,
  type Trace,
  fmtDuration,
} from './traces-model';

export { facetNamed, facetOn, facetToggleValues } from '../facet-rules';

/* ── Rules: the Logs page's shape over a span's keys ─────────────────── */

export interface TraceRule {
  name: string;
  operator: string;
  value: string[];
}

export type TraceMode = 'traces' | 'spans';

/** The keys every span has, by the page's own names; any other key is a
    span attribute (`attr.`) or a resource attribute (`res.`). */
export const FIELD_KEYS = [
  'service',
  'operation',
  'status',
  'duration',
  'peer',
  'kind',
  'env',
  'pod',
  'session',
  'trace',
  'message',
  'exception',
] as const;

/** Span attributes worth a name; the rest keep their OpenTelemetry key */
const ATTR_LABEL: Record<string, string> = {
  'http.request.method': 'Method',
  'http.route': 'Route',
  'http.response.status_code': 'Status code',
  'url.path': 'Path',
  'url.full': 'URL',
  'server.address': 'Server',
  'db.system.name': 'Database',
  'db.operation.name': 'Database operation',
  'db.collection.name': 'Table',
  'db.query.text': 'Query',
  'messaging.system': 'Messaging system',
  'messaging.destination.name': 'Topic',
  'user.id': 'User id',
  'client.address': 'Client address',
};

const FIELD_LABEL: Record<string, string> = {
  service: 'Service',
  operation: 'Operation',
  status: 'Status',
  duration: 'Duration (ms)',
  peer: 'Dependency',
  kind: 'Kind',
  env: 'Environment',
  pod: 'Pod',
  session: 'Session',
  trace: 'Trace',
  message: 'Status message',
  exception: 'Error type',
  type: 'Type',
  parent: 'Parent',
  children: 'Has children',
  events: 'Has events',
  event: 'Event name',
  spanid: 'Span id',
  any: 'Any field',
};

/** A key as the page says it: "Status code", "Service", "db.namespace" */
export function traceKeyLabel(t: TFunction, key: string): string {
  if (FIELD_LABEL[key]) return t(FIELD_LABEL[key]);
  if (key.startsWith('attr.')) {
    const k = key.slice(5);
    return ATTR_LABEL[k] ? t(ATTR_LABEL[k]) : k;
  }
  if (key.startsWith('res.')) return key.slice(4);
  return key;
}

export const CODE_KEY = 'attr.http.response.status_code';

const op = (value: string, label: string) => ({
  value,
  label,
  displayName: label,
});
const CHOICE_OPS = [op('is', 'is'), op('isNot', 'is not')];
const NUMBER_OPS = [op('>=', 'at least'), op('<=', 'at most')];
const EXISTS_OPS = [op('isAny', 'exists')];
const TEXT_OPS = [op('contains', 'contains')];
const VALUE_OPS = [
  op('is', 'is'),
  op('isNot', 'is not'),
  op('contains', 'contains'),
  op('isAny', 'exists'),
];

export const TRACE_CATEGORY = 'trace';
export const TRACE_ATTR_CATEGORY = 'trace_attrs';
export const TRACE_RES_CATEGORY = 'trace_res';
export const TRACE_VIEW_CATEGORY = 'trace_views';

const OPTIONS: Record<string, readonly string[]> = {
  status: ['OK', 'Unset', 'Error'],
  kind: Object.values(KIND_LABEL),
  parent: ['Root', 'Yes', 'Missing'],
  children: ['Yes', 'No'],
  events: ['Yes', 'No'],
};

const opsOf = (key: string) =>
  key === 'duration'
    ? NUMBER_OPS
    : key === 'session'
      ? EXISTS_OPS
      : key === 'message' || key === 'any'
        ? TEXT_OPS
        : OPTIONS[key]
          ? CHOICE_OPS
          : VALUE_OPS;

/** A synthetic store filter for one key, as the shared filter bar reads it */
export function traceFilter(
  key: string,
  displayName: string,
  extra: Partial<Filter> & Record<string, unknown> = {},
): Filter {
  const operators = opsOf(key);
  const options = OPTIONS[key];
  return {
    id: `trace.${key}`,
    name: key,
    displayName,
    category: key.startsWith('attr.')
      ? TRACE_ATTR_CATEGORY
      : key.startsWith('res.')
        ? TRACE_RES_CATEGORY
        : TRACE_CATEGORY,
    isEvent: false,
    dataType: key === 'duration' ? 'number' : 'string',
    autoCaptured: false,
    operators,
    operator: operators[0].value,
    value: [],
    filters: [],
    toJSON: () => ({}) as any,
    ...(options
      ? {
          isPredefined: true,
          possibleValues: options.map((v) => ({ value: v, label: v })),
        }
      : {}),
    ...extra,
  } as Filter;
}

/** Keys a search can name: the fields, then the attribute keys the project's
    spans carry (most common first). */
export function traceCatalogue(
  t: TFunction,
  attrKeys: readonly { scope: 'span' | 'resource'; key: string }[],
  {
    omit = [],
    sessionAny = true,
    operationOut = true,
  }: {
    omit?: readonly string[];
    sessionAny?: boolean;
    /** the API can leave a span name out */
    operationOut?: boolean;
  } = {},
): CatalogueEntry[] {
  const seen = new Set<string>(omit);
  const filters: Filter[] = [];
  const add = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    filters.push(
      traceFilter(
        key,
        traceKeyLabel(t, key),
        // the API matches one session by its id, not any session
        key === 'session' && !sessionAny
          ? { operators: CHOICE_OPS.slice(0, 1), operator: 'is' }
          : key === 'operation' && !operationOut
            ? {
                operators: VALUE_OPS.filter(
                  (o) => o.value === 'is' || o.value === 'contains',
                ),
              }
            : {},
      ),
    );
  };
  for (const k of FIELD_KEYS) add(k);
  for (const a of attrKeys) {
    if (a.key.startsWith('openreplay.')) continue;
    if (a.scope === 'resource' && RES_FIELD[a.key]) continue;
    add(`${a.scope === 'span' ? 'attr' : 'res'}.${a.key}`);
  }
  return filters.map(entryFromFilter);
}

/** resource keys the page names as fields */
export const RES_FIELD: Record<string, string> = {
  'service.name': 'service',
  'deployment.environment.name': 'env',
  'deployment.environment': 'env',
  'k8s.pod.name': 'pod',
};

/** Where `key: value` sits in the rules: in, out, or neither */
export function termState(
  rules: readonly TraceRule[],
  key: string,
  value: string,
): 'in' | 'out' | undefined {
  const has = (o: string) =>
    rules.some(
      (r) =>
        r.name === key &&
        r.operator === o &&
        r.value.some((v) => v.toLowerCase() === value.toLowerCase()),
    );
  return has('is') ? 'in' : has('isNot') ? 'out' : undefined;
}

/** `key: value` as an `is` or `isNot` rule, or out of it; the two exclude
    each other */
export function termRules<R extends TraceRule>(
  rules: readonly R[],
  key: string,
  value: string,
  operator: 'is' | 'isNot',
  on: boolean,
  make: (key: string, operator: string, value: string[]) => R,
): R[] {
  const same = (v: string) => v.toLowerCase() === value.toLowerCase();
  const without = (rs: R[], o: string) =>
    rs.flatMap((r) => {
      if (r.name !== key || r.operator !== o || !r.value.some(same)) return [r];
      const rest = r.value.filter((v) => !same(v));
      return rest.length ? [{ ...r, value: rest }] : [];
    });
  if (!on) return without([...rules], operator);
  const next = without([...rules], operator === 'is' ? 'isNot' : 'is');
  const r = next.find((x) => x.name === key && x.operator === operator);
  if (!r) return [...next, make(key, operator, [value])];
  return r.value.some(same)
    ? next
    : next.map((x) => (x === r ? { ...x, value: [...x.value, value] } : x));
}

/* ── A span's value for a key ─────────────────────────────────────────── */

export function spanValue(s: Span, key: string, t?: Trace): string | undefined {
  switch (key) {
    case 'service':
      return s.service;
    case 'operation':
      return s.name;
    case 'status':
      return STATUS_LABEL[s.status];
    case 'duration':
      return String(Math.round(s.duration));
    case 'peer':
      return s.peer;
    case 'kind':
      return KIND_LABEL[s.kind];
    case 'env':
      return s.env;
    case 'pod':
      return s.pod;
    case 'session':
      return s.attrs['openreplay.session.id'] ?? t?.sessionId;
    case 'trace':
      return s.traceId;
    case 'message':
      return s.statusMessage;
    case 'type':
      return spanType(s);
    case 'spanid':
      return s.spanId;
    case 'parent':
      if (!s.parentId) return 'Root';
      return t && !t.spans.some((x) => x.spanId === s.parentId)
        ? 'Missing'
        : 'Yes';
    case 'children':
      return t?.spans.some((x) => x.parentId === s.spanId) ? 'Yes' : 'No';
    case 'events':
      return s.events.length ? 'Yes' : 'No';
    case 'event':
      return s.events.length
        ? s.events.map((e) => e.name).join(', ')
        : undefined;
    case 'exception': {
      const e = s.events.find((x) => x.name === 'exception')?.attrs[
        'exception.type'
      ];
      return e ?? undefined;
    }
    case 'any':
      return [
        s.name,
        s.service,
        s.peer ?? '',
        s.spanId,
        s.statusMessage ?? '',
        ...Object.entries(s.attrs).map(([k, v]) => `${k} ${v}`),
        ...s.events.flatMap((e) => [e.name, ...Object.values(e.attrs)]),
      ].join('\n');
    default: {
      if (key.startsWith('res.')) return s.resource[key.slice(4)];
      const k = key.startsWith('attr.') ? key.slice(5) : key;
      const v = s.attrs[k];
      return v == null ? undefined : String(v);
    }
  }
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const has = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase());

/** a value answers a rule, as the search inside a trace reads it */
export function valueOk(v: string | undefined, r: TraceRule): boolean {
  if (r.operator === 'isAny') return v != null && v !== '';
  if (r.value.length === 0) return true;
  if (['=', '!=', '>', '<', '>=', '<='].includes(r.operator)) {
    const n = Number(v);
    const x = Number(r.value[0]);
    if (v == null || Number.isNaN(n) || Number.isNaN(x)) return false;
    switch (r.operator) {
      case '=':
        return n === x;
      case '!=':
        return n !== x;
      case '>':
        return n > x;
      case '<':
        return n < x;
      case '>=':
        return n >= x;
      default:
        return n <= x;
    }
  }
  if (v == null) return r.operator === 'isNot' || r.operator === 'notContains';
  switch (r.operator) {
    case 'is':
      return r.value.some((x) => eq(v, x));
    case 'isNot':
      return !r.value.some((x) => eq(v, x));
    case 'contains':
      return r.value.some((x) => has(v, x));
    case 'notContains':
      return !r.value.some((x) => has(v, x));
    case 'startsWith':
      return r.value.some((x) => v.toLowerCase().startsWith(x.toLowerCase()));
    case 'endsWith':
      return r.value.some((x) => v.toLowerCase().endsWith(x.toLowerCase()));
    default:
      return true;
  }
}

export const spanOk = (s: Span, r: TraceRule, t?: Trace) =>
  valueOk(spanValue(s, r.name, t), r);

/** the rule names something to check (a value, or exists) */
export const ruleAsks = (r: TraceRule) =>
  r.operator === 'isAny' || r.value.some((v) => v.trim() !== '');

/* ── The search inside one trace ──────────────────────────────────────── */

/** keys only a tree can be asked */
export const SPAN_ONLY_KEYS = [
  'type',
  'parent',
  'children',
  'events',
  'event',
  'spanid',
  'any',
] as const;
const NOT_IN_A_TRACE = new Set(['trace', 'session']);

/** what THIS trace can answer: a key no span here carries is not offered */
export function inTraceCatalogue(t: TFunction, tr: Trace): CatalogueEntry[] {
  const keys = new Set<string>();
  for (const k of [...FIELD_KEYS, ...SPAN_ONLY_KEYS])
    if (!NOT_IN_A_TRACE.has(k)) keys.add(k);
  for (const s of tr.spans)
    for (const k of Object.keys(s.attrs)) keys.add(`attr.${k}`);
  const out: Filter[] = [];
  for (const key of keys) {
    if (key === 'attr.openreplay.session.id') continue;
    if (
      key !== 'any' &&
      !tr.spans.some((s) => {
        const v = spanValue(s, key, tr);
        return v != null && v !== '';
      })
    )
      continue;
    out.push(traceFilter(key, traceKeyLabel(t, key)));
  }
  return out.map(entryFromFilter);
}

/** a key's values inside the trace, counted, under the other rules */
export function inTraceValues(
  tr: Trace,
  rules: readonly TraceRule[],
  key: string,
  query: string,
): { value: string; count: number }[] {
  if (key === 'duration' || key === 'any') return [];
  const others = rules.filter((r) => r.name !== key && ruleAsks(r));
  const counts = new Map<string, number>();
  for (const s of tr.spans) {
    if (!others.every((r) => spanOk(s, r, tr))) continue;
    const v = spanValue(s, key, tr);
    if (v != null && v !== '') counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  const q = query.trim().toLowerCase();
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value))
    .filter((o) => !q || o.value.toLowerCase().includes(q))
    .slice(0, 40);
}

/* ── One trace: its shape ──────────────────────────────────────────────── */

const endOf = (s: Span) => s.start + s.duration;
export const opKey = (s: Pick<Span, 'service' | 'name'>) =>
  `${s.service}\u0000${s.name}`;

export function childrenOf(t: Trace): Map<string, Span[]> {
  const ids = new Set(t.spans.map((s) => s.spanId));
  const m = new Map<string, Span[]>();
  for (const s of t.spans)
    if (s.parentId && ids.has(s.parentId)) {
      const list = m.get(s.parentId);
      if (list) list.push(s);
      else m.set(s.parentId, [s]);
    }
  for (const list of m.values()) list.sort((a, b) => a.start - b.start);
  return m;
}

/** a span's own work: its duration less the union of its children's */
export function selfTime(s: Span, kids: readonly Span[]): number {
  const iv = kids
    .map(
      (k) =>
        [Math.max(k.start, s.start), Math.min(endOf(k), endOf(s))] as const,
    )
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let cur: [number, number] | null = null;
  for (const [a, b] of iv) {
    if (!cur || a > cur[1]) {
      if (cur) covered += cur[1] - cur[0];
      cur = [a, b];
    } else cur[1] = Math.max(cur[1], b);
  }
  if (cur) covered += cur[1] - cur[0];
  return Math.max(0, s.duration - covered);
}

/** who a span's time belongs to: what it waited on, or its service */
export const ownerOf = (s: Span) =>
  s.peer ??
  (s.resource['telemetry.sdk.language'] === 'webjs' ? 'browser' : s.service);

/** the chain of spans the request waited on, walked back from the root's end */
export function criticalPath(t: Trace): Set<string> {
  const kids = childrenOf(t);
  const on = new Set<string>();
  const walk = (s: Span) => {
    on.add(s.spanId);
    let cursor = endOf(s);
    // a child past its parent's end is clock skew between hosts: it ends with it
    const endIn = (k: Span) => Math.min(endOf(k), endOf(s));
    const list = [...(kids.get(s.spanId) ?? [])]
      .filter((k) => k.start < endOf(s))
      .sort((a, b) => endIn(b) - endIn(a));
    for (const k of list) {
      if (k.start >= cursor) continue;
      if (endIn(k) <= cursor + 0.01) {
        walk(k);
        cursor = k.start;
      }
    }
  };
  walk(t.root);
  return on;
}

/** the request's duration split by who it waited on, along the critical path */
export function timeShares(
  t: Trace,
): { owner: string; ms: number; share: number }[] {
  const kids = childrenOf(t);
  const path = criticalPath(t);
  const lo = t.root.start;
  const hi = endOf(t.root);
  const by = new Map<string, number>();
  for (const s of t.spans) {
    if (!path.has(s.spanId)) continue;
    const clipped: Span = {
      ...s,
      start: Math.max(s.start, lo),
      duration: Math.max(0, Math.min(endOf(s), hi) - Math.max(s.start, lo)),
    };
    const own = selfTime(
      clipped,
      (kids.get(s.spanId) ?? []).filter((k) => path.has(k.spanId)),
    );
    if (own > 0) by.set(ownerOf(s), (by.get(ownerOf(s)) ?? 0) + own);
  }
  const total = [...by.values()].reduce((a, b) => a + b, 0) || 1;
  return [...by.entries()]
    .map(([owner, ms]) => ({ owner, ms, share: ms / total }))
    .sort((a, b) => b.ms - a.ms);
}

export interface WaterRow {
  span: Span;
  depth: number;
  /** spans under it, all levels */
  descendants: number;
  /** its parent never arrived: drawn at the top level */
  orphan: boolean;
  /** the same call made again and again, as one row: its members */
  group?: readonly Span[];
  /** one of an opened group's calls */
  member?: boolean;
}

/** two is a retry; three is a loop */
export const GROUP_MIN = 3;

/** runs of three or more childless siblings with one service and name: the N+1 */
export function siblingGroups(t: Trace): Map<string, Span[]> {
  const kids = childrenOf(t);
  const out = new Map<string, Span[]>();
  for (const list of kids.values()) {
    let run: Span[] = [];
    const flush = () => {
      if (run.length >= GROUP_MIN) out.set(run[0].spanId, run);
      run = [];
    };
    for (const k of list) {
      const leaf = !kids.has(k.spanId);
      if (leaf && run.length > 0 && opKey(run[0]) === opKey(k)) run.push(k);
      else {
        flush();
        if (leaf) run = [k];
      }
    }
    flush();
  }
  return out;
}

export const spanMap = (t: Trace) => new Map(t.spans.map((s) => [s.spanId, s]));

/** the spans above one, nearest first */
export function ancestorsOf(
  t: Trace,
  spanId: string,
  by: ReadonlyMap<string, Span> = spanMap(t),
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = by.get(spanId);
  while (cur?.parentId && by.has(cur.parentId) && !seen.has(cur.parentId)) {
    seen.add(cur.parentId);
    out.push(cur.parentId);
    cur = by.get(cur.parentId);
  }
  return out;
}

/** a span and everything under it */
export function subtreeOf(t: Trace, spanId: string): Span[] {
  const kids = childrenOf(t);
  const out: Span[] = [];
  const walk = (s: Span) => {
    out.push(s);
    for (const k of kids.get(s.spanId) ?? []) walk(k);
  };
  const root = t.spans.find((s) => s.spanId === spanId);
  if (root) walk(root);
  return out;
}

const roots = (t: Trace) => {
  const ids = new Set(t.spans.map((s) => s.spanId));
  return t.spans.filter((s) => !s.parentId || !ids.has(s.parentId));
};

/** depth first, siblings by start; a collapsed span hides its subtree; a run
    of the same call is one row until opened; `root` draws one subtree */
export function waterRows(
  t: Trace,
  collapsed: ReadonlySet<string>,
  o: {
    root?: string | null;
    openGroups?: ReadonlySet<string>;
    groups?: ReadonlyMap<string, readonly Span[]>;
  } = {},
): WaterRow[] {
  const kids = childrenOf(t);
  const ids = new Set(t.spans.map((s) => s.spanId));
  const counts = new Map<string, number>();
  const count = (s: Span): number => {
    const held = counts.get(s.spanId);
    if (held != null) return held;
    const n = (kids.get(s.spanId) ?? []).reduce((m, k) => m + 1 + count(k), 0);
    counts.set(s.spanId, n);
    return n;
  };
  const out: WaterRow[] = [];
  const walk = (s: Span, depth: number) => {
    out.push({
      span: s,
      depth,
      descendants: count(s),
      orphan: !!s.parentId && !ids.has(s.parentId),
    });
    if (collapsed.has(s.spanId)) return;
    const list = kids.get(s.spanId) ?? [];
    for (let i = 0; i < list.length; i++) {
      const k = list[i];
      const group = o.groups?.get(k.spanId);
      if (!group) {
        walk(k, depth + 1);
        continue;
      }
      out.push({
        span: k,
        depth: depth + 1,
        descendants: 0,
        orphan: false,
        group,
      });
      if (o.openGroups?.has(k.spanId))
        for (const m of group)
          out.push({
            span: m,
            depth: depth + 2,
            descendants: 0,
            orphan: false,
            member: true,
          });
      i += group.length - 1;
    }
  };
  const focus = o.root ? t.spans.find((s) => s.spanId === o.root) : undefined;
  if (focus) walk(focus, 0);
  else for (const r of roots(t)) walk(r, 0);
  return out;
}

/** time on x, a child under its parent; children that ran at once drop to the
    next free line */
export function flameLayout(
  t: Trace,
  rootId?: string | null,
): { blocks: { span: Span; line: number }[]; lines: number } {
  const kids = childrenOf(t);
  const taken: [number, number][][] = [];
  const blocks: { span: Span; line: number }[] = [];
  const free = (line: number, a: number, b: number) =>
    !(taken[line] ?? []).some(([x, y]) => a < y - 1e-6 && b > x + 1e-6);
  const walk = (s: Span, min: number) => {
    let line = min;
    while (!free(line, s.start, endOf(s))) line += 1;
    (taken[line] ??= []).push([s.start, endOf(s)]);
    blocks.push({ span: s, line });
    for (const k of kids.get(s.spanId) ?? []) walk(k, line + 1);
  };
  const focus = rootId ? t.spans.find((s) => s.spanId === rootId) : undefined;
  if (focus) walk(focus, 0);
  else for (const r of roots(t)) walk(r, 0);
  return { blocks, lines: taken.length };
}

/** the whole trace's extent, async work included */
export const traceExtent = (t: Trace) => ({
  from: Math.min(...t.spans.map((s) => s.start)),
  to: Math.max(...t.spans.map(endOf)),
});

/** the deepest failed span: where the error started */
export function firstFailure(t: Trace): Span | undefined {
  const failed = t.spans.filter((s) => s.status === 'error');
  const ids = new Set(failed.map((s) => s.parentId));
  return (
    failed.find(
      (s) => !ids.has(s.spanId) && s.events.some((e) => e.name === 'exception'),
    ) ?? failed[failed.length - 1]
  );
}

export const NO_CODE = 'No code';

/** the service that answered: the first server span's, past the browser */
export const answeredBy = (t: Trace): string =>
  t.spans.find((s) => s.kind === 'server')?.service ?? t.root.service;

/* ── The usual duration of an operation ───────────────────────────────── */

export interface Baseline {
  p50: number;
  p95: number;
  n: number;
}
export type Baselines = ReadonlyMap<string, Baseline>;

/** how many times its usual a span ran; null without enough history */
export function ratioOf(s: Span, baselines: Baselines): number | null {
  const b = baselines.get(opKey(s));
  if (!b || b.n < 12 || b.p50 <= 0) return null;
  return s.duration / b.p50;
}

/** said only when it matters: three times the usual and past its p95 */
export function slowWords(s: Span, baselines: Baselines): string | null {
  const b = baselines.get(opKey(s));
  const r = ratioOf(s, baselines);
  if (r == null || !b || r < 3 || s.duration < b.p95) return null;
  return `${r >= 10 ? Math.round(r) : r.toFixed(1).replace(/\.0$/, '')}x`;
}

/* ── Colour ───────────────────────────────────────────────────────────── */

export type ColorBy = 'service' | 'kind' | 'status';
export const COLOR_BY_LABEL: Record<ColorBy, string> = {
  service: 'Service',
  kind: 'Kind',
  status: 'Status',
};

const KIND_HUE: Record<SpanKind, string> = {
  server: 'var(--m-chart-1)',
  client: 'var(--m-chart-7)',
  internal: 'var(--m-chart-3)',
  producer: 'var(--m-chart-6)',
  consumer: 'var(--m-chart-4)',
  unspecified: 'var(--m-content-decorative)',
};
const STATUS_HUE: Record<SpanStatus, string> = {
  ok: 'var(--m-mark-success)',
  unset: 'var(--m-content-decorative)',
  error: 'var(--m-mark-danger)',
};

/** one colour per service, first to those that took the time; slot 8 (red)
    never handed out; past seven, grey */
const HUE_SLOTS = [1, 7, 3, 6, 4, 2, 5] as const;
export function ownerHues(t: Trace): Map<string, string> {
  const m = new Map<string, string>();
  const order = [
    ...timeShares(t).map((x) => x.owner),
    ...[...t.spans].sort((a, b) => a.start - b.start).map(ownerOf),
  ];
  for (const o of order) {
    if (m.has(o)) continue;
    const slot = HUE_SLOTS[m.size];
    m.set(o, slot ? `var(--m-chart-${slot})` : 'var(--m-content-decorative)');
  }
  return m;
}

export function spanHues(
  t: Trace,
  by: ColorBy,
): {
  of: (s: Span) => string;
  key: { label: string; color: string }[];
} {
  if (by === 'kind') {
    const seen = [...new Set(t.spans.map((s) => s.kind))];
    return {
      of: (s) => KIND_HUE[s.kind],
      key: seen.map((k) => ({ label: KIND_LABEL[k], color: KIND_HUE[k] })),
    };
  }
  if (by === 'status') {
    const seen = (['error', 'ok', 'unset'] as const).filter((k) =>
      t.spans.some((s) => s.status === k),
    );
    return {
      of: (s) => STATUS_HUE[s.status],
      key: seen.map((k) => ({ label: STATUS_LABEL[k], color: STATUS_HUE[k] })),
    };
  }
  const hues = ownerHues(t);
  return {
    of: (s) => hues.get(ownerOf(s)) ?? 'var(--m-content-decorative)',
    key: [...hues.entries()].map(([label, color]) => ({ label, color })),
  };
}

/* ── Span types ───────────────────────────────────────────────────────── */

const DB_NAME: Record<string, string> = {
  postgresql: 'PostgreSQL',
  redis: 'Redis',
  elasticsearch: 'Elasticsearch',
  mysql: 'MySQL',
  mongodb: 'MongoDB',
  clickhouse: 'ClickHouse',
};
const MSG_NAME: Record<string, string> = {
  kafka: 'Kafka',
  rabbitmq: 'RabbitMQ',
  aws_sqs: 'SQS',
  gcp_pubsub: 'Pub/Sub',
};

/** what the span speaks: the protocol, where Kind is the direction */
export function spanType(s: Span): string {
  const dbs = s.attrs['db.system.name'] ?? s.attrs['db.system'];
  if (dbs) return DB_NAME[dbs] ?? dbs;
  const ms = s.attrs['messaging.system'];
  if (ms) return MSG_NAME[ms] ?? ms;
  if (s.attrs['rpc.system'])
    return s.attrs['rpc.system'] === 'grpc' ? 'gRPC' : s.attrs['rpc.system'];
  if (s.attrs['graphql.operation.name'] || s.attrs['graphql.operation.type'])
    return 'GraphQL';
  if (s.attrs['http.request.method'] ?? s.attrs['http.method']) return 'HTTP';
  return 'Internal';
}

export type SpanFamily =
  'all' | 'http' | 'db' | 'messaging' | 'rpc' | 'graphql' | 'internal';
export const SPAN_FAMILIES: readonly {
  key: SpanFamily;
  label: string;
  count: string;
  first: string;
}[] = [
  { key: 'all', label: 'All', count: 'Spans', first: 'Span' },
  { key: 'http', label: 'HTTP', count: 'Requests', first: 'Endpoint' },
  { key: 'db', label: 'Database', count: 'Queries', first: 'Query' },
  { key: 'messaging', label: 'Messaging', count: 'Messages', first: 'Topic' },
  { key: 'rpc', label: 'gRPC', count: 'Calls', first: 'Method' },
  { key: 'graphql', label: 'GraphQL', count: 'Calls', first: 'Operation' },
  { key: 'internal', label: 'Internal', count: 'Calls', first: 'Operation' },
];
export const familyOf = (f: SpanFamily) =>
  SPAN_FAMILIES.find((x) => x.key === f) ?? SPAN_FAMILIES[0];

export const spanFamily = (s: Span): Exclude<SpanFamily, 'all'> =>
  (s.attrs['db.system.name'] ?? s.attrs['db.system'])
    ? 'db'
    : s.attrs['messaging.system']
      ? 'messaging'
      : s.attrs['rpc.system']
        ? 'rpc'
        : s.attrs['graphql.operation.name'] || s.attrs['graphql.operation.type']
          ? 'graphql'
          : (s.attrs['http.request.method'] ?? s.attrs['http.method'])
            ? 'http'
            : 'internal';

export type FamilyCounts = Record<SpanFamily, number>;
export const emptyFamilyCounts = (): FamilyCounts => ({
  all: 0,
  http: 0,
  db: 0,
  messaging: 0,
  rpc: 0,
  graphql: 0,
  internal: 0,
});

/** a family's own columns on its spans, never repeating what the name says */
export const FAMILY_SPAN_COLUMNS: Readonly<
  Record<
    SpanFamily,
    readonly {
      key: string;
      label: string;
      width?: number;
      wide?: boolean;
      tag?: boolean;
    }[]
  >
> = {
  all: [],
  http: [
    { key: 'attr.http.request.method', label: 'Method', width: 88, tag: true },
    { key: 'attr.server.address', label: 'Server', width: 224 },
  ],
  db: [
    { key: 'type', label: 'System', width: 128 },
    { key: 'attr.db.query.text', label: 'Statement', wide: true },
  ],
  messaging: [
    { key: 'type', label: 'System', width: 128 },
    {
      key: 'attr.messaging.operation.type',
      label: 'Operation',
      width: 112,
      tag: true,
    },
  ],
  rpc: [
    {
      key: 'attr.rpc.grpc.status_code',
      label: 'gRPC code',
      width: 96,
      tag: true,
    },
    { key: 'attr.server.address', label: 'Server', width: 224 },
  ],
  graphql: [{ key: 'attr.graphql.document', label: 'Document', wide: true }],
  internal: [{ key: 'attr.code.function', label: 'Function', wide: true }],
};

/** the four types with the most spans, ranked on every span so the pill holds
    still while searching; one picked from the rest takes the fourth place */
export const TOP_FAMILIES = 4;
export function rankFamilies(
  counts: FamilyCounts,
  chosen: SpanFamily,
): { shown: SpanFamily[]; more: SpanFamily[] } {
  const order = SPAN_FAMILIES.map((f) => f.key).filter(
    (k): k is Exclude<SpanFamily, 'all'> => k !== 'all' && counts[k] > 0,
  );
  const ranked = [...order].sort((a, b) => counts[b] - counts[a]);
  let shown: SpanFamily[] = ranked.slice(0, TOP_FAMILIES);
  if (chosen !== 'all' && !shown.includes(chosen))
    shown = [...shown.slice(0, TOP_FAMILIES - 1), chosen];
  return { shown, more: ranked.filter((k) => !shown.includes(k)) };
}

/* ── A family's operations ────────────────────────────────────────────── */

export interface Operation {
  /** service and name: the row's identity */
  key: string;
  service: string;
  name: string;
  count: number;
  errors: number;
  /** 0..1 */
  errorRate: number;
  p50: number;
  p95: number;
  p99: number;
  /** every span's duration added up */
  total: number;
  /** what most of its spans carry under a key added from Display, and how
      many other values there are */
  values?: Record<string, { top: string; others: number }>;
}

export const OPERATION_COLUMNS: readonly { key: string; label: string }[] = [
  { key: 'count', label: 'Requests' },
  { key: 'errorRate', label: 'Error rate' },
  { key: 'p50', label: 'P50' },
  { key: 'p95', label: 'P95' },
  { key: 'p99', label: 'P99' },
  { key: 'total', label: 'Total time' },
];
export const DEFAULT_OPERATION_COLUMNS: readonly string[] = [
  'count',
  'errorRate',
  'p50',
  'p95',
  'p99',
];

/* ── A span's fields, as columns of one trace ─────────────────────────── */

export const SPAN_FIELD_COLUMNS: readonly {
  key: string;
  label: string;
  numeric?: boolean;
}[] = [
  { key: 'time', label: 'Time' },
  { key: 'service', label: 'Service' },
  { key: 'kind', label: 'Kind' },
  { key: 'type', label: 'Type' },
  { key: 'name', label: 'Name' },
  { key: 'status', label: 'Status' },
  { key: 'code', label: 'Status code' },
  { key: 'duration', label: 'Duration', numeric: true },
  { key: 'self', label: 'Self time', numeric: true },
  { key: 'share', label: '% of trace', numeric: true },
  { key: 'spanId', label: 'Span ID' },
  { key: 'parentId', label: 'Parent span ID' },
];
export const DEFAULT_SPAN_TABLE_COLUMNS: readonly string[] = [
  'time',
  'service',
  'kind',
  'name',
  'code',
  'duration',
  'share',
];
/** the waterfall's name and bar already say service, name and duration */
export const WATERFALL_COLUMN_KEYS: readonly string[] = [
  'kind',
  'type',
  'status',
  'code',
  'self',
  'share',
  'spanId',
];

export const spanColumnLabel = (key: string) =>
  SPAN_FIELD_COLUMNS.find((c) => c.key === key)?.label ?? key;

/** every attribute key some span of this trace carries, most common first */
export function traceAttributeKeys(t: Trace): { key: string; count: number }[] {
  const n = new Map<string, number>();
  for (const s of t.spans)
    for (const k of Object.keys(s.attrs)) n.set(k, (n.get(k) ?? 0) + 1);
  return [...n.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** a column's text for one span, and what it sorts by */
export function spanCell(
  s: Span,
  key: string,
  t: Trace,
  kids?: ReadonlyMap<string, readonly Span[]>,
): { text: string; sort: number | string } {
  switch (key) {
    case 'time':
      return { text: `+${fmtDuration(s.start - t.start)}`, sort: s.start };
    case 'service':
      return { text: s.service, sort: s.service };
    case 'kind':
      return { text: KIND_LABEL[s.kind], sort: KIND_LABEL[s.kind] };
    case 'type':
      return { text: spanType(s), sort: spanType(s) };
    case 'name':
      return { text: s.name, sort: s.name };
    case 'status':
      return { text: STATUS_LABEL[s.status], sort: s.status };
    case 'code': {
      const c = s.attrs['http.response.status_code'];
      return { text: c ?? '', sort: Number(c ?? 0) };
    }
    case 'duration':
      return { text: fmtDuration(s.duration), sort: s.duration };
    case 'self': {
      const own = selfTime(s, (kids ?? childrenOf(t)).get(s.spanId) ?? []);
      return { text: fmtDuration(own), sort: own };
    }
    case 'share': {
      const share = t.duration > 0 ? Math.min(1, s.duration / t.duration) : 0;
      return {
        text: `${share >= 0.995 ? 100 : share < 0.01 && share > 0 ? '<1' : Math.round(share * 100)}%`,
        sort: share,
      };
    }
    case 'spanId':
      return { text: s.spanId, sort: s.spanId };
    case 'parentId':
      return { text: s.parentId ?? '', sort: s.parentId ?? '' };
    default: {
      const v = s.attrs[key];
      const n = Number(v);
      return {
        text: v ?? '',
        sort: v != null && !Number.isNaN(n) ? n : (v ?? ''),
      };
    }
  }
}

/* ── One span, opened ──────────────────────────────────────────────────── */

export type FieldTone = 'danger' | 'warning';
export interface SpanField {
  name: string;
  value: string;
  /** the rule key it filters by; null when it filters nothing */
  key: string | null;
  multiline: boolean;
  tone?: FieldTone;
}

/** the fields every span has, said even when empty */
export function spanFixedFields(s: Span, t: Trace): SpanField[] {
  const f = (
    name: string,
    value: string,
    key: string | null = null,
  ): SpanField => ({
    name,
    value: value === '' ? '-' : value,
    key: value === '' ? null : key,
    multiline: false,
  });
  return [
    f('TraceId', s.traceId),
    f('SpanId', s.spanId),
    f('ParentSpanId', s.parentId ?? ''),
    f('SpanName', s.name, 'operation'),
    f('SpanKind', KIND_LABEL[s.kind], 'kind'),
    f('StatusCode', STATUS_LABEL[s.status], 'status'),
    f('StatusMessage', s.statusMessage ?? ''),
    f('Timestamp', new Date(s.start).toISOString()),
    f('Duration', fmtDuration(s.duration)),
    f('Offset in trace', `+${fmtDuration(s.start - t.start)}`),
  ];
}

const LEAD_SPAN = [
  'http.response.status_code',
  'http.request.method',
  'http.route',
  'url.full',
  'url.path',
  'db.system.name',
  'db.operation.name',
  'db.collection.name',
  'db.query.text',
  'messaging.system',
  'messaging.destination.name',
  'server.address',
  'user.id',
  'openreplay.session.id',
];
const LEAD_RES = [
  'service.name',
  'deployment.environment.name',
  'k8s.namespace.name',
  'k8s.pod.name',
  'service.version',
  'telemetry.sdk.language',
  'cloud.region',
];
const byLead = (lead: readonly string[]) => (a: SpanField, b: SpanField) => {
  const ia = lead.indexOf(a.name);
  const ib = lead.indexOf(b.name);
  if (ia >= 0 || ib >= 0)
    return (ia < 0 ? lead.length : ia) - (ib < 0 ? lead.length : ib);
  return a.name.localeCompare(b.name);
};
function toneOf(name: string, value: string): FieldTone | undefined {
  if (name !== 'http.response.status_code') return undefined;
  const n = Number(value);
  return n >= 500 ? 'danger' : n >= 400 ? 'warning' : undefined;
}

/** captured HTTP headers and bodies travel as attributes; Request and
    Response show them, Attributes does not repeat them */
const HTTP_PART = /^(http\.(request|response)\.(header\.|body)|url\.query$)/;

/** the span's fields in OpenTelemetry's layers: its attributes, the resource
    that sent it, the instrumentation scope */
export function spanFields(s: Span): {
  span: SpanField[];
  resource: SpanField[];
  scope: SpanField[];
} {
  const span = Object.entries(s.attrs)
    .filter(([name]) => !HTTP_PART.test(name))
    .map(([name, v]) => {
      const value = String(v);
      const key = name === 'openreplay.session.id' ? 'session' : `attr.${name}`;
      return {
        name,
        value,
        key,
        multiline: value.includes('\n'),
        tone: toneOf(name, value),
      };
    })
    .sort(byLead(LEAD_SPAN));
  const resource = Object.entries(s.resource)
    .filter(([, v]) => v !== '')
    .map(([name, value]) => ({
      name,
      value,
      key: RES_FIELD[name] ?? `res.${name}`,
      multiline: false,
    }))
    .sort(byLead(LEAD_RES));
  const scope = [
    { name: 'name', value: s.scope.name || '-', key: null, multiline: false },
    {
      name: 'version',
      value: s.scope.version || '-',
      key: null,
      multiline: false,
    },
  ];
  return { span, resource, scope };
}

export interface HttpPart {
  headers: Record<string, string>;
  query?: Record<string, string>;
  body?: string;
}

/** what was captured of an HTTP exchange; null when nothing was (headers and
    bodies are opt-in in every SDK) */
export function spanHttp(
  s: Span,
): { request: HttpPart; response: HttpPart } | null {
  if (spanFamily(s) !== 'http') return null;
  const request: HttpPart = { headers: {} };
  const response: HttpPart = { headers: {} };
  let found = false;
  for (const [k, v] of Object.entries(s.attrs)) {
    if (k.startsWith('http.request.header.')) {
      request.headers[k.slice(20)] = v;
      found = true;
    } else if (k.startsWith('http.response.header.')) {
      response.headers[k.slice(21)] = v;
      found = true;
    } else if (k === 'http.request.body') {
      request.body = v;
      found = true;
    } else if (k === 'http.response.body') {
      response.body = v;
      found = true;
    } else if (k === 'url.query') {
      request.query = Object.fromEntries(new URLSearchParams(v));
      found = true;
    }
  }
  return found ? { request, response } : null;
}

/** the span as the ClickHouse exporter stores it: what Raw shows */
export function otelSpanRow(s: Span): Record<string, unknown> {
  return {
    Timestamp: new Date(s.start).toISOString(),
    TraceId: s.traceId,
    SpanId: s.spanId,
    ParentSpanId: s.parentId ?? '',
    SpanName: s.name,
    SpanKind: `SPAN_KIND_${s.kind.toUpperCase()}`,
    ServiceName: s.service,
    Duration: Math.round(s.duration * 1_000_000),
    StatusCode: { ok: 'Ok', unset: 'Unset', error: 'Error' }[s.status],
    StatusMessage: s.statusMessage ?? '',
    SpanAttributes: s.attrs,
    ResourceAttributes: s.resource,
    ScopeName: s.scope.name,
    ScopeVersion: s.scope.version,
    Events: s.events.map((e) => ({
      Timestamp: new Date(e.ts).toISOString(),
      Name: e.name,
      Attributes: e.attrs,
    })),
  };
}

/** counts on tabs: three digits at most (200, 1K, 200K) */
export const tabCount = (n: number): string =>
  n < 1000 ? String(n) : `${Math.min(999, Math.floor(n / 1000))}K`;

/* ── The signals' buckets ─────────────────────────────────────────────── */

export interface SignalBucket {
  from: number;
  to: number;
  count: number;
  errors: number;
  /** failures by what the first failure carried (HTTP code) */
  byCode: Record<string, number>;
  p50: number;
  p95: number;
}

export interface SignalTotals {
  count: number;
  errors: number;
  p50: number;
  p95: number;
}

export const STEP_WORDS = (ms: number): string =>
  ms < 60_000
    ? `${ms / 1000}s`
    : ms < 3_600_000
      ? `${ms / 60_000} min`
      : ms < 86_400_000
        ? `${ms / 3_600_000} h`
        : `${ms / 86_400_000} d`;

/* ── The address: where you are in Traces is a link ──────────────────── */

export interface TracesLink {
  mode: TraceMode;
  family: SpanFamily;
  rules: TraceRule[];
  window: LogWindow;
  trace: string | null;
  span: string | null;
}

const toBase64Url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromBase64Url = (s: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0),
    ),
  );

const FAMILY_KEYS = new Set(SPAN_FAMILIES.map((f) => f.key));
const isRule = (r: any): r is TraceRule =>
  r &&
  typeof r.name === 'string' &&
  typeof r.operator === 'string' &&
  Array.isArray(r.value) &&
  r.value.every((v: unknown) => typeof v === 'string');

export function readTracesLink(search: string): TracesLink | null {
  const raw = new URLSearchParams(search).get('tq');
  if (!raw) return null;
  try {
    const v = JSON.parse(fromBase64Url(raw));
    if (!v || typeof v !== 'object') return null;
    const w = v.w;
    const window: LogWindow | null =
      w && typeof w.preset === 'string'
        ? { preset: w.preset }
        : w && Number.isFinite(w.from) && Number.isFinite(w.to)
          ? { from: w.from, to: w.to }
          : null;
    if (!window) return null;
    return {
      mode: v.m === 'spans' ? 'spans' : 'traces',
      family: FAMILY_KEYS.has(v.f) ? v.f : 'all',
      rules: Array.isArray(v.r) ? v.r.filter(isRule) : [],
      window,
      trace:
        typeof v.o === 'string' && /^[0-9a-f]{32}$/i.test(v.o)
          ? v.o.toLowerCase()
          : null,
      span: typeof v.s === 'string' ? v.s : null,
    };
  } catch {
    return null;
  }
}

/** the search with the link in it; a plain list leaves no `tq` */
export function withTracesLink(
  search: string,
  link: TracesLink,
  plain: boolean,
): string {
  const p = new URLSearchParams(search);
  if (plain) p.delete('tq');
  else
    p.set(
      'tq',
      toBase64Url(
        JSON.stringify({
          m: link.mode,
          f: link.family,
          r: link.rules,
          w: link.window,
          o: link.trace,
          s: link.span,
        }),
      ),
    );
  const s = p.toString();
  return s ? `?${s}` : '';
}
