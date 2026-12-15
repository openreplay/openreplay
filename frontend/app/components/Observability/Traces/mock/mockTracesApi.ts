import type {
  OtelTraceBaseline,
  OtelTraceDetail,
  OtelTraceFacetKey,
  OtelTraceFacetValuesResponse,
  OtelTraceFamilyCounts,
  OtelTraceLog,
  OtelTraceOperationsResponse,
  OtelTraceRow,
  OtelTraceSignalsResponse,
  OtelTraceSpan,
  OtelTraceSuggestion,
  OtelTraceValueCount,
  OtelTraceViewRecord,
  OtelTracesFacetsResponse,
  OtelTracesFilter,
  OtelTracesHistogramResponse,
  OtelTracesListResponse,
  OtelTracesSearchRequest,
  OtelTracesSearchResponse,
  TracesApi,
} from 'App/services/OtelTracesService';

import {
  CODE_KEY,
  answeredBy,
  errorCode,
  firstFailure,
  spanFamily,
  spanValue,
} from '../traces-logic';
import {
  KIND_API,
  STATUS_API,
  type Span,
  type Trace,
  kindOf,
  statusOf,
} from '../traces-model';
import {
  MOCK_EPOCH,
  linesOfTrace,
  traceById,
  tracesBetween,
  tracesOfMinute,
} from './mock-traces-data';

/* The Traces API as the page wants it, answered from generated traces: the
   endpoints PR 5338 has, in their shapes, and the ones the design needs that
   it lacks (trace rows, signals, operations, span types, baselines). */

const abortError = () => new DOMException('Aborted', 'AbortError');
function later<T>(make: () => T, signal?: AbortSignal, ms = 140): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const wait = ms + Math.round(Math.random() * ms);
    const id = window.setTimeout(() => {
      try {
        resolve(make());
      } catch (e) {
        reject(e);
      }
    }, wait);
    signal?.addEventListener('abort', () => {
      window.clearTimeout(id);
      reject(abortError());
    });
  });
}

const nsString = (ms: number) => {
  const whole = Math.floor(ms);
  return `${whole}${String(Math.round((ms - whole) * 1e6)).padStart(6, '0')}`;
};

function toApi(s: Span, withEvents: boolean): OtelTraceSpan {
  return {
    timestamp: nsString(s.start),
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentId ?? '',
    spanName: s.name,
    spanKind: KIND_API[s.kind],
    serviceName: s.service,
    durationNs: Math.round(s.duration * 1e6),
    statusCode: STATUS_API[s.status],
    statusMessage: s.statusMessage ?? '',
    spanAttributes: s.attrs,
    resourceAttributes: s.resource,
    scopeName: s.scope.name,
    scopeVersion: s.scope.version,
    ...(withEvents && s.events.length
      ? {
          events: s.events.map((e) => ({
            timestamp: nsString(e.ts),
            name: e.name,
            attributes: e.attrs,
          })),
        }
      : {}),
  };
}

/* ── the filter, read as the API would ──────────────────────────────────── */

type Test = (s: Span, t?: Trace) => boolean;
interface Cond {
  /** what the condition is on, so a facet can release its own */
  on: string;
  /** negations hold for every span of a trace; the rest for any */
  neg: boolean;
  test: Test;
  /** duration and status are the trace's own */
  trace?: (t: Trace) => boolean;
}

const lower = (v: string) => v.toLowerCase();
const traceStatus = (t: Trace) => (t.errors > 0 ? 'error' : t.root.status);

function words(q: string): string[] {
  return q.toLowerCase().split(/\s+/).filter(Boolean);
}

function conditions(f: OtelTracesFilter): Cond[] {
  const out: Cond[] = [];
  const list = (
    on: string,
    values: string[] | undefined,
    read: (s: Span) => string,
    neg: boolean,
    norm: (v: string) => string = (v) => v,
  ) => {
    if (!values?.length) return;
    const set = new Set(values.map(norm));
    out.push({
      on,
      neg,
      test: (s) => set.has(norm(read(s))) !== neg,
    });
  };
  list('service', f.services, (s) => s.service, false);
  list('operation', f.spanNames, (s) => s.name, false);
  list(
    'kind',
    f.spanKinds,
    (s) => KIND_API[s.kind],
    false,
    (v) => KIND_API[kindOf(v)],
  );
  list('service', f.exclude?.services, (s) => s.service, true);
  list('operation', f.exclude?.spanNames, (s) => s.name, true);
  list(
    'kind',
    f.exclude?.spanKinds,
    (s) => KIND_API[s.kind],
    true,
    (v) => KIND_API[kindOf(v)],
  );
  for (const [values, neg] of [
    [f.statusCodes, false],
    [f.exclude?.statusCodes, true],
  ] as const) {
    if (!values?.length) continue;
    const set = new Set(values.map((v) => statusOf(v)));
    out.push({
      on: 'status',
      neg,
      test: (s) => set.has(s.status) !== neg,
      trace: (t) => set.has(traceStatus(t)) !== neg,
    });
  }
  if (f.minDurationNs || f.maxDurationNs) {
    const lo = (f.minDurationNs ?? 0) / 1e6;
    const hi = f.maxDurationNs ? f.maxDurationNs / 1e6 : Infinity;
    out.push({
      on: 'duration',
      neg: false,
      test: (s) => s.duration >= lo && s.duration <= hi,
      trace: (t) => t.duration >= lo && t.duration <= hi,
    });
  }
  if (f.query?.trim()) {
    const w = words(f.query);
    out.push({
      on: 'query',
      neg: false,
      test: (s) => w.every((x) => lower(s.name).includes(x)),
    });
  }
  if (f.rootOnly)
    out.push({ on: 'root', neg: false, test: (s) => !s.parentId });
  if (f.sessionId) {
    const id = f.sessionId;
    out.push({
      on: 'session',
      neg: false,
      test: (s) => s.attrs['openreplay.session.id'] === id,
    });
  }
  if (f.hasSession)
    out.push({
      on: 'session',
      neg: false,
      test: (s) => !!s.attrs['openreplay.session.id'],
    });
  if (f.family) {
    const fam = f.family;
    out.push({ on: 'family', neg: false, test: (s) => spanFamily(s) === fam });
  }
  const valueCond = (
    on: string,
    op: string,
    values: string[],
    read: (s: Span, t?: Trace) => string | undefined,
  ) => {
    const vs = values.map(lower);
    const neg = op === 'isNot';
    out.push({
      on,
      neg,
      test: (s, t) => {
        const v = read(s, t);
        if (op === 'exists') return v != null && v !== '';
        if (op === 'is') return v != null && vs.includes(lower(v));
        if (op === 'isNot') return v == null || !vs.includes(lower(v));
        return v != null && vs.some((x) => lower(v).includes(x));
      },
    });
  };
  for (const a of f.attributes ?? [])
    valueCond(
      `${a.scope === 'span' ? 'attr' : 'res'}.${a.key}`,
      a.op,
      a.values,
      (s) => (a.scope === 'span' ? s.attrs : s.resource)[a.key],
    );
  for (const x of f.fields ?? [])
    valueCond(x.key, x.op, x.values, (s, t) => spanValue(s, x.key, t));
  return out;
}

const spanOk = (conds: Cond[], s: Span) => conds.every((c) => c.test(s));
function traceOk(conds: Cond[], t: Trace) {
  return conds.every((c) =>
    c.trace
      ? c.trace(t)
      : c.neg
        ? t.spans.every((s) => c.test(s, t))
        : t.spans.some((s) => c.test(s, t)),
  );
}

const windowOf = (f: Pick<OtelTracesFilter, 'startTime' | 'endTime'>) =>
  tracesBetween(f.startTime, f.endTime);
function spansOf(f: OtelTracesFilter, release?: string): Span[] {
  const conds = conditions(f).filter((c) => c.on !== release);
  const out: Span[] = [];
  for (const t of windowOf(f))
    for (const s of t.spans)
      if (s.start >= f.startTime && s.start < f.endTime && spanOk(conds, s))
        out.push(s);
  return out.sort((a, b) => b.start - a.start);
}
function tracesOf(f: OtelTracesFilter, release?: string): Trace[] {
  const conds = conditions(f).filter((c) => c.on !== release);
  return windowOf(f).filter((t) => traceOk(conds, t));
}

/* ── sorting and paging ─────────────────────────────────────────────────── */

const rank = (error: boolean, code: string | undefined) =>
  (error ? 1000 : 0) + (Number(code) || 0);
function sortBy<T>(
  rows: T[],
  sort: OtelTracesSearchRequest['sort'],
  read: (r: T) => {
    start: number;
    duration: number;
    status: number;
    service: string;
  },
): T[] {
  if (!sort || (sort.key === 'start' && sort.desc)) return rows;
  const dir = sort.desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    const x = read(a);
    const y = read(b);
    if (sort.key === 'service') return dir * x.service.localeCompare(y.service);
    return dir * (x[sort.key] - y[sort.key]);
  });
}
function page<T>(rows: T[], req: OtelTracesSearchRequest) {
  const at = Number(req.cursor ?? 0) || 0;
  const limit = Math.min(req.limit ?? 100, 500);
  const slice = rows.slice(at, at + limit);
  return {
    slice,
    nextCursor: at + limit < rows.length ? String(at + limit) : null,
  };
}

const quantile = (sorted: readonly number[], p: number) =>
  sorted.length
    ? sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]
    : 0;

const STEPS = [
  1_000,
  5_000,
  10_000,
  30_000,
  60_000,
  5 * 60_000,
  10 * 60_000,
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  2 * 3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  86_400_000,
];

function counted<T>(items: Iterable<T>, read: (x: T) => string | undefined) {
  const m = new Map<string, number>();
  for (const x of items) {
    const v = read(x);
    if (v != null && v !== '') m.set(v, (m.get(v) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/** each trace once per value it carries in any span */
function countedTraces(
  traces: readonly Trace[],
  read: (s: Span, t: Trace) => string | undefined,
): OtelTraceValueCount[] {
  const m = new Map<string, number>();
  for (const t of traces) {
    const seen = new Set<string>();
    for (const s of t.spans) {
      const v = read(s, t);
      if (v != null && v !== '') seen.add(v);
    }
    for (const v of seen) m.set(v, (m.get(v) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
}

/* ── views ──────────────────────────────────────────────────────────────── */

const VIEWS_KEY = '__or_mock_trace_views';
const rule = (name: string, operator: string, value: string[]) => ({
  name,
  operator,
  value,
});
const DEMO_VIEWS: OtelTraceViewRecord[] = [
  [
    'Checkout errors',
    [
      rule('operation', 'is', ['POST /api/checkout']),
      rule('status', 'is', ['Error']),
    ],
  ],
  ['Slow requests', [rule('duration', '>=', ['1000'])]],
  ['Calls to Stripe', [rule('peer', 'is', ['stripe'])]],
  ['Requests with a session', [rule('session', 'isAny', [])]],
  ['Touched postgres', [rule('peer', 'is', ['postgres'])]],
  ['Staging', [rule('env', 'is', ['staging'])]],
].map(([name, rules], i) => ({
  searchId: `mock-view-${i + 1}`,
  userId: 0,
  userName: 'Gabriel',
  name: name as string,
  isPublic: true,
  data: { rules },
  createdAt: new Date(MOCK_EPOCH - (6 - i) * 86_400_000).toISOString(),
}));
const readViews = (): OtelTraceViewRecord[] => {
  try {
    const raw = localStorage.getItem(VIEWS_KEY);
    return raw ? JSON.parse(raw) : DEMO_VIEWS;
  } catch {
    return DEMO_VIEWS;
  }
};
const writeViews = (v: OtelTraceViewRecord[]) => {
  try {
    localStorage.setItem(VIEWS_KEY, JSON.stringify(v));
  } catch {
    /* the views last the visit */
  }
};

/* ── the API ────────────────────────────────────────────────────────────── */

const toLog = (t: Trace) =>
  linesOfTrace(t).map((l): OtelTraceLog => ({
    timestamp: nsString(l.ts),
    severityText: l.level.toUpperCase(),
    serviceName: l.service,
    body: l.message,
    spanId: l.spanId,
    logAttributes: t.sessionId ? { 'openreplay.session.id': t.sessionId } : {},
  }));

const ATTR_KEYS_OF = (spans: readonly Span[], scope: 'span' | 'resource') =>
  counted(
    spans.flatMap((s) =>
      Object.keys(scope === 'span' ? s.attrs : s.resource).filter(
        (k) => !k.startsWith('openreplay.'),
      ),
    ),
    (k) => k,
  )
    .slice(0, 50)
    .map((v) => ({ key: v.value, count: v.count }));

export const mockTracesApi: TracesApi = {
  search: (req, signal) =>
    later((): OtelTracesSearchResponse => {
      const rows = sortBy(spansOf(req), req.sort, (s) => ({
        start: s.start,
        duration: s.duration,
        status: rank(
          s.status === 'error',
          s.attrs['http.response.status_code'],
        ),
        service: s.service,
      }));
      const { slice, nextCursor } = page(rows, req);
      return { spans: slice.map((s) => toApi(s, false)), nextCursor };
    }, signal),

  traces: (req, signal) =>
    later((): OtelTracesListResponse => {
      const rows = sortBy(tracesOf(req), req.sort, (t) => ({
        start: t.start,
        duration: t.duration,
        status: rank(t.errors > 0, t.root.attrs['http.response.status_code']),
        service: answeredBy(t),
      }));
      const { slice, nextCursor } = page(rows, req);
      return {
        traces: slice.map((t): OtelTraceRow => ({
          traceId: t.id,
          root: toApi(t.root, false),
          service: answeredBy(t),
          spanCount: t.spans.length,
          errorCount: t.errors,
          errorCode: t.errors > 0 ? errorCode(firstFailure(t)) : undefined,
          missingRoot: t.missing > 0,
        })),
        nextCursor,
      };
    }, signal),

  histogram: (filter, signal) =>
    later((): OtelTracesHistogramResponse => {
      const spans = spansOf(filter);
      const range = filter.endTime - filter.startTime;
      const step =
        [15, 30, 60, 300, 900, 1800, 3600, 7200, 21600, 43200, 86400].find(
          (s) => s >= Math.ceil(range / 1000 / 60),
        ) ?? 86400;
      const first = Math.floor(filter.startTime / 1000 / step) * step * 1000;
      const buckets: OtelTracesHistogramResponse['buckets'] = [];
      for (let at = first; at < filter.endTime; at += step * 1000)
        buckets.push({ time: at, total: 0, byStatus: {} });
      for (const s of spans) {
        const b = buckets[Math.floor((s.start - first) / (step * 1000))];
        if (!b) continue;
        b.total += 1;
        const k = STATUS_API[s.status];
        b.byStatus[k] = (b.byStatus[k] ?? 0) + 1;
      }
      return { step, buckets };
    }, signal),

  signals: (filter, signal) =>
    later((): OtelTraceSignalsResponse => {
      const items =
        filter.rows === 'traces'
          ? tracesOf(filter).map((t) => ({
              start: t.start,
              duration: t.duration,
              error: t.errors > 0,
              code: t.errors > 0 ? errorCode(firstFailure(t)) : undefined,
            }))
          : spansOf(filter).map((s) => ({
              start: s.start,
              duration: s.duration,
              error: s.status === 'error',
              code: s.status === 'error' ? errorCode(s) : undefined,
            }));
      const range = filter.endTime - filter.startTime;
      const step = STEPS.find((s) => s >= range / 60) ?? 86_400_000;
      const first = Math.floor(filter.startTime / step) * step;
      const n = Math.max(1, Math.ceil((filter.endTime - first) / step));
      const durs: number[][] = Array.from({ length: n }, () => []);
      const buckets = Array.from({ length: n }, (_, i) => ({
        time: first + i * step,
        count: 0,
        errors: 0,
        byCode: {} as Record<string, number>,
        p50Ns: 0,
        p95Ns: 0,
      }));
      for (const it of items) {
        const i = Math.floor((it.start - first) / step);
        const b = buckets[i];
        if (!b) continue;
        b.count += 1;
        if (it.error) {
          b.errors += 1;
          if (it.code) b.byCode[it.code] = (b.byCode[it.code] ?? 0) + 1;
        }
        durs[i].push(it.duration);
      }
      buckets.forEach((b, i) => {
        const sorted = durs[i].sort((x, y) => x - y);
        b.p50Ns = Math.round(quantile(sorted, 0.5) * 1e6);
        b.p95Ns = Math.round(quantile(sorted, 0.95) * 1e6);
      });
      const all = items.map((i) => i.duration).sort((x, y) => x - y);
      return {
        step,
        buckets,
        totals: {
          count: items.length,
          errors: items.filter((i) => i.error).length,
          p50Ns: Math.round(quantile(all, 0.5) * 1e6),
          p95Ns: Math.round(quantile(all, 0.95) * 1e6),
        },
      };
    }, signal),

  facets: (filter, signal) =>
    later((): OtelTracesFacetsResponse => {
      const asTraces = filter.rows === 'traces';
      const native = (release: string, read: (s: Span, t?: Trace) => string) =>
        asTraces
          ? countedTraces(tracesOf(filter, release), read)
          : counted(spansOf(filter, release), (s) => read(s));
      const spans = spansOf(filter);
      return {
        services: native('service', (s) => s.service).slice(0, 50),
        spanNames: native('operation', (s) => s.name).slice(0, 50),
        spanKinds: native('kind', (s) => KIND_API[s.kind]),
        statusCodes: asTraces
          ? counted(
              tracesOf(filter, 'status'),
              (t) => STATUS_API[traceStatus(t)],
            )
          : counted(spansOf(filter, 'status'), (s) => STATUS_API[s.status]),
        attributeKeys: {
          span: ATTR_KEYS_OF(spans, 'span'),
          resource: ATTR_KEYS_OF(spans, 'resource'),
        },
        sampled: false,
      };
    }, signal),

  facetValues: (filter, scope, key, signal) =>
    later((): OtelTraceFacetValuesResponse => {
      const on =
        scope === 'field' ? key : `${scope === 'span' ? 'attr' : 'res'}.${key}`;
      const read = (s: Span, t?: Trace) =>
        scope === 'field'
          ? spanValue(s, key, t)
          : (scope === 'span' ? s.attrs : s.resource)[key];
      const values =
        filter.rows === 'traces'
          ? countedTraces(tracesOf(filter, on), read)
          : counted(spansOf(filter, on), (s) => read(s));
      return { key, values: values.slice(0, 50), sampled: false };
    }, signal),

  facetKeys: () =>
    later((): OtelTraceFacetKey[] => {
      const now = Date.now();
      const spans = tracesBetween(now - 86_400_000, now).flatMap(
        (t) => t.spans,
      );
      const out: OtelTraceFacetKey[] = [];
      for (const scope of ['span', 'resource'] as const) {
        const distinct = new Map<string, Set<string>>();
        for (const s of spans)
          for (const [k, v] of Object.entries(
            scope === 'span' ? s.attrs : s.resource,
          )) {
            if (k.startsWith('openreplay.')) continue;
            if (!distinct.has(k)) distinct.set(k, new Set());
            distinct.get(k)!.add(v);
          }
        for (const [key, set] of distinct)
          if (set.size < 500)
            out.push({ source: scope, key, distinctValues: set.size });
      }
      return out
        .sort((a, b) => b.distinctValues - a.distinctValues)
        .slice(0, 100);
    }),

  suggest: (q, signal) =>
    later((): OtelTraceSuggestion[] => {
      const w = words(q);
      const hit = (text: string) => w.every((x) => lower(text).includes(x));
      const views = readViews()
        .filter((v) => hit(v.name ?? ''))
        .slice(0, 5)
        .map((v): OtelTraceSuggestion => ({
          source: 'view',
          key: v.searchId,
          value: v.name,
        }));
      const now = Date.now();
      const spans = tracesBetween(now - 3_600_000, now).flatMap((t) => t.spans);
      const keys = new Map<string, OtelTraceSuggestion>();
      const values = new Map<string, OtelTraceSuggestion>();
      const look = (
        source: 'span_global' | 'span' | 'resource',
        key: string,
        value: string,
      ) => {
        if (hit(key) && !keys.has(`${source}|${key}`))
          keys.set(`${source}|${key}`, { source, key, count: 1 });
        if (value && hit(value)) {
          const id = `${source}|${key}|${value}`;
          const held = values.get(id);
          if (held) held.count = (held.count ?? 0) + 1;
          else values.set(id, { source, key, value, count: 1 });
        }
      };
      for (const s of spans) {
        look('span_global', 'ServiceName', s.service);
        look('span_global', 'SpanName', s.name);
        for (const [k, v] of Object.entries(s.attrs))
          if (!k.startsWith('openreplay.')) look('span', k, v);
        for (const [k, v] of Object.entries(s.resource)) look('resource', k, v);
      }
      const vs = [...values.values()].sort(
        (a, b) => (b.count ?? 0) - (a.count ?? 0),
      );
      return [
        ...views,
        ...[...keys.values()].slice(0, 10),
        ...vs.slice(0, 20 - Math.min(10, keys.size)),
      ];
    }, signal),

  suggestValues: (source, propertyName, q, signal) =>
    later((): OtelTraceValueCount[] => {
      const now = Date.now();
      const spans = tracesBetween(now - 3_600_000, now).flatMap((t) => t.spans);
      const read = (s: Span) =>
        source === 'span_global'
          ? propertyName === 'ServiceName'
            ? s.service
            : propertyName === 'SpanName'
              ? s.name
              : propertyName === 'SpanKind'
                ? KIND_API[s.kind]
                : STATUS_API[s.status]
          : (source === 'span' ? s.attrs : s.resource)[propertyName];
      const ql = lower(q);
      return counted(spans, read)
        .filter((v) => lower(v.value).includes(ql))
        .sort(
          (a, b) =>
            Number(lower(b.value).startsWith(ql)) -
              Number(lower(a.value).startsWith(ql)) || b.count - a.count,
        )
        .slice(0, 20);
    }, signal),

  trace: (id, signal) =>
    later((): OtelTraceDetail => {
      const t = traceById(id);
      if (!t)
        throw Object.assign(new Error('trace not found'), { status: 404 });
      return {
        traceId: t.id,
        spans: [...t.spans]
          .sort((a, b) => a.start - b.start)
          .map((s) => toApi(s, true)),
        spansTruncated: false,
        logs: toLog(t),
        logsTruncated: false,
      };
    }, signal),

  logsNear: (services, from, to, signal) =>
    later((): OtelTraceLog[] => {
      const set = new Set(services);
      const lines: OtelTraceLog[] = [];
      for (const t of tracesBetween(from - 60_000, to))
        for (const l of toLog(t)) {
          const ms = Number(l.timestamp.slice(0, -6));
          if (ms >= from && ms <= to && set.has(l.serviceName)) lines.push(l);
        }
      return lines
        .sort(
          (a, b) =>
            Number(a.timestamp.slice(0, -6)) - Number(b.timestamp.slice(0, -6)),
        )
        .slice(0, 500);
    }, signal),

  operations: (req, signal) =>
    later((): OtelTraceOperationsResponse => {
      const spans = spansOf(req);
      const by = new Map<string, Span[]>();
      for (const s of spans) {
        const k = `${s.service}\u0000${s.name}`;
        const list = by.get(k);
        if (list) list.push(s);
        else by.set(k, [s]);
      }
      const operations = [...by.values()].map((list) => {
        const sorted = list.map((s) => s.duration).sort((a, b) => a - b);
        const errors = list.filter((s) => s.status === 'error').length;
        const values: Record<string, { top: string; others: number }> = {};
        for (const key of req.columns ?? []) {
          const c = counted(list, (s) => spanValue(s, key));
          if (c.length) values[key] = { top: c[0].value, others: c.length - 1 };
        }
        return {
          service: list[0].service,
          spanName: list[0].name,
          count: list.length,
          errorCount: errors,
          p50Ns: Math.round(quantile(sorted, 0.5) * 1e6),
          p95Ns: Math.round(quantile(sorted, 0.95) * 1e6),
          p99Ns: Math.round(quantile(sorted, 0.99) * 1e6),
          totalNs: Math.round(sorted.reduce((a, b) => a + b, 0) * 1e6),
          values,
        };
      });
      operations.sort(
        (a, b) =>
          b.count - a.count || b.errorCount / b.count - a.errorCount / a.count,
      );
      return { operations, spans: spans.length };
    }, signal),

  families: (filter, signal) =>
    later((): OtelTraceFamilyCounts => {
      const out: OtelTraceFamilyCounts = {};
      for (const t of windowOf(filter))
        for (const s of t.spans) {
          const f = spanFamily(s);
          out[f] = (out[f] ?? 0) + 1;
        }
      return out;
    }, signal),

  baselines: (ops, signal) =>
    later(
      (): OtelTraceBaseline[] => {
        const want = new Set(ops.map((o) => `${o.service}\u0000${o.spanName}`));
        const by = new Map<string, number[]>();
        const now = Date.now();
        // the past day stands in for the week; failures teach nothing about usual
        for (
          let m = Math.floor(now / 60_000);
          m > Math.floor(now / 60_000) - 24 * 60;
          m--
        )
          for (const t of tracesOfMinute(m))
            for (const s of t.spans) {
              const k = `${s.service}\u0000${s.name}`;
              if (!want.has(k) || s.status === 'error') continue;
              const list = by.get(k);
              if (list) list.push(s.duration);
              else by.set(k, [s.duration]);
            }
        return [...by.entries()].map(([k, ds]) => {
          const [service, spanName] = k.split('\u0000');
          const sorted = ds.sort((a, b) => a - b);
          return {
            service,
            spanName,
            p50Ns: Math.round(quantile(sorted, 0.5) * 1e6),
            p95Ns: Math.round(quantile(sorted, 0.95) * 1e6),
            count: sorted.length,
          };
        });
      },
      signal,
      60,
    ),

  listViews: () => later(() => readViews(), undefined, 60),
  createView: (body) =>
    later(
      () => {
        const v: OtelTraceViewRecord = {
          searchId: `mock-view-${Date.now().toString(36)}`,
          userId: -1,
          name: body.name,
          isPublic: body.isPublic,
          data: body.data,
          createdAt: new Date().toISOString(),
        };
        writeViews([...readViews(), v]);
        return v;
      },
      undefined,
      60,
    ),
  updateView: (id, body) =>
    later(
      () => {
        writeViews(
          readViews().map((v) =>
            v.searchId === id
              ? {
                  ...v,
                  name: body.name,
                  isPublic: body.isPublic,
                  data: body.data,
                }
              : v,
          ),
        );
      },
      undefined,
      60,
    ),
  deleteView: (id) =>
    later(
      () => writeViews(readViews().filter((v) => v.searchId !== id)),
      undefined,
      60,
    ),
};

/** a trace's status code key, for the Errors key's filter */
export const MOCK_CODE_KEY = CODE_KEY;
