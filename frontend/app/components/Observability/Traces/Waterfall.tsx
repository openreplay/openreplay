import { Tooltip } from '@/ui/overlays/tooltip';
import { ChevronRight, Repeat2 } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  type WaterRow,
  ownerOf,
  spanCell,
  spanColumnLabel,
} from './traces-logic';
import { type Span, type Trace, fmtDuration } from './traces-model';

export interface WaterfallProps {
  trace: Trace;
  rows: readonly WaterRow[];
  extent: { from: number; to: number };
  critical: ReadonlySet<string>;
  hueOf: (s: Span) => string;
  selected: string | null;
  onSelect: (spanId: string) => void;
  collapsed: ReadonlySet<string>;
  onToggle: (spanId: string) => void;
  openGroups: ReadonlySet<string>;
  onToggleGroup: (groupId: string) => void;
  matches: ReadonlySet<string> | null;
  columns: readonly string[];
  onFocus: (spanId: string) => void;
}

export function ticks(span: number): number[] {
  const raw = span / 5;
  const pow = 10 ** Math.floor(Math.log10(raw || 1));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let x = 0; x <= span + 1e-9; x += step) out.push(x);
  return out;
}

export function Waterfall({
  trace,
  rows,
  extent,
  critical,
  hueOf,
  selected,
  onSelect,
  collapsed,
  onToggle,
  openGroups,
  onToggleGroup,
  matches,
  columns,
  onFocus,
}: WaterfallProps) {
  const { t } = useTranslation();
  const full = Math.max(0.001, extent.to - extent.from);
  const listRef = useRef<HTMLDivElement>(null);
  const uid = useId();
  const rowId = (spanId: string) => `${uid}-${spanId}`;

  const from = extent.from;
  const span = full;
  const pos = (t: number) => ((t - from) / span) * 100;
  const rootEnd = trace.root.start + trace.root.duration;
  const grid = useMemo(() => ticks(span).map((x) => (x / span) * 100), [span]);

  const kin = useMemo(() => {
    const i = rows.findIndex((r) => r.span.spanId === selected && !r.group);
    if (i < 0 || rows[i]!.depth === 0) return null;
    const depth = rows[i]!.depth - 1;
    let p = i - 1;
    while (p >= 0 && rows[p]!.depth > depth) p -= 1;
    if (p < 0) return null;
    let end = p + 1;
    while (end < rows.length && rows[end]!.depth > depth) end += 1;
    return { parent: p, end, guide: depth };
  }, [rows, selected]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = rows.findIndex((r) => r.span.spanId === selected && !r.group);
    // an open run's own rows follow its head; a folded one opens on its edge
    const step = (d: 1 | -1) => {
      let n = i + d;
      while (rows[n]?.group && openGroups.has(rows[n]!.span.spanId)) n += d;
      const next = rows[n];
      if (!next) return;
      const g = next.group;
      onSelect(g ? g[d === 1 ? 0 : g.length - 1]!.spanId : next.span.spanId);
    };
    if (e.key === 'ArrowDown' || e.key === 'j') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowUp' || e.key === 'k') {
      e.preventDefault();
      step(-1);
    } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && i >= 0) {
      const r = rows[i]!;
      if (
        r.descendants > 0 &&
        (e.key === 'ArrowLeft') !== collapsed.has(r.span.spanId)
      )
        onToggle(r.span.spanId);
    }
  };
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-span="${selected}"]`,
    );
    if (!el) return;
    let sc: HTMLElement | null = el.parentElement;
    while (sc && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY))
      sc = sc.parentElement;
    if (!sc || sc.scrollHeight <= sc.clientHeight) return;
    const a = el.getBoundingClientRect();
    const b = sc.getBoundingClientRect();
    if (a.top < b.top + 40) sc.scrollTop -= b.top + 40 - a.top;
    else if (a.bottom > b.bottom) sc.scrollTop += a.bottom - b.bottom;
  }, [selected, rows.length]);

  const template = `var(--m-trc-name-w) ${columns.map(() => 'minmax(4.5rem, 6.5rem)').join(' ')} minmax(0, 1fr)`;

  return (
    <div
      className="m-trc-wf"
      style={{ '--m-trc-grid': template } as CSSProperties}
    >
      <div className="m-trc-wf__ruler">
        <span className="m-trc-wf__ruler-name">{t('Span')}</span>
        {columns.map((c) => (
          <span key={c} className="m-trc-wf__ruler-name">
            {t(spanColumnLabel(c))}
          </span>
        ))}
        <span className="m-trc-wf__ruler-axis" aria-hidden="true">
          {ticks(span).map((x) => (
            <span
              key={x}
              className={`m-trc-wf__tick${x / span > 0.93 ? ' is-end' : ''}`}
              style={{ left: `${(x / span) * 100}%` }}
            >
              {fmtDuration(from - extent.from + x)}
            </span>
          ))}
          {rootEnd < extent.to - 0.5 &&
            pos(rootEnd) > 0 &&
            pos(rootEnd) < 100 && (
              <span
                className="m-trc-wf__answered"
                style={{ left: `${pos(rootEnd)}%` }}
                title={t('The request answered here')}
              />
            )}
        </span>
      </div>
      <div
        ref={listRef}
        className="m-trc-wf__rows"
        role="tree"
        aria-label={t('Spans of this trace')}
        aria-activedescendant={selected ? rowId(selected) : undefined}
        tabIndex={0}
        onKeyDown={onKey}
      >
        {rows.map((r, i) => {
          const inKin = kin != null && i > kin.parent && i < kin.end;
          const shared = {
            row: r,
            pos,
            span,
            grid,
            columns,
            trace,
            lit: inKin ? kin.guide : -1,
            dim:
              matches != null &&
              !(r.group ?? [r.span]).some((s) => matches.has(s.spanId)),
          };
          return r.group ? (
            <GroupRow
              key={`g:${r.span.spanId}`}
              {...shared}
              hue={hueOf(r.span)}
              critical={critical}
              open={openGroups.has(r.span.spanId)}
              onToggle={() => onToggleGroup(r.span.spanId)}
            />
          ) : (
            <Row
              key={r.span.spanId}
              {...shared}
              onPath={critical.has(r.span.spanId)}
              hue={hueOf(r.span)}
              selected={selected === r.span.spanId}
              domId={rowId(r.span.spanId)}
              parent={kin?.parent === i}
              collapsed={collapsed.has(r.span.spanId)}
              onSelect={() => onSelect(r.span.spanId)}
              onToggle={() => onToggle(r.span.spanId)}
              onFocus={() => onFocus(r.span.spanId)}
            />
          );
        })}
      </div>
    </div>
  );
}

interface RowBase {
  row: WaterRow;
  pos: (t: number) => number;
  span: number;
  grid: number[];
  columns: readonly string[];
  trace: Trace;
  lit: number;
  dim: boolean;
}

function Guides({ depth, lit }: { depth: number; lit: number }) {
  return (
    <>
      {Array.from({ length: depth }, (_, g) => (
        <span
          key={g}
          className={`m-trc-wf__guide${g === lit ? ' is-lit' : ''}`}
          aria-hidden="true"
        />
      ))}
    </>
  );
}

function Cells({
  s,
  columns,
  trace,
}: {
  s: Span;
  columns: readonly string[];
  trace: Trace;
}) {
  return (
    <>
      {columns.map((c) => {
        const text = spanCell(s, c, trace).text;
        return (
          <span
            key={c}
            className={`m-trc-wf__cell${c === 'code' && Number(text) >= 400 ? ' is-error' : ''}`}
            title={text}
          >
            {text === '' ? '-' : c === 'spanId' ? text.slice(0, 8) : text}
          </span>
        );
      })}
    </>
  );
}

function Row({
  row,
  pos,
  span,
  grid,
  columns,
  trace,
  lit,
  dim,
  onPath,
  hue,
  selected,
  domId,
  parent,
  collapsed,
  onSelect,
  onToggle,
  onFocus,
}: RowBase & {
  onPath: boolean;
  hue: string;
  selected: boolean;
  domId: string;
  parent: boolean;
  collapsed: boolean;
  onSelect: () => void;
  onToggle: () => void;
  onFocus: () => void;
}) {
  const { t } = useTranslation();
  const s = row.span;
  const error = s.status === 'error';
  const code = Number(s.attrs['http.response.status_code'] ?? 0);
  const left = pos(s.start);
  const width = (s.duration / span) * 100;
  const clippedLeft = Math.max(0, left);
  const clippedWidth = Math.max(0, Math.min(100, left + width) - clippedLeft);
  const where =
    clippedLeft + clippedWidth < 86
      ? 'after'
      : clippedLeft > 14
        ? 'before'
        : 'inside';
  const labelStyle =
    where === 'after'
      ? { left: `calc(${clippedLeft + clippedWidth}% + 6px)` }
      : where === 'before'
        ? { right: `calc(${100 - clippedLeft}% + 6px)` }
        : { right: `calc(${100 - clippedLeft - clippedWidth}% + 6px)` };
  const visible = clippedWidth > 0 || (left >= 0 && left <= 100);
  return (
    <div
      className={`m-trc-wf__row${selected ? ' is-selected' : ''}${error ? ' is-error' : ''}${parent ? ' is-parent' : ''}${dim ? ' is-dim' : ''}`}
      id={domId}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={row.descendants > 0 ? !collapsed : undefined}
      data-span={s.spanId}
      style={{ '--m-trc-hue': hue } as CSSProperties}
      onClick={onSelect}
      onDoubleClick={row.descendants > 0 ? onFocus : undefined}
    >
      <span className="m-trc-wf__name">
        <Guides depth={row.depth} lit={lit} />
        {row.descendants > 0 ? (
          <button
            type="button"
            className={`m-trc-wf__caret${collapsed ? '' : ' is-open'}`}
            aria-label={
              collapsed
                ? t('Show the {{n}} spans under {{name}}', {
                    n: row.descendants,
                    name: s.name,
                  })
                : t('Hide the {{n}} spans under {{name}}', {
                    n: row.descendants,
                    name: s.name,
                  })
            }
            onClick={(e) => {
              e.stopPropagation();
              onToggle();
            }}
          >
            <ChevronRight size={12} />
          </button>
        ) : (
          <span className="m-trc-wf__caret-gap" aria-hidden="true" />
        )}
        <span className="m-trc-wf__swatch" aria-hidden="true" />
        <span className="m-trc-wf__svc">{ownerOf(s)}</span>
        <span className="m-trc-wf__op" title={`${s.service} · ${s.name}`}>
          {s.name}
        </span>
        {collapsed && row.descendants > 0 && (
          <span className="m-trc-wf__hidden">+{row.descendants}</span>
        )}
        {row.orphan && (
          <Tooltip
            title={t(
              'This span names a parent that never arrived, so it is drawn at the top level.',
            )}
          >
            <span className="m-trc-wf__orphan">{t('no parent')}</span>
          </Tooltip>
        )}
        {code >= 400 ? (
          <span className="m-trc-wf__code">{code}</span>
        ) : (
          error && <span className="m-trc-wf__err" aria-label={t('Failed')} />
        )}
      </span>
      <Cells s={s} columns={columns} trace={trace} />
      <span className="m-trc-wf__lane">
        {grid.map((g) => (
          <span
            key={g}
            className="m-trc-wf__grid"
            style={{ left: `${g}%` }}
            aria-hidden="true"
          />
        ))}
        {visible && (
          <>
            <span
              className={`m-trc-wf__bar${onPath ? ' is-path' : ''}${error ? ' is-error' : ''}`}
              style={{
                left: `${clippedLeft}%`,
                width: `max(2px, ${clippedWidth}%)`,
              }}
            />
            <span
              className={`m-trc-wf__ms is-${where}${onPath || error ? ' is-solid' : ''}`}
              style={labelStyle}
            >
              {fmtDuration(s.duration)}
            </span>
          </>
        )}
      </span>
    </div>
  );
}

function GroupRow({
  row,
  pos,
  grid,
  columns,
  trace,
  lit,
  dim,
  hue,
  critical,
  open,
  onToggle,
}: RowBase & {
  hue: string;
  critical: ReadonlySet<string>;
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const members = row.group!;
  const s = row.span;
  const total = members.reduce((n, m) => n + m.duration, 0);
  const last = members[members.length - 1]!;
  const end = Math.min(100, pos(last.start + last.duration));
  const errors = members.filter((m) => m.status === 'error').length;
  return (
    <div
      className={`m-trc-wf__row m-trc-wf__row--group${dim ? ' is-dim' : ''}`}
      role="treeitem"
      aria-level={row.depth + 1}
      aria-expanded={open}
      style={{ '--m-trc-hue': hue } as CSSProperties}
      onClick={onToggle}
    >
      <span className="m-trc-wf__name">
        <Guides depth={row.depth} lit={lit} />
        <button
          type="button"
          className={`m-trc-wf__caret${open ? ' is-open' : ''}`}
          aria-label={
            open
              ? t('Fold the {{n}} calls of {{name}}', {
                  n: members.length,
                  name: s.name,
                })
              : t('List the {{n}} calls of {{name}}', {
                  n: members.length,
                  name: s.name,
                })
          }
        >
          <ChevronRight size={12} />
        </button>
        <span className="m-trc-wf__swatch" aria-hidden="true" />
        <span className="m-trc-wf__svc">{ownerOf(s)}</span>
        <Tooltip
          title={t(
            'The same call {{n}} times in a row. Often one query per item of a list (N+1): one query for all of them would be faster.',
            { n: members.length },
          )}
        >
          <span className="m-trc-wf__times">
            <Repeat2 size={12} aria-hidden="true" />
            {members.length} ×
          </span>
        </Tooltip>
        <span className="m-trc-wf__op" title={`${s.service} · ${s.name}`}>
          {s.name}
        </span>
        {errors > 0 && (
          <span className="m-trc-wf__code">
            {t('{{n}} failed', { n: errors })}
          </span>
        )}
      </span>
      {columns.map((c) => (
        <span key={c} className="m-trc-wf__cell">
          {c === 'kind' || c === 'type' ? spanCell(s, c, trace).text : ''}
        </span>
      ))}
      <span className="m-trc-wf__lane">
        {grid.map((g) => (
          <span
            key={g}
            className="m-trc-wf__grid"
            style={{ left: `${g}%` }}
            aria-hidden="true"
          />
        ))}
        {members.map((m) => {
          const l = Math.max(0, pos(m.start));
          const w = Math.max(0, Math.min(100, pos(m.start + m.duration)) - l);
          return l <= 100 && pos(m.start + m.duration) >= 0 ? (
            <span
              key={m.spanId}
              className={`m-trc-wf__bar${critical.has(m.spanId) ? ' is-path' : ''}${m.status === 'error' ? ' is-error' : ''}`}
              style={{ left: `${l}%`, width: `max(2px, ${w}%)` }}
            />
          ) : null;
        })}
        {end >= 0 && end < 80 && (
          <span
            className="m-trc-wf__ms is-after"
            style={{ left: `calc(${end}% + 6px)` }}
          >
            {t('{{d}} in {{n}} calls', {
              d: fmtDuration(total),
              n: members.length,
            })}
          </span>
        )}
      </span>
    </div>
  );
}
