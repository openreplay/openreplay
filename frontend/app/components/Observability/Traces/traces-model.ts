import type { OtelTraceSpan } from 'App/services/OtelTracesService';

/* ── The spans as the page reads them ─────────────────────────────────── */

export type SpanKind =
  'server' | 'client' | 'internal' | 'producer' | 'consumer' | 'unspecified';
/** OpenTelemetry's three: `unset` is what most spans that worked carry */
export type SpanStatus = 'ok' | 'unset' | 'error';

export const KIND_LABEL: Record<SpanKind, string> = {
  server: 'Server',
  client: 'Client',
  internal: 'Internal',
  producer: 'Producer',
  consumer: 'Consumer',
  unspecified: 'Unspecified',
};
export const STATUS_LABEL: Record<SpanStatus, string> = {
  ok: 'OK',
  unset: 'Unset',
  error: 'Error',
};

export interface SpanEvent {
  /** epoch ms */
  ts: number;
  name: string;
  attrs: Record<string, string>;
}

export interface Span {
  traceId: string;
  spanId: string;
  /** null on a root; an id with no span behind it is a parent that never arrived */
  parentId: string | null;
  service: string;
  /** SpanName: the operation, `POST /api/checkout`, `SELECT shop.orders` */
  name: string;
  kind: SpanKind;
  /** epoch ms, with a fraction */
  start: number;
  /** ms, with a fraction */
  duration: number;
  status: SpanStatus;
  statusMessage?: string;
  attrs: Record<string, string>;
  resource: Record<string, string>;
  scope: { name: string; version: string };
  events: SpanEvent[];
  /** what a client or producer span waited on: postgres, stripe, kafka */
  peer?: string;
  env?: string;
  pod?: string;
}

/** A trace's row in the list: its root and what is known about the rest */
export interface TraceSummary {
  id: string;
  root: Span;
  start: number;
  duration: number;
  /** the service past the browser and the gateway that answered */
  service: string;
  /** null where the API does not count them */
  spanCount: number | null;
  /** failed spans; null where only the root's status is known */
  errors: number | null;
  /** the first span names a parent that never arrived */
  missingRoot: boolean;
  /** what the first failure carried: its HTTP code, or NO_CODE */
  errorCode?: string;
}

/** a row failed: any span when the API counts them, else its root */
export const rowFailed = (t: TraceSummary) =>
  t.errors != null ? t.errors > 0 : t.root.status === 'error';

export interface Trace {
  id: string;
  /** parents before children, siblings by start */
  spans: Span[];
  root: Span;
  start: number;
  duration: number;
  services: string[];
  /** spans that ended in error */
  errors: number;
  sessionId?: string;
  /** seconds into that recording */
  sessionAt?: number;
  /** spans whose parent never arrived */
  missing: number;
  /** the API capped the spans it returned */
  truncated?: boolean;
}

export interface TraceLogLine {
  id: string;
  /** epoch ms */
  ts: number;
  level: 'error' | 'warn' | 'info' | 'debug';
  service: string;
  message: string;
  spanId: string;
}

/* ── From the API ─────────────────────────────────────────────────────── */

const nsToMs = (ns: string | number) => {
  const s = String(ns);
  // past Number precision: whole ms from the digits, the rest as a fraction
  if (s.length > 6) return Number(s.slice(0, -6)) + Number(s.slice(-6)) / 1e6;
  return Number(s) / 1e6;
};

const KINDS: Record<string, SpanKind> = {
  server: 'server',
  client: 'client',
  internal: 'internal',
  producer: 'producer',
  consumer: 'consumer',
};
/** "SPAN_KIND_SERVER", "Server" or "server" */
export const kindOf = (raw: string | undefined): SpanKind =>
  KINDS[(raw ?? '').replace(/^SPAN_KIND_/i, '').toLowerCase()] ?? 'unspecified';

/** "STATUS_CODE_ERROR", "Error" or "error" */
export function statusOf(raw: string | undefined): SpanStatus {
  const s = (raw ?? '').replace(/^STATUS_CODE_/i, '').toLowerCase();
  return s === 'error' ? 'error' : s === 'ok' ? 'ok' : 'unset';
}

/** The API's word for a status, for its filters */
export const STATUS_API: Record<SpanStatus, string> = {
  ok: 'Ok',
  unset: 'Unset',
  error: 'Error',
};
export const KIND_API: Record<SpanKind, string> = {
  server: 'Server',
  client: 'Client',
  internal: 'Internal',
  producer: 'Producer',
  consumer: 'Consumer',
  unspecified: 'Unspecified',
};

/** What a call waited on, named the way people say it */
export function peerOf(attrs: Record<string, string>): string | undefined {
  const db = attrs['db.system.name'] ?? attrs['db.system'];
  if (db) return db === 'postgresql' ? 'postgres' : db;
  if (attrs['messaging.system']) return attrs['messaging.system'];
  if (attrs['peer.service']) return attrs['peer.service'];
  const host = attrs['server.address'] ?? attrs['net.peer.name'];
  if (!host) return undefined;
  // api.stripe.com -> stripe; postgres.infra.svc -> postgres
  const parts = host
    .split('.')
    .filter((p) => p && !/^(api|www|internal)$/.test(p));
  return parts[0] ?? host;
}

export function spanOfApi(s: OtelTraceSpan): Span {
  const attrs = s.spanAttributes ?? {};
  const resource = s.resourceAttributes ?? {};
  const kind = kindOf(s.spanKind);
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentId: s.parentSpanId || null,
    service: s.serviceName || resource['service.name'] || '',
    name: s.spanName,
    kind,
    start: nsToMs(s.timestamp),
    duration: Number(s.durationNs) / 1e6,
    status: statusOf(s.statusCode),
    statusMessage: s.statusMessage || undefined,
    attrs,
    resource,
    scope: { name: s.scopeName ?? '', version: s.scopeVersion ?? '' },
    events: (s.events ?? []).map((e) => ({
      ts: nsToMs(e.timestamp),
      name: e.name,
      attrs: e.attributes ?? {},
    })),
    // a browser's call is the page waiting, said as "browser" (ownerOf)
    peer:
      (kind === 'client' || kind === 'producer') &&
      resource['telemetry.sdk.language'] !== 'webjs'
        ? peerOf(attrs)
        : undefined,
    env:
      resource['deployment.environment.name'] ??
      resource['deployment.environment'],
    pod: resource['k8s.pod.name'],
  };
}

/** Parents before children, siblings by start; the trace's own facts. */
export function assembleTrace(
  id: string,
  spans: readonly Span[],
  extra: { truncated?: boolean } = {},
): Trace | null {
  if (!spans.length) return null;
  const byId = new Set(spans.map((s) => s.spanId));
  const roots = spans.filter((s) => !s.parentId || !byId.has(s.parentId));
  const kids = new Map<string, Span[]>();
  for (const s of spans)
    if (s.parentId && byId.has(s.parentId)) {
      const list = kids.get(s.parentId);
      if (list) list.push(s);
      else kids.set(s.parentId, [s]);
    }
  const ordered: Span[] = [];
  const seen = new Set<string>();
  const walk = (s: Span) => {
    if (seen.has(s.spanId)) return;
    seen.add(s.spanId);
    ordered.push(s);
    for (const k of (kids.get(s.spanId) ?? []).sort(
      (a, b) => a.start - b.start,
    ))
      walk(k);
  };
  for (const r of [...roots].sort(
    (a, b) => (a.parentId ? 1 : 0) - (b.parentId ? 1 : 0) || a.start - b.start,
  ))
    walk(r);
  const root = ordered[0];
  const start = Math.min(...ordered.map((s) => s.start));
  const session = ordered
    .map((s) => s.attrs['openreplay.session.id'])
    .find(Boolean);
  return {
    id,
    spans: ordered,
    root,
    start,
    duration: root.duration,
    services: [...new Set(ordered.map((s) => s.service))],
    errors: ordered.filter((s) => s.status === 'error').length,
    sessionId: session || undefined,
    missing: ordered.filter((s) => s.parentId && !byId.has(s.parentId)).length,
    truncated: extra.truncated,
  };
}

/* ── Durations ─────────────────────────────────────────────────────────── */

/** `840 ns`, `84 µs`, `84 ms`, `1.24 s`, `2 min 4 s`: three figures at most */
export function fmtDuration(ms: number): string {
  if (!(ms > 0)) return '0';
  if (ms < 0.001) return `${Math.max(1, Math.round(ms * 1_000_000))} ns`;
  if (ms < 1) return `${Math.round(ms * 1000)} µs`;
  if (ms < 10) return `${ms.toFixed(1).replace(/\.0$/, '')} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 10_000)
    return `${(ms / 1000).toFixed(2).replace(/0$/, '').replace(/\.0$/, '')} s`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** 1,169 whatever the browser's language */
export const fmtCount = (n: number) => n.toLocaleString('en-US');
