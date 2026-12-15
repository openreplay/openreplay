import { IconButton } from '@/ui/actions/IconButton';
import { PaneHandle } from '@/ui/layout/PaneHandle';
import { DrawerHeader } from '@/ui/overlays/EntityDrawer';
import { Maximize2, Minimize2, X } from 'lucide-react';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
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
  width: number;
  onWidth: (width: number) => void;
  min?: number;
  max: number;
  full: boolean;
  onFull: (full: boolean) => void;
  /** beside what it details, or under it on one sticky line */
  placement?: 'side' | 'below';
  /** inside another drawer, which owns Escape and full screen */
  embedded?: boolean;
  /** on the title's line when below, before the meta beside */
  brief?: ReactNode;
  /** what the pane is, for its handle and close button: "the span" */
  name: string;
  children: ReactNode;
}

export const DOCK_SNAPS: readonly number[] = [420, 560, 720];
const SNAP_WITHIN = 24;
const FULL_PAST = 56;

/** A detail pane docked beside (or under) the thing it details, with a
    draggable edge that snaps, and full screen past the edge or on F. */
export function DockPane({
  open,
  onClose,
  width,
  onWidth,
  min = 360,
  max,
  full,
  onFull,
  placement = 'side',
  embedded,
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
  const [dragging, setDragging] = useState(false);
  const [past, setPast] = useState(false);
  const before = useRef(width);

  const onRelease = useCallback(
    (asked: number) => {
      setPast(false);
      if (asked > max + FULL_PAST) {
        onWidth(before.current);
        onFull(true);
        return;
      }
      const snap = DOCK_SNAPS.find(
        (s) => s <= max && Math.abs(s - asked) <= SNAP_WITHIN,
      );
      if (snap) onWidth(snap);
    },
    [max, onFull, onWidth],
  );

  useEffect(() => {
    if (!open || embedded) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const el = e.target;
      if (
        el instanceof HTMLElement &&
        (el.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) ||
          el.closest('[role="menu"], [role="dialog"], [role="listbox"]'))
      )
        return;
      if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        onFull(!full);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (full) onFull(false);
        else onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open, embedded, full, onFull, onClose]);

  if (!open) return null;
  const below = placement === 'below';
  const closeLabel = t('Close {{name}}', { name });
  return (
    <aside
      className={`m-dock${full ? ' is-full' : ''}${below ? ' is-below' : ''}${dragging ? ' is-resizing' : ''}`}
      style={full || below ? undefined : { width }}
      aria-label={name}
    >
      {!full && !below && (
        <PaneHandle
          className="m-dock__handle"
          side="right"
          open
          width={width}
          min={min}
          max={max}
          closeBelow={min * 0.6}
          onWidth={onWidth}
          onOpen={(o) => !o && onClose()}
          onDragging={(d) => {
            if (d) before.current = width;
            setDragging(d);
          }}
          onAsk={(w) => setPast(w > max + FULL_PAST)}
          onRelease={onRelease}
          name={name}
        />
      )}
      {past && (
        <div className="m-dock__past" role="status">
          {t('Release for full screen')}
        </div>
      )}
      {below ? (
        <>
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
                label={closeLabel}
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
        </>
      ) : (
        <header className="m-drawer__head m-dock__head">
          <DrawerHeader
            title={title}
            eyebrow={eyebrow}
            meta={
              (brief || meta) && (
                <>
                  {brief}
                  {meta}
                </>
              )
            }
            facts={facts}
            leading={leading}
            onClose={onClose}
            actions={
              <>
                {headerActions}
                {!embedded && (
                  <IconButton
                    icon={
                      full ? <Minimize2 size={15} /> : <Maximize2 size={15} />
                    }
                    label={
                      full ? t('Leave full screen (F)') : t('Full screen (F)')
                    }
                    variant="ghost"
                    onClick={() => onFull(!full)}
                  />
                )}
              </>
            }
          />
        </header>
      )}
      <div className="m-drawer__body m-dock__body">{children}</div>
    </aside>
  );
}
