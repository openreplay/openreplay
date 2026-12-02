import { useEffect, useRef, useState, useCallback } from 'react';
import ReplayEngine from '../player/ReplayEngine';
import type { PlaybackState } from '../player/ReplayEngine';
import { fetchAndParseMobFiles } from '../player/fetchAndParseMobFiles';
import { buildReplayDigest, describeMoment, formatClock, type DigestEntry } from '../player/replayDigest';
import type { ReplayData, ReplayFiles } from '../hooks/useOpenReplayApp';
import { formatMoment } from '../utils/hostFormat';

interface SessionReplayViewProps {
  replay: ReplayData;
  callServerTool: (req: { name: string; arguments: Record<string, unknown> }) => Promise<any>;
  app?: any;
  isFullscreen: boolean;
  /** The host fixed the height (fullscreen, or a fixed-height container): fill it. */
  fill: boolean;
  onDisplayMode: (mode: string) => void;
  onBack?: () => void;
}

function formatStarted(iso?: string): string | null {
  if (!iso) return null;
  return formatMoment(iso, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) || null;
}

function formatTime(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

// OpenReplay play icon SVG (from assets/integrations/openreplay.svg)
const OR_ICON_SVG = `<svg viewBox="0 0 52 59" xmlns="http://www.w3.org/2000/svg" width="52" height="59">
  <g stroke="none" stroke-width="1" fill="none" fill-rule="evenodd">
    <g fill-rule="nonzero">
      <path d="M44.2286654,29.5 L6.50039175,7.42000842 L6.50039175,51.5799916 L44.2286654,29.5 Z M49.3769757,24.9357962 C50.9991976,25.8727671 52,27.6142173 52,29.5 C52,31.3857827 50.9991976,33.1272329 49.3769757,34.0642038 L8.01498302,58.2754687 C4.63477932,60.2559134 0,57.9934848 0,53.7112649 L0,5.2887351 C0,1.00651517 4.63477932,-1.25591343 8.01498302,0.724531317 L49.3769757,24.9357962 Z" fill="#394EFF"/>
      <path d="M29.4155818,28.4568548 L14.7929806,20.1454193 C14.2168086,19.8179252 13.4842425,20.0195184 13.1567483,20.5956904 C13.0540138,20.7764349 13,20.9807697 13,21.188671 L13,37.8115419 C13,38.4742836 13.5372583,39.0115419 14.2,39.0115419 C14.4079013,39.0115419 14.6122361,38.9575281 14.7929806,38.8547936 L29.4155818,30.5433581 C29.9917538,30.215864 30.193347,29.4832978 29.8658528,28.9071259 C29.7590506,28.7192249 29.6034827,28.563657 29.4155818,28.4568548 Z" fill="#3EAAAF"/>
    </g>
  </g>
</svg>`;

export default function SessionReplayView({ replay, callServerTool, app, isFullscreen, fill, onDisplayMode, onBack }: SessionReplayViewProps) {
  const { sessionId, siteId, startAtMs } = replay;
  const containerRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<ReplayEngine | null>(null);
  const digestRef = useRef<DigestEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [loadProgress, setLoadProgress] = useState(0);
  const [files, setFiles] = useState<ReplayFiles | null>(replay.files);
  const [playback, setPlayback] = useState<PlaybackState>({
    time: 0,
    playing: false,
    completed: false,
    endTime: 0,
    ready: false,
    speed: 1,
    skipInactivity: false,
    skipIntervals: [],
    stalled: false,
  });
  const [speedOpen, setSpeedOpen] = useState(false);
  const [intervalOpen, setIntervalOpen] = useState(false);
  const [skipInterval, setSkipInterval] = useState(10);

  const handleStateChange = useCallback((state: PlaybackState) => {
    setPlayback(state);
  }, []);

  // Ask the server for fresh signed URLs. Returns whether they arrived.
  const refreshFiles = useCallback(async (): Promise<boolean> => {
    try {
      const result = await callServerTool({
        name: '_refresh_replay_urls',
        arguments: { sessionId, siteId },
      });
      const text = result?.content?.[0]?.text;
      const data = text ? JSON.parse(text) : null;
      if (!data?.fileUrls?.length || result.isError) {
        setError(data?.error || 'Could not get the recording files.');
        return false;
      }
      setError(null);
      setFiles(data);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not get the recording files.');
      return false;
    }
  }, [callServerTool, sessionId, siteId]);

  const handleRetry = useCallback(async () => {
    setRetrying(true);
    setStarted(false);
    await refreshFiles();
    setRetrying(false);
  }, [refreshFiles]);

  // The host didn't hand over the files (it dropped the result's _meta): fetch them.
  useEffect(() => {
    if (files) return;
    setLoading(true);
    void refreshFiles().then((ok) => { if (!ok) setLoading(false); });
  }, [files, refreshFiles]);

  // One automatic refresh when the URLs turn out stale, so an old widget or a
  // restarted server doesn't need a click.
  const autoRefreshed = useRef(false);

  // Fetch mob files and initialize engine
  useEffect(() => {
    if (!containerRef.current || !files) return;

    let cancelled = false;
    const engine = new ReplayEngine({ onStateChange: handleStateChange });
    engineRef.current = engine;

    // CSS proxy — fetches external stylesheets via server to bypass sandbox CSP
    engine.setCssProxy(async (url: string) => {
      try {
        const result = await callServerTool({
          name: '_fetch_css',
          arguments: { url },
        });
        const base64 = result?.content?.[0]?.text;
        if (!base64 || result.isError) return null;
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
          bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder().decode(bytes);
      } catch {
        return null;
      }
    });

    engine.attach(containerRef.current);

    (async () => {
      try {
        setLoading(true);
        setError(null);
        setLoadProgress(0);

        const { messages, error: parseError, expired: urlsExpired } = await fetchAndParseMobFiles(
          files.fileUrls,
          files.startTs,
          callServerTool,
          files.fileKey,
          files.trackerVersion,
          (fraction) => { if (!cancelled) setLoadProgress(fraction); },
        );

        if (cancelled) return;

        if (parseError || messages.length === 0) {
          if (urlsExpired && !autoRefreshed.current) {
            autoRefreshed.current = true;
            if (await refreshFiles()) return;
            if (cancelled) return;
          } else {
            setError(parseError || 'The recording is empty.');
          }
          setLoading(false);
          return;
        }

        digestRef.current = buildReplayDigest(messages);
        engine.loadMessages(messages, files.duration);
        setLoading(false);

        engine.jump(startAtMs ?? 0);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      engine.clean();
      engineRef.current = null;
    };
  }, [files, startAtMs, handleStateChange, callServerTool, refreshFiles]);

  // Keep the recorded viewport fitted when the stage changes size (fullscreen, host resize).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(() => engineRef.current?.refit());
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  // Tell the model where the user is, so a question about "here" has a time
  // to work from. Position only: text from the recording is written by
  // whoever visited the recorded site, and goes to the model only when the
  // user asks about a moment (handleAsk). Sent when the player settles
  // (loaded, paused, sought, finished), never per frame.
  const who = replay.user ? `, user ${replay.user}` : '';
  const replayLabel = `OpenReplay replay open: session ${sessionId} (project ${siteId}${who}).`;
  const settledTime = playback.playing ? null : Math.floor(playback.time / 1000);
  // The moment the user last asked about: its detail stays in context until they move on.
  const askedAt = useRef<number | null>(null);
  useEffect(() => {
    if (!app?.updateModelContext || !playback.ready || settledTime === null) return;
    if (askedAt.current === settledTime) return;
    askedAt.current = null;
    const timer = setTimeout(() => {
      // Asked about this moment while the update was waiting: its detail stays.
      if (askedAt.current === settledTime) return;
      const text =
        `${replayLabel}\n` +
        `Player position: ${formatClock(settledTime * 1000)} of ${formatClock(playback.endTime)}.\n` +
        `get_session_details with from/to around that time shows what happened there.`;
      app.updateModelContext({ content: [{ type: 'text', text }] }).catch(() => { /* host without model context */ });
    }, 600);
    return () => clearTimeout(timer);
  }, [app, playback.ready, playback.endTime, settledTime, replayLabel]);

  // Leaving the replay (back to the list, another session) must not leave the model thinking it is still open.
  useEffect(() => () => {
    app?.updateModelContext?.({ content: [{ type: 'text', text: `OpenReplay replay of session ${sessionId} was closed.` }] })
      ?.catch?.(() => {});
  }, [app, sessionId]);

  // Track playing state in a ref so the IntersectionObserver callback reads
  // fresh values without re-registering the observer on every frame.
  const playingRef = useRef(false);
  useEffect(() => { playingRef.current = playback.playing; }, [playback.playing]);

  // Pause playback when the view scrolls offscreen, resume when visible again.
  // `pausedByScroll` keeps a deliberate user pause from being auto-resumed.
  const pausedByScrollRef = useRef(false);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        const engine = engineRef.current;
        if (!engine) return;
        if (!entry.isIntersecting) {
          if (playingRef.current) {
            pausedByScrollRef.current = true;
            engine.pause();
          }
        } else if (pausedByScrollRef.current) {
          pausedByScrollRef.current = false;
          engine.play();
        }
      });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
    };
  }, []);

  const handleStartPlaying = () => {
    setStarted(true);
    engineRef.current?.play();
  };

  const handleTogglePlay = () => {
    pausedByScrollRef.current = false;
    setStarted(true);
    engineRef.current?.togglePlay();
  };

  // The user asked about this moment: now the recording's own text goes along.
  const handleAsk = async () => {
    engineRef.current?.pause();
    const time = playback.time;
    askedAt.current = Math.floor(time / 1000);
    try {
      await app?.updateModelContext?.({
        content: [{
          type: 'text',
          text: `${replayLabel}\n${describeMoment(digestRef.current, time, playback.endTime)}\n` +
            `get_session_details has the full event list for this session.`,
        }],
      });
    } catch { /* host without model context: the question still goes out */ }
    app?.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: `What happened around ${formatClock(time)} in this session?` }],
    }).catch(() => { /* host without message support */ });
  };

  const handleOpenExternal = () => {
    if (replay.replayUrl) app?.openLink({ url: replay.replayUrl }).catch(() => {});
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const time = parseFloat(e.target.value);
    engineRef.current?.jump(time);
  };

  const SKIP_INTERVALS = [2, 5, 10, 15, 20, 30, 60];

  const handleSkipBack = () => {
    engineRef.current?.jump(playback.time - skipInterval * 1000);
  };

  const handleSkipForward = () => {
    engineRef.current?.jump(playback.time + skipInterval * 1000);
  };

  const handleSelectInterval = (val: number) => {
    setSkipInterval(val);
    setIntervalOpen(false);
  };

  const SPEED_OPTIONS = [0.5, 1, 2, 4, 8, 16];

  const handleSetSpeed = (speed: number) => {
    engineRef.current?.setSpeed(speed);
    setSpeedOpen(false);
  };

  const handleToggleSkipInactivity = () => {
    engineRef.current?.toggleSkipInactivity();
  };

  const handleToggleFullscreen = async () => {
    if (!app) return;
    try {
      const result = await app.requestDisplayMode({ mode: isFullscreen ? 'inline' : 'fullscreen' });
      onDisplayMode(result.mode);
    } catch {
      // Host may not support fullscreen
    }
  };

  const startedLabel = formatStarted(replay.startedAt);

  const progress = playback.endTime > 0 ? (playback.time / playback.endTime) * 100 : 0;

  return (
    <div className={`replay-container${fill ? ' is-fullscreen' : ''}`}>
      <div className="replay-header">
        <span className="replay-header-user" title={replay.user}>{replay.user || 'Session'}</span>
        {startedLabel && <span className="replay-header-meta">{startedLabel}</span>}
        <span className="replay-header-meta replay-header-id" title={sessionId}>#{sessionId}</span>
        {replay.replayUrl && (
          <button type="button" className="replay-header-link" onClick={handleOpenExternal} title={replay.replayUrl}>
            Open in OpenReplay
          </button>
        )}
      </div>
      <div className="replay-screen">
        <div ref={containerRef} className="replay-view" />
        {/* Click-to-start overlay */}
        {!started && !loading && !error && (
          <div className="replay-start-overlay" onClick={handleStartPlaying}>
            <div
              className="replay-start-icon"
              dangerouslySetInnerHTML={{ __html: OR_ICON_SVG }}
            />
            <span className="replay-start-text">Click to start playing</span>
          </div>
        )}
        {/* Click overlay to toggle play/pause */}
        {started && !error && (
          <div className="replay-click-guard" onClick={handleTogglePlay} />
        )}
        {loading && (
          <div className="replay-loading">
            <div className="replay-spinner" />
            <p>Loading session replay{loadProgress > 0 ? ` ${Math.round(loadProgress * 100)}%` : '...'}</p>
          </div>
        )}
        {started && playback.stalled && !loading && !error && (
          <div className="replay-stalled">
            <div className="replay-spinner" />
          </div>
        )}
        {error && !loading && (
          <div className="replay-error">
            <p>Couldn't load the replay.</p>
            <p className="replay-error-detail">{error}</p>
            <button
              className="replay-retry-btn"
              onClick={handleRetry}
              disabled={retrying}
            >
              {retrying ? 'Reloading...' : 'Reload replay'}
            </button>
          </div>
        )}
      </div>
      <div className={`replay-controls${playback.playing ? ' is-playing' : ''}`}>
        {/* Timeline on top */}
        <div className="replay-progress-wrapper">
          <div className="replay-progress-track" />
          <div className="replay-progress-fill" style={{ width: `${progress}%` }} />
          {/* Skip interval indicators */}
          {playback.skipIntervals.map((si, i) => {
            const left = (si.start / playback.endTime) * 100;
            const width = ((si.end - si.start) / playback.endTime) * 100;
            return (
              <div
                key={i}
                className="replay-skip-interval"
                style={{ left: `${left}%`, width: `${width}%` }}
              />
            );
          })}
          <input
            type="range"
            className="replay-progress"
            min={0}
            max={playback.endTime}
            value={playback.time}
            onChange={handleSeek}
            disabled={!playback.ready}
          />
        </div>

        {/* Buttons row */}
        <div className="replay-buttons">
          {/* Play/Pause */}
          <button
            className="replay-play-btn"
            onClick={handleTogglePlay}
            disabled={!playback.ready}
            title={playback.playing ? 'Pause' : 'Play'}
          >
            {playback.playing ? (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.5.86l11.04-6.86a1 1 0 0 0 0-1.72L9.5 4.28A1 1 0 0 0 8 5.14z" />
              </svg>
            )}
          </button>

          {/* Timer */}
          <span className="replay-time">
            {formatTime(playback.time)}<span className="replay-time-sep">/</span>{formatTime(playback.endTime)}
          </span>

          {/* Skip back / interval / forward — mirrors frontend PlayerControls */}
          <div className="replay-skip-group">
            <button
              className="replay-skip-arrow replay-skip-arrow-left"
              onClick={handleSkipBack}
              disabled={!playback.ready}
              title={`Rewind ${skipInterval}s`}
            >
              <svg viewBox="0 0 1024 1024" width="14" height="14" fill="currentColor" style={{ transform: 'rotate(180deg)' }}>
                <path d="M825.8 498L538.4 249.9c-10.7-9.2-26.4-.9-26.4 14v496.3c0 14.9 15.7 23.2 26.4 14L825.8 526c8.3-7.2 8.3-20.8 0-28zm-320 0L218.4 249.9c-10.7-9.2-26.4-.9-26.4 14v496.3c0 14.9 15.7 23.2 26.4 14L505.8 526c4.1-3.6 6.2-8.8 6.2-14 0-5.2-2.1-10.4-6.2-14z" />
              </svg>
            </button>
            <div className="replay-interval-selector">
              <button
                className="replay-interval-btn"
                onClick={() => setIntervalOpen(!intervalOpen)}
                disabled={!playback.ready}
                title="Set default skip duration"
              >
                {skipInterval}s
              </button>
              {intervalOpen && (
                <div className="replay-interval-menu">
                  <div className="replay-interval-header">
                    Jump <span className="replay-interval-hint">(Secs)</span>
                  </div>
                  {SKIP_INTERVALS.map((val) => (
                    <button
                      key={val}
                      className={`replay-interval-option${val === skipInterval ? ' active' : ''}`}
                      onClick={() => handleSelectInterval(val)}
                    >
                      {val}<span className="replay-interval-hint">s</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              className="replay-skip-arrow replay-skip-arrow-right"
              onClick={handleSkipForward}
              disabled={!playback.ready}
              title={`Forward ${skipInterval}s`}
            >
              <svg viewBox="0 0 1024 1024" width="14" height="14" fill="currentColor">
                <path d="M825.8 498L538.4 249.9c-10.7-9.2-26.4-.9-26.4 14v496.3c0 14.9 15.7 23.2 26.4 14L825.8 526c8.3-7.2 8.3-20.8 0-28zm-320 0L218.4 249.9c-10.7-9.2-26.4-.9-26.4 14v496.3c0 14.9 15.7 23.2 26.4 14L505.8 526c4.1-3.6 6.2-8.8 6.2-14 0-5.2-2.1-10.4-6.2-14z" />
              </svg>
            </button>
          </div>

          {/* Speed selector */}
          <div className="replay-speed-wrapper">
            <button
              className="replay-ctrl-btn replay-speed-btn"
              onClick={() => setSpeedOpen(!speedOpen)}
              disabled={!playback.ready}
              title="Playback speed"
            >
              {playback.speed}x
            </button>
            {speedOpen && (
              <div className="replay-speed-menu">
                <div className="replay-speed-header">Playback speed</div>
                {SPEED_OPTIONS.map((s) => (
                  <button
                    key={s}
                    className={`replay-speed-option${s === playback.speed ? ' active' : ''}`}
                    onClick={() => handleSetSpeed(s)}
                  >
                    {s}<span className="replay-interval-hint">x</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Skip inactivity toggle */}
          <button
            className={`replay-ctrl-btn replay-skip-inactivity-btn${playback.skipInactivity ? ' active' : ''}`}
            onClick={handleToggleSkipInactivity}
            disabled={!playback.ready}
            title="Skip Inactivity"
          >
            {playback.skipInactivity && (
              <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
              </svg>
            )}
            <span>Skip Inactivity</span>
          </button>

          <button
            className="replay-ctrl-btn replay-ask-btn"
            onClick={() => { void handleAsk(); }}
            disabled={!playback.ready}
            title="Ask the assistant what happened at this moment"
          >
            <span>Ask about this moment</span>
          </button>

          {/* Back to session list */}
          {onBack && (
            <button
              className="replay-ctrl-btn replay-back-btn"
              onClick={onBack}
              title="Back to session list"
            >
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 18 9 12 15 6" />
              </svg>
              <span>Back</span>
            </button>
          )}

          {/* Fullscreen toggle — pushed to the right */}
          <button
            className="replay-ctrl-btn replay-fullscreen-btn"
            onClick={handleToggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
          >
            {isFullscreen ? (
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="4 14 8 14 8 18" />
                <polyline points="20 10 16 10 16 6" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
