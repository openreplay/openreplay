import { useState, useMemo, useCallback, useRef, useEffect } from 'react';
import { useApp, useHostStyles, useAutoResize } from '@modelcontextprotocol/ext-apps/react';
import type { McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import ChartView from './components/ChartView';
import SessionList from './components/SessionList';
import SankeyView from './components/SankeyView';
import WebVitalsView from './components/WebVitalsView';
import TableChartView from './components/TableChartView';
import FunnelView from './components/FunnelView';
import LogsView from './components/LogsView';
import SessionReplayView from './components/SessionReplayView';
import ErrorView, { type LoginState } from './components/ErrorView';
import IdleView from './components/IdleView';
import LoadingView from './components/LoadingView';
import { setHostLocale } from './utils/hostFormat';
import { useOpenReplayApp } from './hooks/useOpenReplayApp';
import { createDebugger } from './utils/debugger';

const LOGIN_POLL_MS = 20_000;

function parseToolResult(result: any): any {
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function resultType(result: any): string | undefined {
  try {
    return JSON.parse(result?.content?.find?.((c: any) => c?.type === 'text')?.text ?? '')?.type;
  } catch {
    return undefined;
  }
}

function App() {
  const { state, setState, handleToolResult } = useOpenReplayApp();
  const [appReady, setAppReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [login, setLogin] = useState<LoginState>({ status: 'idle' });
  const [displayMode, setDisplayMode] = useState<string>('inline');
  // What the host says about where the widget is shown; changes arrive as partial updates.
  const [host, setHost] = useState<McpUiHostContext>({});
  const [signedIn, setSignedIn] = useState(false);
  // Bumped to abandon a login the user cancelled or restarted.
  const loginRun = useRef(0);
  // State code of the login the widget started; the approval code is redeemed against it.
  const loginState = useRef<string | null>(null);
  // Arguments of the host's call, to fetch what a result's dropped _meta carried.
  const lastInput = useRef<Record<string, unknown>>({});

  const { app, isConnected, error: appError } = useApp({
    appInfo: {
      name: 'OpenReplay Viewer',
      version: __APP_VERSION__,
    },
    capabilities: {},
    onAppCreated: async (createdApp) => {
      try {
        const debugLogger = createDebugger(createdApp);

        // The model has started (partial) or issued (input) the call this widget belongs to.
        const showInput = (params: { arguments?: Record<string, unknown> }) => {
          setState(prev => ({ ...prev, pendingInput: params.arguments ?? {}, error: null }));
        };
        createdApp.ontoolinputpartial = showInput;
        createdApp.ontoolinput = (params) => {
          lastInput.current = params.arguments ?? {};
          showInput(params);
        };
        createdApp.ontoolcancelled = (params) => {
          setState(prev => ({
            ...prev,
            pendingInput: null,
            error: prev.currentView === 'idle'
              ? { message: `The request was cancelled${params.reason ? ` (${params.reason})` : ''}.`, isAuth: false }
              : prev.error,
          }));
        };

        createdApp.ontoolresult = async (result: any) => {
          try {
            handleToolResult(result, createdApp);
            // A journey's nodes and links travel in _meta.view. A host that dropped
            // _meta gets them from the app-only _widget_data instead.
            // A failure shows as any other failed call, with Retry.
            if (!result?._meta?.view && resultType(result) === 'user_journey') {
              const args = lastInput.current;
              const fetchView = async () => {
                try {
                  const again = await createdApp.callServerTool({
                    name: '_widget_data',
                    arguments: { tool: 'view_user_journey', arguments: args },
                  });
                  handleToolResult(again, createdApp, fetchView);
                } catch (err) {
                  handleToolResult(
                    { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
                    createdApp,
                    fetchView,
                  );
                }
              };
              await fetchView();
            }
          } catch (err) {
            await debugLogger.error(`Tool result processing failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
          }
        };

        createdApp.onteardown = async () => {
          return {};
        };

        setAppReady(true);
      } catch (err) {
        console.error('Error initializing app:', err);
        setError(err instanceof Error ? err.message : 'Unknown error');
        setAppReady(false);
      }
    },
  });

  const logger = useMemo(() => createDebugger(app), [app]);

  const callServerTool = useCallback(
    (req: { name: string; arguments: Record<string, unknown> }) => {
      if (!app) throw new Error('App not initialized');
      return app.callServerTool(req);
    },
    [app],
  );

  // App-initiated tool calls don't fire `ontoolresult` (that's only for
  // host-driven calls), so feed the result through handleToolResult ourselves
  // — otherwise the UI never switches views after the tool resolves.
  const callServerToolAndApply = useCallback(
    async (req: { name: string; arguments: Record<string, unknown> }) => {
      if (!app) throw new Error('App not initialized');
      const run = async () => {
        try {
          handleToolResult(await app.callServerTool(req), app, run);
        } catch (err) {
          // transport failure (timeout, host refused the call)
          handleToolResult(
            { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] },
            app,
            run,
          );
        }
      };
      await run();
    },
    [app, handleToolResult],
  );

  // The context the host sent at connect carries the theme; without it the
  // app stays light until the host next changes something.
  useHostStyles(app, app?.getHostContext());
  useAutoResize(app);

  useEffect(() => {
    if (!app) return;
    const apply = (ctx: McpUiHostContext) => {
      if (ctx.displayMode) setDisplayMode(ctx.displayMode);
      setHost(prev => {
        const next = { ...prev, ...ctx };
        // Formatters read these outside React; set them before the re-render this triggers.
        setHostLocale(next.locale, next.timeZone);
        return next;
      });
    };
    apply(app.getHostContext() ?? {});
    app.addEventListener('hostcontextchanged', apply);
    return () => app.removeEventListener('hostcontextchanged', apply);
  }, [app]);

  const openLink = useCallback((url: string) => {
    app?.openLink({ url }).catch(() => { /* host without link support: the URL is shown as text */ });
  }, [app]);

  const cancelLogin = () => {
    loginRun.current++;
    loginState.current = null;
    setLogin({ status: 'idle' });
  };

  // Logs in to the instance the server is configured for. The link is opened
  // through the host and shown as text. Approving it shows the user a code,
  // which they enter in the widget (submitLoginCode) to finish.
  const handleLogin = async () => {
    if (!app) return;
    const run = ++loginRun.current;
    try {
      const startData = parseToolResult(await app.callServerTool({ name: 'log_in', arguments: {} }));
      if (!startData?.authorizeUrl) {
        throw new Error(startData?.error || 'Could not start the sign-in.');
      }
      if (run !== loginRun.current) return;
      loginState.current = startData.state;
      setLogin({ status: 'waiting', authorizeUrl: startData.authorizeUrl });
      openLink(startData.authorizeUrl);
    } catch (err) {
      if (run !== loginRun.current) return;
      const message = err instanceof Error ? err.message : 'Sign-in failed.';
      await logger.error(`Sign-in failed: ${message}`);
      setLogin({ status: 'failed', message });
    }
  };

  // The approval page shows a code once the user approves; entering it here
  // finishes the login. A code that is not accepted leaves the prompt open.
  const submitLoginCode = async (code: string) => {
    if (!app || login.status !== 'waiting' || !loginState.current) return;
    const run = loginRun.current;
    const authorizeUrl = login.authorizeUrl;
    setLogin({ status: 'waiting', authorizeUrl, busy: true });
    try {
      const done = parseToolResult(await app.callServerTool({
        name: 'log_in',
        arguments: { state: loginState.current, code, timeoutMs: LOGIN_POLL_MS },
      }));
      if (run !== loginRun.current) return;
      if (done?.type === 'auth_success') {
        loginState.current = null;
        setLogin({ status: 'idle' });
        const retry = state.retry;
        setState(prev => ({ ...prev, error: null, retry: null }));
        if (retry) await retry();
        else setSignedIn(true);
        return;
      }
      const message = done?.type === 'error' && done.error
        ? String(done.error)
        : 'The sign-in could not be finished. Try the code again.';
      setLogin({ status: 'waiting', authorizeUrl, message });
    } catch (err) {
      if (run !== loginRun.current) return;
      const message = err instanceof Error ? err.message : 'Sign-in failed.';
      await logger.error(`Sign-in failed: ${message}`);
      setLogin({ status: 'waiting', authorizeUrl, message });
    }
  };

  if (error || appError) {
    return (
      <div className="app-container">
        <div className="content">
          <div className="error-message">
            <strong>Error:</strong> {error || appError?.message || 'An unknown error occurred'}
          </div>
        </div>
      </div>
    );
  }

  if (!isConnected || !appReady) {
    return (
      <div className="app-container">
        <div className="content">
          <div className="loading">
            <p>Connecting...</p>
          </div>
        </div>
      </div>
    );
  }

  const retry = state.retry;
  const isFullscreen = displayMode === 'fullscreen';

  const dimensions = (host.containerDimensions ?? {}) as { height?: number; maxHeight?: number };
  // A fixed height means the host sized the frame and the view fills it;
  // a maximum means the view sizes itself and must stay under it.
  const fill = isFullscreen || typeof dimensions.height === 'number';
  const maxHeight = !fill && dimensions.maxHeight ? dimensions.maxHeight : undefined;
  const touch = host.deviceCapabilities?.touch === true || host.platform === 'mobile';
  const insets = host.safeAreaInsets;
  const containerStyle = {
    ...(insets ? {
      paddingTop: insets.top,
      paddingRight: insets.right,
      paddingBottom: insets.bottom,
      paddingLeft: insets.left,
    } : {}),
    ...(maxHeight ? { '--host-max-height': `${maxHeight}px` } : {}),
  } as React.CSSProperties;
  const containerClass = [
    'app-container',
    fill ? 'is-fullscreen' : '',
    maxHeight ? 'has-max-height' : '',
    touch ? 'is-touch' : '',
  ].filter(Boolean).join(' ');
  const pendingTool = host.toolInfo?.tool?.name;

  return (
    <div className={containerClass} style={containerStyle}>
      <div className="content">
        {state.error && (
          <ErrorView
            error={state.error}
            login={login}
            onLogin={handleLogin}
            onCancelLogin={cancelLogin}
            onSubmitCode={(code) => { void submitLoginCode(code); }}
            onOpenLink={openLink}
            onRetry={retry ? () => { void retry(); } : undefined}
            onDismiss={state.currentView !== 'idle' ? () => setState(prev => ({ ...prev, error: null, retry: null })) : undefined}
          />
        )}

        {state.currentView === 'idle' && !state.error && (
          state.pendingInput
            ? <LoadingView tool={pendingTool} args={state.pendingInput} />
            : <IdleView signedIn={signedIn} />
        )}

        {state.currentView === 'session_list' && state.sessionListData && (
          <SessionList
            {...state.sessionListData}
            onPlay={(sessionId) => callServerToolAndApply({
              name: 'view_session_replay',
              arguments: { sessionId, projectName: state.sessionListData!.siteId },
            })}
          />
        )}

        {state.currentView === 'chart' && state.chartData && (
          <ChartView data={state.chartData} />
        )}

        {state.currentView === 'sankey' && state.sankeyData && (
          <SankeyView data={state.sankeyData} />
        )}

        {state.currentView === 'web_vitals' && state.webVitalsData && (
          <WebVitalsView data={state.webVitalsData} />
        )}

        {state.currentView === 'table_chart' && state.tableChartData && (
          <TableChartView data={state.tableChartData} />
        )}

        {state.currentView === 'funnel' && state.funnelData && (
          <FunnelView data={state.funnelData} />
        )}

        {state.currentView === 'logs' && state.logsData && (
          <LogsView data={state.logsData} onOpenLink={openLink} />
        )}

        {state.currentView === 'session_replay' && state.replayData && (
          <SessionReplayView
            key={state.replayData.sessionId}
            replay={state.replayData}
            callServerTool={callServerTool}
            app={app}
            isFullscreen={isFullscreen}
            fill={fill}
            onDisplayMode={setDisplayMode}
            onBack={
              state.sessionListData
                ? () => setState(prev => ({ ...prev, currentView: 'session_list' }))
                : undefined
            }
          />
        )}
      </div>
    </div>
  );
}

export default App;
