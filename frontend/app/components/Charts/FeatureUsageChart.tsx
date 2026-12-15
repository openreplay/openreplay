import { Button } from '@/ui/actions/button';
import { Popover, PopoverAnchor, PopoverContent } from '@/ui/overlays/popover';
import { ZoomOut } from 'lucide-react';
import React, { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import 'App/components/Dashboard/charts.css';
import {
  FEATURE_KINDS,
  type FeatureKind,
  type FeatureUsageItem,
} from 'App/mstore/types/featureUsage';

import {
  KIND_COLOR,
  KindRing,
  KindShape,
  type ShapeKind,
  kindLabelDy,
} from './KindShape';
import { useWidth } from './useWidth';

interface Props {
  features: FeatureUsageItem[];
  view: 'scatter' | 'intensity';
  /** which kinds are ranked */
  kinds: readonly FeatureKind[];
  /** the legend's shapes are switches when this is given */
  onKinds?: (kinds: FeatureKind[]) => void;
  inGrid?: boolean;
  onDrill?: (feature: FeatureUsageItem) => void;
  /** the drilled feature's key */
  selected?: string | null;
}

const SHAPE: Record<FeatureKind, ShapeKind> = {
  location: 'page',
  click: 'click',
  custom: 'event',
};

const niceMax = (v: number, step: number) =>
  Math.max(step, Math.ceil(v / step) * step);

/** A numbered shape, and the halo shown on hover and when it is drilled. */
function Mark({
  kind,
  cx,
  cy,
  r,
  n,
}: {
  kind: FeatureKind;
  cx: number;
  cy: number;
  r: number;
  n: number;
}) {
  const shape = SHAPE[kind];
  return (
    <>
      <KindRing kind={shape} cx={cx} cy={cy} r={r} />
      <KindShape kind={shape} cx={cx} cy={cy} r={r} />
      <text
        x={cx}
        y={cy + kindLabelDy(shape)}
        textAnchor="middle"
        className="m-fuse__rank"
      >
        {n}
      </text>
    </>
  );
}

/** The top 10 pages, clicks and custom events: popularity against frequency,
    or uses per person. A kind is a colour and a shape, each feature wears its
    rank, and the key beside the chart names it. */
function FeatureUsageChart({
  features,
  view,
  kinds,
  onKinds,
  inGrid,
  onDrill,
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
    location: t('Page'),
    click: t('Click'),
    custom: t('Event'),
  };
  const kindPlural: Record<FeatureKind, string> = {
    location: t('Pages'),
    click: t('Clicks'),
    custom: t('Events'),
  };
  // every kind shown: a click keeps that kind alone; then kinds add and
  // remove, and removing the last one shows them all
  const full = FEATURE_KINDS.every((k) => kinds.includes(k));
  const alone = (k: FeatureKind) => kinds.length === 1 && kinds[0] === k;
  const legendClick = (k: FeatureKind) => {
    if (full) onKinds?.([k]);
    else if (!kinds.includes(k))
      onKinds?.(FEATURE_KINDS.filter((x) => x === k || kinds.includes(x)));
    else
      onKinds?.(alone(k) ? [...FEATURE_KINDS] : kinds.filter((x) => x !== k));
  };
  const legendTitle = (k: FeatureKind) => {
    const name = kindPlural[k].toLowerCase();
    if (full) return t('Show only {{name}}', { name });
    if (!kinds.includes(k)) return t('Add {{name}}', { name });
    return alone(k) ? t('Show every type') : t('Remove {{name}}', { name });
  };
  // a mark and its row in the key are one feature: hovering either lights both
  const [hot, setHot] = useState<string | null>(null);
  const hover = (f: FeatureUsageItem) => {
    const on = () => setHot(f.key);
    const off = () => setHot((h) => (h === f.key ? null : h));
    return { onMouseEnter: on, onMouseLeave: off, onFocus: on, onBlur: off };
  };
  const pick = (f: FeatureUsageItem): React.SVGProps<SVGGElement> => ({
    ...hover(f),
    className: `m-fuse__mark${selected === f.key ? ' is-selected' : ''}${hot === f.key ? ' is-hot' : ''}`,
    ...(onDrill
      ? {
          role: 'button',
          tabIndex: 0,
          onClick: () => onDrill(f),
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onDrill(f);
            }
          },
        }
      : {}),
  });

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
                    <KindShape kind={SHAPE[k]} cx={7} cy={7} r={6.5} />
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
                    title={legendTitle(k)}
                    onClick={() => legendClick(k)}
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
            <Scatter
              features={features}
              W={W}
              H={H}
              pick={pick}
              hot={hot}
              setHot={setHot}
              selected={selected}
              onDrill={onDrill}
              brush={!inGrid}
            />
          ) : null}
          {W > 0 && features.length > 0 && view === 'intensity' ? (
            <Bars features={features} W={W} H={H} pick={pick} />
          ) : null}
        </div>
        {view === 'scatter' ? (
          <span className="m-fuse__xtitle">{t('Popularity')}</span>
        ) : null}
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
            const shape = SHAPE[f.kind];
            const body = (
              <>
                <svg
                  width={22}
                  height={22}
                  viewBox="0 0 22 22"
                  aria-hidden="true"
                >
                  <KindShape kind={shape} cx={11} cy={11} r={10} />
                  <text
                    x={11}
                    y={11 + kindLabelDy(shape) - 0.5}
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
            const cls = `m-fuse__row${selected === f.key ? ' is-selected' : ''}${hot === f.key ? ' is-hot' : ''}`;
            return (
              <li key={f.key}>
                {onDrill ? (
                  <button
                    type="button"
                    className={cls}
                    onClick={() => onDrill(f)}
                    {...hover(f)}
                  >
                    {body}
                  </button>
                ) : (
                  <div className={cls} {...hover(f)}>
                    {body}
                  </div>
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

const MARK_R = 13;
const MINI_R = 10;
// closer than this, two marks cover each other's number
const APART = MARK_R * 2 - 2;
// the plot's inner margin: a mark at 0% sits clear of the axis and its labels
const PAD = MARK_R + 4;

type Ranked = { f: FeatureUsageItem; i: number };
type Point = { x: number; y: number };
type Cluster = { at: Point; members: Ranked[] };
type Box = { x0: number; x1: number; y0: number; y1: number };

const apart = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Marks that would cover each other gather into one cluster, the best ranked first. */
function clusterOf(list: (Ranked & Point)[]): Cluster[] {
  const points: Record<number, Point> = {};
  for (const p of list) points[p.i] = p;
  const out: Cluster[] = [];
  for (const p of list) {
    const near = out.find((c) =>
      c.members.some((m) => apart(points[m.i], p) < APART),
    );
    if (near) near.members.push({ f: p.f, i: p.i });
    else out.push({ at: { x: p.x, y: p.y }, members: [{ f: p.f, i: p.i }] });
  }
  const centre = (c: Cluster) => ({
    x: c.members.reduce((s, m) => s + points[m.i].x, 0) / c.members.length,
    y: c.members.reduce((s, m) => s + points[m.i].y, 0) / c.members.length,
  });
  const touching = () => {
    for (let a = 0; a < out.length; a++) {
      for (let b = a + 1; b < out.length; b++) {
        if (apart(out[a].at, out[b].at) < APART) return [a, b];
      }
    }
    return null;
  };
  // a cluster sits at the middle of what it holds; one that then lands on a
  // neighbour takes it in, until nothing touches
  for (;;) {
    for (const c of out) c.at = centre(c);
    const pair = touching();
    if (!pair) return out;
    out[pair[0]].members.push(...out[pair[1]].members);
    out[pair[0]].members.sort((m, n) => m.i - n.i);
    out.splice(pair[1], 1);
  }
}

const pctTick = (v: number, span: number) => {
  if (Math.abs(v) < 1e-9) return '0%';
  if (span >= 8) return `${Math.round(v)}%`;
  return `${v.toFixed(span >= 0.8 ? 1 : 2)}%`;
};

function Scatter({
  features,
  W,
  H,
  pick,
  hot,
  setHot,
  selected,
  onDrill,
  brush,
}: {
  features: FeatureUsageItem[];
  W: number;
  H: number;
  pick: MarkProps;
  hot: string | null;
  setHot: (key: string | null) => void;
  selected?: string | null;
  onDrill?: (feature: FeatureUsageItem) => void;
  /** drag-to-zoom; off on a dashboard, where a drag moves the tile */
  brush: boolean;
}) {
  const { t } = useTranslation();
  const clipId = `m-fuse-clip-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const L = 44;
  const B = 28;
  const T = 16;
  const R = 20;
  const maxY = niceMax(
    Math.max(...features.map((f) => f.frequency), 1) * 1.08,
    4,
  );
  const whole: Box = { x0: 0, x1: 100, y0: 0, y1: maxY };
  const [zoom, setZoomState] = useState<Box | null>(null);
  // the bounds on screen, for the Escape listener that outlives its render
  const shown = useRef<Box | null>(null);
  const setZoomNow = (to: Box | null) => {
    shown.current = to;
    setZoomState(to);
  };
  const frame = useRef(0);
  const setZoom = (to: Box | null) => {
    cancelAnimationFrame(frame.current);
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      setZoomNow(to);
      return;
    }
    const from = shown.current ?? whole;
    const goal = to ?? whole;
    const t0 = performance.now();
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / 380);
      if (p >= 1) {
        setZoomNow(to);
        return;
      }
      const e = 1 - (1 - p) ** 3;
      const mix = (a: number, b: number) => a + (b - a) * e;
      setZoomNow({
        x0: mix(from.x0, goal.x0),
        x1: mix(from.x1, goal.x1),
        y0: mix(from.y0, goal.y0),
        y1: mix(from.y1, goal.y1),
      });
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  const zoomed = zoom != null;
  useEffect(() => {
    if (!zoomed) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setZoom(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [zoomed]);

  const { x0: dx0, x1: dx1, y0: dy0, y1: dy1 } = zoom ?? whole;
  const left = L + PAD;
  const right = W - R;
  const top = T;
  const bottom = H - B - PAD;
  const x = (p: number) => left + ((p - dx0) / (dx1 - dx0)) * (right - left);
  const y = (v: number) => bottom - ((v - dy0) / (dy1 - dy0)) * (bottom - top);
  const inX = (px: number) =>
    dx0 + ((px - left) / (right - left)) * (dx1 - dx0);
  const inY = (py: number) =>
    dy0 + ((bottom - py) / (bottom - top)) * (dy1 - dy0);
  const xTicks = [0, 1, 2, 3, 4].map((i) => dx0 + ((dx1 - dx0) / 4) * i);
  const yTicks = [0, 1, 2, 3, 4].map((i) => dy0 + ((dy1 - dy0) / 4) * i);
  const truePoint = (f: FeatureUsageItem) => ({
    x: x(f.popularity),
    y: y(f.frequency),
  });
  // in a zoom, only what falls inside it, with a mark's radius of slack
  const inside = (p: Point) =>
    !zoom ||
    (p.x >= left - MARK_R &&
      p.x <= right + MARK_R &&
      p.y >= top - MARK_R &&
      p.y <= bottom + MARK_R);
  const clusters = clusterOf(
    features.map((f, i) => ({ f, i, ...truePoint(f) })).filter(inside),
  );

  const [open, setOpen] = useState<number | null>(null);
  const shut = useRef(0);
  const enter = (k: number) => {
    window.clearTimeout(shut.current);
    setOpen(k);
  };
  const leave = () => {
    window.clearTimeout(shut.current);
    shut.current = window.setTimeout(() => setOpen(null), 160);
  };
  const lit = (c: Cluster, k: number) =>
    open === k || (!!hot && c.members.some((m) => m.f.key === hot));
  // the hovered member, else the selected one, steps out of its cluster
  const chosen = (c: Cluster) =>
    c.members.length < 2
      ? undefined
      : (c.members.find((m) => m.f.key === hot) ??
        c.members.find((m) => m.f.key === selected));
  const tip = (f: FeatureUsageItem) =>
    t('{{name}}: {{users}}% of users, {{share}}% of interactions', {
      name: f.name,
      users: f.popularity.toFixed(0),
      share: f.frequency.toFixed(1),
    });

  const [drag, setDrag] = useState<Box | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const local = (e: React.PointerEvent) => {
    const r = svgRef.current!.getBoundingClientRect();
    return {
      px: Math.min(right, Math.max(left, e.clientX - r.left)),
      py: Math.min(bottom, Math.max(top, e.clientY - r.top)),
    };
  };

  const pressed = useRef<number | null>(null);
  // just far enough to part the cluster's two closest features; features on
  // the very same spot cannot be parted, so the click opens the list
  const zoomInto = (c: Cluster, k: number) => {
    const pts = c.members.map((m) => truePoint(m.f));
    let near = Infinity;
    for (let a = 0; a < pts.length; a++) {
      for (let b = a + 1; b < pts.length; b++) {
        const d = apart(pts[a], pts[b]);
        if (d > 0.5) near = Math.min(near, d);
      }
    }
    if (!Number.isFinite(near)) {
      setOpen((o) => (o === k ? null : k));
      return;
    }
    const z = Math.min(400, Math.max(1.5, (MARK_R * 2 * 1.6) / near));
    const ps = c.members.map((m) => m.f.popularity);
    const fs = c.members.map((m) => m.f.frequency);
    const cx = (Math.min(...ps) + Math.max(...ps)) / 2;
    const cy = (Math.min(...fs) + Math.max(...fs)) / 2;
    const sx = Math.max(
      (dx1 - dx0) / z,
      (Math.max(...ps) - Math.min(...ps)) * 1.6,
    );
    const sy = Math.max(
      (dy1 - dy0) / z,
      (Math.max(...fs) - Math.min(...fs)) * 1.6,
    );
    const x0 = Math.max(0, cx - sx / 2);
    const y0 = Math.max(0, cy - sy / 2);
    setOpen(null);
    setHot(null);
    setZoom({ x0, x1: x0 + sx, y0, y1: y0 + sy });
  };

  // the last first, so the first of the ranking is on top where two meet;
  // what is lit is drawn after the rest
  const order = clusters.map((c, k) => ({ c, k })).reverse();
  const calm = order.filter(({ c, k }) => !lit(c, k));
  const lifted = order.filter(({ c, k }) => lit(c, k));
  // under keyboard focus nothing is lifted: moving the focused mark breaks the tab order
  const [tabbing, setTabbing] = useState(false);

  const markOf = ({ c, k }: { c: Cluster; k: number }) => {
    const lead = c.members[0];
    if (c.members.length === 1) {
      return (
        <g key={lead.f.key} {...pick(lead.f)}>
          <title>{tip(lead.f)}</title>
          <Mark
            kind={lead.f.kind}
            cx={c.at.x}
            cy={c.at.y}
            r={MARK_R}
            n={lead.i + 1}
          />
        </g>
      );
    }
    if (chosen(c)) return null;
    return (
      <g
        key={`c${k}`}
        className={`m-fuse__mark m-fuse__pile${lit(c, k) ? ' is-hot' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={`${t('{{n}} features here', { n: c.members.length })}: ${c.members.map((m) => m.f.name).join(', ')}`}
        aria-expanded={open === k}
        onMouseEnter={() => enter(k)}
        onMouseLeave={leave}
        onFocus={() => enter(k)}
        onBlur={leave}
        // a press and a release, not a click: the cluster is redrawn a layer
        // up between the two, and the browser then drops the click
        onPointerDown={() => {
          pressed.current = k;
        }}
        onPointerUp={() => {
          if (pressed.current === k) zoomInto(c, k);
          pressed.current = null;
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            zoomInto(c, k);
          } else if (e.key === 'Escape') setOpen(null);
        }}
      >
        <g className="m-fuse__pilebody">
          <circle
            className="m-fuse__hit"
            cx={c.at.x}
            cy={c.at.y}
            r={Math.max(
              MARK_R,
              ...c.members.map((m) => apart(truePoint(m.f), c.at) + MINI_R + 3),
            )}
          />
          {c.members
            .map((m, j) => ({ m, j }))
            .reverse()
            .map(({ m, j }) => {
              const tp = truePoint(m.f);
              const shape = SHAPE[m.f.kind];
              return (
                <g key={m.f.key} className="m-fuse__mini">
                  <KindShape kind={shape} cx={tp.x} cy={tp.y} r={MINI_R} />
                  {j === 0 ? (
                    <text
                      x={tp.x}
                      y={tp.y + kindLabelDy(shape) - 0.5}
                      textAnchor="middle"
                      className="m-fuse__rank m-fuse__rank--mini"
                    >
                      {m.i + 1}
                    </text>
                  ) : null}
                </g>
              );
            })}
        </g>
      </g>
    );
  };

  // the chosen member at its own point; once selected and the list shut, the
  // others stay behind it with their count
  const stepOut = ({ c, k }: { c: Cluster; k: number }) => {
    const m = chosen(c);
    if (!m) return null;
    const p = truePoint(m.f);
    const isSel = m.f.key === selected;
    const others = c.members.filter((o) => o !== m);
    const more = others.length;
    const click = () => {
      onDrill?.(m.f);
      // unselected: straight back to the cluster's hover and its list
      if (isSel) {
        setHot(null);
        enter(k);
      } else setOpen(null);
    };
    return (
      <g
        key={`out${m.f.key}`}
        className="m-fuse__out"
        onMouseEnter={() => enter(k)}
        onMouseLeave={leave}
        style={
          {
            transform: `translate(${p.x}px, ${p.y}px)`,
            '--m-fuse-from': `translate(${c.at.x}px, ${c.at.y}px)`,
          } as React.CSSProperties
        }
      >
        {isSel && open !== k ? (
          <g
            className="m-fuse__stack"
            role="button"
            tabIndex={0}
            aria-label={`${t('{{n}} features here', { n: c.members.length })}: ${c.members.map((o) => o.f.name).join(', ')}`}
            onMouseEnter={() => enter(k)}
            onMouseLeave={leave}
            onFocus={() => enter(k)}
            onBlur={leave}
            onClick={() => setOpen((o) => (o === k ? null : k))}
          >
            <circle
              className="m-fuse__hit"
              cx={c.at.x - p.x}
              cy={c.at.y - p.y}
              r={Math.max(
                MARK_R,
                ...c.members.map(
                  (o) => apart(truePoint(o.f), c.at) + MINI_R + 5,
                ),
              )}
            />
            {others.map((o) => {
              const tp = truePoint(o.f);
              return (
                <g key={o.f.key} className="m-fuse__mini">
                  <KindShape
                    kind={SHAPE[o.f.kind]}
                    cx={tp.x - p.x}
                    cy={tp.y - p.y}
                    r={MINI_R}
                  />
                </g>
              );
            })}
            <g className="m-fuse__more">
              <rect
                x={MARK_R - 4}
                y={-MARK_R - 10}
                width={more > 8 ? 26 : 22}
                height={16}
                rx={8}
              />
              <text
                x={MARK_R - 4 + (more > 8 ? 13 : 11)}
                y={-MARK_R + 2}
                textAnchor="middle"
              >
                +{more}
              </text>
            </g>
          </g>
        ) : null}
        <g {...pick(m.f)} onClick={click}>
          <title>{tip(m.f)}</title>
          <Mark kind={m.f.kind} cx={0} cy={0} r={MARK_R} n={m.i + 1} />
        </g>
      </g>
    );
  };

  return (
    <div className="m-fuse__canvas">
      <svg
        ref={svgRef}
        width={W}
        height={H}
        role="img"
        aria-label={t('Popularity and frequency of the top {{n}} features', {
          n: features.length,
        })}
        className={drag ? 'is-dragging' : undefined}
      >
        {xTicks.map((tick, i) => (
          <g key={`x${i}`}>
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
              {pctTick(tick, dx1 - dx0)}
            </text>
          </g>
        ))}
        {yTicks.map((tick, i) => (
          <g key={`y${i}`}>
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
              {pctTick(tick, dy1 - dy0)}
            </text>
          </g>
        ))}
        {/* the ground a zoom is dragged on, under the marks so a mark still clicks */}
        {brush ? (
          <rect
            className="m-fuse__ground"
            x={L}
            y={T}
            width={W - R - L}
            height={H - B - T}
            fill="transparent"
            onPointerDown={(e) => {
              // a touch drag scrolls the page
              if (e.pointerType === 'touch') return;
              const { px, py } = local(e);
              e.currentTarget.setPointerCapture(e.pointerId);
              setDrag({ x0: px, y0: py, x1: px, y1: py });
            }}
            onPointerMove={(e) => {
              if (!drag) return;
              const { px, py } = local(e);
              setDrag({ ...drag, x1: px, y1: py });
            }}
            onPointerUp={() => {
              if (
                drag &&
                Math.abs(drag.x1 - drag.x0) > 12 &&
                Math.abs(drag.y1 - drag.y0) > 12
              ) {
                setOpen(null);
                setZoom({
                  x0: inX(Math.min(drag.x0, drag.x1)),
                  x1: inX(Math.max(drag.x0, drag.x1)),
                  y0: inY(Math.max(drag.y0, drag.y1)),
                  y1: inY(Math.min(drag.y0, drag.y1)),
                });
              }
              setDrag(null);
            }}
            onPointerCancel={() => setDrag(null)}
          />
        ) : null}
        <clipPath id={clipId}>
          <rect
            x={L}
            y={T - MARK_R - 10}
            width={W - R - L + MARK_R}
            height={H - B - T + MARK_R + 10}
          />
        </clipPath>
        <g
          clipPath={zoom ? `url(#${clipId})` : undefined}
          onFocus={(e) => {
            if (e.target.matches(':focus-visible')) setTabbing(true);
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setTabbing(false);
          }}
        >
          {/* one list, so a lifted mark is moved, never remounted */}
          {(tabbing ? order : [...calm, ...lifted]).map(markOf)}
          {order.map(stepOut)}
        </g>
        {drag ? (
          <rect
            className="m-fuse__brush"
            x={Math.min(drag.x0, drag.x1)}
            y={Math.min(drag.y0, drag.y1)}
            width={Math.abs(drag.x1 - drag.x0)}
            height={Math.abs(drag.y1 - drag.y0)}
          />
        ) : null}
      </svg>
      {zoom ? (
        <Button
          variant="subtle"
          size="sm"
          className="m-fuse__reset"
          onClick={() => setZoom(null)}
        >
          <ZoomOut size={13} />
          {t('Reset zoom')}
        </Button>
      ) : null}
      {clusters.map((c, k) =>
        c.members.length < 2 ? null : (
          <Popover
            key={`p${k}`}
            open={open === k}
            onOpenChange={(o) => {
              if (!o) setOpen(null);
            }}
          >
            <PopoverAnchor asChild>
              <span
                className="m-fuse__anchor"
                style={{ left: c.at.x, top: c.at.y }}
                aria-hidden="true"
              />
            </PopoverAnchor>
            <PopoverContent
              side="right"
              align="center"
              sideOffset={MARK_R + 10}
              className="m-fuse__pilelist"
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              // a press or a focus on the chart is the chart's own: closing
              // here loses the cluster's click, and the focus that opened it
              onInteractOutside={(e) => {
                if ((e.target as Element | null)?.closest?.('.m-fuse__canvas'))
                  e.preventDefault();
              }}
              onMouseEnter={() => enter(k)}
              onMouseLeave={leave}
              onFocus={() => enter(k)}
              onBlur={leave}
            >
              <p className="m-fuse__pilehead">
                {t('{{n}} features here', { n: c.members.length })}
              </p>
              <ul>
                {c.members.map(({ f, i }) => {
                  const shape = SHAPE[f.kind];
                  const cls = `m-fuse__pilerow${selected === f.key ? ' is-selected' : ''}${hot === f.key ? ' is-hot' : ''}`;
                  const lights = {
                    onMouseEnter: () => setHot(f.key),
                    onMouseLeave: () => setHot(null),
                  };
                  const body = (
                    <>
                      <svg
                        width={20}
                        height={20}
                        viewBox="0 0 20 20"
                        aria-hidden="true"
                      >
                        <KindShape kind={shape} cx={10} cy={10} r={9} />
                        <text
                          x={10}
                          y={10 + kindLabelDy(shape) - 0.5}
                          textAnchor="middle"
                          className="m-fuse__rank"
                        >
                          {i + 1}
                        </text>
                      </svg>
                      <span className="m-fuse__name" title={f.name}>
                        {f.name}
                      </span>
                    </>
                  );
                  return (
                    <li key={f.key}>
                      {onDrill ? (
                        <button
                          type="button"
                          className={cls}
                          onClick={() => {
                            onDrill(f);
                            setHot(null);
                            setOpen(null);
                          }}
                          {...lights}
                        >
                          {body}
                        </button>
                      ) : (
                        <div className={cls} {...lights}>
                          {body}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </PopoverContent>
          </Popover>
        ),
      )}
    </div>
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
          <g key={f.key} {...pick(f)}>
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
              fill={KIND_COLOR[SHAPE[f.kind]]}
            />
            <text
              x={cx}
              y={y(f.perUser) - 6}
              textAnchor="middle"
              className="m-ret__value"
            >
              {f.perUser.toFixed(1)}
            </text>
            <Mark kind={f.kind} cx={cx} cy={H - B + 22} r={11} n={i + 1} />
          </g>
        );
      })}
    </svg>
  );
}

export default FeatureUsageChart;
