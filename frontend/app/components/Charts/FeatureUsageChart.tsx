import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import 'App/components/Dashboard/charts.css';
import type { FeatureUsageItem } from 'App/mstore/types/featureUsage';

import { useWidth } from './useWidth';

interface Props {
  features: FeatureUsageItem[];
  view: 'scatter' | 'intensity';
  inGrid?: boolean;
  onDrill?: (feature: FeatureUsageItem) => void;
  /** a feature the sessions list cannot be narrowed to is not clickable */
  canDrill?: (feature: FeatureUsageItem) => boolean;
  /** the drilled feature's tag id */
  selected?: string | null;
}

const niceMax = (v: number, step: number) =>
  Math.max(step, Math.ceil(v / step) * step);

/** A numbered mark, and the halo shown on hover and when it is drilled. */
function Mark({
  cx,
  cy,
  r,
  n,
}: {
  cx: number;
  cy: number;
  r: number;
  n: number;
}) {
  return (
    <>
      <circle className="m-fuse__ring" cx={cx} cy={cy} r={r + 4} />
      <circle className="m-fuse__dot" cx={cx} cy={cy} r={r} />
      <text x={cx} y={cy + 4} textAnchor="middle" className="m-fuse__rank">
        {n}
      </text>
    </>
  );
}

/** The top 10 features: popularity against frequency, or uses per person.
    Each feature wears its rank, and the key beside the chart names it. */
function FeatureUsageChart({
  features,
  view,
  inGrid,
  onDrill,
  canDrill,
  selected,
}: Props) {
  const { t } = useTranslation();
  const box = useRef<HTMLDivElement>(null);
  const W = useWidth(box);
  const root = useRef<HTMLDivElement>(null);
  const rootW = useWidth(root);
  // a narrow tile has room for the chart or the key: the chart stays
  const keyed = !inGrid || rootW === 0 || rootW >= 760;
  const H = inGrid ? 220 : 340;
  const drillable = (f: FeatureUsageItem) =>
    !!onDrill && (canDrill?.(f) ?? true);
  const pick = (f: FeatureUsageItem): React.SVGProps<SVGGElement> =>
    drillable(f)
      ? {
          className: `m-fuse__mark${selected === String(f.tagId) ? ' is-selected' : ''}`,
          role: 'button',
          tabIndex: 0,
          onClick: () => onDrill?.(f),
          onKeyDown: (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onDrill?.(f);
            }
          },
        }
      : { className: 'm-fuse__mark is-inert' };

  return (
    <div
      ref={root}
      className={`m-fuse${inGrid ? ' is-compact' : ''}${keyed ? '' : ' is-keyless'}${onDrill ? '' : ' is-inert'}`}
    >
      <div className="m-fuse__main">
        <div className="m-fuse__top">
          <span className="m-fuse__ytitle">
            {view === 'scatter' ? t('Frequency') : t('Average uses per person')}
          </span>
        </div>
        <div ref={box} className="m-fuse__plot">
          {W > 0 && features.length > 0 && view === 'scatter' ? (
            <Scatter features={features} W={W} H={H} pick={pick} />
          ) : null}
          {W > 0 && features.length > 0 && view === 'intensity' ? (
            <Bars features={features} W={W} H={H} pick={pick} />
          ) : null}
        </div>
        {view === 'scatter' ? (
          <span className="m-fuse__xtitle">{t('Popularity')}</span>
        ) : null}
        {inGrid ? null : (
          <p className="m-fuse__note">
            {view === 'scatter'
              ? t(
                  'Popularity is the share of users who used a feature. Frequency is its share of the uses of every feature.',
                )
              : t(
                  'Average number of times a feature was used per person, among the people who used it.',
                )}
          </p>
        )}
      </div>
      {keyed ? (
        <ol className="m-fuse__key" aria-label={t('Top features')}>
          <li className="m-fuse__keyhead" aria-hidden="true">
            <span />
            <span>{t('Feature')}</span>
            {view === 'scatter' ? (
              <>
                <span>{t('Popularity')}</span>
                <span>{t('Frequency')}</span>
              </>
            ) : (
              <span>{t('Per person')}</span>
            )}
          </li>
          {features.map((f, i) => {
            const body = (
              <>
                <svg
                  width={22}
                  height={22}
                  viewBox="0 0 22 22"
                  aria-hidden="true"
                >
                  <circle className="m-fuse__dot" cx={11} cy={11} r={10} />
                  <text
                    x={11}
                    y={14.5}
                    textAnchor="middle"
                    className="m-fuse__rank"
                  >
                    {i + 1}
                  </text>
                </svg>
                <span className="m-fuse__name" title={f.name}>
                  {f.name}
                </span>
                {view === 'scatter' ? (
                  <>
                    <span className="m-fuse__fig">
                      {f.popularity.toFixed(0)}%
                    </span>
                    <span className="m-fuse__fig">
                      {f.frequency.toFixed(1)}%
                    </span>
                  </>
                ) : (
                  <span className="m-fuse__fig">{f.perUser.toFixed(1)}</span>
                )}
              </>
            );
            const cls = `m-fuse__row${selected === String(f.tagId) ? ' is-selected' : ''}`;
            return (
              <li key={f.tagId}>
                {onDrill && drillable(f) ? (
                  <button
                    type="button"
                    className={cls}
                    onClick={() => onDrill(f)}
                  >
                    {body}
                  </button>
                ) : (
                  <div className={cls}>{body}</div>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

type MarkProps = (f: FeatureUsageItem) => React.SVGProps<SVGGElement>;

function Scatter({
  features,
  W,
  H,
  pick,
}: {
  features: FeatureUsageItem[];
  W: number;
  H: number;
  pick: MarkProps;
}) {
  const { t } = useTranslation();
  const L = 44;
  const B = 28;
  const T = 16;
  const R = 20;
  const maxY = niceMax(
    Math.max(...features.map((f) => f.frequency), 1) * 1.08,
    4,
  );
  const x = (p: number) => L + (p / 100) * (W - L - R);
  const y = (v: number) => H - B - (v / maxY) * (H - B - T);
  const yTicks = [0, 1, 2, 3, 4].map((i) => (maxY / 4) * i);
  return (
    <svg
      width={W}
      height={H}
      role="img"
      aria-label={t('Popularity and frequency of the top {{n}} features', {
        n: features.length,
      })}
    >
      {[0, 25, 50, 75, 100].map((tick) => (
        <g key={`x${tick}`}>
          <line
            x1={x(tick)}
            x2={x(tick)}
            y1={T}
            y2={H - B}
            className="m-ret__grid"
          />
          <text
            x={x(tick)}
            y={H - B + 18}
            textAnchor="middle"
            className="m-ret__axis"
          >
            {tick}%
          </text>
        </g>
      ))}
      {yTicks.map((tick) => (
        <g key={`y${tick}`}>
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
      {/* the last first, so the first of the ranking is on top where two meet */}
      {features
        .map((f, i) => ({ f, i }))
        .reverse()
        .map(({ f, i }) => (
          <g key={f.tagId} {...pick(f)}>
            <title>
              {t('{{name}}: {{users}}% of users, {{share}}% of feature uses', {
                name: f.name,
                users: f.popularity.toFixed(0),
                share: f.frequency.toFixed(1),
              })}
            </title>
            <Mark cx={x(f.popularity)} cy={y(f.frequency)} r={13} n={i + 1} />
          </g>
        ))}
    </svg>
  );
}

function Bars({
  features,
  W,
  H,
  pick,
}: {
  features: FeatureUsageItem[];
  W: number;
  H: number;
  pick: MarkProps;
}) {
  const { t } = useTranslation();
  const L = 44;
  const B = 40;
  const T = 22;
  const R = 8;
  const maxY = niceMax(
    Math.max(...features.map((f) => f.perUser), 1) * 1.08,
    5,
  );
  const bw = (W - L - R) / Math.max(features.length, 1);
  const y = (v: number) => H - B - (v / maxY) * (H - B - T);
  const yTicks = [0, 1, 2, 3, 4].map((i) => (maxY / 4) * i);
  return (
    <svg
      width={W}
      height={H}
      role="img"
      aria-label={t('Average uses per person of the top {{n}} features', {
        n: features.length,
      })}
    >
      {yTicks.map((tick) => (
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
            {Number.isInteger(tick) ? tick : tick.toFixed(1)}
          </text>
        </g>
      ))}
      {features.map((f, i) => {
        const w = Math.min(44, bw * 0.64);
        const bx = L + i * bw + (bw - w) / 2;
        const cx = bx + w / 2;
        return (
          <g key={f.tagId} {...pick(f)}>
            <title>
              {t('{{name}}: {{n}} uses per person', {
                name: f.name,
                n: f.perUser.toFixed(1),
              })}
            </title>
            <rect
              x={L + i * bw}
              y={T}
              width={bw}
              height={H - T}
              fill="transparent"
            />
            <rect
              x={bx}
              y={y(f.perUser)}
              width={w}
              height={Math.max(1, y(0) - y(f.perUser))}
              rx={3}
              className="m-fuse__bar"
            />
            <text
              x={cx}
              y={y(f.perUser) - 6}
              textAnchor="middle"
              className="m-ret__value"
            >
              {f.perUser.toFixed(1)}
            </text>
            <Mark cx={cx} cy={H - B + 22} r={11} n={i + 1} />
          </g>
        );
      })}
    </svg>
  );
}

export default FeatureUsageChart;
