import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/actions/dropdown-menu';
import { DisplayShell } from '@/ui/filters/DisplayMenu';
import { Segmented } from '@/ui/inputs/toggle-group';
import {
  ChartGantt,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Flame,
  ListFilter,
  Palette,
  Search,
  Table2,
  X,
} from 'lucide-react';
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  EntryField,
  FilterBar,
  buildFilterEditor,
  useLocalTarget,
} from 'Shared/FilterEditor';
import { ValueSourceContext } from 'Shared/FilterEditor/data';

import { FlameGraph } from './FlameGraph';
import { SpanDrawer } from './SpanDrawer';
import { SpanTable } from './SpanTable';
import { Waterfall } from './Waterfall';
import {
  type Baselines,
  COLOR_BY_LABEL,
  type ColorBy,
  DEFAULT_SPAN_TABLE_COLUMNS,
  SPAN_FIELD_COLUMNS,
  type TraceRule,
  WATERFALL_COLUMN_KEYS,
  ancestorsOf,
  inTraceCatalogue,
  inTraceValues,
  ruleAsks,
  siblingGroups,
  spanHues,
  spanMap,
  spanOk,
  subtreeOf,
  traceAttributeKeys,
  traceExtent,
  traceFilter,
  traceKeyLabel,
  waterRows,
} from './traces-logic';
import {
  type Trace,
  type TraceLogLine,
  fmtCount,
  fmtDuration,
} from './traces-model';

export interface TraceExplorerProps {
  trace: Trace;
  critical: ReadonlySet<string>;
  /** the span on screen */
  spanId: string;
  onSelectSpan: (id: string) => void;
  onOpenLogs?: (traceId: string) => void;
  /** the list's search behind the trace: a span's Filter by, Exclude and
      "this long or more" filter it, as the trace's head does */
  outer: {
    rules: readonly TraceRule[];
    onTerm: (
      key: string,
      value: string,
      operator: 'is' | 'isNot',
      on: boolean,
    ) => void;
    onSlower: (ms: number) => void;
    canFilter: (key: string, op: 'is' | 'isNot', fromRoot: boolean) => boolean;
  };
  baselines: Baselines;
  logs: readonly TraceLogLine[];
  logsNear: (signal: AbortSignal) => Promise<TraceLogLine[]>;
  zone: string;
}

type View = 'waterfall' | 'flame' | 'spans';
const ONLY_KEY = '__or_trc_only_matches';
const read = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* the choice then lasts this visit */
  }
};
/** a catalogue key as a column of a view, or none */
const FIELD_COLUMN: Record<string, string> = {
  service: 'service',
  kind: 'kind',
  type: 'type',
  operation: 'name',
  status: 'status',
  spanid: 'spanId',
  'attr.http.response.status_code': 'code',
};
const columnKey = (key: string) =>
  FIELD_COLUMN[key] ?? (key.startsWith('attr.') ? key.slice(5) : null);

/** "Match 2 of 7", back and forward */
function Stepper({
  label,
  ids,
  selected,
  onSelect,
}: {
  label: string;
  ids: readonly string[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const at = ids.indexOf(selected);
  const go = (d: 1 | -1) =>
    onSelect(
      ids[
        at < 0
          ? d === 1
            ? 0
            : ids.length - 1
          : (at + d + ids.length) % ids.length
      ],
    );
  return (
    <span className="m-trc-step">
      <span className="m-trc-step__text">
        {label}{' '}
        <b>
          {at < 0
            ? ids.length
            : t('{{at}} of {{n}}', { at: at + 1, n: ids.length })}
        </b>
      </span>
      <IconButton
        icon={<ChevronUp size={13} />}
        label={t('Previous match')}
        variant="ghost"
        size="xs"
        onClick={() => go(-1)}
      />
      <IconButton
        icon={<ChevronDown size={13} />}
        label={t('Next match')}
        variant="ghost"
        size="xs"
        onClick={() => go(1)}
      />
    </span>
  );
}

/**
 * One trace, three ways, one selection: Waterfall, Flame graph and Spans share
 * the selected span and its pane, the search, the colours and the focus. The
 * search is the list's own over this trace's keys; matches stay lit, the rest
 * dim, "Only matches" hides the rest. A span opens under the trace.
 */
export function TraceExplorer({
  trace,
  critical,
  spanId,
  onSelectSpan,
  onOpenLogs,
  outer,
  baselines,
  logs,
  logsNear,
  zone,
}: TraceExplorerProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<View>('waterfall');
  const [colorBy, setColorBy] = useState<ColorBy>('service');
  const [wfColumns, setWfColumns] = useState<readonly string[]>([]);
  const [tableColumns, setTableColumns] = useState<readonly string[]>(
    DEFAULT_SPAN_TABLE_COLUMNS,
  );
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [focus, setFocus] = useState<string | null>(null);

  /* ── the search inside the trace ──────────────────────────────────── */
  const target = useLocalTarget([], 'and');
  const editor = buildFilterEditor(target);
  const rules = useMemo<TraceRule[]>(
    () =>
      target.filters.map((f) => ({
        name: f.name,
        operator: f.operator ?? 'is',
        value: (f.value ?? []).map(String),
      })),
    [target.filters],
  );
  // a button until it is wanted; it grows into the field and folds back
  const [searchOpen, setSearchOpen] = useState(false);
  const [only, setOnlyState] = useState(() => read(ONLY_KEY) === '1');
  const setOnly = (o: boolean) => {
    setOnlyState(o);
    write(ONLY_KEY, o ? '1' : '0');
  };
  const entries = useMemo(() => inTraceCatalogue(t, trace), [t, trace]);
  const values = useMemo(
    () => ({
      options: async (filter: { entry: { name: string } }, q: string) => {
        const list = inTraceValues(trace, rules, filter.entry.name, q);
        const top = list.reduce((m, v) => Math.max(m, v.count), 0);
        return list.map((v) => ({
          value: v.value,
          label: v.value,
          share: top ? v.count / top : undefined,
        }));
      },
      shareLabel: (pct: number) => t('{{pct}}% of the top value', { pct }),
    }),
    [trace, rules, t],
  );
  const anyField = {
    label: t('Any field contains'),
    onPick: (text: string) =>
      target.add({
        ...traceFilter('any', traceKeyLabel(t, 'any')),
        value: [text],
      }),
  };

  /* ── the span's pane ──────────────────────────────────────────────── */
  const [full, setFull] = useState(false);
  const [paneOpen, setPaneOpen] = useState(true);
  const host = useRef<HTMLDivElement>(null);
  const [boxH, setBoxH] = useState(560);
  // as tall as the window leaves it
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return undefined;
    let sc: HTMLElement | null = el.parentElement;
    while (sc && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY))
      sc = sc.parentElement;
    const measure = () => {
      const top = sc
        ? el.getBoundingClientRect().top -
          sc.getBoundingClientRect().top +
          sc.scrollTop
        : 0;
      setBoxH(
        Math.max(416, (sc?.clientHeight ?? window.innerHeight) - top - 24),
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (sc) ro.observe(sc);
    return () => ro.disconnect();
  }, []);

  // another trace starts fresh
  const [seen, setSeen] = useState(trace.id);
  if (seen !== trace.id) {
    setSeen(trace.id);
    setCollapsed(new Set());
    setOpenGroups(new Set());
    setFocus(null);
    setFull(false);
    setPaneOpen(true);
  }
  const clearSearch = target.clear;
  useEffect(() => clearSearch(), [trace.id]);

  const groups = useMemo(() => siblingGroups(trace), [trace]);
  const hues = useMemo(() => spanHues(trace, colorBy), [trace, colorBy]);
  const scope = useMemo(
    () => (focus ? subtreeOf(trace, focus) : trace.spans),
    [trace, focus],
  );
  const extent = useMemo(
    () =>
      focus
        ? {
            from: Math.min(...scope.map((s) => s.start)),
            to: Math.max(...scope.map((s) => s.start + s.duration)),
          }
        : traceExtent(trace),
    [trace, focus, scope],
  );
  const allRows = useMemo(
    () => waterRows(trace, collapsed, { root: focus, openGroups, groups }),
    [trace, collapsed, focus, openGroups, groups],
  );
  const span = trace.spans.find((s) => s.spanId === spanId) ?? trace.root;
  const focused = focus
    ? trace.spans.find((s) => s.spanId === focus)
    : undefined;

  const asking = rules.filter(ruleAsks);
  const searching = asking.length > 0;
  const matchIds = useMemo(
    () =>
      searching
        ? scope
            .filter((s) => asking.every((r) => spanOk(s, r, trace)))
            .map((s) => s.spanId)
        : [],

    [scope, rules, searching, trace],
  );
  const matches = useMemo(
    () => (searching ? new Set(matchIds) : null),
    [matchIds, searching],
  );
  // only the matches, and what they hang from: the tree still reads
  const rows = useMemo(() => {
    if (!only || !matches) return allRows;
    const keep = new Set(matchIds);
    const by = spanMap(trace);
    for (const id of matchIds)
      for (const a of ancestorsOf(trace, id, by)) keep.add(a);
    return allRows.filter(
      (r) =>
        keep.has(r.span.spanId) || r.group?.some((m) => keep.has(m.spanId)),
    );
  }, [allRows, only, matches, matchIds, trace]);

  const select = useCallback(
    (id: string) => {
      onSelectSpan(id);
      setPaneOpen(true);
    },
    [onSelectSpan],
  );

  // a selected span is on screen: unfold what hides it, leave a focus it is outside of
  const [shownFor, setShownFor] = useState('');
  if (shownFor !== `${trace.id}:${spanId}`) {
    setShownFor(`${trace.id}:${spanId}`);
    const above = ancestorsOf(trace, spanId);
    if (focus && focus !== spanId && !above.includes(focus)) setFocus(null);
    if (above.some((id) => collapsed.has(id)))
      setCollapsed(new Set([...collapsed].filter((id) => !above.includes(id))));
    for (const [id, members] of groups)
      if (members.some((m) => m.spanId === spanId) && !openGroups.has(id))
        setOpenGroups(new Set([...openGroups, id]));
  }

  const flip = (set: ReadonlySet<string>, id: string) => {
    const n = new Set(set);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  };
  const onFocus = (id: string | null) => {
    setFocus(id === trace.root.spanId ? null : id);
    if (id) select(id);
  };

  const parents = useMemo(() => {
    const ids = new Set(trace.spans.map((s) => s.spanId));
    return [
      ...new Set(
        trace.spans
          .map((s) => s.parentId)
          .filter((p): p is string => !!p && ids.has(p)),
      ),
    ];
  }, [trace]);
  const allFolded =
    parents.length > 0 &&
    parents.every(
      (id) => collapsed.has(id) || id === (focus ?? trace.root.spanId),
    );

  // the columns: Fields as pills, this trace's attributes behind the search
  const columns = view === 'spans' ? tableColumns : wfColumns;
  const setColumns = view === 'spans' ? setTableColumns : setWfColumns;
  const defaults = view === 'spans' ? DEFAULT_SPAN_TABLE_COLUMNS : [];
  const fieldChoices = SPAN_FIELD_COLUMNS.filter(
    (c) => view === 'spans' || WATERFALL_COLUMN_KEYS.includes(c.key),
  );
  const attrKeys = useMemo(() => traceAttributeKeys(trace), [trace]);
  const added = columns.filter(
    (k) => !SPAN_FIELD_COLUMNS.some((c) => c.key === k),
  );
  const changed =
    columns.length !== defaults.length ||
    columns.some((k, i) => defaults[i] !== k);
  const toggleColumn = (k: string) =>
    setColumns(
      columns.includes(k) ? columns.filter((c) => c !== k) : [...columns, k],
    );
  // a value's "Add column": the view on screen, when it can show that key
  const columnOf = useCallback(
    (key: string) => {
      const k = columnKey(key);
      if (!k || view === 'flame') return undefined;
      const isField = SPAN_FIELD_COLUMNS.some((c) => c.key === k);
      if (isField && view === 'waterfall' && !WATERFALL_COLUMN_KEYS.includes(k))
        return undefined;
      return {
        on: columns.includes(k),
        onToggle: () =>
          setColumns(
            columns.includes(k)
              ? columns.filter((c) => c !== k)
              : [...columns, k],
          ),
      };
    },
    [view, columns, setColumns],
  );

  // ↑ / ↓ in the pane: the rows as they are drawn
  const order = useMemo(
    () =>
      view === 'waterfall'
        ? rows.map((r) => r.span.spanId)
        : (matches && view === 'spans'
            ? scope.filter((s) => matches.has(s.spanId))
            : scope
          ).map((s) => s.spanId),
    [view, rows, scope, matches],
  );
  const at = order.indexOf(spanId);

  return (
    <ValueSourceContext.Provider value={values as any}>
      <div
        ref={host}
        className={`m-trc-split is-rows${full ? ' is-full' : ''}`}
        style={{ '--m-trc-h': `${boxH}px` } as CSSProperties}
      >
        <div
          className="m-trc-main"
          {...(full ? { inert: true, hidden: true } : {})}
        >
          <div className="m-trc-bar">
            <Segmented<View>
              ariaLabel={t('How to read the trace')}
              value={view}
              onChange={setView}
              options={[
                {
                  value: 'waterfall',
                  label: t('Waterfall'),
                  icon: <ChartGantt size={14} />,
                },
                {
                  value: 'flame',
                  label: t('Flame graph'),
                  icon: <Flame size={14} />,
                },
                {
                  value: 'spans',
                  label: t('Spans'),
                  icon: <Table2 size={14} />,
                },
              ]}
            />
            {searchOpen || target.filters.length > 0 ? (
              <span
                className={`m-trc-bar__search${searchOpen ? ' is-growing' : ''}`}
              >
                <EntryField
                  taken={[]}
                  onPick={(e) => editor.onAdd(e)}
                  hasRules={target.filters.length > 0}
                  entries={entries}
                  placeholder={t('Search spans')}
                  inline
                  autoFocus={searchOpen}
                  onClose={() => setSearchOpen(false)}
                  freeText={anyField}
                />
              </span>
            ) : (
              <IconButton
                icon={<Search size={15} />}
                label={t('Search spans')}
                variant="ghost"
                onClick={() => setSearchOpen(true)}
              />
            )}
            {searching &&
              (matchIds.length > 0 ? (
                <>
                  {view !== 'spans' && (
                    <Stepper
                      label={t('Match')}
                      ids={matchIds}
                      selected={spanId}
                      onSelect={select}
                    />
                  )}
                  {view === 'waterfall' && (
                    <IconButton
                      icon={<ListFilter size={14} />}
                      label={
                        only
                          ? t(
                              'Showing only the spans that match, and what they hang from',
                            )
                          : t('Show only the spans that match')
                      }
                      variant="ghost"
                      pressed={only}
                      onClick={() => setOnly(!only)}
                    />
                  )}
                </>
              ) : (
                <span className="m-trc-muted m-trc-step__text">
                  {t('No span matches')}
                </span>
              ))}
            <span className="m-trc-bar__end">
              {view !== 'spans' && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton
                      icon={<Palette size={14} />}
                      label={t('Colored by {{what}}', {
                        what: t(COLOR_BY_LABEL[colorBy]).toLowerCase(),
                      })}
                      pressed={colorBy !== 'service'}
                    />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="m-trc-menu">
                    <div className="m-trc-menu__label">{t('Color by')}</div>
                    {(Object.keys(COLOR_BY_LABEL) as ColorBy[]).map((k) => (
                      <DropdownMenuItem
                        key={k}
                        onSelect={() => setColorBy(k)}
                        className={k === colorBy ? 'is-picked' : undefined}
                      >
                        <span className="m-trc-menu__name">
                          {t(COLOR_BY_LABEL[k])}
                        </span>
                        {k === colorBy && (
                          <Check size={14} aria-label={t('Selected')} />
                        )}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <div className="m-trc-menu__label">
                      {colorBy === 'service'
                        ? t('Services in this trace')
                        : colorBy === 'kind'
                          ? t('Kinds in this trace')
                          : t('Statuses in this trace')}
                    </div>
                    <div
                      className="m-trc-key"
                      role="group"
                      aria-label={t('What the colours mean')}
                    >
                      {hues.key.map((k) => (
                        <span key={k.label} className="m-trc-share__key">
                          <span
                            className="m-trc-share__dot"
                            style={{ background: k.color }}
                            aria-hidden="true"
                          />
                          {k.label}
                        </span>
                      ))}
                    </div>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {view !== 'flame' && (
                <DisplayShell
                  label={t('Columns')}
                  rows={[]}
                  fields={[
                    ...fieldChoices.map((c) => ({
                      value: c.key,
                      label: t(c.label),
                      on: columns.includes(c.key),
                    })),
                    ...added.map((k) => ({ value: k, label: k, on: true })),
                  ]}
                  onToggleField={toggleColumn}
                  moreFields={attrKeys
                    .filter((a) => !columns.includes(a.key))
                    .map((a) => ({
                      value: a.key,
                      label: a.key,
                      hint: t('{{n}} of {{total}} spans', {
                        n: fmtCount(a.count),
                        total: fmtCount(trace.spans.length),
                      }),
                      group: t('Attributes'),
                    }))}
                  changeCount={changed ? 1 : 0}
                  onReset={() => setColumns(defaults)}
                />
              )}
              {view === 'waterfall' && parents.length > 1 && (
                <IconButton
                  icon={
                    allFolded ? (
                      <ChevronsUpDown size={14} />
                    ) : (
                      <ChevronsDownUp size={14} />
                    )
                  }
                  label={allFolded ? t('Expand all') : t('Collapse all')}
                  onClick={() =>
                    setCollapsed(
                      allFolded
                        ? new Set()
                        : new Set(
                            parents.filter(
                              (id) => id !== (focus ?? trace.root.spanId),
                            ),
                          ),
                    )
                  }
                />
              )}
            </span>
          </div>

          {target.filters.length > 0 && (
            <div className="m-trc-rules">
              <FilterBar
                variant="panel"
                editor={editor}
                entries={entries}
                lead={t('Add filter')}
                ariaLabel={t('Search inside the trace')}
              />
            </div>
          )}

          {focused && (
            <div className="m-trc-note">
              <span className="m-trc-focus">
                {t('Focused on')} <b>{focused.name}</b>
                <span className="m-trc-muted">
                  {t('{{n}} of {{total}} spans · {{d}}', {
                    n: scope.length,
                    total: trace.spans.length,
                    d: fmtDuration(focused.duration),
                  })}
                </span>
                <Button
                  variant="subtle"
                  size="sm"
                  onClick={() => onFocus(null)}
                >
                  <X size={13} />
                  {t('Show the whole trace')}
                </Button>
              </span>
            </div>
          )}

          <div
            className={`m-trc-views${(view === 'waterfall' ? rows.length : scope.length) > 20 ? ' is-long' : ''}`}
          >
            {view === 'waterfall' && (
              <Waterfall
                trace={trace}
                rows={rows}
                extent={extent}
                critical={critical}
                hueOf={hues.of}
                selected={spanId}
                onSelect={select}
                collapsed={collapsed}
                onToggle={(id) => setCollapsed((c) => flip(c, id))}
                openGroups={openGroups}
                onToggleGroup={(id) => setOpenGroups((g) => flip(g, id))}
                matches={matches}
                columns={wfColumns}
                onFocus={onFocus}
              />
            )}
            {view === 'flame' && (
              <FlameGraph
                trace={trace}
                root={focus}
                extent={extent}
                critical={critical}
                hueOf={hues.of}
                selected={spanId}
                onSelect={select}
                matches={matches}
                onFocus={onFocus}
              />
            )}
            {view === 'spans' && (
              <SpanTable
                trace={trace}
                spans={
                  matches ? scope.filter((s) => matches.has(s.spanId)) : scope
                }
                columns={tableColumns}
                hueOf={hues.of}
                selected={spanId}
                onSelect={select}
              />
            )}
          </div>
        </div>
        <SpanDrawer
          trace={trace}
          span={paneOpen ? span : null}
          dock={{
            onClose: () => {
              setPaneOpen(false);
              setFull(false);
            },
            width: 480,
            onWidth: () => undefined,
            max: 1200,
            full,
            onFull: setFull,
            placement: 'below',
            embedded: true,
          }}
          rules={outer.rules}
          onTerm={outer.onTerm}
          canFilter={outer.canFilter}
          columnOf={columnOf}
          hueOf={hues.of}
          onSlower={outer.onSlower}
          onOpenLogs={onOpenLogs}
          onSelectSpan={select}
          onPrev={at > 0 ? () => select(order[at - 1]) : undefined}
          onNext={
            at >= 0 && at < order.length - 1
              ? () => select(order[at + 1])
              : undefined
          }
          focused={focus === span.spanId}
          onFocus={onFocus}
          baselines={baselines}
          logs={logs}
          logsNear={logsNear}
          zone={zone}
        />
      </div>
    </ValueSourceContext.Provider>
  );
}
