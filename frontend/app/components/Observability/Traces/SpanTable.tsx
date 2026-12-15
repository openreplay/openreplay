import { type Column, DataTable, type TableSort } from '@/ui/data/table';
import { type CSSProperties, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SPAN_FIELD_COLUMNS,
  childrenOf,
  spanCell,
  spanColumnLabel,
} from './traces-logic';
import type { Span, Trace } from './traces-model';

export interface SpanTableProps {
  trace: Trace;
  /** in the order drawn: sorted with `sortSpans` */
  spans: readonly Span[];
  columns: readonly string[];
  hueOf: (s: Span) => string;
  selected: string | null;
  onSelect: (spanId: string) => void;
  sort: TableSort | null;
  onSort: (sort: TableSort | null) => void;
}

/** the spans as the table orders them, so the pane steps the same way */
export function sortSpans(
  spans: readonly Span[],
  sort: TableSort | null,
  trace: Trace,
): readonly Span[] {
  if (!sort) return spans;
  const kids = childrenOf(trace);
  const out = [...spans].sort((a, b) => {
    const x = spanCell(a, sort.key, trace, kids).sort;
    const y = spanCell(b, sort.key, trace, kids).sort;
    return typeof x === 'number' && typeof y === 'number'
      ? x - y
      : String(x).localeCompare(String(y));
  });
  return sort.desc ? out.reverse() : out;
}

const WIDTH: Record<string, number> = {
  time: 96,
  service: 136,
  kind: 104,
  type: 112,
  status: 88,
  code: 104,
  duration: 104,
  self: 104,
  share: 148,
  spanId: 152,
  parentId: 152,
};

export function SpanTable({
  trace,
  spans,
  columns,
  hueOf,
  selected,
  onSelect,
  sort,
  onSort,
}: SpanTableProps) {
  const { t } = useTranslation();
  const kids = useMemo(() => childrenOf(trace), [trace]);

  const cols: Column<Span>[] = columns.map((key) => {
    const field = SPAN_FIELD_COLUMNS.find((c) => c.key === key);
    return {
      title: field ? t(spanColumnLabel(key)) : key,
      key,
      width: key === 'name' ? undefined : (WIDTH[key] ?? 168),
      align:
        field?.numeric && key !== 'share'
          ? ('right' as const)
          : ('left' as const),
      sortable: true,
      priority:
        key === 'name' || key === 'duration' ? (1 as const) : (2 as const),
      render: (s: Span) => {
        const { text, sort: n } = spanCell(s, key, trace, kids);
        if (text === '') return <span className="m-trc-muted">-</span>;
        if (key === 'service')
          return (
            <span className="m-trc-st__svc">
              <span className="m-trc-wf__swatch" aria-hidden="true" />
              <span className="m-truncate">{text}</span>
            </span>
          );
        if (key === 'name')
          return (
            <span className="m-trc-op" title={text}>
              {text}
            </span>
          );
        if (key === 'status')
          return (
            <span
              className={`m-trc-status${s.status === 'error' ? ' is-error' : s.status === 'unset' ? ' is-unset' : ''}`}
            >
              {text}
            </span>
          );
        if (key === 'code')
          return (
            <span
              className={`m-trc-num${Number(text) >= 400 ? ' m-trc-st__bad' : ''}`}
            >
              {text}
            </span>
          );
        if (key === 'share')
          return (
            <span className="m-trc-st__share">
              <span className="m-trc-st__track" aria-hidden="true">
                <span
                  className={`m-trc-st__bar${s.status === 'error' ? ' is-error' : ''}`}
                  style={{ width: `${Math.max(1, Number(n) * 100)}%` }}
                />
              </span>
              <span className="m-trc-num">{text}</span>
            </span>
          );
        if (field?.numeric || key === 'time')
          return <span className="m-trc-num">{text}</span>;
        if (key === 'spanId' || key === 'parentId')
          return <code className="m-trc-id">{text.slice(0, 16)}</code>;
        return field ? (
          <span className="m-trc-muted">{text}</span>
        ) : (
          <span className="m-trc-id m-truncate block" title={text}>
            {text}
          </span>
        );
      },
    };
  });

  return (
    <DataTable<Span>
      className="m-trc-table m-trc-st"
      rowKey={(s) => s.spanId}
      columns={cols}
      rows={spans}
      sort={sort}
      onSort={(key, desc) => onSort(key ? { key, desc } : null)}
      rowClassName={(s) =>
        `m-trc-row${s.status === 'error' ? ' is-error' : ''}${selected === s.spanId ? ' is-open' : ''}`
      }
      rowStyle={(s) => ({ '--m-trc-hue': hueOf(s) }) as CSSProperties}
      onRowClick={(s) => onSelect(s.spanId)}
      ariaLabel={t('Spans of this trace')}
    />
  );
}
