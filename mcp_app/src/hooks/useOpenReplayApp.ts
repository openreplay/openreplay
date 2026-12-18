import { useCallback, useState } from 'react';
import { App } from '@modelcontextprotocol/ext-apps/react';
import type { LogsData, LogValuesData } from '../components/LogsView';

export interface ReplayFiles {
  fileUrls: string[];
  startTs: number;
  duration: number;
  fileKey?: string;
  trackerVersion?: string;
}

export interface ReplayData {
  sessionId: string;
  siteId: string;
  /** Absent when the host didn't pass the result's _meta on; the view fetches them itself. */
  files: ReplayFiles | null;
  startAtMs?: number;
  user?: string;
  startedAt?: string;
  replayUrl?: string;
}

export interface ViewError {
  message: string;
  nextStep?: string;
  code?: string;
  isAuth: boolean;
}

interface AppState {
  currentView: 'session_list' | 'chart' | 'sankey' | 'web_vitals' | 'table_chart' | 'funnel' | 'logs' | 'session_replay' | 'idle';
  sessionListData: {
    sessions: any[];
    siteId: string;
    total?: number;
    startDate?: string;
    endDate?: string;
  } | null;
  chartData: any | null;
  sankeyData: any | null;
  webVitalsData: any | null;
  tableChartData: any | null;
  funnelData: any | null;
  logsData: LogsData | LogValuesData | null;
  replayData: ReplayData | null;
  error: ViewError | null;
  retry: (() => Promise<void>) | null;
  /** Arguments of the call the host is running for this widget, until its result arrives. */
  pendingInput: Record<string, unknown> | null;
}

const VIEW_BY_TYPE: Record<string, { view: AppState['currentView']; field: keyof AppState }> = {
  chart: { view: 'chart', field: 'chartData' },
  user_journey: { view: 'sankey', field: 'sankeyData' },
  web_vitals: { view: 'web_vitals', field: 'webVitalsData' },
  table_chart: { view: 'table_chart', field: 'tableChartData' },
  funnel: { view: 'funnel', field: 'funnelData' },
  log_values: { view: 'logs', field: 'logsData' },
};

function parseResult(result: any): any | null {
  const text = result?.content?.find?.((c: any) => c?.type === 'text')?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function useOpenReplayApp() {
  const [state, setState] = useState<AppState>({
    currentView: 'idle',
    sessionListData: null,
    chartData: null,
    sankeyData: null,
    webVitalsData: null,
    tableChartData: null,
    funnelData: null,
    logsData: null,
    replayData: null,
    error: null,
    retry: null,
    pendingInput: null,
  });

  // `retry` re-issues the call that produced this result. Only app-initiated
  // calls can supply one — host-driven results (ontoolresult) aren't ours to
  // replay — so it stays null for those and no stale retry is queued.
  const handleToolResult = useCallback((
    result: any,
    _app: App,
    retry?: () => Promise<void>,
  ) => {
    const data = parseResult(result);

    if (data?.type === 'error' || result?.isError) {
      // Anything that failed says so in the widget; a silent failure reads as "still loading".
      const fallback = result?.content?.find?.((c: any) => c?.type === 'text')?.text;
      setState(prev => ({
        ...prev,
        error: {
          message: data?.error || (typeof fallback === 'string' && fallback) || 'The request failed.',
          nextStep: data?.nextStep,
          code: data?.code,
          isAuth: !!data?.isAuthError,
        },
        retry: retry ?? null,
        pendingInput: null,
      }));
      return;
    }
    if (!data) return;

    if (data.type === 'session_list') {
      setState(prev => ({
        ...prev,
        currentView: 'session_list',
        sessionListData: {
          sessions: data.sessions ?? [],
          siteId: data.siteId,
          total: data.total,
          startDate: data.startDate,
          endDate: data.endDate,
        },
        error: null,
        retry: null,
        pendingInput: null,
      }));
      return;
    }

    if (data.type === 'session_replay') {
      // Signed URLs travel in the result's _meta so they stay out of the model's context.
      const files: ReplayFiles | null = result?._meta?.replay?.fileUrls?.length
        ? result._meta.replay
        : data.fileUrls?.length
          ? { fileUrls: data.fileUrls, startTs: data.startTs, duration: data.duration, fileKey: data.fileKey, trackerVersion: data.trackerVersion }
          : null;
      setState(prev => ({
        ...prev,
        currentView: 'session_replay',
        replayData: {
          sessionId: data.sessionId,
          siteId: data.siteId,
          files,
          startAtMs: data.startAtMs,
          user: data.user,
          startedAt: data.startedAt,
          replayUrl: data.replayUrl,
        },
        error: null,
        retry: null,
        pendingInput: null,
      }));
      return;
    }

    if (data.type === 'logs') {
      // Whole lines and the timeline are for the widget only (_meta); the model reads the digest.
      const view = result?._meta?.logs;
      setState(prev => ({
        ...prev,
        currentView: 'logs',
        logsData: { ...data, logs: view?.lines ?? data.recent ?? [], resource: view?.resource, timeline: view?.timeline, older: view?.older },
        error: null,
        retry: null,
        pendingInput: null,
      }));
      return;
    }

    const target = VIEW_BY_TYPE[data.type];
    if (target) {
      // What only the widget draws (a journey's nodes and links) travels in _meta.view.
      const view = result?._meta?.view;
      setState(prev => ({
        ...prev,
        currentView: target.view,
        [target.field]: view && typeof view === 'object' ? { ...data, ...view } : data,
        error: null,
        retry: null,
        pendingInput: null,
      }));
    }
  }, []);

  return {
    state,
    setState,
    handleToolResult,
  };
}
