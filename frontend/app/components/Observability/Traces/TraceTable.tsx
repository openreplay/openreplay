import { type Column, DataTable, type TableSort } from '@/ui/data/table';
import { Tooltip } from '@/ui/overlays/tooltip';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';

import { BUILT_IN_COLUMNS } from 'App/mstore/otelTracesStore';

import { lineStamp } from '../logs-logic';
import {
  type Baselines,
  FAMILY_SPAN_COLUMNS,
  type SpanFamily,
  slowWords,
  spanValue,
  traceKeyLabel,
} from './traces-logic';
import {
  KIND_LABEL,
  type Span,
  type TraceSummary,
  fmtDuration,
} from './traces-model';

export type TraceRow =
  { kind: 'trace'; trace: TraceSummary } | { kind: 'span'; span: Span };

export interface TraceTableProps {
  rows: readonly TraceRow[];
  withDate: boolean;
  zone: string;
  columns: readonly string[];
  openId: string | null;
  onOpen: (traceId: string, spanId?: string) => void;
  sort: TableSort | null;
  onSort: (key: string | null, desc: boolean) => void;
  baselines: Baselines;
  /** the spans' type: its own columns sit between the name and the duration */
  family?: SpanFamily;
  /** family columns Display turned off */
  familyOff?: readonly string[];
  /** the columns the API can sort by; all of them by default */
  sortable?: readonly string[];
}

/** a figure, a short bar on a log scale, and, only when it matters, how many
    times the operation's usual it took */
function DurationCell({
  ms,
  max,
  error,
  span,
  baselines,
}: {
  ms: number;
  max: number;
  error: boolean;
  span: Span;
  baselines: Baselines;
}) {
  const { t } = useTranslation();
  const w =
    max > 0 ? Math.max(0.04, Math.log10(1 + ms) / Math.log10(1 + max)) : 0;
  const slow = slowWords(span, baselines);
  return (
    <span className="m-trc-dur">
      <span className="m-trc-dur__track" aria-hidden="true">
        <span
          className={`m-trc-dur__bar${error ? ' is-error' : ''}`}
          style={{ width: `${w * 100}%` }}
        />
      </span>
      <span className="m-trc-dur__ms">{fmtDuration(ms)}</span>
      {slow && (
        <Tooltip
          title={t(
            "{{x}} this operation's usual duration (its p50 over the past week)",
            { x: slow },
          )}
        >
          <span className="m-trc-dur__slow">{slow}</span>
        </Tooltip>
      )}
    </span>
  );
}

function StatusCell({
  t,
  error,
  unset,
  code,
}: {
  t: TFunction;
  error: boolean;
  unset?: boolean;
  code?: string;
}) {
  return (
    <span
      className={`m-trc-status${error ? ' is-error' : unset ? ' is-unset' : ''}`}
    >
      {error && <span className="m-trc-status__dot" aria-hidden="true" />}
      <span>{error ? t('Error') : unset ? t('Unset') : t('OK')}</span>
      {code != null && code !== '' && (
        <span className="m-trc-status__code">{code}</span>
      )}
    </span>
  );
}

const opt = <T,>(cond: boolean, c: Column<T>): Column<T>[] => (cond ? [c] : []);

/**
 * The list: traces, or spans. A trace reads when, what was asked, who
 * answered, how long and whether it failed. No user column: the list is the
 * telemetry. Time, Service, Duration and Status sort.
 */
export function TraceTable({
  rows,
  withDate,
  zone,
  columns,
  openId,
  onOpen,
  sort,
  onSort,
  baselines,
  family = 'all',
  familyOff = [],
  sortable,
}: TraceTableProps) {
  const { t } = useTranslation();
  const max = rows.reduce(
    (m, r) =>
      Math.max(m, r.kind === 'trace' ? r.trace.duration : r.span.duration),
    0,
  );
  const stamp = (ts: number) => (
    <span className="m-logs__stamp">{lineStamp(ts, withDate, zone)}</span>
  );
  const on = (c: string) => columns.includes(c);
  const timeWidth = withDate ? 176 : 128;

  const traceColumns: Column<TraceRow>[] = [
    {
      title: t('Time'),
      key: 'start',
      width: timeWidth,
      priority: 2,
      sortable: true,
      render: (r) => r.kind === 'trace' && stamp(r.trace.start),
    },
    {
      title: t('Trace'),
      key: 'request',
      priority: 1,
      render: (r) =>
        r.kind === 'trace' && (
          <span className="m-trc-spanname">
            <span className="m-trc-op" title={r.trace.root.name}>
              {r.trace.root.name}
            </span>
            {r.trace.missingRoot && (
              <Tooltip
                title={t(
                  'The span that started this trace never arrived. What is here starts midway.',
                )}
              >
                <span className="m-trc-wf__orphan">{t('Missing root')}</span>
              </Tooltip>
            )}
          </span>
        ),
    },
    ...opt<TraceRow>(on('service'), {
      title: t('Service'),
      key: 'service',
      width: 128,
      priority: 2,
      sortable: true,
      render: (r) =>
        r.kind === 'trace' && (
          <span className="m-truncate block">{r.trace.service}</span>
        ),
    }),
    {
      title: t('Duration'),
      key: 'duration',
      width: 200,
      priority: 1,
      sortable: true,
      render: (r) =>
        r.kind === 'trace' && (
          <DurationCell
            ms={r.trace.duration}
            max={max}
            error={(r.trace.errors ?? 0) > 0}
            span={r.trace.root}
            baselines={baselines}
          />
        ),
    },
    ...opt<TraceRow>(on('spans'), {
      title: t('Spans'),
      key: 'spans',
      width: 80,
      align: 'right',
      priority: 3,
      render: (r) =>
        r.kind === 'trace' && (
          <span className="m-trc-num">{r.trace.spanCount ?? '-'}</span>
        ),
    }),
    ...opt<TraceRow>(on('status'), {
      title: t('Status'),
      key: 'status',
      width: 96,
      priority: 2,
      sortable: true,
      render: (r) =>
        r.kind === 'trace' && (
          <StatusCell
            t={t}
            error={
              (r.trace.errors ?? (r.trace.root.status === 'error' ? 1 : 0)) > 0
            }
            unset={!r.trace.errors && r.trace.root.status === 'unset'}
            code={r.trace.root.attrs['http.response.status_code']}
          />
        ),
    }),
  ];

  const spanColumns: Column<TraceRow>[] = [
    {
      title: t('Time'),
      key: 'start',
      width: timeWidth,
      priority: 2,
      sortable: true,
      render: (r) => r.kind === 'span' && stamp(r.span.start),
    },
    {
      title: t('Span'),
      key: 'span',
      priority: 1,
      render: (r) =>
        r.kind === 'span' && (
          <span className="m-trc-spanname">
            <span className="m-trc-spanname__svc">{r.span.service}</span>
            <span className="m-trc-op" title={r.span.name}>
              {r.span.name}
            </span>
          </span>
        ),
    },
    ...opt<TraceRow>(on('kind'), {
      title: t('Kind'),
      key: 'kind',
      width: 104,
      priority: 3,
      render: (r) =>
        r.kind === 'span' && (
          <span className="m-trc-muted">{t(KIND_LABEL[r.span.kind])}</span>
        ),
    }),
    // a tag for a short word (GET, SELECT), mono for what was sent, a dash where the span says nothing
    ...FAMILY_SPAN_COLUMNS[family]
      .filter((c) => !familyOff.includes(c.key))
      .map((c): Column<TraceRow> => ({
        title: t(c.label),
        key: `fam:${c.key}`,
        width: c.wide ? undefined : c.width,
        priority: c.wide ? 2 : 3,
        render: (r) => {
          if (r.kind !== 'span') return null;
          const v = spanValue(r.span, c.key) || undefined;
          if (!v) return <span className="m-trc-muted">-</span>;
          return c.tag ? (
            <span className="m-trc-tag">{v}</span>
          ) : (
            <span
              className={`${c.key === 'type' ? '' : 'm-trc-id '}m-truncate block`}
              title={v}
            >
              {v}
            </span>
          );
        },
      })),
    {
      title: t('Duration'),
      key: 'duration',
      width: 200,
      priority: 1,
      sortable: true,
      render: (r) =>
        r.kind === 'span' && (
          <DurationCell
            ms={r.span.duration}
            max={max}
            error={r.span.status === 'error'}
            span={r.span}
            baselines={baselines}
          />
        ),
    },
    ...opt<TraceRow>(on('status'), {
      title: t('Status'),
      key: 'status',
      width: 96,
      priority: 2,
      sortable: true,
      render: (r) =>
        r.kind === 'span' && (
          <StatusCell
            t={t}
            error={r.span.status === 'error'}
            unset={r.span.status === 'unset'}
            code={r.span.attrs['http.response.status_code']}
          />
        ),
    }),
    ...opt<TraceRow>(on('trace'), {
      title: t('Trace'),
      key: 'trace',
      width: 120,
      priority: 3,
      render: (r) =>
        r.kind === 'span' && (
          <code className="m-trc-id">{r.span.traceId.slice(0, 8)}</code>
        ),
    }),
  ];

  // a key added from Display, read off the row's own span (a trace's root)
  const added: Column<TraceRow>[] = columns
    .filter((k) => !BUILT_IN_COLUMNS.includes(k))
    .map((k) => ({
      title: traceKeyLabel(t, k),
      key: `col:${k}`,
      width: 168,
      priority: 3 as const,
      render: (r: TraceRow) => {
        const v =
          r.kind === 'trace'
            ? spanValue(r.trace.root, k)
            : spanValue(r.span, k);
        return v == null || v === '' ? (
          <span className="m-trc-muted">-</span>
        ) : (
          <span className="m-trc-id m-truncate block" title={v}>
            {v}
          </span>
        );
      },
    }));

  const spans = rows[0]?.kind === 'span';
  const sorts = (c: Column<TraceRow>) =>
    !c.sortable || !sortable || sortable.includes(c.key)
      ? c
      : { ...c, sortable: false };
  return (
    <DataTable<TraceRow>
      className="m-trc-table"
      rowKey={(r) =>
        r.kind === 'trace' ? r.trace.id : `${r.span.traceId}:${r.span.spanId}`
      }
      columns={[...(spans ? spanColumns : traceColumns), ...added].map(sorts)}
      rows={rows}
      sort={sort}
      onSort={onSort}
      rowClassName={(r) => {
        const err =
          r.kind === 'trace'
            ? (r.trace.errors ?? 0) > 0
            : r.span.status === 'error';
        const id = r.kind === 'trace' ? r.trace.id : r.span.traceId;
        return `m-trc-row${err ? ' is-error' : ''}${openId === id ? ' is-open' : ''}`;
      }}
      onRowClick={(r) =>
        r.kind === 'trace'
          ? onOpen(r.trace.id)
          : onOpen(r.span.traceId, r.span.spanId)
      }
      ariaLabel={spans ? t('Spans') : t('Traces')}
    />
  );
}
