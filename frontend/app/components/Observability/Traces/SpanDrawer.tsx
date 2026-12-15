import { CopyButton } from '@/ui/actions/CopyButton';
import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItems,
  DropdownMenuTrigger,
  type MenuItem,
} from '@/ui/actions/dropdown-menu';
import { Chip } from '@/ui/data/Chip';
import { CopyId } from '@/ui/data/CopyId';
import { type Fact, FactStrip } from '@/ui/data/FactStrip';
import {
  type KeyValueGroup,
  type KeyValueItem,
  KeyValueList,
} from '@/ui/data/KeyValueList';
import { JsonTree } from '@/ui/data/json-tree';
import { SearchField } from '@/ui/inputs/SearchField';
import { Segmented } from '@/ui/inputs/toggle-group';
import { DockPane, type DockPaneProps } from '@/ui/layout/DockPane';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/layout/tabs';
import { Tooltip } from '@/ui/overlays/tooltip';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  CornerLeftUp,
  Focus,
  ListFilter,
  ScrollText,
  WrapText,
} from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyWithToast } from 'App/lib/use-copy';

import { lineStamp } from '../logs-logic';
import { buildValueMenu } from '../valueMenu';
import {
  type Baselines,
  CODE_KEY,
  type HttpPart,
  type SpanField,
  type TraceRule,
  ancestorsOf,
  otelSpanRow,
  selfTime,
  slowWords,
  spanFields,
  spanFixedFields,
  spanHttp,
  spanType,
  tabCount,
  termState,
} from './traces-logic';
import {
  KIND_LABEL,
  STATUS_LABEL,
  type Span,
  type Trace,
  type TraceLogLine,
  fmtCount,
  fmtDuration,
} from './traces-model';

export interface SpanDrawerProps {
  trace: Trace;
  span: Span | null;
  dock: Pick<
    DockPaneProps,
    | 'onClose'
    | 'width'
    | 'onWidth'
    | 'max'
    | 'full'
    | 'onFull'
    | 'placement'
    | 'embedded'
  >;
  /** the rules a value's menu reads and writes: the list's, behind the drawer */
  rules: readonly TraceRule[];
  onTerm: (
    key: string,
    value: string,
    operator: 'is' | 'isNot',
    on: boolean,
  ) => void;
  /** the list behind can filter by this key (and leave it out), for a value
      of the trace's root span or of another one */
  canFilter: (key: string, op: 'is' | 'isNot', fromRoot: boolean) => boolean;
  /** the view on screen can show this key as a column */
  columnOf: (key: string) => { on: boolean; onToggle: () => void } | undefined;
  onOpenLogs?: (traceId: string) => void;
  onSelectSpan: (id: string) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onSlower?: (ms: number) => void;
  hueOf?: (s: Span) => string;
  focused: boolean;
  onFocus: (id: string | null) => void;
  baselines: Baselines;
  /** the lines that carry the trace id */
  logs: readonly TraceLogLine[];
  /** what the trace's services wrote while it ran, five seconds either side */
  logsNear: (signal: AbortSignal) => Promise<TraceLogLine[]>;
  zone: string;
}

type Tab = 'attributes' | 'request' | 'response' | 'events' | 'logs' | 'raw';
type Correlate = 'trace' | 'time';

/**
 * One span, docked under the trace: a line that stays while the rest scrolls
 * (depth, name, status, duration, id), facts in the order someone debugging
 * asks, and tabs only when they hold something. Every value opens one menu:
 * Filter by, Exclude, Copy value, Add column; a filter goes to the list.
 */
export function SpanDrawer({
  trace,
  span,
  dock,
  rules,
  onTerm,
  canFilter,
  columnOf,
  onOpenLogs,
  onSelectSpan,
  onPrev,
  onNext,
  onSlower,
  hueOf,
  focused,
  onFocus,
  baselines,
  logs,
  logsNear,
  zone,
}: SpanDrawerProps) {
  const { t } = useTranslation();
  const [picked, setTab] = useState<Tab>('request');
  const [correlate, setCorrelate] = useState<Correlate>('trace');
  const [wrap, setWrap] = useState(true);
  const [httpQuery, setHttpQuery] = useState('');
  const [attrQuery, setAttrQuery] = useState('');
  const [rawQuery, setRawQuery] = useState('');
  const [eventQuery, setEventQuery] = useState('');
  const [near, setNear] = useState<{
    id: string;
    lines: TraceLogLine[] | null;
    failed?: boolean;
  } | null>(null);

  useEffect(() => {
    if (correlate !== 'time' || near?.id === trace.id) return undefined;
    const controller = new AbortController();
    logsNear(controller.signal).then(
      (lines) => setNear({ id: trace.id, lines }),
      (e) => {
        if (e?.name !== 'AbortError')
          setNear({ id: trace.id, lines: [], failed: true });
      },
    );
    return () => controller.abort();
  }, [correlate, trace.id]);

  const isRoot = span?.spanId === trace.root.spanId;
  const stateOf = (key: string | null, value: string) =>
    key ? termState(rules, key, value) : undefined;
  const menuOf = (
    key: string | null,
    name: string,
    value: string,
    extra?: readonly MenuItem[],
  ) =>
    buildValueMenu(t, {
      filterKey: key && canFilter(key, 'is', isRoot) ? key : null,
      name,
      value,
      state: stateOf(key, value),
      onTerm,
      column: key ? columnOf(key) : undefined,
      extra,
      canExclude: key ? canFilter(key, 'isNot', isRoot) : false,
    });

  // ↑ and ↓ walk the spans as the view draws them
  useEffect(() => {
    if (!span) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (
        e.target instanceof HTMLElement &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) ||
          e.target.closest(
            '[role="menu"], [role="tree"], [role="listbox"], [role="tablist"], [role="group"], [role="radiogroup"], [aria-haspopup]',
          ))
      )
        return;
      if (e.defaultPrevented) return;
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      if (e.key === 'ArrowDown') onNext?.();
      else onPrev?.();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [span, onNext, onPrev]);

  const item = (f: SpanField): KeyValueItem => {
    const k = f.key && !f.multiline ? f.key : null;
    return {
      key: f.name,
      value: f.value,
      tone: f.tone,
      block: f.multiline,
      state: stateOf(k, f.value),
      menu: f.multiline ? undefined : menuOf(k, f.name, f.value),
    };
  };

  const groups: KeyValueGroup[] = useMemo(() => {
    if (!span) return [];
    const { span: own, resource, scope } = spanFields(span);
    return [
      {
        id: 'fields',
        title: t('Fields'),
        items: spanFixedFields(span, trace).map(item),
      },
      { id: 'span', title: t('Span attributes'), items: own.map(item) },
      {
        id: 'resource',
        title: t('Resource attributes'),
        items: resource.map(item),
      },
      { id: 'scope', title: t('Scope'), items: scope.map(item), folded: true },
    ];
  }, [span, trace, rules, columnOf, t]);

  const raw = useMemo(() => (span ? otelSpanRow(span) : null), [span]);
  const byTime = near?.id === trace.id ? near.lines : null;
  const lines = correlate === 'trace' ? logs : (byTime ?? []);
  const http = useMemo(() => (span ? spanHttp(span) : null), [span]);

  if (!span) return null;

  const own =
    correlate === 'trace' ? lines.filter((l) => l.spanId === span.spanId) : [];
  const rest =
    correlate === 'trace'
      ? lines.filter((l) => l.spanId !== span.spanId)
      : lines;
  const exception = span.events.find((e) => e.name === 'exception');
  const excType = exception?.attrs['exception.type'];
  const excMessage = exception?.attrs['exception.message'];
  const failure = excMessage ?? span.statusMessage;
  const slow = slowWords(span, baselines);
  const offset = span.start - trace.start;
  const parent = span.parentId
    ? trace.spans.find((s) => s.spanId === span.parentId)
    : undefined;
  const kids = trace.spans.filter((s) => s.parentId === span.spanId);
  const code = span.attrs['http.response.status_code'];
  const has: Record<Tab, boolean> = {
    request: !!http,
    response: !!http,
    attributes: true,
    raw: true,
    logs: true,
    events: span.events.length > 0,
  };
  const tab = has[picked] ? picked : 'attributes';

  const type = spanType(span);
  const fact = (
    label: string,
    key: string,
    value: string | undefined,
    mono = false,
  ): Fact =>
    value
      ? {
          label,
          value,
          mono,
          title: value,
          menu: menuOf(key, label, value),
          state: stateOf(key, value),
        }
      : { label, value: '', empty: true };
  const selfMs = selfTime(span, kids);
  const ownShare =
    trace.duration > 0 ? Math.min(1, selfMs / trace.duration) : 0;
  const pct =
    ownShare >= 0.995
      ? '100'
      : ownShare < 0.01 && ownShare > 0
        ? '<1'
        : String(Math.round(ownShare * 100));
  const why = failure
    ? [
        excType,
        failure,
        excMessage && span.statusMessage && span.statusMessage !== excMessage
          ? span.statusMessage
          : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';
  const facts: Fact[][] = [
    failure
      ? [
          {
            label: t('Error'),
            value: why,
            title: why,
            tone: 'danger',
            wide: true,
            menu: excType
              ? menuOf('exception', t('Error type'), excType)
              : menuOf('message', t('Status message'), failure),
            state: excType
              ? stateOf('exception', excType)
              : stateOf('message', failure),
          },
        ]
      : [],
    [
      fact(t('Service'), 'service', span.service),
      {
        ...fact(t('Calls'), 'type', type),
        value: span.peer ? `${type} · ${span.peer}` : type,
        title: span.peer ? `${type}, on ${span.peer}` : type,
      },
      fact(t('Kind'), 'kind', t(KIND_LABEL[span.kind])),
    ],
    [
      {
        label: t('Started'),
        value:
          offset <= 0
            ? t('With the trace')
            : t('{{d}} into the trace', { d: fmtDuration(offset) }),
        title: `${lineStamp(span.start, true, zone)} · ${new Date(span.start).toISOString()}`,
      },
      {
        label: t('Self time'),
        value: t('{{d}} · {{pct}}% of the trace', {
          d: fmtDuration(selfMs),
          pct,
        }),
        mono: true,
        title: kids.length
          ? t('Its own work: its duration minus the time its children took')
          : t('It has no children: all of its duration is its own work'),
      },
      parent
        ? {
            label: t('Parent'),
            value: parent.name,
            mono: true,
            title: parent.name,
            menu: menuOf(null, t('Parent'), parent.name, [
              {
                key: 'up',
                icon: <CornerLeftUp size={14} />,
                label: t('Go to the parent'),
                onClick: () => onSelectSpan(parent.spanId),
              },
            ]),
          }
        : span.parentId
          ? {
              label: t('Parent'),
              value: t('Never arrived'),
              tone: 'warning',
              title: t('This span names a parent that is not in the trace'),
            }
          : { label: t('Parent'), value: t('None: the root span') },
    ],
  ];
  const codeExtra: MenuItem[] | undefined =
    code != null
      ? stateOf(CODE_KEY, code) === 'in'
        ? [
            {
              key: 'code',
              icon: <ListFilter size={14} />,
              label: t('Remove filter on status code {{code}}', { code }),
              onClick: () => onTerm(CODE_KEY, code, 'is', false),
            },
          ]
        : [
            {
              key: 'code',
              icon: <ListFilter size={14} />,
              label: (
                <span className="m-logs__menu-pair">
                  {t('Filter by')}{' '}
                  <b>
                    {t('Status code')}: {code}
                  </b>
                </span>
              ),
              onClick: () => onTerm(CODE_KEY, code, 'is', true),
            },
          ]
      : undefined;
  const statusWord = STATUS_LABEL[span.status];

  return (
    <DockPane
      open
      {...dock}
      name={t('the span')}
      leading={
        dock.placement === 'below' ? (
          <Depth trace={trace} span={span} hue={hueOf?.(span)} />
        ) : undefined
      }
      eyebrow={dock.placement === 'below' ? undefined : t('Span')}
      title={span.name}
      brief={
        <>
          <Door
            label={`${t('Status')}: ${t(statusWord)}${code != null ? ` ${code}` : ''}`}
            state={stateOf('status', statusWord)}
            className={`m-trc-door--chip m-trc-door--second${span.status === 'error' ? ' is-error' : ''}`}
            menu={menuOf('status', t('Status'), statusWord, codeExtra)}
          >
            <Chip kind="status" tone="neutral">
              {t(statusWord)}
              {code != null && ` ${code}`}
            </Chip>
          </Door>
          <Door
            label={`${t('Duration')}: ${fmtDuration(span.duration)}${slow ? `, ${slow}` : ''}`}
            menu={[
              ...(onSlower
                ? [
                    {
                      key: 'slower',
                      icon: <ListFilter size={14} />,
                      label: (
                        <span className="m-logs__menu-pair">
                          {t('Filter by')}{' '}
                          <b>
                            {t('Duration: {{d}} or more', {
                              d: fmtDuration(span.duration),
                            })}
                          </b>
                        </span>
                      ),
                      onClick: () => onSlower(span.duration),
                    },
                    { key: 'd', type: 'divider' as const },
                  ]
                : []),
              {
                key: 'copy',
                icon: <Copy size={14} />,
                label: t('Copy value'),
                onClick: () =>
                  void copyWithToast(
                    String(Math.round(span.duration)),
                    t('Copied'),
                  ),
              },
            ]}
          >
            <b className="m-trc-drawer__dur">{fmtDuration(span.duration)}</b>
            {slow && (
              <span
                className="m-trc-drawer__usual"
                title={t(
                  "Against this operation's usual duration, its p50 over the past week",
                )}
              >
                {t('{{x}} usual', { x: slow })}
              </span>
            )}
          </Door>
          <CopyId noun={t('Span')} id={span.spanId} />
        </>
      }
      facts={
        <FactStrip
          ariaLabel={t('About this span')}
          groups={facts}
          columns="minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)"
        />
      }
      headerActions={
        <>
          {(focused || (kids.length > 0 && parent)) && (
            <IconButton
              icon={<Focus size={15} />}
              label={
                focused
                  ? t('Show the whole trace')
                  : t(
                      'Focus: redraw the trace from this span and its {{n}} children',
                      { n: kids.length },
                    )
              }
              variant="ghost"
              pressed={focused}
              onClick={() => onFocus(focused ? null : span.spanId)}
            />
          )}
          <IconButton
            icon={<ChevronUp size={15} />}
            label={t('Previous span (↑)')}
            variant="ghost"
            disabled={!onPrev}
            onClick={onPrev}
          />
          <IconButton
            icon={<ChevronDown size={15} />}
            label={t('Next span (↓)')}
            variant="ghost"
            disabled={!onNext}
            onClick={onNext}
          />
        </>
      }
    >
      <Tabs
        value={tab}
        onValueChange={(v) => setTab(v as Tab)}
        className="m-logs__tabs"
      >
        <TabsList className="m-logs__tablist">
          {has.request && (
            <TabsTrigger value="request">{t('Request')}</TabsTrigger>
          )}
          {has.response && (
            <TabsTrigger value="response">{t('Response')}</TabsTrigger>
          )}
          <TabsTrigger value="attributes">{t('Attributes')}</TabsTrigger>
          <TabsTrigger value="raw">{t('Raw')}</TabsTrigger>
          {has.events && (
            <TabsTrigger value="events">
              {t('Events')}
              <span className="m-trc-tabcount">
                {tabCount(span.events.length)}
              </span>
            </TabsTrigger>
          )}
          <TabsTrigger value="logs">
            {t('Logs')}
            {lines.length > 0 && (
              <span className="m-trc-tabcount">{tabCount(lines.length)}</span>
            )}
          </TabsTrigger>
        </TabsList>
        {http && (
          <TabsContent value="request" className="m-logs__pane">
            <HttpPane
              part={http.request}
              query={httpQuery}
              onQuery={setHttpQuery}
            />
          </TabsContent>
        )}
        {http && (
          <TabsContent value="response" className="m-logs__pane">
            <HttpPane
              part={http.response}
              query={httpQuery}
              onQuery={setHttpQuery}
              status={code}
            />
          </TabsContent>
        )}
        <TabsContent value="attributes" className="m-logs__pane">
          <KeyValueList
            groups={groups}
            query={attrQuery}
            onQuery={setAttrQuery}
          />
        </TabsContent>
        <TabsContent value="events" className="m-logs__pane">
          {span.events.map((e, i) => (
            <section key={i} className="m-trc-event">
              <div className="m-trc-event__head">
                <b>{e.name}</b>
                <span className="m-trc-muted">
                  {t('at +{{d}}', { d: fmtDuration(e.ts - trace.start) })}
                </span>
              </div>
              <KeyValueList
                groups={[
                  {
                    id: `e${i}`,
                    title: t('Attributes'),
                    items: Object.entries(e.attrs).map(([k, v]) => ({
                      key: k,
                      value: v,
                      block: v.includes('\n'),
                      tone:
                        k === 'exception.type'
                          ? ('danger' as const)
                          : undefined,
                    })),
                  },
                ]}
                query={eventQuery}
                onQuery={setEventQuery}
              />
            </section>
          ))}
        </TabsContent>
        <TabsContent value="logs" className="m-logs__pane">
          <div className="m-trc-logs__bar">
            <span className="m-trc-logs__by">
              <Segmented<Correlate>
                ariaLabel={t('Correlate logs by')}
                value={correlate}
                onChange={setCorrelate}
                options={[
                  {
                    value: 'trace',
                    label: t('Trace ID'),
                    title: t('The lines that carry this trace id'),
                  },
                  {
                    value: 'time',
                    label: t('Time'),
                    title: t(
                      "What the trace's services wrote while it ran, five seconds either side",
                    ),
                  },
                ]}
              />
              <span className="m-trc-muted">
                {correlate === 'trace'
                  ? `${own.length > 0 ? `${t('{{n}} from this span', { n: fmtCount(own.length) })} · ` : ''}${t('{{n}} in the trace', { n: fmtCount(lines.length) })}`
                  : byTime
                    ? t('{{n}} while it ran', { n: fmtCount(lines.length) })
                    : t('Loading…')}
              </span>
            </span>
            {lines.length > 0 && (
              <span className="m-trc-logs__tools">
                <IconButton
                  icon={<WrapText size={14} />}
                  label={
                    wrap
                      ? t('Text wrap is on: long lines run on')
                      : t('Text wrap is off: one line each')
                  }
                  variant="ghost"
                  pressed={wrap}
                  onClick={() => setWrap(!wrap)}
                />
                {onOpenLogs && correlate === 'trace' && (
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() => onOpenLogs(trace.id)}
                  >
                    <ScrollText size={13} />
                    {t('Open in Logs')}
                  </Button>
                )}
              </span>
            )}
          </div>
          {lines.length === 0 ? (
            byTime || correlate === 'trace' ? (
              <p className="m-trc-empty">
                {correlate === 'trace'
                  ? t('No log lines carry this trace id.')
                  : near?.failed
                    ? t("The lines didn't load.")
                    : t("The trace's services wrote nothing while it ran.")}
              </p>
            ) : null
          ) : (
            <>
              {own.length > 0 && (
                <LogRows lines={own} wrap={wrap} zone={zone} />
              )}
              {rest.length > 0 && (
                <>
                  {own.length > 0 && (
                    <p className="m-trc-logs__sub">
                      {t('Elsewhere in the trace')}
                    </p>
                  )}
                  <LogRows lines={rest} wrap={wrap} zone={zone} />
                </>
              )}
            </>
          )}
        </TabsContent>
        <TabsContent value="raw" className="m-logs__pane">
          <div className="m-logs__rawbar">
            <SearchField
              size="sm"
              placeholder={t('Search keys and values')}
              value={rawQuery}
              onChange={setRawQuery}
            />
            {raw && (
              <CopyButton
                variant="ghost"
                size="sm"
                text={JSON.stringify(raw, null, 2)}
                label={t('Copy JSON')}
              />
            )}
          </div>
          {raw && <JsonTree value={raw} query={rawQuery} copyable />}
        </TabsContent>
      </Tabs>
    </DockPane>
  );
}

/** a fact that opens the value menu, as a button the size of a small control */
export function Door({
  label,
  menu,
  state,
  className,
  children,
}: {
  label: string;
  menu: readonly MenuItem[];
  state?: 'in' | 'out';
  className?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className={`m-facts__door m-trc-door${state ? ` is-${state}` : ''}${className ? ` ${className}` : ''}`}
          aria-label={t('{{label}}, options', { label })}
          title={label}
        >
          {children}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="m-kv__menu">
        <DropdownMenuItems items={menu} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const DEPTH_MAX = 6;
/** where the span sits in the tree: a guide per level, its colour's mark */
function Depth({
  trace,
  span,
  hue,
}: {
  trace: Trace;
  span: Span;
  hue?: string;
}) {
  const { t } = useTranslation();
  const path = ancestorsOf(trace, span.spanId)
    .map((id) => trace.spans.find((s) => s.spanId === id)?.name)
    .filter((n): n is string => !!n)
    .reverse();
  const depth = path.length;
  const drawn = Math.min(depth, DEPTH_MAX);
  const label =
    depth === 0
      ? t('The first span of the trace')
      : t('Level {{n}} of the trace', { n: depth + 1 });
  return (
    <Tooltip
      title={
        depth === 0
          ? label
          : t('Level {{n}}, under {{path}}', {
              n: depth + 1,
              path: path.join(' › '),
            })
      }
    >
      <span className="m-trc-depth" aria-label={label}>
        {depth > DEPTH_MAX && (
          <span className="m-trc-depth__more">{depth}</span>
        )}
        {Array.from({ length: drawn }, (_, i) => (
          <span
            key={i}
            className={`m-trc-depth__guide${i === drawn - 1 ? ' is-elbow' : ''}`}
            aria-hidden="true"
          />
        ))}
        <span
          className="m-trc-depth__mark"
          style={hue ? { background: hue } : undefined}
          aria-hidden="true"
        />
      </span>
    </Tooltip>
  );
}

function HttpPane({
  part,
  query,
  onQuery,
  status,
}: {
  part: HttpPart;
  query: string;
  onQuery: (q: string) => void;
  status?: string;
}) {
  const { t } = useTranslation();
  const rows = (o: Record<string, string>): KeyValueItem[] =>
    Object.entries(o).map(([k, v]) => ({ key: k, value: v }));
  const groups: KeyValueGroup[] = [
    ...(status != null
      ? [
          {
            id: 'status',
            title: t('Status'),
            items: [
              {
                key: 'http.response.status_code',
                value: status,
                tone:
                  Number(status) >= 500
                    ? ('danger' as const)
                    : Number(status) >= 400
                      ? ('warning' as const)
                      : undefined,
              },
            ],
          },
        ]
      : []),
    ...(part.query
      ? [{ id: 'query', title: t('Query parameters'), items: rows(part.query) }]
      : []),
    { id: 'headers', title: t('Headers'), items: rows(part.headers) },
  ];
  let json: unknown;
  try {
    json =
      part.body?.startsWith('{') || part.body?.startsWith('[')
        ? JSON.parse(part.body)
        : undefined;
  } catch {
    json = undefined;
  }
  return (
    <>
      <KeyValueList
        groups={groups}
        query={query}
        onQuery={onQuery}
        searchPlaceholder={t('Search headers')}
      />
      <section className="m-trc-body">
        <div className="m-trc-body__head">
          <span className="m-trc-logs__sub">{t('Body')}</span>
          {part.body && (
            <CopyButton
              variant="ghost"
              size="sm"
              text={part.body}
              label={t('Copy the body')}
            />
          )}
        </div>
        {part.body == null ? (
          <p className="m-trc-empty">{t('No body was captured.')}</p>
        ) : json !== undefined ? (
          <JsonTree value={json} copyable />
        ) : (
          <pre className="m-trc-body__raw">{part.body}</pre>
        )}
      </section>
    </>
  );
}

const LEVEL_WORD: Record<TraceLogLine['level'], string> = {
  error: 'Error',
  warn: 'Warn',
  info: 'Info',
  debug: 'Debug',
};

function LogRows({
  lines,
  wrap,
  zone,
}: {
  lines: readonly TraceLogLine[];
  wrap: boolean;
  zone: string;
}) {
  const { t } = useTranslation();
  return (
    <div className={`m-trc-logs${wrap ? '' : ' is-nowrap'}`}>
      {lines.map((l) => (
        <div
          key={l.id}
          className={`m-logs__ctx-row is-${l.level} m-trc-logs__row`}
        >
          <span className="m-logs__stamp">{lineStamp(l.ts, false, zone)}</span>
          <span className={`m-trc-logs__lvl is-${l.level}`}>
            {t(LEVEL_WORD[l.level])}
          </span>
          <span className="m-logs__msg">
            <span title={l.message}>{l.message}</span>
          </span>
        </div>
      ))}
    </div>
  );
}
