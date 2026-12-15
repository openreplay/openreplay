import './chart-stamp.css';

/** The hovered moment on a chart: a guide line at `x` on every chart of the
    page, and a stamp under the axis of the one the pointer is on. */
export function ChartStamp({
  x,
  time,
  step,
  chip = true,
  line = true,
  top = 8,
  bottom = 26,
}: {
  x: number | null;
  time: string;
  /** the bucket's width, said before the time: "1 min" */
  step?: string;
  chip?: boolean;
  line?: boolean;
  top?: number;
  bottom?: number;
}) {
  const on = x != null;
  return (
    <>
      {line && (
        <span
          className={`m-cstamp__line${on ? ' is-on' : ''}`}
          style={{ left: x ?? 0, top, bottom }}
          aria-hidden="true"
        />
      )}
      {chip && (
        <span
          className={`m-cstamp__chip${on ? ' is-on' : ''}`}
          style={{
            left: `clamp(2.75rem, ${x ?? 0}px, calc(100% - 2.75rem))`,
          }}
          aria-hidden="true"
        >
          {step && <span className="m-cstamp__step">{step}</span>}
          {time}
        </span>
      )}
    </>
  );
}
