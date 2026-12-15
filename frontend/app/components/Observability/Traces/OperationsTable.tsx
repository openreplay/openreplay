import { type Column, DataTable, type TableSort } from '@/ui/data/table';
import { ListFooter } from '@/ui/layout/ListFooter';
import { type RowsChoice } from '@/ui/layout/rows-per-page';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  OPERATION_COLUMNS,
  type Operation,
  type SpanFamily,
  familyOf,
  traceKeyLabel,
} from './traces-logic';
import { fmtCount, fmtDuration } from './traces-model';

export interface OperationsTableProps {
  operations: readonly Operation[];
  family: SpanFamily;
  /** which OPERATION_COLUMNS show */
  columns: readonly string[];
  /** keys added from Display: the value most of the operation's spans carry */
  added?: readonly string[];
  onOpen: (service: string, name: string) => void;
  /** spans behind the operations, for the footer */
  spans: number;
  page: number;
  pageSize: number;
  onPage: (page: number) => void;
  onPageSize: (n: RowsChoice) => void;
}

const pct = (x: number) =>
  x === 0
    ? '0%'
    : x < 0.001
      ? '<0.1%'
      : `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;

/**
 * A type's operations: one row per service and span name, how often it ran,
 * how often it failed, how long it takes at the median and in the tail. The
 * busiest first; a figure sorts largest first on its first click. A row
 * opens that operation's spans.
 */
export function OperationsTable({
  operations,
  family,
  columns,
  added = [],
  onOpen,
  spans,
  page,
  pageSize,
  onPage,
  onPageSize,
}: OperationsTableProps) {
  const { t } = useTranslation();
  const fam = familyOf(family);
  const [sort, setSort] = useState<TableSort | null>(null);
  const rows = useMemo(() => {
    if (!sort) return operations;
    const k = sort.key as keyof Operation;
    const dir = sort.desc ? -1 : 1;
    return [...operations].sort((a, b) =>
      typeof a[k] === 'number'
        ? dir * ((a[k] as number) - (b[k] as number))
        : dir * String(a[k]).localeCompare(String(b[k])),
    );
  }, [operations, sort]);
  // sorted first, then paged: a sort reads all of them
  const shown = rows.slice((page - 1) * pageSize, page * pageSize);
  const worst = operations.reduce((m, o) => Math.max(m, o.errorRate), 0);
  const on = (k: string) => columns.includes(k);
  const label = (k: string) =>
    k === 'count'
      ? t(fam.count)
      : t(OPERATION_COLUMNS.find((c) => c.key === k)?.label ?? k);
  const time = (k: 'p50' | 'p95' | 'p99' | 'total'): Column<Operation> => ({
    title: label(k),
    key: k,
    width: 96,
    align: 'right',
    priority: k === 'p95' ? 2 : 3,
    sortable: true,
    render: (o) => <span className="m-trc-num">{fmtDuration(o[k])}</span>,
  });

  const cols: Column<Operation>[] = [
    {
      title: t(fam.first),
      key: 'name',
      priority: 1,
      sortable: true,
      render: (o) => (
        <span className="m-trc-spanname">
          <span className="m-trc-spanname__svc">{o.service}</span>
          <span className="m-trc-op" title={o.name}>
            {o.name}
          </span>
        </span>
      ),
    },
    ...(on('count')
      ? [
          {
            title: label('count'),
            key: 'count',
            width: 112,
            align: 'right' as const,
            priority: 1 as const,
            sortable: true,
            render: (o: Operation) => (
              <span className="m-trc-num m-trc-ops__count">
                {fmtCount(o.count)}
              </span>
            ),
          },
        ]
      : []),
    ...(on('errorRate')
      ? [
          {
            title: label('errorRate'),
            key: 'errorRate',
            width: 152,
            priority: 1 as const,
            sortable: true,
            render: (o: Operation) => (
              <span
                className={`m-trc-ops__rate${o.errors ? ' is-error' : ''}`}
                title={t('{{n}} of {{total}} failed', {
                  n: fmtCount(o.errors),
                  total: fmtCount(o.count),
                })}
              >
                <span className="m-trc-ops__track" aria-hidden="true">
                  <span
                    className="m-trc-ops__bar"
                    style={{
                      width: `${worst > 0 ? Math.max(o.errors ? 4 : 0, (o.errorRate / worst) * 100) : 0}%`,
                    }}
                  />
                </span>
                <span className="m-trc-num">{pct(o.errorRate)}</span>
              </span>
            ),
          },
        ]
      : []),
    ...(on('p50') ? [time('p50')] : []),
    ...(on('p95') ? [time('p95')] : []),
    ...(on('p99') ? [time('p99')] : []),
    ...(on('total') ? [time('total')] : []),
    // a row is many spans: the value most of them carry, and how many others
    ...added.map((k): Column<Operation> => ({
      title: traceKeyLabel(t, k),
      key: `col:${k}`,
      width: 184,
      priority: 3,
      render: (o) => {
        const v = o.values?.[k];
        return v ? (
          <span
            className="m-trc-ops__val"
            title={
              v.others
                ? t('{{top}}, and {{n}} more', { top: v.top, n: v.others })
                : v.top
            }
          >
            <span className="m-trc-id m-truncate">{v.top}</span>
            {v.others > 0 && (
              <span className="m-trc-ops__more">+{v.others}</span>
            )}
          </span>
        ) : (
          <span className="m-trc-muted">-</span>
        );
      },
    })),
  ];

  return (
    <>
      <DataTable<Operation>
        className="m-trc-table m-trc-ops"
        rowKey={(o) => o.key}
        columns={cols}
        rows={shown}
        sort={sort ?? { key: 'count', desc: true }}
        onSort={(reported) => {
          // figures: largest first, then smallest, then the list's own order
          const key = reported ?? sort?.key ?? 'count';
          const first = key !== 'name';
          setSort((cur) =>
            cur?.key !== key
              ? { key, desc: first }
              : cur.desc === first
                ? { key, desc: !first }
                : null,
          );
          onPage(1);
        }}
        rowClassName={(o) => `m-trc-row${o.errors ? ' is-error' : ''}`}
        onRowClick={(o) => onOpen(o.service, o.name)}
        ariaLabel={t('{{type}} operations', { type: t(fam.label) })}
      />
      <ListFooter
        locale="en-US"
        fit="traces"
        page={page}
        pageSize={pageSize}
        total={operations.length}
        noun={(count, n) => t('{{n}} operations', { count, n })}
        detail={`· ${t('{{n}} spans', { n: fmtCount(spans), count: spans })}`}
        onPage={onPage}
        onPageSize={onPageSize}
      />
    </>
  );
}
