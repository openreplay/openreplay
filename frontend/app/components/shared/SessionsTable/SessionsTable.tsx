import { cityAfterCode } from '@/lib/geo';
import { OpenReplayMark } from '@/ui/brand/OpenReplayMark';
import { RelativeTime } from '@/ui/data/RelativeTime';
import { SessionAvatar } from '@/ui/data/SessionAvatar';
import { hueIndexFor, seedFor } from '@/ui/data/avatar';
import { type Column, DataTable } from '@/ui/data/table';
import { useViewport } from '@/ui/layout/use-viewport';
import { Tooltip } from '@/ui/overlays/tooltip';
import type Session from 'Types/session';
import {
  Eye,
  ListCheck,
  ListPlus,
  type LucideIcon,
  Monitor,
  MonitorSmartphone,
  Smartphone,
  SquareTerminal,
  Tablet,
} from 'lucide-react';
import {
  type CSSProperties,
  type MouseEvent,
  useSyncExternalStore,
} from 'react';
import { useTranslation } from 'react-i18next';

import { countries } from 'App/constants/countries';
import { projectStore } from 'App/mstore';

import { MetaChips } from './MetaChips';
import { deviceKindOf, osName } from './device';
import './session-table.css';

export type SessionField =
  | 'metadata'
  | 'started'
  | 'events'
  | 'pages'
  | 'duration'
  | 'location'
  | 'device';

export const ALL_FIELDS: readonly SessionField[] = [
  'metadata',
  'started',
  'events',
  'pages',
  'duration',
  'location',
  'device',
];

export type SortColumn = 'started' | 'events' | 'duration';
export interface ColumnSort {
  column: SortColumn;
  desc: boolean;
}

const DEVICE_ICONS: Record<string, LucideIcon> = {
  desktop: Monitor,
  mobile: Smartphone,
  tablet: Tablet,
  console: SquareTerminal,
  unknown: MonitorSmartphone,
};

export function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

/* one clock for every live row, running only while one is on screen */
const ticks = new Set<() => void>();
let ticker: ReturnType<typeof setInterval> | undefined;
const subscribeNow = (onTick: () => void) => {
  ticks.add(onTick);
  ticker ??= setInterval(() => ticks.forEach((f) => f()), 1000);
  return () => {
    ticks.delete(onTick);
    if (!ticks.size) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
};
const nowSeconds = () => Math.floor(Date.now() / 1000);

/** A live session has no duration yet: how long it has been going. */
function LiveElapsed({ since }: { since: number }) {
  const now = useSyncExternalStore(subscribeNow, nowSeconds);
  return (
    <span className="m-ss__fig">
      {formatDuration(Math.max(0, now - Math.floor(since / 1000)))}
    </span>
  );
}

export interface SessionsTableProps {
  rows: readonly Session[];
  fields?: readonly SessionField[];
  sortable?: readonly SortColumn[];
  sort?: ColumnSort | null;
  onSort?: (next: ColumnSort | null) => void;
  onOpen: (s: Session, e: MouseEvent) => void;
  /** row under the pointer; null when it leaves */
  onHover?: (s: Session | null) => void;
  onFilterToUser?: (s: Session) => void;
  onMetaClick?: (key: string, value: string) => void;
  /** the last session played says so */
  lastViewedId?: string;
  timezone?: string;
  /** "Which clock": each row in its user's own zone, when the session has one */
  userTimezone?: boolean;
  stickyHeader?: boolean;
  /** rows that can't be opened (already picked elsewhere) */
  rowDisabled?: (s: Session) => boolean;
  /** the replay queue: given, every row offers "Add to queue" beside the play */
  queue?: {
    has: (id: string) => boolean;
    onAdd: (s: Session) => void;
    onRemove: (s: Session) => void;
  };
}

export function SessionsTable({
  rows,
  fields = ALL_FIELDS,
  sortable = [],
  sort = null,
  onSort,
  onOpen,
  onHover,
  onFilterToUser,
  onMetaClick,
  lastViewedId,
  timezone,
  userTimezone = false,
  stickyHeader = true,
  rowDisabled,
  queue,
}: SessionsTableProps) {
  const { t } = useTranslation();
  const has = (f: SessionField) => fields.includes(f);
  // phone: the subject cell is two lines and the other columns drop by tier;
  // narrow: metadata gives the name its room back
  const band = useViewport();
  const phone = band === 'phone';
  const narrow = band === 'narrow';
  const startedAt = (s: Session) => (
    <RelativeTime
      at={s.startedAt ?? 0}
      timezone={userTimezone && s.timezone ? s.timezone : timezone}
      alsoIn={
        s.timezone
          ? userTimezone
            ? { label: t('Your time'), timezone: timezone ?? 'local' }
            : { label: t("User's time"), timezone: s.timezone }
          : undefined
      }
    />
  );
  const durationOf = (s: Session) =>
    s.live && !s.durationMs && s.startedAt ? (
      <LiveElapsed since={s.startedAt} />
    ) : (
      <span className="m-ss__fig">
        {formatDuration(Math.round(s.duration.as('seconds')))}
      </span>
    );
  // a live row is its avatar: the robot moves and the dot says if anyone is there
  const liveWords = (s: Session) =>
    s.active === false ? t('Live, inactive') : t('Live, active');
  const deviceWord = (type: string) =>
    ({
      desktop: t('Desktop'),
      mobile: t('Phone'),
      tablet: t('Tablet'),
      console: t('Console'),
    })[type] ?? t('Device unknown');
  const mobileProject = projectStore.isMobile;

  const columns: Column<Session>[] = [
    {
      title: t('Session'),
      key: 'user',
      render: (s) => (
        <div className="m-ss__who">
          {s.live ? (
            <Tooltip title={liveWords(s)}>
              <span className="m-ss__avatar">
                <SessionAvatar
                  key={seedFor(s)}
                  seed={seedFor(s)}
                  presence={s.active === false ? 'inactive' : 'active'}
                  animated
                />
                <span className="m-sr-only">{liveWords(s)}</span>
              </span>
            </Tooltip>
          ) : (
            <SessionAvatar key={seedFor(s)} seed={seedFor(s)} />
          )}
          {/* at phone a row only opens: the name is plain text */}
          {onFilterToUser && !phone ? (
            <button
              type="button"
              className={`m-ss__name m-truncate${s.userId ? '' : ' is-anon'}`}
              title={t('Show only {{name}}', { name: s.userDisplayName })}
              onClick={() => onFilterToUser(s)}
            >
              {s.userDisplayName}
            </button>
          ) : (
            <span
              className={`m-ss__name m-truncate${s.userId ? '' : ' is-anon'}`}
            >
              {s.userDisplayName}
            </span>
          )}
          {!s.live && !!lastViewedId && lastViewedId === s.sessionId && (
            <Tooltip title={t('Last viewed')}>
              <span className="m-ss__seen">
                <Eye size={12} strokeWidth={2} aria-hidden="true" />
                <span className="m-sr-only">{t('Last viewed')}</span>
              </span>
            </Tooltip>
          )}
          {phone && (
            <span className="m-ss__line2">
              {has('started') && startedAt(s)}
              {has('duration') && durationOf(s)}
              {has('metadata') && (
                <MetaChips metadata={s.metadata} max={1} empty={null} />
              )}
            </span>
          )}
        </div>
      ),
    },
    ...(has('metadata')
      ? [
          {
            title: t('Metadata'),
            key: 'metadata',
            width: narrow ? 136 : undefined,
            priority: 2 as const,
            render: (s: Session) => (
              <MetaChips
                metadata={s.metadata}
                max={narrow ? 1 : 2}
                onPick={onMetaClick}
                empty={<span className="m-ss__fig is-zero">—</span>}
              />
            ),
          },
        ]
      : []),
    ...(has('started')
      ? [
          {
            title: t('Started'),
            key: 'started',
            width: 112,
            priority: 2 as const,
            sortable: sortable.includes('started'),
            render: startedAt,
          },
        ]
      : []),
    ...(has('events')
      ? [
          {
            title: t('Events'),
            key: 'events',
            width: 88,
            priority: 2 as const,
            sortable: sortable.includes('events'),
            render: (s: Session) => (
              <span className="m-ss__fig">{s.eventsCount}</span>
            ),
          },
        ]
      : []),
    ...(has('pages')
      ? [
          {
            title: t('Pages'),
            key: 'pages',
            width: 88,
            priority: 3 as const,
            render: (s: Session) => (
              <span className="m-ss__fig">{s.pagesCount}</span>
            ),
          },
        ]
      : []),
    ...(has('duration')
      ? [
          {
            title: t('Duration'),
            key: 'duration',
            width: 96,
            priority: 2 as const,
            sortable: sortable.includes('duration'),
            render: durationOf,
          },
        ]
      : []),
    ...(has('location')
      ? [
          {
            title: t('Location'),
            key: 'location',
            width: 144,
            priority: 3 as const,
            render: (s: Session) => {
              const country =
                (countries as Record<string, string>)[s.userCountry] ??
                s.userCountry;
              const city = cityAfterCode(s.userCity, s.userCountry);
              return (
                <span
                  className="m-ss__where m-truncate"
                  title={[city, country].filter(Boolean).join(', ')}
                >
                  <span className="m-ss__cc">{s.userCountry}</span>
                  {city || (country === s.userCountry ? '' : country)}
                </span>
              );
            },
          },
        ]
      : []),
    ...(has('device')
      ? [
          {
            title: t('Device'),
            key: 'device',
            width: 56,
            priority: 3 as const,
            align: 'center' as const,
            render: (s: Session) => {
              const kind = deviceKindOf(s, mobileProject);
              const Glyph = DEVICE_ICONS[kind];
              const os = osName(s.userOs);
              const browser = s.userBrowser;
              // "{browser} on {os} · {device}", any empty part left out
              const label = [
                browser && os
                  ? t('{{browser}} on {{os}}', { browser, os })
                  : browser || os,
                deviceWord(kind),
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <Tooltip title={label}>
                  <span className="m-ss__dev" role="img" aria-label={label}>
                    <Glyph size={15} strokeWidth={1.75} />
                  </span>
                </Tooltip>
              );
            },
          },
        ]
      : []),
    {
      title: '',
      key: 'play',
      width: queue ? 88 : 56,
      align: 'center' as const,
      className: 'm-ss__playcell',
      render: (s: Session) => {
        const queued = queue?.has(s.sessionId) ?? false;
        const label = queued ? t('Remove from queue') : t('Add to queue');
        return (
          <span className="m-ss__acts">
            {queue && (
              <Tooltip title={label}>
                <button
                  type="button"
                  className={`m-ss__queue${queued ? ' is-on' : ''}`}
                  aria-label={label}
                  aria-pressed={queued}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (queued) queue.onRemove(s);
                    else queue.onAdd(s);
                  }}
                >
                  {queued ? (
                    <ListCheck size={15} aria-hidden="true" />
                  ) : (
                    <ListPlus size={15} aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            )}
            <span className="m-ss__play">
              <OpenReplayMark variant="plain" filled />
            </span>
          </span>
        );
      },
    },
  ];

  return (
    <DataTable<Session>
      className="m-ss__table"
      ariaLabel={t('Sessions')}
      columns={columns}
      rows={rows}
      rowKey={(s) => s.sessionId}
      stickyHeader={stickyHeader}
      sort={sort ? { key: sort.column, desc: sort.desc } : null}
      onSort={(key, desc) =>
        onSort?.(key ? { column: key as SortColumn, desc } : null)
      }
      rowClassName={(s) =>
        `m-ss__row${s.viewed ? ' is-viewed' : ''}${rowDisabled?.(s) ? ' is-disabled' : ''}`
      }
      rowStyle={(s) =>
        ({
          '--m-avatar-i': hueIndexFor(seedFor(s)),
        }) as CSSProperties
      }
      onRowClick={(s, e) => {
        if (!rowDisabled?.(s)) onOpen(s, e);
      }}
      onRowHover={onHover}
    />
  );
}
