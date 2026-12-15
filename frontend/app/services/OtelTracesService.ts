import BaseService from './BaseService';

/** Server-side limits from backend/pkg/otel_traces/query.go. */
export const OTEL_TRACES_LIMITS = {
  maxRangeMs: 30 * 24 * 60 * 60 * 1000,
  maxQueryLength: 500,
  maxListValues: 50,
  maxAttributes: 20,
  defaultPageSize: 100,
  maxPageSize: 500,
} as const;

export type OtelTraceAttrScope = 'span' | 'resource';
export type OtelTraceAttrOp = 'exists' | 'is' | 'isNot' | 'contains';

export interface OtelTraceAttributeFilter {
  scope: OtelTraceAttrScope;
  key: string;
  op: OtelTraceAttrOp;
  /** 1..50 for is/isNot/contains (OR-ed); ignored for exists */
  values: string[];
}

/** Keys the page filters by that the API has no column or attribute for:
    proposed. `peer` is what a client span waited on, `message` the status
    message, `exception` the type of an `exception` event, `trace` the id. */
export type OtelTraceFieldKey = 'peer' | 'message' | 'exception' | 'trace';

export interface OtelTracesFilter {
  /** ms, inclusive */
  startTime: number;
  /** ms, exclusive */
  endTime: number;
  /** words that must all be in the span name */
  query?: string;
  services?: string[];
  spanNames?: string[];
  /** Unspecified, Internal, Server, Client, Producer, Consumer */
  spanKinds?: string[];
  /** Unset, Ok, Error */
  statusCodes?: string[];
  minDurationNs?: number;
  maxDurationNs?: number;
  rootOnly?: boolean;
  /** a uint64 as a decimal string */
  sessionId?: string;
  /** AND-ed */
  attributes?: OtelTraceAttributeFilter[];

  /* ── proposed, not in the API yet ─────────────────────────────────── */
  /** the native lists' exclude form: "service is not auth" */
  exclude?: {
    services?: string[];
    spanNames?: string[];
    spanKinds?: string[];
    statusCodes?: string[];
  };
  /** conditions on keys the API has no column for */
  fields?: {
    key: OtelTraceFieldKey;
    op: OtelTraceAttrOp;
    values: string[];
  }[];
  /** spans that carry a session, any session */
  hasSession?: boolean;
  /** only spans of one type: http, db, messaging, rpc, graphql, internal */
  family?: string;
  /** what facets and signals count: traces (a trace carries a value when any
      of its spans does) or spans */
  rows?: 'traces' | 'spans';
}

export interface OtelTraceSort {
  key: 'start' | 'duration' | 'status' | 'service';
  desc: boolean;
}

export interface OtelTracesSearchRequest extends OtelTracesFilter {
  /** default 100, max 500 */
  limit?: number;
  /** opaque; only valid with the exact filter that produced it */
  cursor?: string;
  /** proposed: the API lists newest first only */
  sort?: OtelTraceSort;
}

export interface OtelTraceSpanEvent {
  /** unix ns as a decimal string */
  timestamp: string;
  name: string;
  attributes: Record<string, string>;
}

export interface OtelTraceSpan {
  /** span start, unix ns as a decimal string */
  timestamp: string;
  traceId: string;
  spanId: string;
  /** '' on a root */
  parentSpanId: string;
  traceState?: string;
  spanName: string;
  spanKind: string;
  serviceName: string;
  durationNs: number;
  statusCode: string;
  statusMessage: string;
  spanAttributes: Record<string, string>;
  resourceAttributes: Record<string, string>;
  scopeName: string;
  scopeVersion: string;
  /** only in a trace's detail */
  events?: OtelTraceSpanEvent[];
}

export interface OtelTracesSearchResponse {
  /** newest first */
  spans: OtelTraceSpan[];
  nextCursor: string | null;
}

export interface OtelTracesHistogramResponse {
  /** bucket width, seconds */
  step: number;
  buckets: {
    /** bucket start, ms */
    time: number;
    total: number;
    /** raw StatusCode: { Ok, Error, Unset } */
    byStatus: Record<string, number>;
  }[];
}

export interface OtelTraceValueCount {
  value: string;
  count: number;
}

/** each native facet ignores its own filter */
export interface OtelTracesFacetsResponse {
  services: OtelTraceValueCount[];
  spanNames: OtelTraceValueCount[];
  spanKinds: OtelTraceValueCount[];
  statusCodes: OtelTraceValueCount[];
  attributeKeys: Record<OtelTraceAttrScope, { key: string; count: number }[]>;
  sampled: boolean;
}

export interface OtelTraceFacetValuesResponse {
  key: string;
  values: OtelTraceValueCount[];
  sampled: boolean;
}

export interface OtelTraceFacetKey {
  source: 'span_global' | 'span' | 'resource';
  key: string;
  distinctValues: number;
}

export interface OtelTraceSuggestion {
  source: 'view' | 'span_global' | 'span' | 'resource';
  key: string;
  value?: string;
  count?: number;
}

export interface OtelTraceLog {
  /** unix ns as a decimal string */
  timestamp: string;
  severityText: string;
  serviceName: string;
  body: string;
  spanId: string;
  logAttributes: Record<string, string>;
}

export interface OtelTraceDetail {
  traceId: string;
  /** start time ascending */
  spans: OtelTraceSpan[];
  spansTruncated: boolean;
  /** the lines that carry the trace id, time ascending */
  logs: OtelTraceLog[];
  logsTruncated: boolean;
}

export interface OtelTraceViewRecord {
  searchId: string;
  userId: number;
  userName?: string;
  name?: string;
  isPublic: boolean;
  data: unknown;
  createdAt: string;
}

export interface OtelTraceViewBody {
  name: string;
  /** a missing flag saves the view as private, on PUT too */
  isPublic: boolean;
  data: Record<string, unknown>;
}

/* ── proposed endpoints: what the Traces design reads that the API lacks yet ── */

/** one row per trace: the search's rules match a trace when any of its spans
    does, except duration and status, which are the trace's own */
export interface OtelTraceRow {
  traceId: string;
  /** the root span (or the earliest, when the root never arrived) */
  root: OtelTraceSpan;
  /** the service past the browser and the gateway that answered */
  service: string;
  /** null where the API only has the root span */
  spanCount: number | null;
  errorCount: number | null;
  /** the HTTP code of the trace's first failure */
  errorCode?: string;
  /** the first span names a parent that never arrived */
  missingRoot: boolean;
}

export interface OtelTracesListResponse {
  traces: OtelTraceRow[];
  nextCursor: string | null;
}

/** what the list counts, minute by minute: rows, failures by the HTTP code
    of the first failure, and the duration's p50 and p95 */
export interface OtelTraceSignalsResponse {
  /** ms */
  step: number;
  buckets: {
    time: number;
    count: number;
    errors: number;
    byCode: Record<string, number>;
    /** null where the API has no percentiles */
    p50Ns: number | null;
    p95Ns: number | null;
  }[];
  totals: {
    count: number;
    errors: number;
    p50Ns: number | null;
    p95Ns: number | null;
  };
}

export interface OtelTraceOperation {
  service: string;
  spanName: string;
  count: number;
  errorCount: number;
  p50Ns: number;
  p95Ns: number;
  p99Ns: number;
  totalNs: number;
  /** for keys added as columns: the value most of its spans carry */
  values?: Record<string, { top: string; others: number }>;
}

export interface OtelTraceOperationsRequest extends OtelTracesFilter {
  /** keys whose most common value each row should say */
  columns?: string[];
}

export interface OtelTraceOperationsResponse {
  operations: OtelTraceOperation[];
  /** spans behind the operations */
  spans: number;
}

/** spans per type, over the window and nothing else, so the type pill holds
    still while searching */
export type OtelTraceFamilyCounts = Record<string, number>;

/** an operation's usual duration over the past week */
export interface OtelTraceBaseline {
  service: string;
  spanName: string;
  p50Ns: number;
  p95Ns: number;
  count: number;
}

/** What the traces API answers beyond its base endpoints; the page hides the
    rest. */
export interface TraceCaps {
  /** trace rows that count their spans and errors, matched on any span */
  traceRows: boolean;
  /** sort by something other than the newest first */
  sort: boolean;
  /** duration p50 and p95, per bucket and overall */
  percentiles: boolean;
  /** failures split by the HTTP code of the first failure */
  errorsByCode: boolean;
  /** a span type's operations with their figures */
  operations: boolean;
  /** an operation's usual duration */
  baselines: boolean;
  /** span names can be left out (the other native lists can) */
  excludeOperation: boolean;
  /** keys with no API column: dependency, status message, error type, trace id */
  fields: readonly OtelTraceFieldKey[];
  /** spans that carry any session */
  hasSession: boolean;
  /** the Logs page can show one trace's lines */
  logsByTraceId: boolean;
}

/** Everything the Traces page asks. The traces API answers part of it; `caps`
    says which of the rest it can, and the page hides what it can't. */
export interface TracesApi {
  caps: TraceCaps;
  search: (
    req: OtelTracesSearchRequest,
    signal?: AbortSignal,
  ) => Promise<OtelTracesSearchResponse>;
  histogram: (
    filter: OtelTracesFilter,
    signal?: AbortSignal,
  ) => Promise<OtelTracesHistogramResponse>;
  facets: (
    filter: OtelTracesFilter,
    signal?: AbortSignal,
  ) => Promise<OtelTracesFacetsResponse>;
  facetValues: (
    filter: OtelTracesFilter,
    scope: OtelTraceAttrScope | 'field',
    key: string,
    signal?: AbortSignal,
  ) => Promise<OtelTraceFacetValuesResponse>;
  facetKeys: () => Promise<OtelTraceFacetKey[]>;
  suggest: (q: string, signal?: AbortSignal) => Promise<OtelTraceSuggestion[]>;
  suggestValues: (
    source: 'span_global' | 'span' | 'resource',
    propertyName: string,
    q: string,
    signal?: AbortSignal,
  ) => Promise<OtelTraceValueCount[]>;
  trace: (id: string, signal?: AbortSignal) => Promise<OtelTraceDetail>;
  listViews: () => Promise<OtelTraceViewRecord[]>;
  createView: (body: OtelTraceViewBody) => Promise<OtelTraceViewRecord>;
  updateView: (id: string, body: OtelTraceViewBody) => Promise<void>;
  deleteView: (id: string) => Promise<void>;

  /* proposed */
  traces: (
    req: OtelTracesSearchRequest,
    signal?: AbortSignal,
  ) => Promise<OtelTracesListResponse>;
  signals: (
    filter: OtelTracesFilter,
    signal?: AbortSignal,
  ) => Promise<OtelTraceSignalsResponse>;
  operations: (
    req: OtelTraceOperationsRequest,
    signal?: AbortSignal,
  ) => Promise<OtelTraceOperationsResponse>;
  families: (
    filter: Pick<OtelTracesFilter, 'startTime' | 'endTime'>,
    signal?: AbortSignal,
  ) => Promise<OtelTraceFamilyCounts>;
  baselines: (
    ops: { service: string; spanName: string }[],
    signal?: AbortSignal,
  ) => Promise<OtelTraceBaseline[]>;
  /** what the trace's services wrote while it ran, five seconds either side */
  logsNear: (
    services: string[],
    from: number,
    to: number,
    signal?: AbortSignal,
  ) => Promise<OtelTraceLog[]>;
}

/** the API's largest page of views */
const VIEWS_PAGE = 200;

export default class OtelTracesService extends BaseService {
  search = async (
    req: OtelTracesSearchRequest,
    signal?: AbortSignal,
  ): Promise<OtelTracesSearchResponse> => {
    const r = await this.client.post(
      '/PROJECT_ID/traces/search',
      req,
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return { spans: data?.spans ?? [], nextCursor: data?.nextCursor ?? null };
  };

  histogram = async (
    filter: OtelTracesFilter,
    signal?: AbortSignal,
  ): Promise<OtelTracesHistogramResponse> => {
    const r = await this.client.post(
      '/PROJECT_ID/traces/histogram',
      { ...filter, tzOffset: -new Date().getTimezoneOffset() },
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return data;
  };

  facets = async (
    filter: OtelTracesFilter,
    signal?: AbortSignal,
  ): Promise<OtelTracesFacetsResponse> => {
    const r = await this.client.post(
      '/PROJECT_ID/traces/facets',
      filter,
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return data;
  };

  facetValues = async (
    filter: OtelTracesFilter,
    scope: OtelTraceAttrScope | 'field',
    key: string,
    signal?: AbortSignal,
  ): Promise<OtelTraceFacetValuesResponse> => {
    const r = await this.client.post(
      '/PROJECT_ID/traces/facets',
      { ...filter, scope, key },
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return data;
  };

  facetKeys = async (): Promise<OtelTraceFacetKey[]> => {
    const r = await this.client.get('/PROJECT_ID/traces/facets');
    const { data } = await r.json();
    return Array.isArray(data) ? data : [];
  };

  suggest = async (
    q: string,
    signal?: AbortSignal,
  ): Promise<OtelTraceSuggestion[]> => {
    const r = await this.client.get(
      '/PROJECT_ID/traces/autocomplete',
      { q },
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return Array.isArray(data) ? data : [];
  };

  suggestValues = async (
    source: 'span_global' | 'span' | 'resource',
    propertyName: string,
    q: string,
    signal?: AbortSignal,
  ): Promise<OtelTraceValueCount[]> => {
    const r = await this.client.get(
      '/PROJECT_ID/traces/autocomplete',
      { q, source, propertyName },
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return Array.isArray(data) ? data : [];
  };

  trace = async (
    id: string,
    signal?: AbortSignal,
  ): Promise<OtelTraceDetail> => {
    const r = await this.client.get(
      `/PROJECT_ID/traces/${encodeURIComponent(id)}`,
      undefined,
      undefined,
      undefined,
      signal,
    );
    const { data } = await r.json();
    return data;
  };

  /** Every view of the project the caller can see, oldest first. */
  listViews = async (): Promise<OtelTraceViewRecord[]> => {
    const views: OtelTraceViewRecord[] = [];
    for (;;) {
      const r = await this.client.get('/PROJECT_ID/traces/views', {
        limit: VIEWS_PAGE,
        offset: views.length,
        sort: 'createdAt',
        order: 'asc',
      });
      const { data, total } = await r.json();
      views.push(...(data ?? []));
      if (!data?.length || views.length >= total) return views;
    }
  };

  createView = async (
    body: OtelTraceViewBody,
  ): Promise<OtelTraceViewRecord> => {
    const r = await this.client.post('/PROJECT_ID/traces/views', body);
    const { data } = await r.json();
    return data;
  };

  updateView = async (id: string, body: OtelTraceViewBody): Promise<void> => {
    await this.client.put(`/PROJECT_ID/traces/views/${id}`, body);
  };

  deleteView = async (id: string): Promise<void> => {
    await this.client.delete(`/PROJECT_ID/traces/views/${id}`);
  };
}
