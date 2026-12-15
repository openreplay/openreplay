import { Tooltip } from '@/ui/overlays/tooltip';
import { type ButtonHTMLAttributes, type ReactNode, forwardRef } from 'react';

import './icon-button.css';

export interface IconButtonProps {
  icon: ReactNode;

  label: string;

  count?: number;

  variant?: 'outline' | 'ghost' | 'primary';
  /** `xs` sits inside a field or a value row */
  size?: 'sm' | 'xs';
  active?: boolean;
  open?: boolean;

  pressed?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}

/* what a wrapping trigger hands down (a menu's `asChild`) reaches the button */
type PassedProps = Omit<
  ButtonHTMLAttributes<HTMLButtonElement>,
  keyof IconButtonProps | 'className' | 'type'
>;

export const IconButton = forwardRef<
  HTMLButtonElement,
  IconButtonProps & PassedProps
>(function IconButton(
  {
    icon,
    label,
    count = 0,
    variant = 'outline',
    size = 'sm',
    active,
    open,
    pressed,
    disabled,
    onClick,
    ...rest
  },
  ref,
) {
  return (
    <Tooltip title={label} delay={350}>
      <button
        ref={ref}
        type="button"
        className={`m-iconbtn m-iconbtn--${variant}${size === 'xs' ? ' m-iconbtn--xs' : ''}${active ? ' is-active' : ''}${
          open ? ' is-open' : ''
        }${pressed ? ' is-on' : ''}`}
        onClick={onClick}
        disabled={disabled}
        aria-label={count > 0 ? `${label}, ${count}` : label}
        aria-expanded={open}
        aria-pressed={pressed}
        {...rest}
      >
        <span className="m-iconbtn__icon" aria-hidden="true">
          {icon}
        </span>
        {count > 0 && (
          <span className="m-iconbtn__count" aria-hidden="true">
            {count}
          </span>
        )}
      </button>
    </Tooltip>
  );
});
