import { Fragment, useEffect, useState } from 'react';
import { formatDateRange } from '../utils/formatDate';
import { formatMoment, formatNumber } from '../utils/hostFormat';

interface LogLine {
  id?: string;
  time?: string;
  level?: string;
  service?: string;
  message: string;
  attrs?: Record<string, string>;
  moreAttrs?: number;
  resource?: Record<string, string>;
  traceId?: string;
  sessionId?: string;
}

interface Bucket {
  at: string;
  total: number;
  errors?: number;
  warnings?: number;
}

export interface LogsData {
  type: 'logs';
  range?: { start: string; end: string };
  startDate?: string;
  endDate?: string;
  total?: number;
  levels?: Record<string, number>;
  returned: number;
  older?: boolean;
  nextCursor?: string;
  warnings?: string[];
  timeline?: { step: string; buckets: Bucket[] };
  logsUrl?: string;
  resource?: Record<string, string>;
  logs: LogLine[];
}

export interface LogValuesData {
  type: 'log_values';
  key: string;
  scope: 'log' | 'resource';
  values: { value: string; count: number; clipped?: boolean }[];
  countsSampled?: boolean;
  startDate?: string;
  endDate?: string;
  warnings?: string[];
  logsUrl?: string;
}

interface LogsViewProps {
  data: LogsData | LogValuesData;
  onOpenLink: (url: string) => void;
}

type Level = 'error' | 'warn' | 'info' | 'debug';
const LEVELS: Level[] = ['error', 'warn', 'info', 'debug'];
const LEVEL_LABEL: Record<Level, string> = { error: 'Error', warn: 'Warning', info: 'Info', debug: 'Debug' };

// Four levels, as the Logs page folds them (logs-logic levelOfText).
function levelOf(text?: string): Level {
  const s = (text ?? '').toLowerCase();
  if (s.startsWith('fatal') || s.startsWith('crit') || s.startsWith('err')) return 'error';
  if (s.startsWith('warn')) return 'warn';
  if (s.startsWith('debug') || s.startsWith('trace')) return 'debug';
  return 'info';
}

const STEP_MS: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };
const stepMs = (label?: string) => {
  const m = /^(\d+)([smhd])$/.exec(label ?? '');
  return m ? Number(m[1]) * STEP_MS[m[2]] : 0;
};

const MAX_BARS = 120;

const axisLabel = (ts: number, withDate: boolean) =>
  formatMoment(ts, withDate
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', hour12: false });
const MAX_VALUES = 20;

const clock = (ts: number | string, withDate: boolean) => {
  const time = formatMoment(ts, withDate
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const ms = new Date(ts).getMilliseconds();
  return withDate || !time ? time : `${time}.${String(ms).padStart(3, '0')}`;
};

function Header({ title, data, onOpenLink }: { title: string; data: LogsData | LogValuesData; onOpenLink: (url: string) => void }) {
  const range = formatDateRange(data.startDate, data.endDate);
  return (
    <div className="view-header logs-header">
      <span className="view-title">
        {title}
        {range && <span className="view-title-date">{range}</span>}
      </span>
      {data.logsUrl && (
        <button type="button" className="replay-header-link" onClick={() => onOpenLink(data.logsUrl!)} title={data.logsUrl}>
          Open in OpenReplay
        </button>
      )}
    </div>
  );
}

// The API's buckets laid over the whole range, so a quiet stretch reads as one.
function Timeline({ data, withDate }: { data: LogsData; withDate: boolean }) {
  const step = stepMs(data.timeline?.step);
  const start = Date.parse(data.range?.start ?? '');
  const end = Date.parse(data.range?.end ?? '');
  if (!step || isNaN(start) || isNaN(end) || !data.timeline?.buckets.length) return null;

  const first = Math.floor(start / step) * step;
  const n = Math.min(MAX_BARS, Math.max(1, Math.ceil((end - first) / step)));
  const bars = Array.from({ length: n }, (_, i) => ({ at: first + i * step, total: 0, errors: 0, warnings: 0 }));
  for (const b of data.timeline.buckets) {
    const bar = bars[Math.floor((Date.parse(b.at) - first) / step)];
    if (!bar) continue;
    bar.total += b.total;
    bar.errors += b.errors ?? 0;
    bar.warnings += b.warnings ?? 0;
  }
  const max = Math.max(1, ...bars.map((b) => b.total));

  return (
    <div className="logs-timeline">
      <div className="logs-bars">
        {bars.map((b) => {
          const other = b.total - b.errors - b.warnings;
          const label = `${clock(b.at, true)} · ${formatNumber(b.total)} lines` +
            (b.errors ? ` · ${formatNumber(b.errors)} errors` : '') +
            (b.warnings ? ` · ${formatNumber(b.warnings)} warnings` : '');
          return (
            <div key={b.at} className="logs-bar" title={label}>
              {b.total > 0 && (
                <div className="logs-bar-stack" style={{ height: `${Math.max(6, (b.total / max) * 100)}%` }}>
                  {b.errors > 0 && <span className="logs-seg is-error" style={{ flexGrow: b.errors }} />}
                  {b.warnings > 0 && <span className="logs-seg is-warn" style={{ flexGrow: b.warnings }} />}
                  {other > 0 && <span className="logs-seg is-info" style={{ flexGrow: other }} />}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="logs-axis">
        <span>{axisLabel(start, withDate)}</span>
        <span>{axisLabel(end, withDate)}</span>
      </div>
    </div>
  );
}

function Fields({ title, fields }: { title: string; fields: [string, string][] }) {
  if (!fields.length) return null;
  return (
    <div className="logs-fields-group">
      <div className="logs-fields-title">{title}</div>
      <dl className="logs-fields">
        {fields.map(([k, v]) => (
          <Fragment key={k}>
            <dt title={k}>{k}</dt>
            <dd>{v}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}

function LineDetail({ line, common }: { line: LogLine; common?: Record<string, string> }) {
  const attrs = Object.entries(line.attrs ?? {});
  if (line.moreAttrs) attrs.push(['…', `${line.moreAttrs} more`]);
  const source: [string, string][] = [
    ...(line.service ? [['service.name', line.service] as [string, string]] : []),
    ...Object.entries({ ...common, ...line.resource }),
    ...(line.traceId ? [['traceId', line.traceId] as [string, string]] : []),
    ...(line.sessionId ? [['session', line.sessionId] as [string, string]] : []),
  ];
  return (
    <div className="logs-detail">
      <pre className="logs-detail-message">{line.message}</pre>
      <Fields title="Attributes" fields={attrs} />
      <Fields title="Source" fields={source} />
    </div>
  );
}

function LinesView({ data, onOpenLink }: { data: LogsData; onOpenLink: (url: string) => void }) {
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => setOpen(null), [data]);

  const start = Date.parse(data.range?.start ?? '');
  const end = Date.parse(data.range?.end ?? '');
  const withDate = isNaN(end - start) || end - start >= 864e5;

  const counts: Record<Level, number> = { error: 0, warn: 0, info: 0, debug: 0 };
  for (const [severity, n] of Object.entries(data.levels ?? {})) counts[levelOf(severity)] += n;
  const levelTotal = LEVELS.reduce((sum, l) => sum + counts[l], 0);

  const more = data.total != null ? data.total - data.logs.length : 0;
  const subtitle = data.older
    ? `${formatNumber(data.returned)} older lines`
    : data.total != null
      ? `${formatNumber(data.total)} lines${data.logs.length ? ` · newest ${formatNumber(data.logs.length)} shown` : ''}`
      : `Newest ${formatNumber(data.logs.length)} lines`;

  return (
    <div className="logs-view">
      <Header title="Logs" data={data} onOpenLink={onOpenLink} />
      <div className="view-subtitle">{subtitle}</div>
      {data.warnings?.map((w, i) => <div key={i} className="logs-warning">{w}</div>)}

      {levelTotal > 0 && (
        <div className="logs-summary">
          <div className="logs-levels">
            {LEVELS.filter((l) => counts[l] > 0).map((l) => (
              <span key={l} className="logs-level">
                <i className={`logs-dot is-${l}`} />
                {LEVEL_LABEL[l]}
                <b>{formatNumber(counts[l])}</b>
              </span>
            ))}
          </div>
          <Timeline data={data} withDate={withDate} />
        </div>
      )}

      {data.logs.length === 0 ? (
        <div className="view-empty">
          <div className="view-empty-title">No log lines</div>
          <div className="view-empty-text">Nothing matched in this range.</div>
        </div>
      ) : (
        <div className="view-container logs-list">
          {data.logs.map((line, i) => {
            const level = levelOf(line.level);
            const isOpen = open === i;
            return (
              <div key={line.id ?? i} className={`logs-line is-${level}${isOpen ? ' is-open' : ''}`}>
                <button type="button" className="logs-row" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : i)}>
                  <span className="logs-time">{line.time ? clock(line.time, withDate) : ''}</span>
                  <span className={`logs-lvl is-${level}`}>{line.level || '-'}</span>
                  <span className="logs-service" title={line.service}>{line.service || '-'}</span>
                  <span className="logs-message" title={line.message}>{line.message}</span>
                </button>
                {isOpen && <LineDetail line={line} common={data.resource} />}
              </div>
            );
          })}
        </div>
      )}

      {data.logs.length > 0 && (more > 0 || data.nextCursor) && (
        <div className="table-chart-footer">
          {more > 0 ? `${formatNumber(more)} more lines in this range` : 'More lines before these'}
        </div>
      )}
    </div>
  );
}

function ValuesView({ data, onOpenLink }: { data: LogValuesData; onOpenLink: (url: string) => void }) {
  const values = data.values.slice(0, MAX_VALUES);
  const top = values[0]?.count || 1;
  return (
    <div className="logs-view">
      <Header title={`Top ${data.key}`} data={data} onOpenLink={onOpenLink} />
      <div className="view-subtitle">
        Log lines per value of the {data.scope === 'resource' ? 'resource' : 'log'} attribute
        {data.countsSampled ? ', counted from a sample' : ''}
      </div>
      {data.warnings?.map((w, i) => <div key={i} className="logs-warning">{w}</div>)}
      {values.length === 0 ? (
        <div className="view-empty">
          <div className="view-empty-title">No values</div>
          <div className="view-empty-text">No line in this range carries {data.key}.</div>
        </div>
      ) : (
        <div className="view-container">
          <div className="table-list">
            {values.map((v, i) => (
              <div key={i} className="table-row">
                <div className="table-row-content">
                  <div className="table-row-header">
                    <span className="table-row-name logs-value" title={v.value}>{v.value || '(empty)'}{v.clipped ? '…' : ''}</span>
                    <span className="table-row-count">{formatNumber(v.count)}</span>
                  </div>
                  <div className="table-row-bar-track">
                    <div className="table-row-bar-fill" style={{ width: `${Math.max(1, Math.round((v.count / top) * 100))}%` }} />
                  </div>
                </div>
              </div>
            ))}
          </div>
          {data.values.length > MAX_VALUES && (
            <div className="table-chart-footer">{data.values.length - MAX_VALUES} more values</div>
          )}
        </div>
      )}
    </div>
  );
}

function LogsView({ data, onOpenLink }: LogsViewProps) {
  return data.type === 'log_values'
    ? <ValuesView data={data} onOpenLink={onOpenLink} />
    : <LinesView data={data} onOpenLink={onOpenLink} />;
}

export default LogsView;
