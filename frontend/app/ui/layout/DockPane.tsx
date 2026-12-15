import { IconButton } from '@/ui/actions/IconButton';
import { X } from 'lucide-react';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import './dock-pane.css';

export interface DockPaneProps {
  open: boolean;
  onClose: () => void;
  title: string;
  eyebrow?: ReactNode;
  meta?: ReactNode;
  facts?: ReactNode;
  headerActions?: ReactNode;
  leading?: ReactNode;
  /** on the title's line, after it */
  brief?: ReactNode;
  /** what the pane is, for its close button: "the span" */
  name: string;
  children: ReactNode;
}

/** A detail pane under the thing it details, its title on one sticky line */
export function DockPane({
  open,
  onClose,
  brief,
  name,
  title,
  eyebrow,
  meta,
  facts,
  headerActions,
  leading,
  children,
}: DockPaneProps) {
  const { t } = useTranslation();
  if (!open) return null;
  return (
    <aside className="m-dock" aria-label={name}>
      <header className="m-dock__line">
        <div className="m-dock__line-lead">
          {leading}
          <h2 className="m-drawer__title m-dock__line-title" title={title}>
            {title}
          </h2>
          {brief && (
            <div className="m-drawer__meta m-dock__line-brief">{brief}</div>
          )}
        </div>
        <div className="m-drawer__actions">
          {headerActions}
          {headerActions && (
            <span className="m-drawer__sep" aria-hidden="true" />
          )}
          <IconButton
            icon={<X size={15} />}
            label={t('Close {{name}}', { name })}
            variant="ghost"
            onClick={onClose}
          />
        </div>
      </header>
      {(eyebrow || meta || facts) && (
        <div className="m-dock__rest">
          {eyebrow && <p className="m-drawer__eyebrow">{eyebrow}</p>}
          {meta && <div className="m-drawer__meta">{meta}</div>}
          {facts && <div className="m-drawer__facts">{facts}</div>}
        </div>
      )}
      <div className="m-drawer__body m-dock__body">{children}</div>
    </aside>
  );
}
