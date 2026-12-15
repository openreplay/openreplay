import { IconButton } from '@/ui/actions/IconButton';
import { Button } from '@/ui/actions/button';
import { Chip } from '@/ui/data/Chip';
import { CopyId } from '@/ui/data/CopyId';
import { SkeletonRows } from '@/ui/feedback/SkeletonRows';
import { PaneHandle } from '@/ui/layout/PaneHandle';
import { DrawerHeader } from '@/ui/overlays/EntityDrawer';
import { Drawer } from '@/ui/overlays/drawer';
import { Tooltip } from '@/ui/overlays/tooltip';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  ListFilter,
  Maximize2,
  Minimize2,
  PlayCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyWithToast } from 'App/lib/use-copy';

import { lineStamp } from '../logs-logic';
import { buildValueMenu } from '../valueMenu';
import { Door } from './SpanDrawer';
import { TraceExplorer } from './TraceExplorer';
import {
  type Baselines,
  CODE_KEY,
  type TraceRule,
  answeredBy,
  criticalPath,
  firstFailure,
  slowWords,
  termState,
} from './traces-logic';
import {
  STATUS_LABEL,
  type Trace,
  type TraceLogLine,
  fmtCount,
  fmtDuration,
} from './traces-model';

export interface TraceDrawerProps {
  /** the drawer is open on this id; the trace may still be on its way */
  openId: string | null;
  trace: Trace | null;
  loading: boolean;
  missing: boolean;
  /** the trace didn't load (not a missing one) */
  loadFailed: boolean;
  onRetry: () => void;
  spanId: string | null;
  onSelectSpan: (id: string) => void;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  position: { at: number; of: number } | null;
  onPlay?: (trace: Trace) => void;
  onOpenLogs?: (traceId: string) => void;
  /** the list's search behind the drawer: the head's facts filter it */
  rules: readonly TraceRule[];
  onTerm: (
    key: string,
    value: string,
    operator: 'is' | 'isNot',
    on: boolean,
  ) => void;
  onSlower: (ms: number) => void;
  canFilter: (key: string, op: 'is' | 'isNot', fromRoot: boolean) => boolean;
  /** the list's rows are whole traces (else each row is a root span, and the
      header reads the root) */
  traceRows: boolean;
  baselines: Baselines;
  logs: readonly TraceLogLine[];
  logsNear: (t: Trace, signal: AbortSignal) => Promise<TraceLogLine[]>;
  zone: string;
}

const WIDTH_KEY = '__or_trc_sheet_w';
const FULL_KEY = '__or_trc_sheet_full';
const MIN = 640;
const FULL_PAST = 48;
const stored = () => {
  try {
    return Number(localStorage.getItem(WIDTH_KEY)) || 0;
  } catch {
    return 0;
  }
};
const storedFull = () => {
  try {
    return localStorage.getItem(FULL_KEY) === '1';
  } catch {
    return false;
  }
};

/**
 * One trace, in a drawer over the list, as a log line opens: 84% of the
 * window by default, its edge drags, F or the header's button (or a drag past
 * the window) gives it the screen; width and full screen are remembered.
 * j / k walk the list behind it.
 */
export function TraceDrawer({
  openId,
  trace,
  loading,
  missing,
  loadFailed,
  onRetry,
  spanId,
  onSelectSpan,
  onClose,
  onPrev,
  onNext,
  position,
  onPlay,
  onOpenLogs,
  rules,
  onTerm,
  onSlower,
  canFilter,
  traceRows,
  baselines,
  logs,
  logsNear,
  zone,
}: TraceDrawerProps) {
  const { t } = useTranslation();
  const [vw, setVw] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setVw(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  const max = Math.max(MIN, vw - 96);
  const [w, setW] = useState(stored);
  const [full, setFullState] = useState(storedFull);
  const setFull = useCallback((v: boolean | ((f: boolean) => boolean)) => {
    setFullState((f) => {
      const next = typeof v === 'function' ? v(f) : v;
      try {
        localStorage.setItem(FULL_KEY, next ? '1' : '0');
      } catch {
        /* the choice then lasts this visit */
      }
      return next;
    });
  }, []);
  const [dragging, setDragging] = useState(false);
  const [past, setPast] = useState(false);
  const width = Math.min(max, Math.max(MIN, w || Math.round(vw * 0.84)));
  const setWidth = useCallback((px: number) => {
    setW(px);
    try {
      localStorage.setItem(WIDTH_KEY, String(Math.round(px)));
    } catch {
      /* the width then lasts this visit */
    }
  }, []);

  useEffect(() => {
    if (!openId) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) ||
          e.target.closest('[role="menu"], [role="listbox"], [role="tree"]'))
      )
        return;
      // the waterfall walks its own rows with j / k
      if (e.defaultPrevented) return;
      if (e.key === 'j') onNext?.();
      else if (e.key === 'k') onPrev?.();
      else if (e.key === 'f' || e.key === 'F') setFull((f) => !f);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [openId, onNext, onPrev, setFull]);

  const critical = useMemo(
    () => (trace ? criticalPath(trace) : new Set<string>()),
    [trace],
  );
  const failure = useMemo(
    () => (trace ? firstFailure(trace) : undefined),
    [trace],
  );
  const span = trace
    ? (trace.spans.find((s) => s.spanId === spanId) ?? failure ?? trace.root)
    : null;
  const slow = trace ? slowWords(trace.root, baselines) : null;
  const status = trace?.root.attrs['http.response.status_code'];
  const stateOf = (key: string, value: string) => termState(rules, key, value);
  const failed = trace
    ? traceRows
      ? trace.errors > 0
      : trace.root.status === 'error'
    : false;
  const statusWord = trace
    ? traceRows && failed
      ? 'Error'
      : STATUS_LABEL[trace.root.status]
    : 'OK';
  const service = trace
    ? traceRows
      ? answeredBy(trace)
      : trace.root.service
    : '';
  const near = useCallback(
    (signal: AbortSignal) =>
      trace ? logsNear(trace, signal) : Promise.resolve([]),
    [trace, logsNear],
  );

  return (
    <Drawer
      open={openId != null}
      onClose={onClose}
      label={
        trace ? t('Trace {{name}}', { name: trace.root.name }) : t('Trace')
      }
      size="wide"
      width={full ? '100vw' : `${width}px`}
      className={`m-trc-sheet${dragging ? ' is-resizing' : ''}${full ? ' is-full' : ''}`}
      edge={
        <>
          {!full && (
            <PaneHandle
              className="m-trc-sheet__handle"
              side="right"
              open
              width={width}
              min={MIN}
              max={max}
              closeBelow={MIN * 0.5}
              onWidth={setWidth}
              onOpen={(o) => !o && onClose()}
              onDragging={setDragging}
              onAsk={(a) => setPast(a > max + FULL_PAST)}
              onRelease={(a) => {
                setPast(false);
                if (a > max + FULL_PAST) setFull(true);
              }}
              name={t('the trace')}
            />
          )}
          {past && (
            <div className="m-dock__past" role="status">
              {t('Release for full screen')}
            </div>
          )}
        </>
      }
      header={
        <DrawerHeader
          eyebrow={[
            t('Trace'),
            position
              ? t('{{at}} of {{of}}', {
                  at: fmtCount(position.at),
                  of: fmtCount(position.of),
                })
              : null,
            trace ? lineStamp(trace.start, true, zone) : null,
          ]
            .filter(Boolean)
            .join(' · ')}
          title={
            trace?.root.name ??
            (missing
              ? t('Trace not found')
              : loadFailed
                ? t("The trace didn't load")
                : '…')
          }
          onClose={onClose}
          meta={
            trace && (
              <>
                <Door
                  label={`${t('Status')}: ${t(statusWord)}${status != null ? ` ${status}` : ''}`}
                  state={stateOf('status', statusWord)}
                  className="m-trc-door--chip"
                  menu={buildValueMenu(t, {
                    filterKey: 'status',
                    name: t('Status'),
                    value: statusWord,
                    state: stateOf('status', statusWord),
                    onTerm,
                    extra:
                      status != null
                        ? [
                            stateOf(CODE_KEY, status) === 'in'
                              ? {
                                  key: 'code',
                                  icon: <ListFilter size={14} />,
                                  label: t(
                                    'Remove filter on status code {{code}}',
                                    { code: status },
                                  ),
                                  onClick: () =>
                                    onTerm(CODE_KEY, status, 'is', false),
                                }
                              : {
                                  key: 'code',
                                  icon: <ListFilter size={14} />,
                                  label: (
                                    <span className="m-logs__menu-pair">
                                      {t('Filter by')}{' '}
                                      <b>
                                        {t('Status code')}: {status}
                                      </b>
                                    </span>
                                  ),
                                  onClick: () =>
                                    onTerm(CODE_KEY, status, 'is', true),
                                },
                          ]
                        : undefined,
                  })}
                >
                  <Chip kind="status" tone={failed ? 'danger' : 'success'}>
                    {failed ? t('Failed') : t('Succeeded')}
                    {status != null && ` ${status}`}
                  </Chip>
                </Door>
                <Door
                  label={`${t('Duration')}: ${fmtDuration(trace.duration)}${slow ? `, ${slow}` : ''}`}
                  menu={[
                    {
                      key: 'slower',
                      icon: <ListFilter size={14} />,
                      label: (
                        <span className="m-logs__menu-pair">
                          {t('Filter by')}{' '}
                          <b>
                            {t('Duration: {{d}} or more', {
                              d: fmtDuration(trace.duration),
                            })}
                          </b>
                        </span>
                      ),
                      onClick: () => onSlower(trace.duration),
                    },
                    { key: 'd', type: 'divider' },
                    {
                      key: 'copy',
                      icon: <Copy size={14} />,
                      label: t('Copy value'),
                      onClick: () =>
                        void copyWithToast(
                          String(Math.round(trace.duration)),
                          t('Copied'),
                        ),
                    },
                  ]}
                >
                  <b className="m-trc-drawer__dur">
                    {fmtDuration(trace.duration)}
                  </b>
                  {slow && (
                    <span className="m-trc-drawer__usual">
                      {t('{{x}} usual', { x: slow })}
                    </span>
                  )}
                </Door>
                {trace.root.parentId != null && (
                  <Tooltip
                    title={t(
                      'The first span of this trace names a parent that never arrived: the request that started it was not kept, or was sampled out. What is here starts midway.',
                    )}
                  >
                    <span>
                      <Chip tone="warning">{t('Missing root')}</Chip>
                    </span>
                  </Tooltip>
                )}
                <Door
                  label={`${t('Service')}: ${service}`}
                  state={stateOf('service', service)}
                  menu={buildValueMenu(t, {
                    filterKey: 'service',
                    name: t('Service'),
                    value: service,
                    state: stateOf('service', service),
                    onTerm,
                  })}
                >
                  {service}
                </Door>
                <span
                  title={
                    trace.truncated
                      ? t(
                          'The trace has more spans than the API returns: these are the first {{n}}.',
                          { n: fmtCount(trace.spans.length) },
                        )
                      : undefined
                  }
                >
                  {t('{{n}} spans', {
                    n: fmtCount(trace.spans.length),
                    count: trace.spans.length,
                  })}
                  {trace.truncated ? '+' : ''}
                </span>
                <CopyId noun={t('Trace')} id={trace.id} />
                {trace.sessionId && onPlay && (
                  <Button
                    variant="subtle"
                    size="sm"
                    onClick={() => onPlay(trace)}
                  >
                    <PlayCircle size={13} />
                    {t('Watch session')}
                  </Button>
                )}
              </>
            )
          }
          actions={
            <>
              <IconButton
                icon={<ChevronUp size={15} />}
                label={t('Previous trace (k)')}
                variant="ghost"
                disabled={!onPrev}
                onClick={onPrev}
              />
              <IconButton
                icon={<ChevronDown size={15} />}
                label={t('Next trace (j)')}
                variant="ghost"
                disabled={!onNext}
                onClick={onNext}
              />
              <IconButton
                icon={full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                label={full ? t('Leave full screen (F)') : t('Full screen (F)')}
                variant="ghost"
                onClick={() => setFull(!full)}
              />
            </>
          }
        />
      }
    >
      {trace && span ? (
        <TraceExplorer
          trace={trace}
          critical={critical}
          spanId={span.spanId}
          onSelectSpan={onSelectSpan}
          onOpenLogs={onOpenLogs}
          outer={{ rules, onTerm, onSlower, canFilter }}
          baselines={baselines}
          logs={logs}
          logsNear={near}
          zone={zone}
        />
      ) : loading ? (
        <div className="m-trc-wait">
          <SkeletonRows rows={10} />
        </div>
      ) : loadFailed ? (
        <div className="m-trc-empty">
          <p>{t("The traces service didn't answer.")}</p>
          <Button size="sm" variant="subtle" onClick={onRetry}>
            {t('Try again')}
          </Button>
        </div>
      ) : (
        missing && (
          <p className="m-trc-empty">
            {t(
              "This trace wasn't found. It may be older than the data kept, or from another project.",
            )}
          </p>
        )
      )}
    </Drawer>
  );
}
