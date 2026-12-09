export type ShapeKind = 'page' | 'click' | 'event';

export const KIND_COLOR: Record<ShapeKind, string> = {
  page: 'var(--m-chart-7)',
  event: 'var(--m-chart-1)',
  click: 'var(--m-chart-3)',
};

/** Page a circle, click a square, custom event a triangle; `r` is the reach from the centre. */
export function KindShape({
  kind,
  cx,
  cy,
  r,
}: {
  kind: ShapeKind;
  cx: number;
  cy: number;
  r: number;
}) {
  const fill = KIND_COLOR[kind];
  if (kind === 'page') return <circle cx={cx} cy={cy} r={r} fill={fill} />;
  if (kind === 'click')
    return (
      <rect
        x={cx - r * 0.88}
        y={cy - r * 0.88}
        width={r * 1.76}
        height={r * 1.76}
        rx={r * 0.22}
        fill={fill}
      />
    );
  const k = r - 1.25;
  return (
    <polygon
      points={`${cx},${cy - k} ${cx + k},${cy + k * 0.8} ${cx - k},${cy + k * 0.8}`}
      fill={fill}
      stroke={fill}
      strokeWidth={2.5}
      strokeLinejoin="round"
    />
  );
}

// a triangle's body sits low, so its number does too
export const kindLabelDy = (kind: ShapeKind) => (kind === 'event' ? 6 : 4);

/** The hover and selected halo: the mark's own outline pushed out by `gap` on every side. */
export function KindRing({
  kind,
  cx,
  cy,
  r,
  gap = 4,
}: {
  kind: ShapeKind;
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
  // grown from the triangle's incentre, so the gap is even on all three sides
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
