import { getRowsPerPage } from '@/ui/layout/rows-per-page';
import {
  makeAutoObservable,
  observable,
  observableRef,
  runInAction,
} from 'mobx';

import { liveTracesApi } from 'App/components/Observability/Traces/live-api';
import {
  type Baselines,
  CODE_KEY,
  DEFAULT_OPERATION_COLUMNS,
  type FamilyCounts,
  NO_CODE,
  type Operation,
  RES_FIELD,
  type SignalBucket,
  type SignalTotals,
  type SpanFamily,
  type TraceMode,
  type TraceRule,
  type TracesLink,
  emptyFamilyCounts,
  facetNamed,
  facetOn,
  facetToggleValues,
  opKey,
  termRules,
  termState,
  traceFilter,
} from 'App/components/Observability/Traces/traces-logic';
import {
  KIND_API,
  KIND_LABEL,
  STATUS_API,
  STATUS_LABEL,
  type Span,
  type Trace,
  type TraceLogLine,
  type TraceSummary,
  assembleTrace,
  spanOfApi,
} from 'App/components/Observability/Traces/traces-model';
import { replaceFacet } from 'App/components/Observability/facet-rules';
import {
  type LogWindow,
  windowBounds,
} from 'App/components/Observability/logs-logic';
import type { Filter } from 'App/mstore/types/filterConstants';
import { otelLogsService, otelTracesService } from 'App/services';
import {
  OTEL_TRACES_LIMITS,
  type OtelTraceAttributeFilter,
  type OtelTraceFacetKey,
  type OtelTraceLog,
  type OtelTraceValueCount,
  type OtelTraceViewRecord,
  type OtelTracesFacetsResponse,
  type OtelTracesFilter,
  type TraceCaps,
  type TracesApi,
} from 'App/services/OtelTracesService';

const api: TracesApi = liveTracesApi(otelTracesService, otelLogsService.search);

export const DEFAULT_TRACE_PRESET = 'LOGS_1H';
export const DEFAULT_TRACE_FACETS = [
  'status',
  'kind',
  'service',
  'operation',
  'peer',
  'env',
];
export const DEFAULT_TRACE_COLUMNS = ['service', 'status'];
export const BUILT_IN_COLUMNS = ['service', 'spans', 'status', 'kind', 'trace'];

export type TracesDisplay = 'data' | 'drill';
export interface TraceSort {
  key: 'start' | 'duration' | 'status' | 'service';
  desc: boolean;
}

export interface TraceView {
  id: string;
  name: string;
  rules: TraceRule[];
  userId: string;
  userName: string;
  isPublic: boolean;
}
export interface TraceViewsViewer {
  id: string;
  name: string;
  admin: boolean;
}

const isAbort = (e: any) => e?.name === 'AbortError';
const ruleOf = (f: Filter): TraceRule => ({
  name: f.name,
  operator: f.operator ?? 'is',
  value: (f.value ?? []).map(String),
});
const CHART_KEY = '__or_traces_chart';
const storedChartOpen = () => {
  try {
    return localStorage.getItem(CHART_KEY) !== '0';
  } catch {
    return true;
  }
};

function viewRules(data: unknown): TraceRule[] {
  const rules = (data as { rules?: unknown } | null)?.rules;
  if (!Array.isArray(rules)) return [];
  return rules.filter(
    (r) =>
      r &&
      typeof r.name === 'string' &&
      typeof r.operator === 'string' &&
      Array.isArray(r.value),
  );
}
const viewOf = (r: OtelTraceViewRecord): TraceView => ({
  id: r.searchId,
  name: r.name ?? '',
  rules: viewRules(r.data),
  userId: String(r.userId),
  userName: r.userName ?? '',
  isPublic: r.isPublic,
});
const sig = (r: TraceRule) =>
  `${r.name}|${r.operator}|${r.value
    .map((v) => v.toLowerCase())
    .sort()
    .join(',')}`;
export const sameTraceRules = (
  a: readonly TraceRule[],
  b: readonly TraceRule[],
) => {
  const sa = a.map(sig).sort();
  const sb = b.map(sig).sort();
  return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
};

const LABEL_STATUS = Object.fromEntries(
  Object.entries(STATUS_LABEL).map(([k, v]) => [
    v.toLowerCase(),
    STATUS_API[k as keyof typeof STATUS_API],
  ]),
);
const LABEL_KIND = Object.fromEntries(
  Object.entries(KIND_LABEL).map(([k, v]) => [
    v.toLowerCase(),
    KIND_API[k as keyof typeof KIND_API],
  ]),
);
const FIELD_ATTR: Record<string, [OtelTraceAttributeFilter['scope'], string]> =
  {
    env: ['resource', 'deployment.environment.name'],
    pod: ['resource', 'k8s.pod.name'],
  };
export const ENV_KEY = 'deployment.environment.name';
/** older SDKs send `deployment.environment` */
const OLD_ENV_KEY = 'deployment.environment';
const fieldAttr = (
  key: string,
  envKey: string,
): [OtelTraceAttributeFilter['scope'], string] | undefined =>
  key === 'env' ? ['resource', envKey] : FIELD_ATTR[key];
const OPS: Record<string, OtelTraceAttributeFilter['op']> = {
  is: 'is',
  isNot: 'isNot',
  contains: 'contains',
  isAny: 'exists',
};

/** The rules as the API's filter: native lists where it has them, attributes
    for the rest, proposed fields for keys it has no column for. */
export function rulesToTraceFilter(
  rules: readonly TraceRule[],
  envKey = ENV_KEY,
): Omit<OtelTracesFilter, 'startTime' | 'endTime'> {
  const f: Omit<OtelTracesFilter, 'startTime' | 'endTime'> = {};
  const push = <
    K extends 'services' | 'spanNames' | 'spanKinds' | 'statusCodes',
  >(
    key: K,
    values: string[],
    out: boolean,
  ) => {
    if (out) {
      f.exclude ??= {};
      f.exclude[key] = [...(f.exclude[key] ?? []), ...values];
    } else f[key] = [...(f[key] ?? []), ...values];
    const cap = OTEL_TRACES_LIMITS.maxListValues;
    if (out) f.exclude![key] = f.exclude![key]!.slice(0, cap);
    else f[key] = f[key]!.slice(0, cap);
  };
  const words: string[] = [];
  for (const r of rules) {
    const values = r.value.map((v) => v.trim()).filter(Boolean);
    const nullary = r.operator === 'isAny';
    if (!nullary && values.length === 0) continue;
    const out = r.operator === 'isNot';
    const listOp = r.operator === 'is' || out;
    switch (r.name) {
      case 'service':
        if (listOp) push('services', values, out);
        else if (OPS[r.operator])
          (f.attributes ??= []).push({
            scope: 'resource',
            key: 'service.name',
            op: OPS[r.operator],
            values,
          });
        continue;
      case 'operation':
        if (listOp) push('spanNames', values, out);
        else if (r.operator === 'contains') words.push(...values);
        continue;
      case 'status':
        if (listOp)
          push(
            'statusCodes',
            values.map((v) => LABEL_STATUS[v.toLowerCase()] ?? v),
            out,
          );
        continue;
      case 'kind':
        if (listOp)
          push(
            'spanKinds',
            values.map((v) => LABEL_KIND[v.toLowerCase()] ?? v),
            out,
          );
        continue;
      case 'duration': {
        const ns = Math.round(Number(values[0]) * 1e6);
        if (!Number.isFinite(ns)) continue;
        if (r.operator === '>=') f.minDurationNs = ns;
        else if (r.operator === '<=') f.maxDurationNs = ns;
        continue;
      }
      case 'session':
        if (nullary) f.hasSession = true;
        else if (r.operator === 'is') f.sessionId = values[0];
        continue;
      case 'trace':
      case 'peer':
      case 'message':
      case 'exception':
        if (OPS[r.operator])
          (f.fields ??= []).push({
            key: r.name,
            op: OPS[r.operator],
            values: nullary ? [] : values,
          });
        continue;
      default: {
        const at = fieldAttr(r.name, envKey);
        const scope = at
          ? at[0]
          : r.name.startsWith('attr.')
            ? 'span'
            : r.name.startsWith('res.')
              ? 'resource'
              : null;
        const key = at ? at[1] : r.name.replace(/^(attr|res)\./, '');
        if (!scope || !OPS[r.operator] || key.startsWith('openreplay.'))
          continue;
        (f.attributes ??= []).push({
          scope,
          key,
          op: OPS[r.operator],
          values: nullary
            ? []
            : values.slice(0, OTEL_TRACES_LIMITS.maxListValues),
        });
      }
    }
  }
  if (words.length) f.query = words.join(' ');
  return f;
}

/** where a rail key's values come from */
function facetSource(
  key: string,
  envKey: string,
): { scope: 'span' | 'resource' | 'field'; name: string } | null {
  const at = fieldAttr(key, envKey);
  if (at) return { scope: at[0], name: at[1] };
  if (key === 'peer' || key === 'exception' || key === 'message')
    return { scope: 'field', name: key };
  if (key.startsWith('attr.')) return { scope: 'span', name: key.slice(5) };
  if (key.startsWith('res.')) return { scope: 'resource', name: key.slice(4) };
  return null;
}

function summaryOf(r: {
  traceId: string;
  root: any;
  service: string;
  spanCount: number;
  errorCount: number;
  errorCode?: string;
  missingRoot: boolean;
}): TraceSummary {
  const root = spanOfApi(r.root);
  return {
    id: r.traceId,
    root,
    start: root.start,
    duration: root.duration,
    service: r.service,
    spanCount: r.spanCount,
    errors: r.errorCount,
    errorCode: r.errorCode,
    missingRoot: r.missingRoot,
  };
}

const logLineOf = (l: OtelTraceLog, i: number): TraceLogLine => {
  const sev = l.severityText.toLowerCase();
  return {
    id: `${l.timestamp}:${l.spanId}:${i}`,
    ts: Number(l.timestamp.slice(0, -6)) + Number(l.timestamp.slice(-6)) / 1e6,
    level:
      sev.startsWith('err') || sev.startsWith('fatal')
        ? 'error'
        : sev.startsWith('warn')
          ? 'warn'
          : sev.startsWith('debug') || sev.startsWith('trace')
            ? 'debug'
            : 'info',
    service: l.serviceName,
    message: l.body,
    spanId: l.spanId,
  };
};

export default class OtelTracesStore {
  /* ── the question ──────────────────────────────────────────────────── */
  rules: Filter[] = [];
  window: LogWindow = { preset: DEFAULT_TRACE_PRESET };
  zoomStack: LogWindow[] = [];
  mode: TraceMode = 'traces';
  family: SpanFamily = 'all';
  sort: TraceSort | null = null;
  /** the last rules came from outside the bar (rail, legend, drawer) */
  restCollapsed = false;

  /* ── how it is read ────────────────────────────────────────────────── */
  display: TracesDisplay = 'data';
  drillKey: string | null = null;
  columns: string[] = [...DEFAULT_TRACE_COLUMNS];
  addedColumns: string[] = [];
  familyOff: string[] = [];
  operationColumns: string[] = [...DEFAULT_OPERATION_COLUMNS];
  facetKeys: string[] = [...DEFAULT_TRACE_FACETS];
  railOpen = true;
  railWidth = 232;
  chartOpen = storedChartOpen();
  refreshEvery: number | null = null;
  paused = false;
  page = 1;
  pageSize: number = OTEL_TRACES_LIMITS.defaultPageSize;

  /* ── the answer ────────────────────────────────────────────────────── */
  appliedFilter: OtelTracesFilter | null = null;
  traceRows: TraceSummary[] = [];
  spanRows: Span[] = [];
  operations: Operation[] | null = null;
  operationSpans = 0;
  nextCursor: string | null = null;
  loading = false;
  refreshing = false;
  loadingMore = false;
  listError: string | null = null;
  pageError: string | null = null;
  buckets: SignalBucket[] = [];
  step = 60_000;
  totals: SignalTotals | null = null;
  signalsFailed = false;
  facets: OtelTracesFacetsResponse | null = null;
  facetsFailed = false;
  familyRank: FamilyCounts = emptyFamilyCounts();
  baselines: Baselines = new Map();
  facetValueCache = observable.map<
    string,
    {
      values: OtelTraceValueCount[];
      loading: boolean;
      failed?: boolean;
      generation: number;
    }
  >();
  facetKeyList: OtelTraceFacetKey[] | null = null;
  fetchSeq = 0;

  /* ── views ─────────────────────────────────────────────────────────── */
  views: TraceView[] = [];
  viewId: string | null = null;
  viewSaving = false;

  /* ── the open trace ────────────────────────────────────────────────── */
  openId: string | null = null;
  spanId: string | null = null;
  openTrace: Trace | null = null;
  traceLoading = false;
  traceMissing = false;
  /** the trace didn't load for another reason than not being there */
  traceFailed = false;
  traceLogs: TraceLogLine[] = [];
  logsTruncated = false;

  /** builds a rule's chip label; the page sets it with its translations */
  labelOf: (key: string) => string = (key) => key;
  /** what the API answers beyond its base endpoints; the page hides the rest */
  caps: TraceCaps = api.caps;

  private controller: AbortController | null = null;
  private landed = true;
  private generation = 0;
  private traceController: AbortController | null = null;
  private familiesFor = '';
  private viewer: TraceViewsViewer | null = null;
  private viewsSite: string | null = null;
  private viewsSeq = 0;

  constructor() {
    makeAutoObservable<
      OtelTracesStore,
      | 'controller'
      | 'landed'
      | 'generation'
      | 'traceController'
      | 'familiesFor'
      | 'viewer'
      | 'viewsSite'
      | 'viewsSeq'
      | 'keysAsked'
      | 'viewsListing'
    >(this, {
      controller: false,
      landed: false,
      generation: false,
      traceController: false,
      familiesFor: false,
      viewer: false,
      viewsSite: false,
      viewsSeq: false,
      keysAsked: false,
      viewsListing: false,
      rules: observableRef,
      window: observableRef,
      baselines: observableRef,
      openTrace: observableRef,
      labelOf: false,
    });
  }

  /* ── the rules ─────────────────────────────────────────────────────── */

  get ruleList(): TraceRule[] {
    return this.rules.map(ruleOf);
  }

  /** what a fetch depends on; the page refetches when it changes */
  get signature(): string {
    return JSON.stringify([
      this.window,
      this.ruleList,
      this.mode,
      this.family,
      this.sort,
      this.grouped,
      this.rules.some((r) => r.name === 'env') ? this.envKey : '',
    ]);
  }

  /** what a row is; until a run asks for it, the rows on hand are another
      table's */
  get shape(): string {
    return `${this.mode}|${this.family}|${this.grouped}`;
  }

  private ranShape: string | null = null;

  get settling(): boolean {
    return this.ranShape !== this.shape;
  }

  private make = (key: string, operator: string, value: string[]): Filter => ({
    ...traceFilter(key, this.labelOf(key)),
    operator,
    value,
  });

  setLabelOf = (fn: (key: string) => string) => {
    this.labelOf = fn;
  };

  setRules = (rules: Filter[], outside = false) => {
    this.rules = rules;
    this.restCollapsed = outside;
    // a view with every filter removed is no longer the one applied
    if (!rules.length) this.viewId = null;
  };

  clearRules = () => {
    this.setRules([]);
    this.viewId = null;
  };

  /** Filter by / Exclude: `is` and `isNot` of one value exclude each other */
  setTerm = (
    key: string,
    value: string,
    operator: 'is' | 'isNot',
    on: boolean,
  ) => {
    const rules = termRules(
      this.rules.map(
        (f) =>
          Object.assign(f, { value: (f.value ?? []).map(String) }) as Filter &
            TraceRule,
      ),
      key,
      value,
      operator,
      on,
      (k, o, v) => this.make(k, o, v) as Filter & TraceRule,
    );
    this.setRules(rules, true);
  };

  termState = (key: string, value: string) =>
    termState(this.ruleList, key, value);

  private replaceFacet = (key: string, next: Filter | null) => {
    this.setRules(replaceFacet(this.rules, key, next), true);
  };

  /** a box: untick to leave it out, all ticked again is no filter. Where the
      API can't leave a span name out, unticking keeps the other listed ones,
      which is only right when the list holds them all: returns false then */
  toggleFacet = (
    key: string,
    value: string,
    listed: readonly string[],
  ): boolean => {
    const includeOnly = key === 'operation' && !this.caps.excludeOperation;
    const next = facetToggleValues(this.ruleList, key, value, listed, {
      includeOnly,
    });
    const untouched = !this.rules.some(
      (r) => r.name === key && (r.operator === 'is' || r.operator === 'isNot'),
    );
    if (
      includeOnly &&
      untouched &&
      listed.length >= OTEL_TRACES_LIMITS.maxListValues
    )
      return false;
    this.replaceFacet(
      key,
      next ? this.make(key, next.operator, next.values) : null,
    );
    return true;
  };

  onlyFacet = (key: string, value: string) =>
    this.replaceFacet(key, this.make(key, 'is', [value]));

  allFacet = (key: string) => this.replaceFacet(key, null);

  facetOn = (key: string, value: string) => facetOn(this.ruleList, key, value);

  facetNamed = (key: string) => facetNamed(this.ruleList, key);

  /** keep only what ran this long or longer */
  slowerThan = (ms: number) => {
    this.setRules(
      [
        ...this.rules.filter(
          (r) => !(r.name === 'duration' && r.operator === '>='),
        ),
        // to the microsecond below, so the span it came from stays in
        this.make('duration', '>=', [String(Math.floor(ms * 1000) / 1000)]),
      ],
      true,
    );
  };

  get slowActive(): boolean {
    return this.rules.some((r) => r.name === 'duration' && r.operator === '>=');
  }

  clearSlower = () => {
    this.setRules(
      this.rules.filter((r) => !(r.name === 'duration' && r.operator === '>=')),
      true,
    );
  };

  /** the Errors key's code: the only one in the search */
  codeActive = (code: string) =>
    this.rules.some(
      (r) =>
        r.name === CODE_KEY &&
        r.operator === 'is' &&
        r.value?.length === 1 &&
        String(r.value[0]) === code,
    );

  toggleCode = (code: string) => {
    if (code === NO_CODE) return;
    if (this.codeActive(code)) this.allFacet(CODE_KEY);
    else this.onlyFacet(CODE_KEY, code);
  };

  /* ── the window ────────────────────────────────────────────────────── */

  setWindow = (w: LogWindow) => {
    this.zoomStack = [];
    this.window = w;
    this.familiesFor = '';
  };

  narrowWindow = (w: LogWindow) => {
    this.zoomStack = [...this.zoomStack, this.window];
    this.window = w;
  };

  zoomOut = () => {
    const prev = this.zoomStack[this.zoomStack.length - 1];
    if (!prev) return;
    this.zoomStack = this.zoomStack.slice(0, -1);
    this.window = prev;
  };

  get zoomBack(): LogWindow | null {
    return this.zoomStack[this.zoomStack.length - 1] ?? null;
  }

  /* ── what a row is ─────────────────────────────────────────────────── */

  setMode = (mode: TraceMode) => {
    if (mode === this.mode) return;
    this.mode = mode;
    this.sort = null;
    if (mode === 'traces') this.family = 'all';
  };

  /** a type reads the list as spans; another type from inside an operation
      leaves the operation */
  pickFamily = (f: SpanFamily) => {
    this.sort = null;
    if (f !== 'all') this.mode = 'spans';
    this.family = f;
    if (this.inOperation)
      this.setRules(
        this.rules.filter(
          (r) =>
            !(
              r.operator === 'is' &&
              (r.name === 'operation' || r.name === 'service')
            ),
        ),
        true,
      );
  };

  get inOperation(): boolean {
    return this.rules.some(
      (r) =>
        r.name === 'operation' && r.operator === 'is' && r.value?.length === 1,
    );
  }

  /** in a type the list is its operations, until one is opened */
  get grouped(): boolean {
    return (
      this.caps.operations &&
      this.mode === 'spans' &&
      this.family !== 'all' &&
      !this.inOperation
    );
  }

  openOperation = (service: string, name: string) => {
    const make = this.make;
    let rules = this.rules as (Filter & TraceRule)[];
    rules = termRules(rules, 'service', service, 'is', true, make as any);
    rules = termRules(rules, 'operation', name, 'is', true, make as any);
    this.setRules(rules, true);
  };

  setSort = (sort: TraceSort | null) => {
    this.sort = this.caps.sort || !sort || sort.key === 'start' ? sort : null;
  };

  /* ── display ───────────────────────────────────────────────────────── */

  setDisplay = (d: TracesDisplay) => {
    this.display = d;
    if (d === 'data') this.drillKey = null;
  };

  setDrillKey = (k: string | null) => {
    this.drillKey = k;
  };

  /** a facet's icon: Drilldown on that one attribute, again to show them all */
  drillInto = (key: string) => {
    const same = this.display === 'drill' && this.drillKey === key;
    this.display = 'drill';
    this.drillKey = same ? null : key;
  };

  toggleColumn = (key: string) => {
    if (!BUILT_IN_COLUMNS.includes(key) && !this.addedColumns.includes(key))
      this.addedColumns = [...this.addedColumns, key];
    this.columns = this.columns.includes(key)
      ? this.columns.filter((c) => c !== key)
      : [...this.columns, key];
  };

  resetColumns = () => {
    this.columns = [...DEFAULT_TRACE_COLUMNS];
    this.addedColumns = [];
  };

  toggleFamilyColumn = (key: string) => {
    this.familyOff = this.familyOff.includes(key)
      ? this.familyOff.filter((k) => k !== key)
      : [...this.familyOff, key];
  };

  resetFamilyColumns = () => {
    this.familyOff = [];
  };

  toggleOperationColumn = (key: string) => {
    this.operationColumns = this.operationColumns.includes(key)
      ? this.operationColumns.filter((c) => c !== key)
      : [...this.operationColumns, key];
  };

  resetOperationColumns = () => {
    this.operationColumns = [...DEFAULT_OPERATION_COLUMNS];
  };

  setRail = (open: boolean) => {
    this.railOpen = open;
  };

  setRailWidth = (w: number) => {
    this.railWidth = w;
  };

  setChartOpen = (open: boolean) => {
    this.chartOpen = open;
    try {
      localStorage.setItem(CHART_KEY, open ? '1' : '0');
    } catch {
      /* private mode: the choice lasts the visit */
    }
  };

  setFacetKeys = (keys: string[]) => {
    this.facetKeys = keys;
  };

  setRefresh = (every: number | null) => {
    this.refreshEvery = every;
    this.paused = false;
  };

  setPaused = (paused: boolean) => {
    this.paused = paused;
  };

  /* ── fetching ──────────────────────────────────────────────────────── */

  get searchFailed(): boolean {
    return this.listError != null;
  }

  /** applies the rules and window, then asks for the first page */
  run = (now = Date.now(), quiet = false) => {
    const b = windowBounds(this.window, now);
    this.ranShape = this.shape;
    this.page = 1;
    this.pageSize = Math.min(
      getRowsPerPage('traces'),
      OTEL_TRACES_LIMITS.maxPageSize,
    );
    return this.fetch(
      {
        ...rulesToTraceFilter(this.ruleList, this.envKey),
        startTime: b.from,
        endTime: b.to,
        rows: this.mode,
        ...(this.mode === 'spans' && this.family !== 'all'
          ? { family: this.family }
          : {}),
      },
      quiet,
    );
  };

  private fetch = async (filter: OtelTracesFilter, quiet: boolean) => {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.landed = false;
    this.appliedFilter = filter;
    this.pageError = null;
    this.loading = !quiet;
    this.refreshing = quiet;
    this.loadingMore = false;
    this.generation += 1;
    this.fetchSeq += 1;
    if (!quiet) {
      this.listError = null;
      this.signalsFailed = false;
      this.facetsFailed = false;
      this.traceRows = [];
      this.spanRows = [];
      this.operations = null;
      this.nextCursor = null;
      this.facetValueCache.clear();
    }
    // ranked once per window as picked: a preset's moving edges don't ask again
    const windowKey = JSON.stringify(this.window);
    const asks = [
      this.askList(filter, controller),
      this.askSignals(filter, controller),
      this.askFacets(filter, controller),
    ];
    if (this.familiesFor !== windowKey)
      asks.push(this.askFamilies(filter, controller, windowKey));
    await Promise.all(asks);
    if (this.controller === controller) this.landed = true;
  };

  private askList = (filter: OtelTracesFilter, controller: AbortController) => {
    const current = () => this.controller === controller;
    const sort = this.sort ?? undefined;
    const ask = this.grouped
      ? api
          .operations(
            {
              ...filter,
              columns: this.addedColumns.filter((k) =>
                this.columns.includes(k),
              ),
            },
            controller.signal,
          )
          .then((r) => {
            if (!current()) return;
            runInAction(() => {
              this.operations = r.operations.map((o) => ({
                key: `${o.service}\u0000${o.spanName}`,
                service: o.service,
                name: o.spanName,
                count: o.count,
                errors: o.errorCount,
                errorRate: o.count ? o.errorCount / o.count : 0,
                p50: o.p50Ns / 1e6,
                p95: o.p95Ns / 1e6,
                p99: o.p99Ns / 1e6,
                total: o.totalNs / 1e6,
                values: o.values,
              }));
              this.operationSpans = r.spans;
              this.listError = null;
            });
          })
      : this.mode === 'traces'
        ? api
            .traces(
              { ...filter, limit: this.pageSize, sort },
              controller.signal,
            )
            .then((r) => {
              if (!current()) return;
              runInAction(() => {
                this.traceRows = r.traces.map(summaryOf);
                this.nextCursor = r.nextCursor;
                this.listError = null;
              });
              void this.askBaselines(
                this.traceRows.map((t) => t.root),
                controller,
              );
            })
        : api
            .search(
              { ...filter, limit: this.pageSize, sort },
              controller.signal,
            )
            .then((r) => {
              if (!current()) return;
              runInAction(() => {
                this.spanRows = r.spans.map(spanOfApi);
                this.nextCursor = r.nextCursor;
                this.listError = null;
              });
              void this.askBaselines(this.spanRows, controller);
            });
    return ask
      .catch((e) => {
        if (isAbort(e) || !current()) return;
        runInAction(
          () => (this.listError = e?.message ?? 'Failed to load traces'),
        );
      })
      .finally(() => {
        if (current())
          runInAction(() => {
            this.loading = false;
            this.refreshing = false;
          });
      });
  };

  private askSignals = (
    filter: OtelTracesFilter,
    controller: AbortController,
  ) =>
    api
      .signals(filter, controller.signal)
      .then((r) => {
        if (this.controller !== controller) return;
        runInAction(() => {
          this.step = r.step;
          this.buckets = r.buckets.map((b) => ({
            from: b.time,
            to: b.time + r.step,
            count: b.count,
            errors: b.errors,
            byCode: b.byCode,
            p50: (b.p50Ns ?? 0) / 1e6,
            p95: (b.p95Ns ?? 0) / 1e6,
          }));
          this.totals = {
            count: r.totals.count,
            errors: r.totals.errors,
            p50: (r.totals.p50Ns ?? 0) / 1e6,
            p95: (r.totals.p95Ns ?? 0) / 1e6,
          };
          this.signalsFailed = false;
        });
      })
      .catch((e) => {
        if (isAbort(e) || this.controller !== controller) return;
        runInAction(() => {
          this.signalsFailed = true;
          this.totals = null;
        });
      });

  private askFacets = (filter: OtelTracesFilter, controller: AbortController) =>
    api
      .facets(filter, controller.signal)
      .then((r) => {
        if (this.controller !== controller) return;
        runInAction(() => {
          this.facets = r;
          this.facetsFailed = false;
        });
      })
      .catch((e) => {
        if (isAbort(e) || this.controller !== controller) return;
        runInAction(() => (this.facetsFailed = true));
      });

  /** ranked on every span of the window, so the type pill holds still */
  private askFamilies = (
    filter: OtelTracesFilter,
    controller: AbortController,
    windowKey: string,
  ) =>
    api
      .families(
        { startTime: filter.startTime, endTime: filter.endTime },
        controller.signal,
      )
      .then((r) => {
        if (this.controller !== controller) return;
        runInAction(() => {
          this.familyRank = { ...emptyFamilyCounts(), ...r };
          this.familiesFor = windowKey;
        });
      })
      .catch(() => {
        /* the pill keeps the last ranking */
      });

  /** the usual duration of the operations on screen, for "4.1x usual" */
  private askBaselines = async (
    spans: readonly Span[],
    controller: AbortController,
  ) => {
    const want = [
      ...new Map(
        spans.map((s) => [opKey(s), { service: s.service, spanName: s.name }]),
      ).entries(),
    ]
      .filter(([k]) => !this.baselines.has(k))
      .map(([, v]) => v);
    if (!want.length) return;
    try {
      const r = await api.baselines(want, controller.signal);
      runInAction(() => {
        const next = new Map(this.baselines);
        for (const b of r)
          next.set(opKey({ service: b.service, name: b.spanName }), {
            p50: (b.p50Ns ?? 0) / 1e6,
            p95: (b.p95Ns ?? 0) / 1e6,
            n: b.count,
          });
        this.baselines = next;
      });
    } catch {
      /* rows just don't say how unusual they are */
    }
  };

  retryPart = (part: 'signals' | 'facets') => {
    const { appliedFilter, controller } = this;
    if (!appliedFilter || !controller) return;
    if (part === 'signals') {
      this.signalsFailed = false;
      void this.askSignals(appliedFilter, controller);
    } else {
      this.facetsFailed = false;
      void this.askFacets(appliedFilter, controller);
    }
  };

  /* ── the list's pages ──────────────────────────────────────────────── */

  get loadedCount(): number {
    return this.mode === 'traces'
      ? this.traceRows.length
      : this.spanRows.length;
  }

  /** the signals' count; exact once the last page is in */
  get total(): number {
    if (this.grouped) return this.operations?.length ?? 0;
    if (!this.loading && !this.nextCursor) return this.loadedCount;
    return Math.max(this.totals?.count ?? 0, this.loadedCount);
  }

  get totalKnown(): boolean {
    return !this.nextCursor || this.totals != null;
  }

  get pagerTotal(): number {
    return this.totalKnown ? this.total : this.loadedCount + 1;
  }

  get pageLoading(): boolean {
    return (
      !this.loading &&
      !this.searchFailed &&
      !this.pageError &&
      this.nextCursor != null &&
      this.loadedCount < this.page * this.pageSize
    );
  }

  get pageTraces(): TraceSummary[] {
    const from = (this.page - 1) * this.pageSize;
    return this.traceRows.slice(from, from + this.pageSize);
  }

  get pageSpans(): Span[] {
    const from = (this.page - 1) * this.pageSize;
    return this.spanRows.slice(from, from + this.pageSize);
  }

  loadMore = async (limit: number = this.pageSize) => {
    const { appliedFilter, nextCursor, controller } = this;
    if (
      !appliedFilter ||
      !nextCursor ||
      !controller ||
      this.searchFailed ||
      this.loading ||
      this.refreshing ||
      this.loadingMore ||
      this.grouped
    )
      return;
    this.loadingMore = true;
    const req = {
      ...appliedFilter,
      limit: Math.min(Math.max(limit, 1), OTEL_TRACES_LIMITS.maxPageSize),
      cursor: nextCursor,
      sort: this.sort ?? undefined,
    };
    try {
      if (this.mode === 'traces') {
        const r = await api.traces(req, controller.signal);
        if (this.controller !== controller) return;
        runInAction(() => {
          const held = new Set(this.traceRows.map((t) => t.id));
          this.traceRows = this.traceRows.concat(
            r.traces.map(summaryOf).filter((t) => !held.has(t.id)),
          );
          this.nextCursor = r.nextCursor;
        });
      } else {
        const r = await api.search(req, controller.signal);
        if (this.controller !== controller) return;
        runInAction(() => {
          const held = new Set(
            this.spanRows.map((x) => `${x.traceId}:${x.spanId}`),
          );
          this.spanRows = this.spanRows.concat(
            r.spans
              .map(spanOfApi)
              .filter((x) => !held.has(`${x.traceId}:${x.spanId}`)),
          );
          this.nextCursor = r.nextCursor;
        });
      }
    } catch (e: any) {
      if (isAbort(e) || this.controller !== controller) return;
      runInAction(
        () => (this.pageError = e?.message ?? 'Failed to load traces'),
      );
    } finally {
      if (this.controller === controller)
        runInAction(() => (this.loadingMore = false));
    }
  };

  /** loads pages until `count` rows are held (or the list ends) */
  ensure = async (count: number) => {
    const controller = this.controller;
    while (this.controller === controller) {
      if (this.loading || this.refreshing || this.loadingMore) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      if (
        this.loadedCount >= count ||
        !this.nextCursor ||
        this.searchFailed ||
        this.pageError
      )
        return;
      await this.loadMore(count - this.loadedCount);
    }
  };

  retryPage = () => {
    this.pageError = null;
    void this.ensure(this.page * this.pageSize);
  };

  setPage = (page: number) => {
    this.page = Math.max(1, page);
    void this.ensure(this.page * this.pageSize);
  };

  resize = (size: number) => {
    const s = Math.min(Math.max(size, 1), OTEL_TRACES_LIMITS.maxPageSize);
    if (s === this.pageSize) return;
    const first = (this.page - 1) * this.pageSize;
    this.pageSize = s;
    this.page = Math.floor(first / s) + 1;
    void this.ensure(this.page * s);
  };

  /** a tick: page one with nothing open asks again quietly */
  tick = () => {
    if (!('preset' in this.window) || !this.landed || this.loadingMore) return;
    if (this.page === 1 && !this.openId) void this.run(Date.now(), true);
  };

  /* ── facets ────────────────────────────────────────────────────────── */

  /** a rail key's values with counts: the native ones from the summary */
  facetValuesOf = (
    key: string,
  ): { values: OtelTraceValueCount[]; loading: boolean; failed?: boolean } => {
    const f = this.facets;
    const native: Record<string, OtelTraceValueCount[] | undefined> = {
      service: f?.services,
      operation: f?.spanNames,
      status: f?.statusCodes.map((v) => ({
        value:
          STATUS_LABEL[
            (Object.keys(STATUS_API) as (keyof typeof STATUS_API)[]).find(
              (k) => STATUS_API[k] === v.value,
            ) ?? 'unset'
          ],
        count: v.count,
      })),
      kind: f?.spanKinds.map((v) => ({
        value:
          KIND_LABEL[
            (Object.keys(KIND_API) as (keyof typeof KIND_API)[]).find(
              (k) => KIND_API[k] === v.value,
            ) ?? 'unspecified'
          ],
        count: v.count,
      })),
    };
    if (key in native)
      return {
        values: native[key] ?? [],
        loading: !f && !this.facetsFailed,
        failed: this.facetsFailed,
      };
    return this.facetValueCache.get(key) ?? { values: [], loading: false };
  };

  /** top values of the rail's other keys for the applied filter, once a fetch */
  loadFacetValues = (keys: readonly string[]) => {
    const generation = this.generation;
    for (const key of keys) {
      const src = facetSource(key, this.envKey);
      const held = this.facetValueCache.get(key);
      if (!src || held?.generation === generation || !this.appliedFilter)
        continue;
      this.facetValueCache.set(key, {
        values: held?.values ?? [],
        loading: !held,
        generation,
      });
      // a facet's own rules are released, so its siblings stay pickable
      const own = new Set(this.rules.filter((r) => r.name === key));
      const filter = {
        ...this.appliedFilter,
        ...rulesToTraceFilter(
          this.ruleList.filter((_, i) => !own.has(this.rules[i])),
          this.envKey,
        ),
      };
      api
        .facetValues(filter, src.scope, src.name)
        .then((r) => {
          if (generation !== this.generation) return;
          runInAction(() =>
            this.facetValueCache.set(key, {
              values: r.values,
              loading: false,
              generation,
            }),
          );
        })
        .catch(() => {
          if (generation !== this.generation) return;
          runInAction(() =>
            this.facetValueCache.set(key, {
              values: held?.values ?? [],
              loading: false,
              failed: true,
              generation,
            }),
          );
        });
    }
  };

  /** a key's values for the value picker, its own rules released */
  fetchValues = async (
    key: string,
    signal?: AbortSignal,
  ): Promise<OtelTraceValueCount[]> => {
    const native = this.facetValuesOf(key);
    const src = facetSource(key, this.envKey);
    if (!src || !this.appliedFilter) return native.values;
    const filter = {
      ...this.appliedFilter,
      ...rulesToTraceFilter(
        this.ruleList.filter((r) => r.name !== key),
        this.envKey,
      ),
    };
    const r = await api.facetValues(filter, src.scope, src.name, signal);
    return r.values;
  };

  /** typed text in a key's value list, across the project */
  suggestValues = (key: string, q: string, signal?: AbortSignal) => {
    const native: Record<string, string> = {
      service: 'ServiceName',
      operation: 'SpanName',
    };
    if (native[key])
      return api.suggestValues('span_global', native[key], q, signal);
    const src = facetSource(key, this.envKey);
    if (!src || src.scope === 'field') return Promise.resolve([]);
    return api.suggestValues(src.scope, src.name, q, signal);
  };

  private keysAsked = 0;

  /** the project's attribute keys (last 24 hours), for which environment key
      its spans carry */
  loadFacetKeys = async () => {
    const seq = ++this.keysAsked;
    try {
      const keys = await api.facetKeys();
      if (seq !== this.keysAsked) return;
      const before = this.envKey;
      runInAction(() => (this.facetKeyList = keys));
      if (this.envKey !== before && this.facetValueCache.has('env')) {
        runInAction(() => this.facetValueCache.delete('env'));
        this.loadFacetValues(['env']);
      }
    } catch {
      /* the newer key stands */
    }
  };

  get envKey(): string {
    const res = (this.facetKeyList ?? []).filter(
      (k) => k.source === 'resource',
    );
    return !res.some((k) => k.key === ENV_KEY) &&
      res.some((k) => k.key === OLD_ENV_KEY)
      ? OLD_ENV_KEY
      : ENV_KEY;
  }

  /** span and resource attribute keys the window's spans carry */
  get attributeKeys(): {
    scope: 'span' | 'resource';
    key: string;
    count: number;
  }[] {
    const a = this.facets?.attributeKeys;
    return [
      ...(a?.span ?? []).map((k) => ({ scope: 'span' as const, ...k })),
      ...(a?.resource ?? [])
        .filter((k) => !RES_FIELD[k.key])
        .map((k) => ({ scope: 'resource' as const, ...k })),
    ];
  }

  /* ── views ─────────────────────────────────────────────────────────── */

  loadViews = async (siteId: string, viewer: TraceViewsViewer) => {
    const seq = ++this.viewsSeq;
    this.viewer = viewer;
    this.viewsListing = true;
    if (this.viewsSite !== siteId) {
      this.viewsSite = siteId;
      this.views = [];
      this.viewId = null;
    }
    try {
      const records = await api.listViews();
      if (seq !== this.viewsSeq) return;
      runInAction(() => {
        this.views = records.map(viewOf);
        if (!this.view) this.viewId = null;
      });
    } catch {
      /* no views to offer */
    } finally {
      if (seq === this.viewsSeq) this.viewsListing = false;
    }
  };

  private viewsListing = false;

  /** a list asked before a change would undo it: ask again */
  private afterViewChange = () => {
    if (this.viewsListing && this.viewsSite && this.viewer)
      void this.loadViews(this.viewsSite, this.viewer);
  };

  get view(): TraceView | null {
    return this.views.find((v) => v.id === this.viewId) ?? null;
  }

  get viewEdited(): boolean {
    return this.view != null && !sameTraceRules(this.view.rules, this.ruleList);
  }

  isOwnView = (v: TraceView) => v.userId === this.viewer?.id;

  get canEditView(): boolean {
    const v = this.view;
    return v != null && (this.isOwnView(v) || !!this.viewer?.admin);
  }

  private filtersOf = (rules: readonly TraceRule[]): Filter[] =>
    rules.map((r) => this.make(r.name, r.operator, [...r.value]));

  applyView = (id: string) => {
    const v = this.views.find((x) => x.id === id);
    if (!v) return;
    this.setRules(this.filtersOf(v.rules), true);
    this.viewId = id;
  };

  saveView = async (name: string, isPublic: boolean) => {
    if (this.viewSaving) return;
    const rules = this.ruleList;
    const site = this.viewsSite;
    this.viewSaving = true;
    try {
      const r = await api.createView({ name, isPublic, data: { rules } });
      if (site !== this.viewsSite || !this.viewer) return;
      const { id: userId, name: userName } = this.viewer;
      runInAction(() => {
        this.views = [
          ...this.views,
          {
            id: r.searchId,
            name: r.name ?? name,
            rules,
            userId,
            userName,
            isPublic: r.isPublic ?? isPublic,
          },
        ];
        this.viewId = r.searchId;
      });
      this.afterViewChange();
    } finally {
      runInAction(() => (this.viewSaving = false));
    }
  };

  updateView = async () => {
    const v = this.view;
    if (!v || this.viewSaving) return;
    const rules = this.ruleList;
    this.viewSaving = true;
    try {
      await api.updateView(v.id, {
        name: v.name,
        isPublic: v.isPublic,
        data: { rules },
      });
      runInAction(() => {
        this.views = this.views.map((x) =>
          x.id === v.id ? { ...x, rules } : x,
        );
      });
      this.afterViewChange();
    } finally {
      runInAction(() => (this.viewSaving = false));
    }
  };

  deleteView = async () => {
    const id = this.viewId;
    if (!id) return;
    await api.deleteView(id);
    runInAction(() => {
      this.views = this.views.filter((v) => v.id !== id);
      if (this.viewId === id) this.viewId = null;
    });
    this.afterViewChange();
  };

  /* ── the open trace ────────────────────────────────────────────────── */

  /** prev and next walk the list as it reads: traces, or the spans' traces */
  get order(): string[] {
    return this.mode === 'traces'
      ? this.traceRows.map((t) => t.id)
      : [...new Set(this.spanRows.map((s) => s.traceId))];
  }

  get position(): { at: number; of: number } | null {
    const at = this.openId ? this.order.indexOf(this.openId) : -1;
    return at >= 0
      ? {
          at: at + 1,
          // the total counts spans in Spans; the order is their traces
          of:
            this.mode === 'traces'
              ? Math.max(this.order.length, this.total)
              : this.order.length,
        }
      : null;
  }

  open = (id: string | null, span: string | null = null) => {
    this.openId = id;
    this.spanId = span;
    if (!id) {
      this.traceController?.abort();
      this.openTrace = null;
      this.traceLogs = [];
      this.traceMissing = false;
      this.traceFailed = false;
      return;
    }
    if (this.openTrace?.id === id) {
      // back on the trace shown: a load still out for another one is stale
      this.traceController?.abort();
      this.traceLoading = false;
      return;
    }
    void this.loadTrace(id);
  };

  retryTrace = () => {
    if (this.openId) void this.loadTrace(this.openId);
  };

  selectSpan = (id: string) => {
    this.spanId = id;
  };

  stepTrace = (dir: 1 | -1) => {
    const at = this.openId ? this.order.indexOf(this.openId) : -1;
    const next = this.order[at + dir];
    if (at >= 0 && next) this.open(next);
  };

  get canStep(): { prev: boolean; next: boolean } {
    const at = this.openId ? this.order.indexOf(this.openId) : -1;
    return { prev: at > 0, next: at >= 0 && at < this.order.length - 1 };
  }

  private loadTrace = async (id: string) => {
    this.traceController?.abort();
    const controller = new AbortController();
    this.traceController = controller;
    this.traceLoading = true;
    this.traceMissing = false;
    this.traceFailed = false;
    try {
      const r = await api.trace(id, controller.signal);
      if (this.traceController !== controller || this.openId !== id) return;
      const trace = assembleTrace(r.traceId, r.spans.map(spanOfApi), {
        truncated: r.spansTruncated,
      });
      runInAction(() => {
        this.openTrace = trace;
        this.traceLogs = r.logs.map(logLineOf);
        this.logsTruncated = r.logsTruncated;
        this.traceMissing = !trace;
      });
      if (trace) void this.askBaselines(trace.spans, controller);
    } catch (e: any) {
      if (isAbort(e) || this.traceController !== controller) return;
      const notFound = e?.cause?.status === 404;
      runInAction(() => {
        this.openTrace = null;
        this.traceMissing = notFound;
        this.traceFailed = !notFound;
      });
    } finally {
      if (this.traceController === controller)
        runInAction(() => (this.traceLoading = false));
    }
  };

  /** what the trace's services wrote while it ran, five seconds either side */
  logsNear = async (
    t: Trace,
    signal?: AbortSignal,
  ): Promise<TraceLogLine[]> => {
    const lines = await api.logsNear(
      t.services,
      t.start - 5000,
      t.start + t.duration + 5000,
      signal,
    );
    return lines.map(logLineOf);
  };

  /* ── the address ───────────────────────────────────────────────────── */

  get link(): TracesLink {
    return {
      mode: this.mode,
      family: this.family,
      rules: this.ruleList,
      window: this.window,
      trace: this.openId,
      span: this.spanId,
    };
  }

  /** a moved place (another tab, type, operation, trace) is a new entry */
  get moveKey(): string {
    const op = this.inOperation
      ? this.rules.find((r) => r.name === 'operation')?.value?.[0]
      : '';
    return `${this.mode}|${this.family}|${op}|${this.openId ?? ''}`;
  }

  get plainLink(): boolean {
    return (
      this.mode === 'traces' &&
      this.family === 'all' &&
      this.rules.length === 0 &&
      'preset' in this.window &&
      this.window.preset === DEFAULT_TRACE_PRESET &&
      !this.openId
    );
  }

  applyLink = (l: TracesLink | null) => {
    const link = l ?? {
      mode: 'traces' as const,
      family: 'all' as const,
      rules: [],
      window: { preset: DEFAULT_TRACE_PRESET },
      trace: null,
      span: null,
    };
    this.mode = link.mode;
    this.family = link.mode === 'spans' ? link.family : 'all';
    if (JSON.stringify(link.window) !== JSON.stringify(this.window))
      this.setWindow(link.window);
    if (!sameTraceRules(link.rules, this.ruleList)) {
      this.setRules(this.filtersOf(link.rules), true);
      this.viewId = null;
    }
    if (link.trace !== this.openId) this.open(link.trace, link.span);
    else this.spanId = link.span;
  };

  /** drops results and the question, on project switch */
  reset = () => {
    this.controller?.abort();
    this.traceController?.abort();
    this.controller = null;
    this.landed = true;
    this.rules = [];
    this.window = { preset: DEFAULT_TRACE_PRESET };
    this.zoomStack = [];
    this.mode = 'traces';
    this.family = 'all';
    this.sort = null;
    this.traceRows = [];
    this.spanRows = [];
    this.operations = null;
    this.nextCursor = null;
    this.appliedFilter = null;
    this.buckets = [];
    this.totals = null;
    this.facets = null;
    this.facetValueCache.clear();
    this.familyRank = emptyFamilyCounts();
    this.familiesFor = '';
    this.baselines = new Map();
    this.openId = null;
    this.spanId = null;
    this.openTrace = null;
    this.views = [];
    this.viewId = null;
    this.viewsSite = null;
    this.viewsSeq += 1;
    this.facetKeyList = null;
    this.keysAsked += 1;
    this.ranShape = null;
    this.traceFailed = false;
  };
}
