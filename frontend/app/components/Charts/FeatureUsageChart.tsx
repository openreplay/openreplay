import React, { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import {
  KIND_COLOR,
  KindShape,
} from 'App/components/Audits/report/ReportCharts';
import 'App/components/Dashboard/charts.css';
import {
  FEATURE_KINDS,
  type FeatureKind,
  type FeatureUsageItem,
} from 'App/mstore/types/featureUsage';

import { useWidth } from './useWidth';

interface Props {
  features: FeatureUsageItem[];
  view: 'scatter' | 'intensity';
  /** which kinds are ranked */
  kinds: readonly FeatureKind[];
  /** the legend's shapes are switches when given (the card page) */
  onKinds?: (kinds: FeatureKind[]) => void;
  inGrid?: boolean;
  onDrill?: (feature: FeatureUsageItem) => void;
  /** a feature the sessions list cannot be narrowed to is not clickable */
  canDrill?: (feature: FeatureUsageItem) => boolean;
  /** the drilled feature's name */
  selected?: string | null;
}

// the number sits a little lower in a triangle, where its body is
const dy = (kind: FeatureKind) => (kind === 'event' ? 6 : 4);
const niceMax = (v: number, step: number) =>
  Math.max(step, Math.ceil(v / step) * step);

/** The mark's own outline pushed out by one gap, so a halo has its shape. */
function KindRing({
  kind,
  cx,
  cy,
  r,
  gap = 4,
}: {
  kind: FeatureKind;
  cx: number;
  cy: number;
  r: number;
  gap?: number;
}) {
  if (kind === 'page')
    return <circle className="m-fuse__ring" cx={cx} cy={cy} r={r + gap} />;
  if (kind === 'click') {
    const h = r * 0.88 + gap;
    return (
      <rect
        className="m-fuse__ring"
        x={cx - h}
        y={cy - h}
        width={h * 2}
        height={h * 2}
        rx={r * 0.22 + gap}
      />
    );
  }
  // KindShape's triangle grown from its incentre, the same gap on all sides
  const k = r - 1.25;
  const iy = cy + k * 0.2116;
  const inr = k * 0.5884;
  const s = (inr + 1.25 + gap) / inr;
  const pt = (px: number, py: number) =>
    `${cx + (px - cx) * s},${iy + (py - iy) * s}`;
  return (
    <polygon
      className="m-fuse__ring"
      strokeLinejoin="round"
      points={`${pt(cx, cy - k)} ${pt(cx + k, cy + k * 0.8)} ${pt(cx - k, cy + k * 0.8)}`}
    />
  );
}

/** The top 10 features: popularity against frequency, or uses per person.
    A kind is a colour and a shape; each feature wears its rank, and the key
    beside the chart names it. */
function FeatureUsageChart({
  features,
  view,
  kinds,
  onKinds,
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
  const kindLabel: Record<FeatureKind, string> = {
    page: t('Page'),
    click: t('Click'),
    event: t('Custom event'),
  };
  const kindPlural: Record<FeatureKind, string> = {
    page: t('pages'),
    click: t('clicks'),
    event: t('custom events'),
  };
  const toggle = (k: FeatureKind) => {
    if (!onKinds) return;
    const next = kinds.includes(k)
      ? kinds.filter((x) => x !== k)
      : FEATURE_KINDS.filter((x) => x === k || kinds.includes(x));
    // the last kind on stays on
    if (next.length) onKinds(next);
  };
  const drillable = (f: FeatureUsageItem) =>
    !!onDrill && (canDrill?.(f) ?? true);
  const pick = (f: FeatureUsageItem): React.SVGProps<SVGGElement> =>
    drillable(f)
      ? {
          className: `m-fuse__mark${selected === f.name ? ' is-selected' : ''}`,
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
          <span
            className="m-fuse__legend"
            role={onKinds ? 'group' : undefined}
            aria-label={onKinds ? t('Feature types') : undefined}
          >
            {FEATURE_KINDS.map((k) => {
              const on = kinds.includes(k);
              const body = (
                <>
                  <svg
                    width={14}
                    height={14}
                    viewBox="0 0 14 14"
                    aria-hidden="true"
                  >
                    <KindShape kind={k} cx={7} cy={7} r={6.5} />
                  </svg>
                  {kindLabel[k]}
                </>
              );
              if (onKinds)
                return (
                  <button
                    key={k}
                    type="button"
                    className={`m-fuse__kind${on ? '' : ' is-off'}`}
                    aria-pressed={on}
                    title={
                      on
                        ? t('Hide {{kinds}}', { kinds: kindPlural[k] })
                        : t('Show {{kinds}}', { kinds: kindPlural[k] })
                    }
                    onClick={() => toggle(k)}
                  >
                    {body}
                  </button>
                );
              return on ? (
                <span key={k} className="m-fuse__kind">
                  {body}
                </span>
              ) : null;
            })}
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
                  'Popularity is the share of unique users who used a feature. Frequency is its share of all page views, clicks and custom events.',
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
                  <KindShape kind={f.kind} cx={11} cy={11} r={10} />
                  <text
                    x={11}
                    y={11 + dy(f.kind) - 0.5}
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
            const cls = `m-fuse__row${selected === f.name ? ' is-selected' : ''}`;
            return (
              <li key={f.name}>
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
          <g key={f.name} {...pick(f)}>
            <title>
              {t('{{name}}: {{users}}% of users, {{share}}% of interactions', {
                name: f.name,
                users: f.popularity.toFixed(0),
                share: f.frequency.toFixed(1),
              })}
            </title>
            <KindRing
              kind={f.kind}
              cx={x(f.popularity)}
              cy={y(f.frequency)}
              r={13}
            />
            <KindShape
              kind={f.kind}
              cx={x(f.popularity)}
              cy={y(f.frequency)}
              r={13}
            />
            <text
              x={x(f.popularity)}
              y={y(f.frequency) + dy(f.kind)}
              textAnchor="middle"
              className="m-fuse__rank"
            >
              {i + 1}
            </text>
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
          <g key={f.name} {...pick(f)}>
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
              fill={KIND_COLOR[f.kind]}
            />
            <text
              x={cx}
              y={y(f.perUser) - 6}
              textAnchor="middle"
              className="m-ret__value"
            >
              {f.perUser.toFixed(1)}
            </text>
            <KindRing kind={f.kind} cx={cx} cy={H - B + 22} r={11} />
            <KindShape kind={f.kind} cx={cx} cy={H - B + 22} r={11} />
            <text
              x={cx}
              y={H - B + 22 + dy(f.kind)}
              textAnchor="middle"
              className="m-fuse__rank"
            >
              {i + 1}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export default FeatureUsageChart;
