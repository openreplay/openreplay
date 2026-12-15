import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItems,
  DropdownMenuTrigger,
} from '@/ui/actions/dropdown-menu';
import { EmptyState } from '@/ui/feedback/EmptyState';
import { SkeletonRows } from '@/ui/feedback/SkeletonRows';
import { DisplayShell } from '@/ui/filters/DisplayMenu';
import { RefreshControl } from '@/ui/filters/RefreshControl';
import { SegmentIndicator } from '@/ui/filters/SegmentIndicator';
import { ViewSwitch } from '@/ui/filters/ViewSwitch';
import { DateRange } from '@/ui/inputs/DateRange';
import { Segmented } from '@/ui/inputs/toggle-group';
import { ListFooter } from '@/ui/layout/ListFooter';
import { PageCard, PagePanel } from '@/ui/layout/PageCard';
import { PaneHandle } from '@/ui/layout/PaneHandle';
import {
  getRowsPerPage,
  setRowsPerPage,
  useRowsChoice,
} from '@/ui/layout/rows-per-page';
import { useHoldPlace } from '@/ui/layout/use-hold-place';
import { useViewport } from '@/ui/layout/use-viewport';
import { toast } from '@/ui/overlays/toast';
import { Tooltip } from '@/ui/overlays/tooltip';
import {
  Bookmark,
  Braces,
  ChartColumn,
  Database,
  Globe,
  Hexagon,
  Layers,
  LayoutGrid,
  MessagesSquare,
  PanelLeftOpen,
  Table2,
  Waypoints,
} from 'lucide-react';
import { observer } from 'mobx-react-lite';
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { CUSTOM_RANGE } from 'App/dateRange';
import { useStore } from 'App/mstore';
import {
  BUILT_IN_COLUMNS,
  DEFAULT_TRACE_PRESET,
  type TraceView,
} from 'App/mstore/otelTracesStore';
import { PIN_LEAD } from 'App/mstore/sessionStore';
import type { Filter } from 'App/mstore/types/filterConstants';
import {
  logs as logsRoute,
  session as sessionRoute,
  otelTraces as tracesRoute,
  withSiteId,
} from 'App/routes';
import { useHistory, useLocation, useNavigate } from 'App/routing';
import { OTEL_TRACES_LIMITS } from 'App/services/OtelTracesService';

import {
  EntryField,
  FilterBar,
  buildFilterEditor,
  describeRules,
} from 'Shared/FilterEditor';
import { ValueSourceContext } from 'Shared/FilterEditor/data';
import type { CatalogueEntry, FilterTarget } from 'Shared/FilterEditor/types';

import { FacetRail } from '../FacetRail';
import { LogDrilldown } from '../LogDrilldown';
import { SaveViewDialog } from '../LogsToolbar';
import {
  LOG_PRESETS,
  clampWindow,
  clockLabel,
  linkParams,
  logZone,
  sameLogDay,
  windowBounds,
} from '../logs-logic';
import '../logs.css';
import { behindNotice } from '../valueMenu';
import { OperationsTable } from './OperationsTable';
import { TraceDrawer } from './TraceDrawer';
import { TraceSignals } from './TraceSignals';
import { type TraceRow, TraceTable } from './TraceTable';
import {
  FAMILY_SPAN_COLUMNS,
  OPERATION_COLUMNS,
  RES_FIELD,
  SPAN_FAMILIES,
  type SpanFamily,
  TRACE_VIEW_CATEGORY,
  familyOf,
  rankFamilies,
  readTracesLink,
  traceCatalogue,
  traceFilter,
  traceKeyLabel,
  withTracesLink,
} from './traces-logic';
import { type Trace, fmtCount, fmtDuration } from './traces-model';
import './traces.css';

const DAY = 86_400_000;
const REFRESH_CHOICES = [5, 10, 30, 60];
const STATUS_MARKS: Record<string, string> = {
  OK: 'var(--m-mark-success)',
  Unset: 'var(--m-content-decorative)',
  Error: 'var(--m-mark-danger)',
};
/** keys the page filters by that need an API column of their own */
const FIELD_ONLY = ['peer', 'message', 'exception', 'trace'];
const TRACE_ID = /^[0-9a-f]{32}$/i;
/** keys only the search inside one trace can ask */
const IN_TRACE_ONLY = new Set([
  'type',
  'parent',
  'children',
  'events',
  'event',
  'spanid',
  'any',
]);
const FACETABLE = [
  'service',
  'operation',
  'status',
  'kind',
  'peer',
  'env',
  'pod',
  'exception',
  'attr.http.request.method',
  'attr.http.route',
  'attr.http.response.status_code',
  'attr.db.system.name',
  'attr.db.collection.name',
  'attr.messaging.destination.name',
  'attr.server.address',
];
const FAMILY_ICON: Record<SpanFamily, ReactNode> = {
  all: <Layers size={14} />,
  http: <Globe size={14} />,
  db: <Database size={14} />,
  messaging: <MessagesSquare size={14} />,
  rpc: <Waypoints size={14} />,
  graphql: <Hexagon size={14} />,
  internal: <Braces size={14} />,
};
/** a key nobody filters by as a column, in either list */
const NOT_A_COLUMN = new Set([
  'service',
  'operation',
  'duration',
  'status',
  'kind',
  'trace',
  'session',
]);

/** the Traces search: every rule a property, all of them applying */
const tracesTarget = (store: {
  rules: Filter[];
  setRules: (r: Filter[], outside?: boolean) => void;
  clearRules: () => void;
}): FilterTarget => ({
  owner: store,
  get filters() {
    return store.rules;
  },
  eventsOrder: 'and',
  add: (f) => store.setRules([...store.rules, f]),
  update: (i, f) =>
    store.setRules(store.rules.map((x, j) => (j === i ? f : x))),
  remove: (i) => store.setRules(store.rules.filter((_, j) => j !== i)),
  move: () => {},
  setEventsOrder: () => {},
  clear: () => store.clearRules(),
});

/**
 * Traces: the Logs page's grammar, reading requests. The question (the
 * field, the span type pill, the rules, views), then the answer: the facets,
 * the three signals and the list (traces, spans, or a type's operations).
 * A row opens its trace in a drawer. Where you are is in the address.
 */
function TracesPage() {
  const { t } = useTranslation();
  const {
    otelTracesStore: store,
    projectsStore,
    userStore,
    sessionStore,
    settingsStore,
  } = useStore();
  const navigate = useNavigate();
  const history = useHistory();
  const { pathname, search } = useLocation();
  const phone = useViewport() === 'phone';
  const siteId = projectsStore.siteId;
  const userId = userStore.account.id;
  const admin = !!userStore.isAdmin;
  const rowsChoice = useRowsChoice();
  const [railDragging, setRailDragging] = useState(false);
  const [viewOpen, setViewOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  useLayoutEffect(() => store.setLabelOf((k) => traceKeyLabel(t, k)), [t]);
  const { ref: holdRef, hold } = useHoldPlace(store.rules.length > 0);

  useEffect(() => {
    if (siteId && userId != null)
      void store.loadViews(siteId, {
        id: String(userId),
        name: userStore.account.name,
        admin,
      });
  }, [siteId, userId, admin]);

  useEffect(() => {
    if (siteId) void store.loadFacetKeys();
  }, [siteId]);

  /* ── the address: a move is a new entry, an edit rewrites the one it is on ── */
  const linked = JSON.stringify(store.link);
  const seen = useRef<string | null>(null);
  const lastMove = useRef(store.moveKey);
  useLayoutEffect(() => {
    if (window.location.pathname !== pathname) return;
    const moved = seen.current !== search;
    if (moved) {
      const first = seen.current == null;
      seen.current = search;
      const l = readTracesLink(search);
      if (l || !first) {
        store.applyLink(l);
        lastMove.current = store.moveKey;
      }
    }
    const next = withTracesLink(search, store.link, store.plainLink);
    if (next === search) return;
    const push = !moved && lastMove.current !== store.moveKey;
    lastMove.current = store.moveKey;
    seen.current = next;
    if (push) history.push({ search: next.replace(/^\?/, '') });
    else history.replace({ search: next.replace(/^\?/, '') });
  }, [pathname, search, linked]);

  // a rule typed into the bar settles before it asks
  useEffect(() => {
    if (!siteId) return undefined;
    const id = window.setTimeout(() => void store.run(), 250);
    return () => window.clearTimeout(id);
  }, [store.signature, siteId]);

  useEffect(() => {
    store.resize(getRowsPerPage('traces'));
  }, [rowsChoice]);

  const relative = 'preset' in store.window;
  useEffect(() => {
    if (!relative || store.refreshEvery == null || store.paused)
      return undefined;
    const id = window.setInterval(() => {
      if (!document.hidden) store.tick();
    }, store.refreshEvery * 1000);
    const onVisible = () => {
      if (!document.hidden) store.tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [relative, store.refreshEvery, store.paused]);

  // another view closes the one opened
  const [viewFor, setViewFor] = useState(store.viewId);
  if (viewFor !== store.viewId) {
    setViewFor(store.viewId);
    setViewOpen(false);
  }

  const zone = logZone(settingsStore.sessionSettings);
  const applied = store.appliedFilter;
  const bounds = applied
    ? { from: applied.startTime, to: applied.endTime }
    : windowBounds(store.window);
  const withDate =
    bounds.to - bounds.from > DAY || !sameLogDay(bounds.from, bounds.to, zone);
  const traces = store.mode === 'traces';
  const noun: [string, string] = traces
    ? [t('trace'), t('traces')]
    : [t('span'), t('spans')];
  const listName = traces ? t('Traces list') : t('Spans list');
  const fam = familyOf(store.family);

  // keys the API has no column for are left out, with their facets
  const caps = store.caps;
  // what the list behind a drawer can filter by, and leave out
  const canFilter = (key: string, op: 'is' | 'isNot', fromRoot: boolean) => {
    // a row is its root span: a value of another span would hide the trace
    if (!caps.traceRows && store.mode === 'traces' && !fromRoot) return false;
    if (FIELD_ONLY.includes(key)) return caps.fields.includes(key as never);
    if (IN_TRACE_ONLY.has(key)) return false;
    if (op === 'isNot')
      return (
        key !== 'session' && (key !== 'operation' || caps.excludeOperation)
      );
    return true;
  };
  const supported = (key: string) =>
    !FIELD_ONLY.includes(key) || caps.fields.includes(key as never);
  const facetKeys = store.facetKeys.filter(supported);
  useEffect(() => {
    if (store.facets) store.loadFacetValues(facetKeys);
  }, [store.facets, facetKeys.join('|')]);

  const entries = useMemo(
    () =>
      traceCatalogue(t, store.attributeKeys, {
        omit: FIELD_ONLY.filter((k) => !caps.fields.includes(k as never)),
        sessionAny: caps.hasSession,
        operationOut: caps.excludeOperation,
      }),
    [store.facets, t, caps],
  );
  const ownerOf = (v: TraceView) =>
    store.isOwnView(v)
      ? { label: t('You'), full: undefined }
      : { label: t('Team'), full: v.userName || undefined };
  const viewEntries: CatalogueEntry[] = store.views.map((v) => ({
    id: `traceview.${v.id}`,
    name: v.id,
    displayName: v.name,
    category: TRACE_VIEW_CATEGORY,
    isEvent: false,
    dataType: 'string',
    hasProperties: false,
    autoCaptured: false,
    meta: ownerOf(v).label,
    metaTitle: ownerOf(v).full,
    source: traceFilter('operation', v.name),
  }));
  const viewOwner = store.view && ownerOf(store.view);
  const editor = buildFilterEditor(tracesTarget(store));
  const ruleCount = store.rules.length;
  const sentence = (props = editor.properties) =>
    describeRules(t, [], props, 'and');
  const nameSearch = {
    label: t('Span name has the words'),
    onPick: (text: string) => {
      const v = text.trim();
      if (TRACE_ID.test(v)) store.open(v.toLowerCase());
      else if (v)
        store.setRules([
          ...store.rules,
          {
            ...traceFilter('operation', traceKeyLabel(t, 'operation')),
            operator: 'contains',
            value: [v],
          },
        ]);
    },
  };
  const pickEntry = (e: CatalogueEntry) => {
    if (e.category === TRACE_VIEW_CATEGORY) store.applyView(e.name);
    else editor.onAdd(entries.find((x) => x.id === e.id) ?? e);
  };

  const valueSource = useMemo(
    () => ({
      options: async (
        filter: { entry: CatalogueEntry },
        _q: string,
        signal: AbortSignal,
      ) => {
        const key = filter.entry.name;
        if (key === 'duration' || key === 'message') return [];
        const values = await store.fetchValues(key, signal);
        const top = values.reduce((m, v) => Math.max(m, v.count), 0);
        return values.map((v) => ({
          value: v.value,
          label: v.value,
          share: top ? v.count / top : undefined,
        }));
      },
      search: async (
        filter: { entry: CatalogueEntry },
        q: string,
        signal: AbortSignal,
      ) => {
        const values = await store.suggestValues(filter.entry.name, q, signal);
        return values.map((v) => ({ value: v.value, label: v.value }));
      },
      shareLabel: (pct: number) => t('{{pct}}% of the top value', { pct }),
      limit: OTEL_TRACES_LIMITS.maxListValues,
    }),
    [store, t],
  );

  /* ── a filter set from the drawer says what changed on the list ────── */
  const termBehind = (
    key: string,
    value: string,
    op: 'is' | 'isNot',
    on: boolean,
  ) => {
    store.setTerm(key, value, op, on);
    toast.info(behindNotice(t, listName, traceKeyLabel(t, key), value, op, on));
  };
  const slowerBehind = (ms: number) => {
    store.slowerThan(ms);
    toast.info(
      t('{{list}} filtered by Duration: {{d}} or more', {
        list: listName,
        d: fmtDuration(ms),
      }),
    );
  };

  /* ── the replay and the logs a trace leads to ─────────────────────── */
  const traceLink = (tr: Trace) =>
    `${withSiteId(tracesRoute(), siteId)}${withTracesLink(
      '',
      {
        ...store.link,
        window: clampWindow(tr.start - 30 * 60_000, tr.start + 30 * 60_000),
        trace: tr.id,
        span: null,
      },
      false,
    )}`;
  const play = (tr: Trace) => {
    if (!tr.sessionId) return;
    const at =
      tr.spans.find((s) => s.attrs['openreplay.session.id'])?.start ?? tr.start;
    sessionStore.setReplayPin({
      sessionId: tr.sessionId,
      at,
      kind: 'request',
      label: tr.root.name,
      detail: `${tr.root.service} · ${fmtDuration(tr.duration)}`,
      tone: tr.errors > 0 ? 'danger' : undefined,
      backUrl: traceLink(tr),
    });
    navigate(
      `${withSiteId(sessionRoute(tr.sessionId), siteId)}?jumpto=${Math.max(0, at - PIN_LEAD)}`,
    );
  };
  const openLogs = (traceId: string) => {
    const tr = store.openTrace;
    const from = (tr?.start ?? Date.now()) - 60_000;
    const to = (tr ? tr.start + tr.duration : Date.now()) + 60_000;
    const params = linkParams({
      window: clampWindow(from, to),
      rules: [{ name: 'trace', operator: 'is', value: [traceId] }],
      line: null,
    });
    navigate(`${withSiteId(logsRoute(), siteId)}?${params}`);
  };

  /* ── the controls on the list's head ──────────────────────────────── */
  const w = store.window;
  const presetLabel = (preset: string) =>
    t(LOG_PRESETS.find((p) => p.value === preset)?.label ?? preset);
  const zoomBack = store.zoomBack;
  const backLabel = zoomBack
    ? 'preset' in zoomBack
      ? presetLabel(zoomBack.preset).toLowerCase()
      : `${clockLabel(zoomBack.from, withDate, zone)} – ${clockLabel(zoomBack.to, withDate, zone)}`
    : '';
  const windowControl = (
    <DateRange
      field={t('Time')}
      period={
        'preset' in w
          ? { rangeName: w.preset }
          : { rangeName: CUSTOM_RANGE, start: w.from, end: w.to }
      }
      options={LOG_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
      resting={DEFAULT_TRACE_PRESET}
      withTime
      zone={zone}
      onChange={(p: any) =>
        p.rangeName === CUSTOM_RANGE
          ? store.setWindow(clampWindow(p.start, p.end))
          : store.setWindow({ preset: p.rangeName })
      }
    />
  );

  const columnChoices = store.attributeKeys
    .map((a) => {
      const key = `${a.scope === 'span' ? 'attr' : 'res'}.${a.key}`;
      return {
        value: key,
        label: traceKeyLabel(t, key),
        hint: a.key,
        group:
          a.scope === 'span' ? t('Span attributes') : t('Resource attributes'),
      };
    })
    .concat(
      [
        'peer',
        'env',
        'pod',
        'message',
        ...(caps.fields.includes('exception') ? ['exception'] : []),
      ].map((k) => ({
        value: k,
        label: traceKeyLabel(t, k),
        hint: k,
        group: t('Span'),
      })),
    )
    .filter((c) => !NOT_A_COLUMN.has(c.value));
  const baseChoices = traces
    ? [
        { key: 'service', label: t('Service') },
        ...(caps.traceRows ? [{ key: 'spans', label: t('Spans') }] : []),
        { key: 'status', label: t('Status') },
      ]
    : [
        { key: 'kind', label: t('Kind') },
        { key: 'status', label: t('Status') },
        { key: 'trace', label: t('Trace') },
      ];
  const famCols = !traces ? FAMILY_SPAN_COLUMNS[store.family] : [];
  const displayControl = store.grouped ? (
    <DisplayShell
      rows={[]}
      fieldsHeading={t('{{type}} columns', { type: t(fam.label) })}
      fields={[
        ...OPERATION_COLUMNS.map((c) => ({
          value: c.key,
          label: c.key === 'count' ? t(fam.count) : t(c.label),
          on: store.operationColumns.includes(c.key),
        })),
        // the columns added from Display stay with the list, whatever it is
        ...store.addedColumns.map((key) => ({
          value: key,
          label: traceKeyLabel(t, key),
          on: store.columns.includes(key),
        })),
      ]}
      onToggleField={(v) =>
        OPERATION_COLUMNS.some((c) => c.key === v)
          ? store.toggleOperationColumn(v)
          : store.toggleColumn(v)
      }
      moreFields={columnChoices.filter(
        (c) => !store.addedColumns.includes(c.value),
      )}
      changeCount={store.addedColumns.length}
      onReset={() => {
        store.resetOperationColumns();
        store.resetColumns();
      }}
    />
  ) : (
    <DisplayShell
      rows={[]}
      fieldsHeading={
        famCols.length
          ? t('{{type}} span columns', { type: t(fam.label) })
          : undefined
      }
      fields={[
        ...famCols.map((c) => ({ key: `fam:${c.key}`, label: t(c.label) })),
        ...baseChoices,
        ...store.addedColumns
          .filter(
            (k) =>
              !baseChoices.some((c) => c.key === k) &&
              !BUILT_IN_COLUMNS.includes(k),
          )
          .map((key) => ({ key, label: traceKeyLabel(t, key) })),
      ].map((c) => ({
        value: c.key,
        label: c.label,
        on: c.key.startsWith('fam:')
          ? !store.familyOff.includes(c.key.slice(4))
          : store.columns.includes(c.key),
      }))}
      onToggleField={(v) =>
        v.startsWith('fam:')
          ? store.toggleFamilyColumn(v.slice(4))
          : store.toggleColumn(v)
      }
      moreFields={columnChoices.filter(
        (c) => !store.addedColumns.includes(c.value),
      )}
      changeCount={store.addedColumns.length + store.familyOff.length}
      onReset={() => {
        store.resetColumns();
        store.resetFamilyColumns();
      }}
    />
  );

  /* ── the span types: one pill by the search, four at most ─────────── */
  const types = rankFamilies(store.familyRank, traces ? 'all' : store.family);
  const typePill = (
    <span className="m-trc-types">
      <Segmented<SpanFamily>
        className="m-trc-typepill"
        ariaLabel={t('Type of span')}
        value={traces ? 'all' : store.family}
        onChange={store.pickFamily}
        options={(['all', ...types.shown] as SpanFamily[]).map((k) => {
          const f = familyOf(k);
          return {
            value: k,
            label: t(f.label),
            icon: k === 'all' ? undefined : FAMILY_ICON[k],
            title:
              k === 'all'
                ? t('Every type of span')
                : t('{{type}} spans', { type: t(f.label) }),
          };
        })}
      />
      {types.more.length > 0 && (
        <DropdownMenu>
          <DropdownMenuTrigger
            className="m-trc-types__more"
            aria-label={t('{{n}} more types of span', {
              n: types.more.length,
            })}
            title={t('More types of span')}
          >
            +{types.more.length}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItems
              items={types.more.map((k) => ({
                key: k,
                label: t(SPAN_FAMILIES.find((x) => x.key === k)?.label ?? k),
                icon: FAMILY_ICON[k],
                onClick: () => store.pickFamily(k),
              }))}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  );

  const filters = ruleCount > 0 && (
    <FilterBar
      editor={editor}
      entries={entries}
      variant={store.view ? 'panel' : 'page'}
      lead={t('Add filter')}
      ariaLabel={t('Trace filter')}
      restCollapsed={store.view ? false : store.restCollapsed}
      saveAction={
        store.view ? undefined : (
          <Tooltip
            title={t(
              'Save these filters as a view. The time window is not part of it.',
            )}
          >
            <span>
              <Button
                className="m-fbar__save"
                loading={store.viewSaving}
                onClick={() => setNaming(true)}
              >
                {t('Save as view')}
              </Button>
            </span>
          </Tooltip>
        )
      }
    />
  );

  /* ── the rail ─────────────────────────────────────────────────────── */
  const rail = store.facetsFailed ? (
    <div className="m-logs__railnote">
      <p>{t("The facets didn't load.")}</p>
      <Button
        size="sm"
        variant="subtle"
        onClick={() => store.retryPart('facets')}
      >
        {t('Try again')}
      </Button>
    </div>
  ) : !store.facets ? (
    <div className="m-logs__railwait">
      <SkeletonRows rows={7} columns={[70, 18]} />
    </div>
  ) : (
    <FacetRail
      facets={facetKeys.map((key) => {
        const { values, loading, failed } = store.facetValuesOf(key);
        const list = values.map((v) => ({
          value: v.value,
          label: v.value,
          count: v.count,
          on: store.facetOn(key, v.value),
        }));
        for (const v of store.facetNamed(key))
          if (!list.some((x) => x.value.toLowerCase() === v.toLowerCase()))
            list.push({
              value: v,
              label: v,
              count: 0,
              on: store.facetOn(key, v),
            });
        return {
          key,
          label: traceKeyLabel(t, key),
          values: list,
          loading,
          failed,
          marks: key === 'status' ? STATUS_MARKS : undefined,
        };
      })}
      onToggle={(key, value, listed) => {
        if (!store.toggleFacet(key, value, listed))
          toast.info(
            t("{{label}} can't be left out yet. Use Only to keep one.", {
              label: traceKeyLabel(t, key),
            }),
          );
      }}
      onOnly={store.onlyFacet}
      onSelectAll={store.allFacet}
      onDrill={store.drillInto}
      drillKey={store.display === 'drill' ? store.drillKey : null}
      onHide={() => store.setRail(false)}
      facetKeys={facetKeys}
      onFacetKeys={store.setFacetKeys}
      choices={[
        ...FACETABLE.filter(supported),
        ...store.attributeKeys
          .map((a) => `${a.scope === 'span' ? 'attr' : 'res'}.${a.key}`)
          .filter((k) => !FACETABLE.includes(k)),
      ].map((key) => ({ key, label: traceKeyLabel(t, key) }))}
    />
  );

  /* ── the answer ───────────────────────────────────────────────────── */
  const asked = ruleCount > 0;
  const span =
    'preset' in w
      ? (LOG_PRESETS.find((p) => p.value === w.preset)?.minutes ?? 0)
      : 0;
  const widen = LOG_PRESETS.find(
    (p) => p.minutes >= 24 * 60 && p.minutes > span,
  );
  const listEmpty = store.grouped
    ? (store.operations?.length ?? 0) === 0
    : store.loadedCount === 0;
  const empty = store.searchFailed ? (
    <EmptyState
      state="logs-error"
      title={t("The traces didn't load")}
      hint={t(
        "The traces service didn't answer. Try again, or narrow the window.",
      )}
      action={
        <Button onClick={() => void store.run()}>{t('Try again')}</Button>
      }
    />
  ) : asked ? (
    <EmptyState
      state="logs-nomatch"
      title={t('No {{what}} match', { what: noun[1] })}
      hint={t(
        'Every filter above is doing its job. Loosen one, or widen the window.',
      )}
      action={
        <Button onClick={store.clearRules}>
          {t('Show every {{what}}', { what: noun[0] })}
        </Button>
      }
    />
  ) : (
    <EmptyState
      state="logs-window"
      title={
        'preset' in w
          ? t('No {{what}} in the {{window}}', {
              what: noun[1],
              window: presetLabel(w.preset).toLowerCase(),
            })
          : t('No {{what}} in this window', { what: noun[1] })
      }
      hint={t('Widen the window, or refresh.')}
      action={
        widen && (
          <Button onClick={() => store.setWindow({ preset: widen.value })}>
            {presetLabel(widen.value)}
          </Button>
        )
      }
    />
  );

  const drillCards = useMemo(() => {
    const f = store.facets;
    const total = store.totals?.count ?? 0;
    if (!f || !total) return [];
    const sum = (vs: { count: number }[]) =>
      Math.min(
        total,
        vs.reduce((n, v) => n + v.count, 0),
      );
    const cards = [
      { key: 'service', name: 'service.name', carried: sum(f.services) },
      { key: 'operation', name: 'span.name', carried: sum(f.spanNames) },
      { key: 'status', name: 'status.code', carried: sum(f.statusCodes) },
      { key: 'kind', name: 'span.kind', carried: sum(f.spanKinds) },
      // resource keys the page names as fields (Environment, Pod)
      ...(f.attributeKeys?.resource ?? [])
        .filter(
          (a) =>
            RES_FIELD[a.key] &&
            RES_FIELD[a.key] !== 'service' &&
            (RES_FIELD[a.key] !== 'env' || a.key === store.envKey),
        )
        .map((a) => ({
          key: RES_FIELD[a.key]!,
          name: a.key,
          carried: Math.min(total, a.count),
        })),
      ...store.attributeKeys.map((a) => ({
        key: `${a.scope === 'span' ? 'attr' : 'res'}.${a.key}`,
        name: a.key,
        carried: Math.min(total, a.count),
      })),
    ];
    return cards.sort(
      (a, b) => b.carried - a.carried || a.name.localeCompare(b.name),
    );
  }, [store.facets, store.totals, store.attributeKeys, store.envKey]);

  const rows: TraceRow[] = traces
    ? store.pageTraces.map((trace) => ({ kind: 'trace', trace }))
    : store.pageSpans.map((s) => ({ kind: 'span', span: s }));
  const withRail = !phone;

  return (
    <ValueSourceContext.Provider value={valueSource}>
      <PageCard title={t('Traces')} split>
        {!phone && (
          <EntryField
            taken={[]}
            onPick={pickEntry}
            hasRules={ruleCount > 0}
            entries={[...viewEntries, ...entries]}
            placeholder={traces ? t('Search traces') : t('Search spans')}
            after={typePill}
            freeText={nameSearch}
          />
        )}

        {!phone && store.rules.length > 0 && store.view ? (
          <SegmentIndicator
            kind="view"
            name={store.view.name}
            rules={sentence()}
            icon={<Bookmark size={15} />}
            count={store.total}
            countText={`${fmtCount(store.total)} ${store.total === 1 ? noun[0] : noun[1]}`}
            byline={
              viewOwner && (
                <Tooltip title={viewOwner.full}>
                  <span>{viewOwner.label}</span>
                </Tooltip>
              )
            }
            edited={store.viewEdited}
            expanded={viewOpen}
            onToggle={() => setViewOpen((o) => !o)}
            onClear={store.clearRules}
            saving={store.viewSaving}
            onSaveChanges={
              store.canEditView
                ? () =>
                    store
                      .updateView()
                      .catch(() => toast.error(t("Couldn't save the view")))
                : undefined
            }
            onDelete={
              store.canEditView
                ? () =>
                    store
                      .deleteView()
                      .catch(() => toast.error(t("Couldn't delete the view")))
                : undefined
            }
            onSaveAsNew={() => setNaming(true)}
          >
            <PagePanel spills>{filters}</PagePanel>
          </SegmentIndicator>
        ) : (
          !phone && filters && <PagePanel spills>{filters}</PagePanel>
        )}

        <div
          ref={holdRef}
          className="m-hold-below"
          onPointerDownCapture={hold}
          onKeyDownCapture={hold}
        >
          <PagePanel>
            <div
              className={`m-logs${store.railOpen ? '' : ' m-logs--rail-hidden'}${railDragging ? ' is-resizing' : ''}`}
              style={
                {
                  '--m-logs-rail-w': `${store.railWidth}px`,
                  '--m-logs-rail-cur':
                    store.railOpen && withRail ? `${store.railWidth}px` : '0px',
                } as CSSProperties
              }
            >
              {!phone && (
                <div
                  className="m-logs__railbox"
                  {...(!store.railOpen
                    ? { inert: true, 'aria-hidden': true }
                    : {})}
                >
                  <div className="m-logs__railfill">{rail}</div>
                </div>
              )}
              {withRail && (
                <PaneHandle
                  className="m-logs__handle"
                  open={store.railOpen}
                  width={store.railWidth}
                  min={180}
                  max={420}
                  closeBelow={120}
                  onWidth={store.setRailWidth}
                  onOpen={store.setRail}
                  onDragging={setRailDragging}
                  name={t('the facets')}
                />
              )}
              <div className="m-logs__main">
                {withRail && !store.railOpen && (
                  <div className="m-logs__edge">
                    <span className="m-logs__edge-show">
                      <IconButton
                        icon={<PanelLeftOpen size={14} />}
                        label={t('Show the facets')}
                        variant="ghost"
                        size="xs"
                        onClick={() => store.setRail(true)}
                      />
                    </span>
                  </div>
                )}
                <div className="m-logs__bar">
                  <span className="m-logs__bar-legend">
                    <Segmented
                      ariaLabel={t('Rows are')}
                      value={store.mode}
                      onChange={(v) => store.setMode(v as 'traces' | 'spans')}
                      options={[
                        {
                          value: 'traces',
                          label: t('Traces'),
                          title: t(
                            'One row per trace: the request that started it',
                          ),
                        },
                        {
                          value: 'spans',
                          label: t('Spans'),
                          title: t('Every span of every trace'),
                        },
                      ]}
                    />
                  </span>
                  <span className="m-logs__headend">
                    <ViewSwitch<'data' | 'drill'>
                      ariaLabel={t('Display as')}
                      value={store.display}
                      onChange={store.setDisplay}
                      options={[
                        {
                          value: 'data',
                          label: t('Data'),
                          icon: <Table2 size={15} />,
                        },
                        {
                          value: 'drill',
                          label: t('Drilldown'),
                          icon: <LayoutGrid size={15} />,
                        },
                      ]}
                    />
                    {windowControl}
                    <RefreshControl
                      every={store.refreshEvery}
                      paused={store.paused}
                      choices={REFRESH_CHOICES}
                      onEvery={store.setRefresh}
                      onPause={store.setPaused}
                      onRefresh={() =>
                        relative
                          ? void store.run()
                          : store.setWindow({ preset: DEFAULT_TRACE_PRESET })
                      }
                      refreshLabel={
                        relative
                          ? undefined
                          : t('Back to {{label}}, refreshed', {
                              label: presetLabel(DEFAULT_TRACE_PRESET),
                            })
                      }
                      unavailable={
                        relative
                          ? undefined
                          : t(
                              'A custom range has an end, so there is nothing new to load. Pick a preset to auto-refresh.',
                            )
                      }
                    />
                    <IconButton
                      icon={<ChartColumn size={15} />}
                      label={
                        store.chartOpen
                          ? t('Hide the charts')
                          : t('Show the charts')
                      }
                      pressed={store.chartOpen}
                      onClick={() => store.setChartOpen(!store.chartOpen)}
                    />
                    {displayControl}
                  </span>
                </div>
                {store.chartOpen &&
                  (store.signalsFailed ? (
                    <div className="m-logs__chart m-logs__chart--fail">
                      <span>
                        {t(
                          "The charts didn't load. The list below is complete.",
                        )}
                      </span>
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={() => store.retryPart('signals')}
                      >
                        {t('Try again')}
                      </Button>
                    </div>
                  ) : store.totals ? (
                    <TraceSignals
                      percentiles={caps.percentiles}
                      buckets={store.buckets}
                      step={store.step}
                      total={store.totals}
                      noun={noun}
                      onWindow={(from, to) =>
                        store.narrowWindow(clampWindow(from, to))
                      }
                      onSlower={store.slowerThan}
                      slowActive={store.slowActive}
                      onSlowOff={store.clearSlower}
                      codeActive={store.codeActive}
                      onCode={store.toggleCode}
                      back={
                        zoomBack
                          ? { label: backLabel, onBack: store.zoomOut }
                          : undefined
                      }
                      withDate={withDate}
                      zone={zone}
                    />
                  ) : (
                    <div
                      className="m-trc-signals m-trc-signals--wait"
                      role="status"
                      aria-label={t('Loading the charts')}
                    />
                  ))}
                {/* a different table rises into place; a filter or a sort does not move */}
                <div
                  key={`${store.mode}|${store.family}|${store.grouped}`}
                  className="m-step-in m-trc-answer"
                >
                  {store.loading || store.settling ? (
                    <SkeletonRows rows={8} />
                  ) : listEmpty ? (
                    empty
                  ) : store.display === 'drill' ? (
                    <LogDrilldown
                      cards={drillCards}
                      total={
                        store.totals?.count ??
                        Math.max(store.total, store.loadedCount)
                      }
                      valuesOf={store.facetValuesOf}
                      onShown={store.loadFacetValues}
                      epoch={store.fetchSeq}
                      termState={store.termState}
                      onTerm={store.setTerm}
                      rules={store.ruleList}
                      labelOf={(k) => traceKeyLabel(t, k)}
                      rowsText={(n) => `${n} ${noun[1]}`}
                      scope={
                        store.drillKey
                          ? {
                              key: store.drillKey,
                              label: traceKeyLabel(t, store.drillKey),
                              onClear: () => store.setDrillKey(null),
                            }
                          : undefined
                      }
                      noExclude={caps.excludeOperation ? [] : ['operation']}
                    />
                  ) : store.grouped && store.operations ? (
                    <OperationsTable
                      operations={store.operations}
                      family={store.family}
                      columns={store.operationColumns}
                      added={store.addedColumns.filter((k) =>
                        store.columns.includes(k),
                      )}
                      onOpen={store.openOperation}
                      spans={store.operationSpans}
                      page={store.page}
                      pageSize={store.pageSize}
                      onPage={store.setPage}
                      onPageSize={(n) => setRowsPerPage(n)}
                    />
                  ) : (
                    <>
                      {store.pageLoading ? (
                        <SkeletonRows rows={Math.min(store.pageSize, 12)} />
                      ) : (
                        <TraceTable
                          sortable={caps.sort ? undefined : []}
                          rows={rows}
                          withDate={withDate}
                          zone={zone}
                          columns={store.columns}
                          family={traces ? 'all' : store.family}
                          familyOff={store.familyOff}
                          openId={store.openId}
                          onOpen={(id, sp) => store.open(id, sp ?? null)}
                          sort={store.sort}
                          onSort={(key, desc) =>
                            store.setSort(
                              key
                                ? {
                                    key: key as
                                      | 'start'
                                      | 'duration'
                                      | 'status'
                                      | 'service',
                                    desc,
                                  }
                                : null,
                            )
                          }
                          baselines={store.baselines}
                        />
                      )}
                      <ListFooter
                        locale="en-US"
                        fit="traces"
                        page={store.page}
                        pageSize={store.pageSize}
                        total={store.pagerTotal}
                        noun={(count, n) =>
                          traces
                            ? t('{{n}} traces', {
                                count,
                                n: store.totalKnown
                                  ? n
                                  : `${fmtCount(store.loadedCount)}+`,
                              })
                            : t('{{n}} spans', {
                                count,
                                n: store.totalKnown
                                  ? n
                                  : `${fmtCount(store.loadedCount)}+`,
                              })
                        }
                        onPage={store.setPage}
                        onPageSize={(n) => setRowsPerPage(n)}
                      />
                    </>
                  )}
                </div>
              </div>
            </div>
          </PagePanel>
        </div>
      </PageCard>
      <TraceDrawer
        openId={store.openId}
        // the last trace stays out of the header while the next one loads
        trace={store.openTrace?.id === store.openId ? store.openTrace : null}
        loading={store.traceLoading}
        missing={store.traceMissing}
        loadFailed={store.traceFailed}
        onRetry={store.retryTrace}
        spanId={store.spanId}
        onSelectSpan={store.selectSpan}
        onClose={() => store.open(null)}
        onPrev={store.canStep.prev ? () => store.stepTrace(-1) : undefined}
        onNext={store.canStep.next ? () => store.stepTrace(1) : undefined}
        position={store.position}
        onPlay={play}
        onOpenLogs={caps.logsByTraceId ? openLogs : undefined}
        rules={store.ruleList}
        onTerm={termBehind}
        onSlower={slowerBehind}
        canFilter={canFilter}
        traceRows={caps.traceRows}
        baselines={store.baselines}
        logs={store.traceLogs}
        logsNear={store.logsNear}
        zone={zone}
      />
      <SaveViewDialog
        open={naming}
        onCancel={() => setNaming(false)}
        onSave={(name, shared) => {
          setNaming(false);
          store
            .saveView(name, shared)
            .catch(() => toast.error(t("Couldn't save the view")));
        }}
      />
    </ValueSourceContext.Provider>
  );
}

export default observer(TracesPage);
