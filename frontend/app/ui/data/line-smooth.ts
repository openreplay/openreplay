/** How much a line chart's corners are eased, for every line in the app. */
export const LINE_SMOOTH = 0.1;
/** For the short strips: Traces' duration lines. */
export const LINE_SMOOTH_SMALL = 0.2;

/** The ECharts line series options for it. */
export const echartsSmooth = (v: number) =>
  ({ smooth: v, smoothMonotone: 'x' }) as const;

/** The same easing for a hand-drawn SVG path through `points`. */
export function smoothLine(
  points: readonly (readonly [number, number])[],
  v: number,
): string {
  const f = (n: number) => n.toFixed(1);
  if (!points.length) return '';
  let d = `M${f(points[0][0])} ${f(points[0][1])}`;
  // a control point is held inside its own segment, so the curve never overshoots the data
  const clamp = (n: number, a: number, b: number) =>
    Math.min(Math.max(a, b), Math.max(Math.min(a, b), n));
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const c1x = clamp(p1[0] + (p2[0] - p0[0]) * v, p1[0], p2[0]);
    const c1y = clamp(p1[1] + (p2[1] - p0[1]) * v, p1[1], p2[1]);
    const c2x = clamp(p2[0] - (p3[0] - p1[0]) * v, p1[0], p2[0]);
    const c2y = clamp(p2[1] - (p3[1] - p1[1]) * v, p1[1], p2[1]);
    d += ` C${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(p2[0])} ${f(p2[1])}`;
  }
  return d;
}
