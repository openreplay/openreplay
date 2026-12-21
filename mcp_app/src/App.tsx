import { useState, useMemo, useCallback } from 'react';
import { useApp, useHostStyles, useAutoResize, useHostStyleVariables } from '@modelcontextprotocol/ext-apps/react';
import ChartView from './components/ChartView';
import SessionList from './components/SessionList';
import SankeyView from './components/SankeyView';
import WebVitalsView from './components/WebVitalsView';
import TableChartView from './components/TableChartView';
import FunnelView from './components/FunnelView';
import SessionReplayView from './components/SessionReplayView';
import AuthOverlay from './components/AuthOverlay';
import IdleView from './components/IdleView';
import { useOpenReplayApp } from './hooks/useOpenReplayApp';
import { createDebugger } from './utils/debugger';

function App() {
  const { state, setState, handleToolResult } = useOpenReplayApp();
  const [appReady, setAppReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appUrl, setAppUrl] = useState('https://app.openreplay.com');
  // Login the widget started: its authorize link, and the state the approval code is redeemed against.
  const [pendingLogin, setPendingLogin] = useState<{ authorizeUrl: string; state: string } | null>(null);

  const { app, isConnected, error: appError } = useApp({
    appInfo: {
      name: 'OpenReplay Viewer',
      version: __APP_VERSION__,
    },
    capabilities: {},
    onAppCreated: async (createdApp) => {
      try {
        const debugLogger = createDebugger(createdApp);
        await debugLogger.info('OpenReplay MCP App initialized');

        createdApp.ontoolinput = async () => {
          // Tool input received - can be used for loading states
        };

        createdApp.ontoolresult = async (result: any) => {
          try {
            await handleToolResult(result, createdApp);
            await debugLogger.info('Tool result processed successfully');
          } catch (err) {
            await debugLogger.error(`Tool result processing failed: ${err instanceof Error ? err.message : 'Unknown error'}`);
            throw err;
          }
        };

        createdApp.onhostcontextchanged = () => {
          // Reserved for future host context handling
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

  // Create debugger for logging to host
  const logger = useMemo(() => createDebugger(app), [app]);

  // Stable reference to callServerTool for child components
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
      const result = await app.callServerTool(req);
      // Hand the call back as a retry thunk so an auth failure can be replayed
      // once the user logs in.
      await handleToolResult(result, app, async () => {
        const retried = await app.callServerTool(req);
        await handleToolResult(retried, app);
      });
      return result;
    },
    [app, handleToolResult],
  );

  // Apply host styles and theme
  useHostStyles(app);
  useHostStyleVariables(app);
  useAutoResize(app);

  const parseToolResult = (result: any): any => {
    const firstContent = result?.content?.[0];
    if (firstContent && 'text' in firstContent) {
      try {
        return JSON.parse(firstContent.text);
      } catch {
        return null;
      }
    }
    return null;
  };

  const handleBrowserLogin = async (browserAppUrl: string) => {
    try {
      if (!app) throw new Error('App not initialized');

      await logger.info('Starting browser login...');

      await app.callServerTool({
        name: 'configure_backend',
        arguments: { appUrl: browserAppUrl },
      });

      // Start the flow. login_browser returns the authorize link; approving it
      // shows the user a code, which they enter here (submitLoginCode) to finish.
      const startResult = await app.callServerTool({
        name: 'login_browser',
        arguments: {},
      });

      const startData = parseToolResult(startResult);
      if (!startData || startData.type === 'error' || !startData.authorizeUrl || !startData.state) {
        throw new Error(startData?.error || 'login_browser did not return a valid response');
      }

      setPendingLogin({ authorizeUrl: startData.authorizeUrl, state: startData.state });
      setState(prev => ({ ...prev, authError: null }));
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Browser login failed';
      await logger.error(`Browser login failed: ${errorMsg}`);
      setState(prev => ({
        ...prev,
        authError: errorMsg,
      }));
    }
  };

  // The approval page shows a code once the user approves; entering it here
  // finishes the login. A code that is not accepted leaves the prompt open.
  const submitLoginCode = async (code: string) => {
    try {
      if (!app) throw new Error('App not initialized');
      if (!pendingLogin) throw new Error('No login in progress');

      const completeResult = await app.callServerTool({
        name: 'complete_login',
        arguments: { state: pendingLogin.state, code },
      });

      const completeData = parseToolResult(completeResult);
      if (completeData?.type !== 'auth_success') {
        throw new Error(
          completeData?.type === 'error' && completeData.error
            ? completeData.error
            : 'The sign-in could not be finished. Try the code again.',
        );
      }

      await logger.info('Browser login successful');
      setPendingLogin(null);
      setState(prev => ({
        ...prev,
        showAuthOverlay: false,
        authError: null,
      }));

      if (state.lastFailedRequest) {
        await state.lastFailedRequest();
        setState(prev => ({ ...prev, lastFailedRequest: null }));
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : 'Browser login failed';
      await logger.error(`Browser login failed: ${errorMsg}`);
      setState(prev => ({
        ...prev,
        authError: errorMsg,
      }));
    }
  };

  // Error state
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

  // Connecting state
  if (!isConnected) {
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

  // Loading state
  if (!appReady) {
    return (
      <div className="app-container">
        <div className="content">
          <div className="loading">
            <p>Initializing OpenReplay MCP App...</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-container">
      {state.showAuthOverlay && (
        <AuthOverlay
          authError={state.authError}
          appUrl={appUrl}
          setAppUrl={setAppUrl}
          onBrowserLogin={handleBrowserLogin}
          authorizeUrl={pendingLogin?.authorizeUrl ?? null}
          onSubmitCode={submitLoginCode}
        />
      )}

      <div className="content">
        {state.currentView === 'idle' && <IdleView />}

        {state.currentView === 'session_list' && state.sessionListData && (
          <SessionList
            sessions={state.sessionListData.sessions}
            siteId={state.sessionListData.siteId}
            callServerTool={callServerToolAndApply}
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

        {state.currentView === 'session_replay' && state.replayData && (
          <SessionReplayView
            fileUrls={state.replayData.fileUrls}
            startTs={state.replayData.startTs}
            duration={state.replayData.duration}
            sessionId={state.replayData.sessionId}
            siteId={state.replayData.siteId}
            fileKey={state.replayData.fileKey}
            trackerVersion={state.replayData.trackerVersion}
            callServerTool={callServerTool}
            app={app}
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
