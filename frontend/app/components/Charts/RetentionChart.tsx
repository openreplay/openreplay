import type { TFunction } from 'i18next';
import React, { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import 'App/components/Dashboard/charts.css';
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
  /** the first-seen day of the users drilled into */
  cohort: number;
  /** days after it; 0 is the first-seen day itself */
  day: number;
}

export const retentionDatum = (
  t: TFunction,
  cohort: number,
  day: number,
): RetentionDatum => ({
  key: `${cohort}:${day}`,
  label:
    day === 0
      ? t('First seen {{day}}', { day: dayName(cohort) })
      : t('Back on day {{n}} · first seen {{day}}', {
          n: day,
          day: dayName(cohort),
        }),
  cohort,
  day,
});

interface Props {
  retention: Retention;
  view: 'lineChart' | 'cohorts';
  inGrid?: boolean;
  onDrill?: (datum: RetentionDatum) => void;
  /** the drilled datum's key */
  selected?: string | null;
}

/** Line: the start date's users, the share back each later day. Cohorts:
    the same for every first-seen day in the window, one row a day. Weekends
    are a faint hatch; a day that has not happened is not drawn. */
function RetentionChart({ retention, view, inGrid, onDrill, selected }: Props) {
  const { t } = useTranslation();
  const first = retention.first;
  if (!first) {
    return (
      <p className="m-ret__none">
        {t('Nobody was first seen on {{day}} yet.', {
          day: dayName(retention.start),
        })}
      </p>
    );
  }
  const hasWeekend = Array.from({ length: retention.days + 1 }, (_, d) =>
    addDays(retention.start, d),
  ).some(isWeekend);
  return (
    <div
      className={`m-ret${inGrid ? ' is-compact' : ''}${onDrill ? '' : ' is-inert'}`}
    >
      {hasWeekend && !inGrid ? (
        <div className="m-ret__legend">
          <span>
            <i className="m-ret__hatch" aria-hidden="true" />
            {t('Weekend')}
          </span>
        </div>
      ) : null}
      {view === 'cohorts' ? (
        <Cohorts retention={retention} onDrill={onDrill} selected={selected} />
      ) : (
        <Line
          retention={retention}
          inGrid={inGrid}
          onDrill={onDrill}
          selected={selected}
        />
      )}
      {inGrid ? null : (
        <p className="m-ret__note">
          {view === 'cohorts'
            ? t(
                'Each row is the unique users first seen that day. Each cell is the share of them back that many days later.',
              )
            : t(
                'The {{n}} unique users first seen on {{day}}, and the share of them back on each later day.',
                { n: first.users.toLocaleString(), day: dayName(first.date) },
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
  const hatch = `ret-hatch-${useId().replace(/:/g, '')}`;
  const cohort = retention.first!;
  const span = retention.days;
  const H = inGrid ? 200 : 300;
  const L = 44;
  const R = 20;
  const T = 28;
  const B = inGrid ? 26 : 42;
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
            'Share of the unique users first seen on {{day}} who were back, by day',
            { day: dayName(cohort.date) },
          )}
        >
          <defs>
            <pattern
              id={hatch}
              width={6}
              height={6}
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1={0} y1={0} x2={0} y2={6} className="m-ret__hatchline" />
            </pattern>
          </defs>
          {Array.from({ length: span + 1 }, (_, d) => {
            if (!isWeekend(addDays(cohort.date, d))) return null;
            const x0 = Math.max(L, x(d) - stepX / 2);
            const x1 = Math.min(W - R, x(d) + stepX / 2);
            return (
              <rect
                key={`w${d}`}
                x={x0}
                y={T}
                width={x1 - x0}
                height={H - B - T}
                fill={`url(#${hatch})`}
              />
            );
          })}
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
                {inGrid ? null : (
                  <text
                    x={x(d)}
                    y={H - B + 33}
                    textAnchor="middle"
                    className="m-ret__axis is-date"
                  >
                    {dayName(addDays(cohort.date, d))}
                  </text>
                )}
              </g>
            ) : null,
          )}
          <path
            d={`${path} L ${x(last.d)} ${y(0)} L ${x(0)} ${y(0)} Z`}
            className="m-ret__wash"
          />
          <path d={path} className="m-ret__stroke" />
          {known.map((p) => {
            const datum = retentionDatum(t, cohort.date, p.d);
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
                  {t('{{day}}: {{pct}}% back', {
                    day: weekdayName(addDays(cohort.date, p.d)),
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
  onDrill,
  selected,
}: Omit<Props, 'view' | 'inGrid'>) {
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
              {t('First seen')}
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
            const lead = retentionDatum(t, c.date, 0);
            return (
              <tr key={c.date}>
                <th scope="row" className="is-lead">
                  <button
                    type="button"
                    className={`m-ret__cell is-lead${selected === lead.key ? ' is-selected' : ''}`}
                    onClick={() => onDrill?.(lead)}
                  >
                    {weekdayName(c.date)}
                  </button>
                </th>
                <td className="is-users">{c.users.toLocaleString()}</td>
                {days.map((d) => {
                  const v = c.share(d);
                  if (v === undefined) return <td key={d} className="is-out" />;
                  if (v === null) return <td key={d} className="is-later" />;
                  const datum = retentionDatum(t, c.date, d);
                  const at = addDays(c.date, d);
                  return (
                    <td
                      key={d}
                      className={isWeekend(at) ? 'is-weekend' : undefined}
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

export default RetentionChart;
