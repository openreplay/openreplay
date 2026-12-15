import { Button } from '@/ui/actions/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/actions/dropdown-menu';
import { ChartKey } from '@/ui/data/ChartKey';
import { ChartStamp } from '@/ui/data/ChartStamp';
import {
  type ChartTheme,
  EChart,
  baseOption,
  mixHex,
  useChartTheme,
} from '@/ui/data/chart';
import { LINE_SMOOTH_SMALL, echartsSmooth } from '@/ui/data/line-smooth';
import type * as echarts from 'echarts/core';
import { Undo2, X } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { clockLabel, compactCount } from '../logs-logic';
import {
  NO_CODE,
  STEP_WORDS,
  type SignalBucket,
  type SignalTotals,
} from './traces-logic';
import { fmtCount, fmtDuration } from './traces-model';

export interface TraceSignalsProps {
  buckets: readonly SignalBucket[];
  step: number;
  total: SignalTotals;
  /** what a row is: trace or span */
  noun: [string, string];
  /** a span dragged across any chart, or one bar clicked */
  onWindow: (from: number, to: number) => void;
  /** keep only what ran past this many ms (the Duration chart's p95) */
  onSlower: (ms: number) => void;
  slowActive?: boolean;
  onSlowOff?: () => void;
  /** after a chart narrowed the window: the way back */
  back?: { label: string; onBack: () => void };
  withDate: boolean;
  zone: string;
  /** the Errors key's codes: is this the only one in the search */
  codeActive: (code: string) => boolean;
  onCode: (code: string) => void;
  /** the API has duration percentiles: the Duration chart and its filter */
  percentiles?: boolean;
}

/** kinds with a colour of their own; the rest are one Other */
const KINDS = 4;

const byCount = (m: Map<string, number>) =>
  [...m.entries()].sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]));
const codesOf = (run: readonly SignalBucket[]) => {
  const m = new Map<string, number>();
  for (const b of run)
    for (const [k, c] of Object.entries(b.byCode))
      m.set(k, (m.get(k) ?? 0) + c);
  return m;
};

/**
 * The signals: Traces (or Spans), Errors and, with percentiles, Duration. One
 * time axis: a pointer reads the same minute in every head, and every chart
 * narrows the window on a drag. Errors stack by the HTTP code of the first
 * failure where the API splits them, four shades of red and a grey Other.
 */
export function TraceSignals({
  buckets,
  step,
  total,
  noun,
  onWindow,
  onSlower,
  slowActive,
  onSlowOff,
  back,
  withDate,
  zone,
  codeActive,
  onCode,
  percentiles = true,
}: TraceSignalsProps) {
  const { t } = useTranslation();
  const theme = useChartTheme();
  const [hover, setHover] = useState<number | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const [hotLine, setHotLine] = useState<'p50' | 'p95' | null>(null);
  const [brush, setBrush] = useState<{ a: number; b: number } | null>(null);
  const secs = step < 60_000;
  const labels = useMemo(
    () => buckets.map((b) => clockLabel(b.from, withDate, zone, secs)),
    [buckets, withDate, zone, secs],
  );
  const danger = useMemo(() => {
    const v = getComputedStyle(document.documentElement)
      .getPropertyValue('--m-mark-danger')
      .trim();
    return /^#[0-9a-f]{6}$/i.test(v) ? v : theme.danger;
  }, [theme]);
  const shades = useMemo(
    () => [
      danger,
      mixHex(danger, '#000000', 0.42),
      mixHex(danger, '#ffffff', 0.38),
      mixHex(danger, '#ffffff', 0.68),
    ],
    [danger],
  );
  const windowBy = useMemo(() => byCount(codesOf(buckets)), [buckets]);
  const codes = useMemo(() => windowBy.map(([k]) => k), [windowBy]);
  const named = codes.slice(0, KINDS);

  const focus = brush
    ? buckets.slice(brush.a, brush.b + 1)
    : hover != null && buckets[hover]
      ? [buckets[hover]]
      : null;
  // the share bar over the plot: a segment per code, its share of the errors read
  const shareOf = useMemo(() => {
    const m = codesOf(focus && focus.length ? focus : buckets);
    const all = [...m.values()].reduce((n, c) => n + c, 0);
    if (all === 0) return [];
    const segs = named.map((k, i) => ({
      name: k,
      n: m.get(k) ?? 0,
      colour: shades[i],
    }));
    const rest = all - segs.reduce((n, g) => n + g.n, 0);
    if (rest > 0) segs.push({ name: t('Other'), n: rest, colour: theme.axis });
    return segs
      .filter((g) => g.n > 0)
      .map((g) => ({ ...g, pct: (g.n / all) * 100 }));
  }, [focus, buckets, named, shades, theme, t]);
  const read = useMemo(() => {
    if (!focus) return total;
    const count = focus.reduce((n, b) => n + b.count, 0);
    const errors = focus.reduce((n, b) => n + b.errors, 0);
    // a span of bars: the slowest bar's p95, the middle bar's p50
    const p95 = Math.max(0, ...focus.map((b) => b.p95));
    const p50s = focus
      .map((b) => b.p50)
      .filter((x) => x > 0)
      .sort((a, b) => a - b);
    return { count, errors, p95, p50: p50s[Math.floor(p50s.length / 2)] ?? 0 };
  }, [focus, total]);
  // at rest the window's codes, pointed at a minute that minute's
  const failedBy = useMemo(
    () => (focus ? byCount(codesOf(focus)) : windowBy),
    [focus, windowBy],
  );
  const minutes = buckets.length
    ? (buckets[buckets.length - 1].to - buckets[0].from) / 60_000
    : 0;
  const perMin = buckets.length ? total.count / Math.max(1, minutes) : 0;
  const rate =
    perMin >= 1
      ? t('{{n}}/min', { n: fmtCount(Math.round(perMin)) })
      : t('{{n}}/h', { n: (perMin * 60).toFixed(1).replace(/\.0$/, '') });

  const common = {
    labels,
    theme,
    hover,
    setHover,
    setBrush,
    brush,
    onWindow,
    buckets,
    step: STEP_WORDS(step),
  };
  // two lines, two hues: chart slots 1 (p50) and 5 (p95); each figure wears its line's colour
  const p95Hue = theme.series[4] ?? theme.text;
  const p50Hue = theme.series[0] ?? theme.axis;
  const span =
    brush && focus && focus.length
      ? `${clockLabel(focus[0].from, withDate, zone, secs)}${
          focus.length > 1
            ? ` ${t('to')} ${clockLabel(focus[focus.length - 1].to, withDate, zone, secs)}`
            : ''
        }`
      : null;
  const slowReady = percentiles && total.p95 > 0 && !focus;

  return (
    <div className="m-trc-signals">
      <div
        className={`m-trc-signals__row${percentiles ? '' : ' m-trc-signals__row--two'}`}
      >
        <SignalChart
          {...common}
          title={noun[1][0].toUpperCase() + noun[1].slice(1)}
          figure={fmtCount(read.count)}
          sub={focus ? undefined : rate}
          series={[
            {
              type: 'bar',
              data: buckets.map((b) => b.count),
              color: theme.axis,
            },
          ]}
          yFormat={(v) => compactCount(v)}
          ariaLabel={t('{{what}} over time', { what: noun[1] })}
        />
        <SignalChart
          {...common}
          title={t('Errors')}
          figure={fmtCount(read.errors)}
          sub={
            !focus && read.count && failedBy.length === 0
              ? `${((read.errors / read.count) * 100).toFixed(1).replace(/\.0$/, '')}%`
              : undefined
          }
          tone={read.errors > 0 ? 'danger' : undefined}
          mix={
            shareOf.length > 0 ? (
              <span
                className="m-trc-mix"
                role="img"
                aria-label={t('Errors by HTTP code: {{list}}', {
                  list: shareOf
                    .map((g) => `${g.name} ${Math.round(g.pct)}%`)
                    .join(', '),
                })}
              >
                {shareOf.map((g) => (
                  <span
                    key={g.name}
                    className="m-trc-mix__seg"
                    style={{
                      width: `${g.pct}%`,
                      background: g.colour,
                      opacity: hot != null && hot !== g.name ? 0.25 : 1,
                    }}
                    title={`${g.name} · ${Math.round(g.pct)}%`}
                  />
                ))}
              </span>
            ) : undefined
          }
          keyed={
            failedBy.length > 0 ? (
              <>
                {failedBy.slice(0, 3).map(([k, n]) => {
                  const at = named.indexOf(k);
                  const body = (
                    <>
                      <span
                        className="m-ckey__mark"
                        style={{
                          background: at >= 0 ? shades[at] : theme.axis,
                        }}
                        aria-hidden="true"
                      />
                      <span className="m-trc-signals__key">
                        {k === NO_CODE ? t('No code') : k}
                      </span>{' '}
                      {fmtCount(n)}
                    </>
                  );
                  return k !== NO_CODE ? (
                    <ChartKey
                      key={k}
                      className="m-trc-signals__pair"
                      selected={codeActive(k)}
                      off={
                        !codeActive(k) && failedBy.some(([c]) => codeActive(c))
                      }
                      lit={hot === k}
                      title={
                        codeActive(k)
                          ? t('Show every code again')
                          : t('Only {{code}}', { code: k })
                      }
                      onMouseEnter={() => setHot(k)}
                      onMouseLeave={() => setHot(null)}
                      onFocus={() => setHot(k)}
                      onBlur={() => setHot(null)}
                      onClick={() => onCode(k)}
                    >
                      {body}
                    </ChartKey>
                  ) : (
                    <span
                      key={k}
                      className="m-trc-signals__pair"
                      onMouseEnter={() => setHot(k)}
                      onMouseLeave={() => setHot(null)}
                    >
                      {body}
                    </span>
                  );
                })}
                {failedBy.length > 3 && (
                  <DropdownMenu onOpenChange={(open) => !open && setHot(null)}>
                    <DropdownMenuTrigger asChild>
                      <ChartKey
                        className="m-trc-signals__pair"
                        aria-label={t('{{n}} more HTTP codes', {
                          n: failedBy.length - 3,
                        })}
                      >
                        +{failedBy.length - 3}
                      </ChartKey>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="m-trc-more">
                      {failedBy.slice(3).map(([k, n]) => {
                        const at = named.indexOf(k);
                        return (
                          <DropdownMenuItem
                            key={k}
                            disabled={k === NO_CODE}
                            onSelect={() => onCode(k)}
                            onMouseEnter={() => setHot(k)}
                            onFocus={() => setHot(k)}
                          >
                            <span
                              className="m-trc-signals__swatch"
                              style={{
                                background: at >= 0 ? shades[at] : theme.axis,
                              }}
                              aria-hidden="true"
                            />
                            <span style={{ flex: 1 }}>
                              {k === NO_CODE ? t('No code') : k}
                            </span>
                            <b className="m-trc-more__n">{fmtCount(n)}</b>
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
              </>
            ) : undefined
          }
          series={
            named.length === 0
              ? [
                  {
                    type: 'bar',
                    data: buckets.map((b) => b.errors),
                    color: danger,
                  },
                ]
              : [
                  ...named.map((k, i) => ({
                    type: 'bar' as const,
                    stack: 'codes',
                    dim: hot != null && hot !== k,
                    data: buckets.map((b) => b.byCode[k] ?? 0),
                    color: shades[i],
                  })),
                  ...(codes.length > KINDS
                    ? [
                        {
                          type: 'bar' as const,
                          stack: 'codes',
                          dim: hot != null && hot !== t('Other'),
                          data: buckets.map(
                            (b) =>
                              b.errors -
                              named.reduce((n, k) => n + (b.byCode[k] ?? 0), 0),
                          ),
                          color: theme.axis,
                        },
                      ]
                    : []),
                ]
          }
          yFormat={(v) => compactCount(v)}
          ariaLabel={t('Errors over time')}
          categoryAt={(i, v) => {
            const b = buckets[i];
            if (!b || !(v > 0)) return null;
            let top = 0;
            for (const k of named) {
              top += b.byCode[k] ?? 0;
              if (v <= top) return (b.byCode[k] ?? 0) > 0 ? k : null;
            }
            return v <= b.errors && b.errors - top > 0 ? t('Other') : null;
          }}
          onCategory={setHot}
        />
        {percentiles && (
          <SignalChart
            {...common}
            title={t('Duration')}
            figure={null}
            keyed={(
              [
                ['p50', read.p50, p50Hue],
                ['p95', read.p95, p95Hue],
              ] as const
            ).map(([k, v, hue]) => (
              <ChartKey
                key={k}
                className="m-trc-signals__pair"
                lit={hotLine === k}
                onMouseEnter={() => setHotLine(k)}
                onMouseLeave={() => setHotLine(null)}
                onFocus={() => setHotLine(k)}
                onBlur={() => setHotLine(null)}
              >
                <span
                  className="m-ckey__mark"
                  style={{ background: hue }}
                  aria-hidden="true"
                />
                <span className="m-trc-signals__key">{k}</span> {fmtDuration(v)}
              </ChartKey>
            ))}
            categoryAt={(i, v) => {
              const b = buckets[i];
              if (!b || !b.count) return null;
              return Math.abs(v - b.p50) < Math.abs(v - b.p95) ? 'p50' : 'p95';
            }}
            onCategory={(k) => setHotLine(k as 'p50' | 'p95' | null)}
            series={[
              {
                type: 'line',
                data: buckets.map((b) => (b.count ? b.p50 : null)),
                color: p50Hue,
                dim: hotLine === 'p95',
                lit: hotLine === 'p50',
              },
              {
                type: 'line',
                data: buckets.map((b) => (b.count ? b.p95 : null)),
                color: p95Hue,
                dim: hotLine === 'p50',
                lit: hotLine === 'p95',
              },
            ]}
            yFormat={(v) => fmtDuration(v)}
            ariaLabel={t('Duration over time, p50 and p95')}
          />
        )}
      </div>
      <div className="m-trc-signals__caption">
        {back && (
          <Button variant="subtle" size="sm" onClick={back.onBack}>
            <Undo2 size={13} aria-hidden="true" />
            {t('Back to {{label}}', { label: back.label })}
          </Button>
        )}
        <span
          className={`m-trc-signals__note${span ? ' is-reading' : ''}`}
          aria-live="polite"
        >
          {span ? (
            <>
              <b>{span}</b> · {fmtCount(read.count)}{' '}
              {read.count === 1 ? noun[0] : noun[1]}
              {brush && (
                <span className="m-trc-signals__cue">
                  {' '}
                  · {t('release to narrow')}
                </span>
              )}
            </>
          ) : (
            <>
              {t('Bars of {{step}}', { step: STEP_WORDS(step) })}
              <span className="m-trc-signals__cue">
                {' '}
                · {t('drag across any chart to narrow')}
              </span>
            </>
          )}
        </span>
        {/* kept in the layout while idle, so the line never changes height */}
        {percentiles && (
          <Button
            variant="subtle"
            size="sm"
            className={`m-trc-signals__slow${slowActive || slowReady ? '' : ' is-idle'}`}
            disabled={!slowActive && !slowReady}
            tabIndex={slowActive || slowReady ? undefined : -1}
            aria-pressed={!!slowActive}
            onClick={() => (slowActive ? onSlowOff?.() : onSlower(total.p95))}
            title={
              slowActive
                ? t('Show every one again')
                : t('Keep only the {{what}} that took {{d}} or more', {
                    what: noun[1],
                    d: fmtDuration(total.p95),
                  })
            }
          >
            {t('Slower than p95')}
            {slowActive && <X size={12} aria-hidden="true" />}
          </Button>
        )}
      </div>
    </div>
  );
}

interface Series {
  type: 'bar' | 'line';
  data: (number | null)[];
  color: string;
  /** bars that share a name stack */
  stack?: string;
  dim?: boolean;
  lit?: boolean;
}

function SignalChart({
  title,
  figure,
  sub,
  keyed,
  mix,
  tone,
  series,
  yFormat,
  labels,
  theme,
  hover,
  step,
  setHover,
  setBrush,
  brush,
  onWindow,
  buckets,
  ariaLabel,
  categoryAt,
  onCategory,
}: {
  title: string;
  figure?: ReactNode;
  sub?: string;
  keyed?: ReactNode;
  mix?: ReactNode;
  tone?: 'danger';
  series: Series[];
  yFormat: (v: number) => string;
  labels: string[];
  theme: ChartTheme;
  hover: number | null;
  step: string;
  setHover: (i: number | null) => void;
  setBrush: (b: { a: number; b: number } | null) => void;
  brush: { a: number; b: number } | null;
  onWindow: (from: number, to: number) => void;
  buckets: readonly SignalBucket[];
  ariaLabel: string;
  /** the stacked segment the pointer's height falls in at its minute */
  categoryAt?: (i: number, value: number) => string | null;
  onCategory?: (k: string | null) => void;
}) {
  const [inst, setInst] = useState<echarts.ECharts | null>(null);
  const bucketsRef = useRef(buckets);
  const onWindowRef = useRef(onWindow);
  const categoryAtRef = useRef(categoryAt);
  const onCategoryRef = useRef(onCategory);
  // the chart's own listeners read the latest props
  useLayoutEffect(() => {
    bucketsRef.current = buckets;
    onWindowRef.current = onWindow;
    categoryAtRef.current = categoryAt;
    onCategoryRef.current = onCategory;
  });
  const start = useRef<{ x0: number; i0: number } | null>(null);
  // the pointer is on this chart: it wears the stamp; every chart wears the guide
  const [over, setOver] = useState(false);

  const seriesKey = series
    .map(
      (s) =>
        s.data.join(',') + s.color + (s.dim ? 'd' : '') + (s.lit ? 'l' : ''),
    )
    .join('|');
  const option = useMemo(() => {
    const base = baseOption(theme);
    return {
      ...base,
      animationDuration: 0,
      animationDurationUpdate: theme.duration,
      grid: { left: 52, right: 4, top: 8, bottom: 26, containLabel: false },
      tooltip: { show: false },
      xAxis: {
        type: 'category',
        data: labels,
        boundaryGap: true,
        axisTick: { show: false },
        axisLine: { show: true, lineStyle: { color: theme.grid } },
        axisLabel: {
          color: theme.textMuted,
          fontFamily: theme.font,
          fontSize: theme.fontSize - 1,
          margin: 12,
          hideOverlap: true,
        },
        axisPointer: { show: false },
      },
      yAxis: {
        type: 'value',
        splitNumber: 2,
        minInterval: series[0]?.type === 'bar' ? 1 : undefined,
        axisLabel: {
          color: theme.textMuted,
          fontFamily: theme.font,
          fontSize: theme.fontSize - 1,
          formatter: (v: number) => yFormat(v),
        },
        splitLine: { lineStyle: { color: theme.grid } },
      },
      series: series.map((s) =>
        s.type === 'bar'
          ? {
              type: 'bar',
              stack: s.stack,
              barCategoryGap: '28%',
              silent: true,
              itemStyle: {
                color: s.color,
                borderRadius: s.stack ? 0 : 1,
                opacity: s.dim ? 0.22 : 1,
              },
              data: s.data,
            }
          : {
              type: 'line',
              ...echartsSmooth(LINE_SMOOTH_SMALL),
              silent: true,
              symbol: 'none',
              connectNulls: false,
              lineStyle: {
                color: s.color,
                width: s.lit ? 2.2 : 1.5,
                opacity: s.dim ? 0.25 : 1,
              },
              itemStyle: { color: s.color },
              data: s.data,
            },
      ),
    };
  }, [labels, theme, seriesKey]);

  useEffect(() => {
    const c = inst;
    if (!c) return undefined;
    const zr = c.getZr();
    const indexAt = (x: number): number | null => {
      const n = bucketsRef.current.length;
      if (!n) return null;
      const x0 = c.convertToPixel(
        { xAxisIndex: 0 },
        0 as never,
      ) as unknown as number;
      const x1 = c.convertToPixel(
        { xAxisIndex: 0 },
        (n - 1) as never,
      ) as unknown as number;
      const w = n > 1 ? (x1 - x0) / (n - 1) : 40;
      return Math.max(0, Math.min(n - 1, Math.round((x - x0) / w)));
    };
    const down = (e: { offsetX: number; offsetY: number }) => {
      if (!c.containPixel('grid', [e.offsetX, e.offsetY])) return;
      const i = indexAt(e.offsetX);
      if (i == null) return;
      start.current = { x0: e.offsetX, i0: i };
      setBrush(null);
    };
    const move = (e: { offsetX: number; offsetY: number }) => {
      const i = c.containPixel('grid', [e.offsetX, e.offsetY])
        ? indexAt(e.offsetX)
        : null;
      setHover(i);
      setOver(i != null);
      if (categoryAtRef.current && !start.current)
        onCategoryRef.current?.(
          i != null
            ? categoryAtRef.current(
                i,
                c.convertFromPixel(
                  { yAxisIndex: 0 },
                  e.offsetY,
                ) as unknown as number,
              )
            : null,
        );
      const s = start.current;
      if (!s || i == null) return;
      if (Math.abs(e.offsetX - s.x0) < 4 && i === s.i0) return;
      setBrush({ a: Math.min(s.i0, i), b: Math.max(s.i0, i) });
    };
    const up = (e: { offsetX: number }) => {
      const s = start.current;
      start.current = null;
      if (!s) return;
      const i = indexAt(e.offsetX);
      const bs = bucketsRef.current;
      setBrush(null);
      if (i == null) return;
      const a = bs[Math.min(s.i0, i)];
      const b = bs[Math.max(s.i0, i)];
      if (!a || !b || (a === b && a.to - a.from <= 1000)) return;
      onWindowRef.current(a.from, b.to);
    };
    const out = () => {
      setOver(false);
      onCategoryRef.current?.(null);
      start.current = null;
      setBrush(null);
      setHover(null);
    };
    zr.on('mousedown', down);
    zr.on('mousemove', move);
    zr.on('mouseup', up);
    zr.on('globalout', out);
    return () => {
      zr.off('mousedown', down);
      zr.off('mousemove', move);
      zr.off('mouseup', up);
      zr.off('globalout', out);
    };
  }, [inst, setBrush, setHover]);

  // the guide's place: the hovered bucket's centre, on every chart of the page
  const at = useMemo(
    () =>
      hover == null || brush || !inst || !buckets[hover]
        ? null
        : (inst.convertToPixel(
            { xAxisIndex: 0 },
            hover as never,
          ) as unknown as number),
    [hover, brush, inst, buckets],
  );
  const box = useMemo(() => {
    if (!brush || !inst || buckets.length < 1) return null;
    const px = (i: number) =>
      inst.convertToPixel({ xAxisIndex: 0 }, i as never) as unknown as number;
    const half = buckets.length > 1 ? (px(1) - px(0)) / 2 : 20;
    return {
      left: px(brush.a) - half,
      width: px(brush.b) - px(brush.a) + 2 * half,
    };
  }, [brush, inst, buckets.length]);

  return (
    <section className="m-trc-signal" aria-label={title}>
      <div className="m-trc-signal__head">
        <span className="m-trc-signal__title">{title}</span>
        {figure != null && (
          <b className={`m-trc-signal__figure${tone ? ` is-${tone}` : ''}`}>
            {figure}
          </b>
        )}
        {sub && <span className="m-trc-signal__sub">{sub}</span>}
        {keyed && <span className="m-trc-signal__keyed">{keyed}</span>}
      </div>
      <div className="m-trc-signal__mixrow">{mix}</div>
      <div className="m-trc-signal__plot">
        <EChart
          option={option}
          height={98}
          onInstance={setInst}
          ariaLabel={ariaLabel}
        />
        {box && (
          <div
            className="m-trc-signal__brush"
            style={{ left: box.left, width: box.width }}
            aria-hidden="true"
          />
        )}
        <ChartStamp
          x={at}
          time={hover != null ? (labels[hover] ?? '') : ''}
          step={step}
          chip={over}
        />
      </div>
    </section>
  );
}
