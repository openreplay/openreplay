import type {
  OtelLogsSearchRequest,
  OtelLogsSearchResponse,
} from 'App/services/OtelLogsService';
import type {
  OtelTraceAttributeFilter,
  OtelTraceLog,
  OtelTraceSpan,
  OtelTracesFilter,
  TraceCaps,
  TracesApi,
} from 'App/services/OtelTracesService';

/** the endpoints the traces API has, as OtelTracesService answers them */
export type TracesTransport = Pick<
  TracesApi,
  | 'search'
  | 'histogram'
  | 'facets'
  | 'facetValues'
  | 'facetKeys'
  | 'suggest'
  | 'suggestValues'
  | 'trace'
  | 'listViews'
  | 'createView'
  | 'updateView'
  | 'deleteView'
>;

type LogsSearch = (
  req: OtelLogsSearchRequest,
  signal?: AbortSignal,
) => Promise<OtelLogsSearchResponse>;

/** what the traces API answers today; everything else the page hides */
export const LIVE_CAPS: TraceCaps = {
  traceRows: false,
  sort: false,
  percentiles: false,
  errorsByCode: false,
  operations: false,
  baselines: false,
  excludeOperation: false,
  fields: [],
  hasSession: false,
  logsByTraceId: false,
};

const STATUSES = ['Unset', 'Ok', 'Error'];
const KINDS = [
  'Unspecified',
  'Internal',
  'Server',
  'Client',
  'Producer',
  'Consumer',
];

/** a span type as the attribute its spans carry (Internal: its kind) */
const FAMILY_ATTR: Record<string, string> = {
  http: 'http.request.method',
  db: 'db.system.name',
  messaging: 'messaging.system',
  rpc: 'rpc.system',
  graphql: 'graphql.operation.name',
};
/** the keys that put a span in a type, the older semantic conventions too */
const FAMILY_KEYS: Record<string, readonly string[]> = {
  http: ['http.request.method', 'http.method'],
  db: ['db.system.name', 'db.system'],
  messaging: ['messaging.system'],
  rpc: ['rpc.system'],
  graphql: ['graphql.operation.name', 'graphql.operation.type'],
};

const NOTHING: OtelTraceAttributeFilter = {
  scope: 'span',
  key: 'openreplay.none',
  op: 'exists',
  values: [],
};

const notIn = (all: string[], out: readonly string[]) => {
  const o = new Set(out.map((v) => v.toLowerCase()));
  return all.filter((v) => !o.has(v.toLowerCase()));
};

/** the page's filter as the traces API reads it: exclusions it can't say become the
    rest of a closed list (status, kind) or an attribute (service); keys it
    has no column for are dropped */
function toApiFilter(
  req: OtelTracesFilter,
  familyAttr: Record<string, string> = FAMILY_ATTR,
): OtelTracesFilter {
  const {
    exclude,
    fields: _fields,
    hasSession: _hasSession,
    family,
    rows,
    ...f
  } = req as OtelTracesFilter & { sort?: unknown; columns?: unknown };
  const out: OtelTracesFilter & Record<string, unknown> = { ...f };
  delete out.sort;
  delete out.columns;
  const attributes: OtelTraceAttributeFilter[] = [...(f.attributes ?? [])];
  if (exclude?.statusCodes?.length)
    out.statusCodes = notIn(
      f.statusCodes?.length ? f.statusCodes : STATUSES,
      exclude.statusCodes,
    );
  if (exclude?.spanKinds?.length)
    out.spanKinds = notIn(
      f.spanKinds?.length ? f.spanKinds : KINDS,
      exclude.spanKinds,
    );
  if (exclude?.services?.length)
    attributes.push({
      scope: 'resource',
      key: 'service.name',
      op: 'isNot',
      values: exclude.services,
    });
  if (family && family !== 'all') {
    if (family === 'internal') {
      const kinds = out.spanKinds?.length
        ? out.spanKinds.filter((k) => k === 'Internal')
        : ['Internal'];
      if (kinds.length) out.spanKinds = kinds;
      // the type and a Kind rule exclude each other: a key no span has
      else attributes.push(NOTHING);
    } else if (familyAttr[family])
      attributes.push({
        scope: 'span',
        key: familyAttr[family],
        op: 'exists',
        values: [],
      });
  }
  // a trace row is its root span
  if (rows === 'traces') out.rootOnly = true;
  if (attributes.length) out.attributes = attributes.slice(0, 20);
  return out;
}

const logOf = (l: OtelLogsSearchResponse['logs'][number]): OtelTraceLog => ({
  timestamp: l.timestamp,
  severityText: l.severityText,
  serviceName: l.serviceName,
  body: l.body,
  spanId: l.spanId,
  logAttributes: l.logAttributes,
});

const unsupported = () => Promise.reject(new Error('Not in the traces API'));

/** The Traces page on the traces API: rows are root spans, the charts are
    counts and failures, span types come from attribute-key counts. */
export function liveTracesApi(
  transport: TracesTransport,
  searchLogs: LogsSearch,
): TracesApi {
  // a type filters on the key its ranking found most spans under
  const familyAttr = { ...FAMILY_ATTR };
  const toApi = (req: OtelTracesFilter) => toApiFilter(req, familyAttr);
  return {
    caps: LIVE_CAPS,
    search: (req, signal) =>
      transport.search(
        {
          ...toApi({ ...req, rows: 'spans' }),
          limit: req.limit,
          cursor: req.cursor,
        },
        signal,
      ),
    histogram: (filter, signal) => transport.histogram(toApi(filter), signal),
    // counts are of what a row is: root spans in Traces
    facets: (filter, signal) => transport.facets(toApi(filter), signal),
    facetValues: (filter, scope, key, signal) =>
      scope === 'field'
        ? Promise.resolve({ key, values: [], sampled: false })
        : transport.facetValues(toApi(filter), scope, key, signal),
    facetKeys: () => transport.facetKeys(),
    suggest: (q, signal) => transport.suggest(q, signal),
    suggestValues: (source, key, q, signal) =>
      transport.suggestValues(source, key, q, signal),
    trace: (id, signal) => transport.trace(id, signal),
    listViews: () => transport.listViews(),
    createView: (body) => transport.createView(body),
    updateView: (id, body) => transport.updateView(id, body),
    deleteView: (id) => transport.deleteView(id),

    traces: async (req, signal) => {
      const r = await transport.search(
        {
          ...toApi({ ...req, rows: 'traces' }),
          limit: req.limit,
          cursor: req.cursor,
        },
        signal,
      );
      return {
        traces: r.spans.map((s: OtelTraceSpan) => ({
          traceId: s.traceId,
          root: s,
          service: s.serviceName,
          spanCount: null,
          errorCount: null,
          missingRoot: false,
        })),
        nextCursor: r.nextCursor,
      };
    },
    signals: async (filter, signal) => {
      const r = await transport.histogram(toApi(filter), signal);
      const buckets = r.buckets.map((b) => ({
        time: b.time,
        count: b.total,
        errors: b.byStatus?.Error ?? 0,
        byCode: {},
        p50Ns: null,
        p95Ns: null,
      }));
      return {
        step: r.step * 1000,
        buckets,
        totals: {
          count: buckets.reduce((n, b) => n + b.count, 0),
          errors: buckets.reduce((n, b) => n + b.errors, 0),
          p50Ns: null,
          p95Ns: null,
        },
      };
    },
    operations: unsupported,
    /** spans per type, from the window's attribute-key counts (sampled, and
        the top fifty keys only) */
    families: async (filter, signal) => {
      const r = await transport.facets(
        { startTime: filter.startTime, endTime: filter.endTime },
        signal,
      );
      const keys = new Map(
        (r.attributeKeys?.span ?? []).map((k) => [k.key, k.count]),
      );
      const out: Record<string, number> = {
        all: (r.spanKinds ?? []).reduce((n, k) => n + k.count, 0),
        internal:
          (r.spanKinds ?? []).find((k) => k.value === 'Internal')?.count ?? 0,
      };
      for (const [fam, list] of Object.entries(FAMILY_KEYS)) {
        const top = list.reduce((a, b) =>
          (keys.get(b) ?? 0) > (keys.get(a) ?? 0) ? b : a,
        );
        familyAttr[fam] = top;
        out[fam] = keys.get(top) ?? 0;
      }
      return out;
    },
    baselines: () => Promise.resolve([]),
    logsNear: async (services, from, to, signal) => {
      const r = await searchLogs(
        {
          startTime: Math.floor(from),
          endTime: Math.ceil(to),
          services,
          limit: 500,
        },
        signal,
      );
      return r.logs.map(logOf).reverse();
    },
  };
}
