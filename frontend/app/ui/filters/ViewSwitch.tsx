import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/actions/dropdown-menu';
import { Tooltip } from '@/ui/overlays/tooltip';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import './view-switch.css';

export interface ViewSwitchOption<T extends string> {
  value: T;
  label: string;
  icon: ReactNode;
  hint?: string;
}

/** A split button: the view on screen (a click moves to the next one) and a
    chevron that lists them all. */
export function ViewSwitch<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
}: {
  value: T;
  onChange: (v: T) => void;
  options: readonly ViewSwitchOption<T>[];
  ariaLabel: string;
}) {
  const { t } = useTranslation();
  const at = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const now = options[at];
  const next = options[(at + 1) % options.length];
  return (
    <div className="m-viewsw" role="group" aria-label={ariaLabel}>
      <Tooltip
        title={t('{{what}} {{now}}. Click for {{next}}', {
          what: ariaLabel,
          now: now.label,
          next: next.label,
        })}
        delay={350}
      >
        <button
          type="button"
          className="m-viewsw__main"
          onClick={() => onChange(next.value)}
          aria-label={t('{{what}} {{now}}. Switch to {{next}}', {
            what: ariaLabel,
            now: now.label,
            next: next.label,
          })}
        >
          <span className="m-viewsw__icon" aria-hidden="true">
            {now.icon}
          </span>
          {now.label}
        </button>
      </Tooltip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="m-viewsw__more"
            aria-label={t('All ways to display')}
          >
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="m-viewsw__menu">
          {options.map((o) => (
            <DropdownMenuItem
              key={o.value}
              className="m-viewsw__opt"
              onSelect={() => onChange(o.value)}
            >
              <span className="m-viewsw__icon" aria-hidden="true">
                {o.icon}
              </span>
              <span className="m-viewsw__lead">
                <span className="m-viewsw__name">{o.label}</span>
                {o.hint && <span className="m-viewsw__hint">{o.hint}</span>}
              </span>
              {o.value === value && <Check size={14} aria-hidden="true" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
