import type { TFunction } from 'i18next';
import { observer } from 'mobx-react-lite';
import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import 'App/components/Dashboard/charts.css';
import { useStore } from 'App/mstore';
import type Retention from 'App/mstore/types/retention';
import {
  addDays,
  dayName,
  isWeekend,
  weekdayName,
} from 'App/mstore/types/retention';

import { useWidth } from './useWidth';

export interface RetentionDatum {
  key: string;
  label: string;
  /** a row's day, or the window's first day for a point of the line */
  cohort: number;
  /** days after it; 0 is the day itself */
  day: number;
  /** a point of the line: its users were first seen anywhere in the window */
  period?: boolean;
}

/** A grid cell: the users active on `cohort`, back `day` days later. */
const cellDatum = (
  t: TFunction,
  cohort: number,
  day: number,
): RetentionDatum => ({
  key: `${cohort}:${day}`,
  label:
    day === 0
      ? t('Active on {{day}}', { day: dayName(cohort) })
      : t('Back on day {{n}} · active {{day}}', {
          n: day,
          day: dayName(cohort),
        }),
  cohort,
  day,
});

/** A point of the line: users first seen in the window, back `day` days after
    their own first visit. */
const lineDatum = (
  t: TFunction,
  start: number,
  day: number,
): RetentionDatum => ({
  key: `line:${day}`,
  label:
    day === 0
      ? t('First seen from {{day}}', { day: dayName(start) })
      : t('Back on day {{n}} · first seen from {{day}}', {
          n: day,
          day: dayName(start),
        }),
  cohort: start,
  day,
  period: true,
});

interface Props {
  retention: Retention;
  view: 'lineChart' | 'cohorts';
  inGrid?: boolean;
  onDrill?: (datum: RetentionDatum) => void;
  /** the drilled datum's key */
  selected?: string | null;
  /** the grid alone: the host draws the legend and the note (the audit report) */
  bare?: boolean;
  /** how a row's day is written */
  dayLabel?: (ms: number) => string;
  /** the rows' header */
  leadLabel?: string;
  /** weekend days, `getDay()` numbers; else the viewer's own */
  weekend?: readonly number[];
}

/** Line: the users first seen in the window, the share back each day after
    their own first visit. Cohorts: the users active on each day of the window,
    one row a day, the share back on each later date; weekends are a faint
    hatch there. A day that has not happened is not drawn. */
function RetentionChart({
  retention,
  view,
  inGrid,
  onDrill,
  selected,
  bare,
  dayLabel = weekdayName,
  leadLabel,
  weekend: hostWeekend,
}: Props) {
  const { t } = useTranslation();
  const { userStore } = useStore();
  const weekend = hostWeekend ?? userStore.weekend;
  const first = retention.first;
  if (!first) {
    return (
      <p className="m-ret__none">
        {t('No users from {{day}} yet.', {
          day: dayName(retention.start),
        })}
      </p>
    );
  }
  const hasWeekend = Array.from({ length: retention.days + 1 }, (_, d) =>
    addDays(retention.start, d),
  ).some((ms) => isWeekend(ms, weekend));
  return (
    <div
      className={`m-ret${inGrid ? ' is-compact' : ''}${onDrill ? '' : ' is-inert'}`}
    >
      {view === 'cohorts' && hasWeekend && !inGrid && !bare ? (
        <div className="m-ret__legend">
          <span>
            <i className="m-ret__hatch" aria-hidden="true" />
            {t('Weekend')}
          </span>
        </div>
      ) : null}
      {view === 'cohorts' ? (
        <Cohorts
          retention={retention}
          weekend={weekend}
          onDrill={onDrill}
          selected={selected}
          dayLabel={dayLabel}
          leadLabel={leadLabel ?? t('Active on')}
        />
      ) : (
        <Line
          retention={retention}
          inGrid={inGrid}
          onDrill={onDrill}
          selected={selected}
        />
      )}
      {inGrid || bare ? null : (
        <p className="m-ret__note">
          {view === 'cohorts'
            ? t(
                'Each row is the unique users active that day. Each cell is the share of them back that many days later.',
              )
            : t(
                'The {{users}} unique users seen from {{from}} to {{to}}, and the share of them back each day after their first visit in that time.',
                {
                  users: first.users.toLocaleString(),
                  from: dayName(retention.start),
                  to: dayName(addDays(retention.start, retention.days)),
                },
              )}
        </p>
      )}
    </div>
  );
}

const activate =
  (fn: () => void) =>
  (e: React.KeyboardEvent): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  };

function Line({ retention, inGrid, onDrill, selected }: Omit<Props, 'view'>) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const W = useWidth(box);
  const cohort = retention.first!;
  // days after each user's own first visit: not dates, so no weekend
  const span = Math.max(cohort.back.length - 1, 1);
  const H = inGrid ? 200 : 300;
  const L = 44;
  const R = 20;
  const T = 28;
  const B = 26;
  const stepX = W ? (W - L - R) / span : 0;
  const x = (d: number) => L + d * stepX;
  const y = (v: number) => H - B - (v / 100) * (H - B - T);
  const known = cohort.back
    .map((_, d) => ({ v: cohort.share(d), d }))
    .filter((p): p is { v: number; d: number } => p.v != null);
  const path = known
    .map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)} ${y(p.v).toFixed(1)}`)
    .join(' ');
  const last = known[known.length - 1];
  // every label while there is room for it, every other one when not
  const every = stepX >= 46 ? 1 : 2;
  return (
    <div ref={box} className="m-ret__line">
      {W > 0 && last ? (
        <svg
          width={W}
          height={H}
          role="img"
          aria-label={t(
            'Share of the unique users first seen from {{day}} who were back, by day after their first visit',
            { day: dayName(retention.start) },
          )}
        >
          {[0, 25, 50, 75, 100].map((tick) => (
            <g key={tick}>
              <line
                x1={L}
                x2={W - R}
                y1={y(tick)}
                y2={y(tick)}
                className="m-ret__grid"
              />
              <text
                x={L - 10}
                y={y(tick) + 4}
                textAnchor="end"
                className="m-ret__axis"
              >
                {tick}%
              </text>
            </g>
          ))}
          {Array.from({ length: span + 1 }, (_, d) =>
            d % every === 0 ? (
              <g key={`x${d}`}>
                <text
                  x={x(d)}
                  y={H - B + 18}
                  textAnchor="middle"
                  className="m-ret__axis"
                >
                  {t('Day {{n}}', { n: d })}
                </text>
              </g>
            ) : null,
          )}
          <path
            d={`${path} L ${x(last.d)} ${y(0)} L ${x(0)} ${y(0)} Z`}
            className="m-ret__wash"
          />
          <path d={path} className="m-ret__stroke" />
          {known.map((p) => {
            const datum = lineDatum(t, retention.start, p.d);
            const on = selected === datum.key;
            const drill = () => onDrill?.(datum);
            return (
              <g
                key={p.d}
                className={`m-ret__pt${on ? ' is-selected' : ''}`}
                role={onDrill ? 'button' : undefined}
                tabIndex={onDrill ? 0 : undefined}
                aria-label={`${datum.label}: ${p.v.toFixed(0)}%`}
                onClick={drill}
                onKeyDown={activate(drill)}
              >
                <title>
                  {t('Day {{n}}: {{pct}}% back', {
                    n: p.d,
                    pct: p.v.toFixed(1),
                  })}
                </title>
                <rect
                  x={x(p.d) - stepX / 2}
                  y={T}
                  width={stepX}
                  height={H - B - T}
                  fill="transparent"
                />
                <circle cx={x(p.d)} cy={y(p.v)} r={3.5} />
                {p.d % every === 0 ? (
                  <text
                    x={x(p.d)}
                    y={y(p.v) - 11}
                    textAnchor={p.d === 0 ? 'start' : 'middle'}
                    dx={p.d === 0 ? -4 : 0}
                    className="m-ret__value"
                  >
                    {p.v.toFixed(0)}%
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
      ) : null}
    </div>
  );
}

function Cohorts({
  retention,
  weekend,
  onDrill,
  selected,
  dayLabel,
  leadLabel,
}: Pick<Props, 'retention' | 'onDrill' | 'selected'> & {
  weekend: readonly number[];
  dayLabel: (ms: number) => string;
  leadLabel: string;
}) {
  const { t } = useTranslation();
  const days = Array.from({ length: retention.days }, (_, i) => i + 1);
  // graded on the grid's own range: the extremes are read first
  const [lo, hi] = retention.range;
  const tint = (v: number) =>
    Math.round(5 + (hi > lo ? (v - lo) / (hi - lo) : 0.5) * 67);
  return (
    <div className="m-ret__scroll">
      <table className="m-ret__grid-table">
        <thead>
          <tr>
            <th scope="col" className="is-lead">
              {leadLabel}
            </th>
            <th scope="col" className="is-users">
              {t('Users')}
            </th>
            {days.map((d) => (
              <th key={d} scope="col">
                {t('Day {{n}}', { n: d })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {retention.cohorts.map((c) => {
            const lead = cellDatum(t, c.date, 0);
            return (
              <tr key={c.date}>
                <th scope="row" className="is-lead">
                  <button
                    type="button"
                    className={`m-ret__cell is-lead${selected === lead.key ? ' is-selected' : ''}`}
                    onClick={() => onDrill?.(lead)}
                  >
                    {dayLabel(c.date)}
                  </button>
                </th>
                <td className="is-users">{c.users.toLocaleString()}</td>
                {days.map((d) => {
                  const v = c.share(d);
                  if (v === undefined) return <td key={d} className="is-out" />;
                  if (v === null) return <td key={d} className="is-later" />;
                  const datum = cellDatum(t, c.date, d);
                  const at = addDays(c.date, d);
                  return (
                    <td
                      key={d}
                      className={
                        isWeekend(at, weekend) ? 'is-weekend' : undefined
                      }
                    >
                      <button
                        type="button"
                        className={`m-ret__cell${selected === datum.key ? ' is-selected' : ''}`}
                        style={{ ['--v' as string]: `${tint(v)}%` }}
                        title={t('{{n}} of {{of}} back on {{day}}', {
                          n: (c.back[d] ?? 0).toLocaleString(),
                          of: c.users.toLocaleString(),
                          day: weekdayName(at),
                        })}
                        onClick={() => onDrill?.(datum)}
                      >
                        {v.toFixed(0)}%
                      </button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default observer(RetentionChart);
