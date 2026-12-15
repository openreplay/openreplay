import { type CSSProperties, useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ticks } from './Waterfall';
import { flameLayout, ownerOf } from './traces-logic';
import { type Span, type Trace, fmtDuration } from './traces-model';

export interface FlameGraphProps {
  trace: Trace;
  root: string | null;
  extent: { from: number; to: number };
  critical: ReadonlySet<string>;
  hueOf: (s: Span) => string;
  selected: string | null;
  onSelect: (spanId: string) => void;
  matches: ReadonlySet<string> | null;
  onFocus: (spanId: string) => void;
}

export function FlameGraph({
  trace,
  root,
  extent,
  critical,
  hueOf,
  selected,
  onSelect,
  matches,
  onFocus,
}: FlameGraphProps) {
  const { t } = useTranslation();
  const layout = useMemo(() => flameLayout(trace, root), [trace, root]);
  const full = Math.max(0.001, extent.to - extent.from);
  const from = extent.from;
  const span = full;
  const pos = (t: number) => ((t - from) / span) * 100;
  const marks = ticks(span);
  return (
    <div className="m-trc-flame">
      <div className="m-trc-flame__ruler" aria-hidden="true">
        {marks.map((x) => (
          <span
            key={x}
            className={`m-trc-wf__tick${x / span > 0.93 ? ' is-end' : ''}`}
            style={{ left: `${(x / span) * 100}%` }}
          >
            {fmtDuration(from - extent.from + x)}
          </span>
        ))}
      </div>
      <div
        className="m-trc-flame__plot"
        role="group"
        aria-label={t('Spans of this trace, as a flame graph')}
        style={{ '--m-trc-lines': layout.lines } as CSSProperties}
      >
        {marks.map((x) => (
          <span
            key={x}
            className="m-trc-wf__grid"
            style={{ left: `${(x / span) * 100}%` }}
            aria-hidden="true"
          />
        ))}
        {layout.blocks.map(({ span: s, line }) => {
          const l = Math.max(0, pos(s.start));
          const r = Math.min(100, pos(s.start + s.duration));
          if (r < 0 || l > 100) return null;
          const error = s.status === 'error';
          const dim = matches != null && !matches.has(s.spanId);
          return (
            <button
              key={s.spanId}
              type="button"
              className={`m-trc-flame__block${critical.has(s.spanId) ? ' is-path' : ''}${error ? ' is-error' : ''}${selected === s.spanId ? ' is-selected' : ''}${dim ? ' is-dim' : ''}`}
              style={
                {
                  left: `${l}%`,
                  width: `max(3px, ${r - l}%)`,
                  top: `calc(${line} * var(--m-trc-flame-line))`,
                  '--m-trc-hue': hueOf(s),
                } as CSSProperties
              }
              title={`${ownerOf(s)} · ${s.name} · ${fmtDuration(s.duration)}${error ? ` · ${t('failed')}` : ''}`}
              aria-pressed={selected === s.spanId}
              onClick={() => onSelect(s.spanId)}
              onDoubleClick={() => onFocus(s.spanId)}
            >
              <span className="m-trc-flame__label">
                {s.name}
                <span className="m-trc-flame__ms">
                  {fmtDuration(s.duration)}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
