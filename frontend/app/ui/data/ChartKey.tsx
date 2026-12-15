import type { ButtonHTMLAttributes } from 'react';

import './chart-key.css';

/** One entry of a chart's key: a swatch, a name, a figure, as a button.
    `selected` is the filter, `off` a sibling while another is, `lit` the one
    the pointer reads in the chart, `dim` one held back. */
export interface ChartKeyProps extends Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  'type'
> {
  selected?: boolean;
  off?: boolean;
  lit?: boolean;
  dim?: boolean;
}

export function ChartKey({
  selected,
  off,
  lit,
  dim,
  className,
  ...rest
}: ChartKeyProps) {
  return (
    <button
      type="button"
      aria-pressed={!!selected}
      className={`m-ckey${selected ? ' is-selected' : ''}${off && !selected ? ' is-off' : ''}${lit ? ' is-lit' : ''}${dim ? ' is-dim' : ''}${className ? ` ${className}` : ''}`}
      {...rest}
    />
  );
}
