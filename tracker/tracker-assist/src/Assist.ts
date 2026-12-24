/* eslint-disable @typescript-eslint/no-empty-function */
import type { Socket } from "socket.io-client";
import { connect } from "socket.io-client";
import type { Properties } from "csstype";
import { App } from "@openreplay/tracker";

import RequestLocalStream, { LocalStream } from "./LocalStream.js";
import { hasTag } from "./guards.js";
import RemoteControl, { RCStatus } from "./RemoteControl.js";
import CallWindow from "./CallWindow.js";
import AnnotationCanvas from "./AnnotationCanvas.js";
import ConfirmWindow from "./ConfirmWindow/ConfirmWindow.js";
import {
  callConfirmDefault,
  sessionConfirmDefault,
} from "./ConfirmWindow/defaults.js";
import type { Options as ConfirmOptions } from "./ConfirmWindow/defaults.js";
import ScreenRecordingState from "./ScreenRecordingState.js";
import { pkgVersion } from "./version.js";
import Canvas from "./Canvas.js";
import { gzip } from "fflate";

const textEncoder = new TextEncoder();

// sessionStorage flag used by Autostart.Continuation to survive page reloads
const SS_CONTINUE_KEY = "__openreplay_assist_continue";
// sessionStorage flag: user already approved session viewing (requestConfirm
// mode), so a page reload doesn't re-prompt
const SS_CONFIRM_KEY = "__openreplay_session_confirm";
// how long after connecting a reloaded page keeps its calling list for the agent's redial
const CALL_RESUME_WINDOW = 15_000;

/**
 * Events allowed out of the socket before the user approved session viewing.
 * They carry no replay or media payload: session metadata (live-session list,
 * tab activity, page title, call flags) and the confirmation handshake. Replay
 * data ("messages"/"messages_gz"), calls, remote control and canvas streams
 * stay blocked until approval.
 */
const PRE_CONFIRM_ALLOWED_EVENTS = new Set([
  "UPDATE_SESSION",
  "session_confirm_pending",
  "session_confirm_accepted",
  "session_confirm_rejected",
]);

/**
 * Controls when assist connects to the server.
 */
export enum Autostart {
  /** Never auto-connect; assist starts only via an explicit start() call. */
  Disabled = "disabled",
  /**
   * Auto-connect on reload only if start() was called earlier in this
   * browser session (persisted in sessionStorage). stop() cancels it.
   */
  Continuation = "continuation",
  /** Always auto-connect on tracker start (default, legacy behavior). */
  Auto = "auto",
}

type StartEndCallback = (agentInfo?: Record<string, any>) => (() => any) | void;

interface AgentInfo {
  config: string;
  email: string;
  id: number;
  name: string;
  peerId: string;
  query: string;
  socketId?: string;
}

export interface Options {
  onAgentConnect: StartEndCallback;
  onCallStart: StartEndCallback;
  onRemoteControlStart: StartEndCallback;
  onRecordingRequest?: (agentInfo: Record<string, any>) => any;
  onCallDeny?: () => any;
  onRemoteControlDeny?: (agentInfo: Record<string, any>) => any;
  onRecordingDeny?: (agentInfo: Record<string, any>) => any;
  /** Called when the user approves session viewing (requestConfirm mode). */
  onSessionConfirmApprove?: (agentInfo: Record<string, any>) => any;
  /** Called when the user denies session viewing (requestConfirm mode). */
  onSessionConfirmDeny?: (agentInfo: Record<string, any>) => any;
  onDragCamera?: (dx: number, dy: number) => void;
  session_calling_peer_key: string;
  session_control_peer_key: string;
  callConfirm: ConfirmOptions;
  controlConfirm: ConfirmOptions;
  recordingConfirm: ConfirmOptions;
  /** Text/style customization for the session view confirmation popup. */
  sessionConfirm: ConfirmOptions;
  socketHost?: string;

  // @deprecated
  confirmText?: string;
  // @deprecated
  confirmStyle?: Properties;

  serverURL: string;
  callUITemplate?: string;
  compressionEnabled: boolean;
  /**
   * Minimum amount of messages in a batch to trigger compression run
   * @default 5000
   */
  compressionMinBatchSize: number;
  /**
   * Show only the first part of an agent's name in the call popup
   * (e.g. "One Two" -> "One").
   * @default false
   */
  agentShortNames: boolean;
  /**
   * Postpone assist start until a userID is set on the session.
   * @default false
   */
  ignoreAnonymous: boolean;
  /**
   * When assist connects to the server:
   * - Autostart.Auto (default): always on tracker start.
   * - Autostart.Disabled: only via an explicit start() call.
   * - Autostart.Continuation: only via start(), but the choice is remembered
   *   in sessionStorage so it auto-continues across page reloads until stop().
   * @default Autostart.Auto
   */
  autostart: Autostart;
  /**
   * Require explicit user confirmation before the session is shared with an
   * agent: assist starts and opens the socket as usual, but no replay data
   * (and no call, remote control or canvas stream) goes through it until the
   * user approves the confirmation popup, which is shown as soon as the first
   * agent connects. Session metadata updates (userID, metadata, page title,
   * tab activity) keep flowing so the live-session list stays accurate. The
   * approval is remembered per-tab (sessionStorage) until stop() is called.
   * @default false
   */
  requestConfirm: boolean;
  /**
   * While an agent watches the session, send the recording to the agent only
   * and pause sending it to the backend, so the page uploads one stream
   * instead of two. The saved replay has a gap for that time and continues
   * from a full snapshot once the last agent leaves. Needs tracker 20.0.1+.
   * @default false
   */
  singleStream: boolean;
}

enum CallingState {
  Requesting,
  True,
  False,
}

type OptionalCallback = (() => Record<string, unknown>) | void;
type Agent = {
  onDisconnect?: OptionalCallback;
  onControlReleased?: OptionalCallback;
  agentInfo: AgentInfo | undefined;
  //
};

export default class Assist {
  readonly version = pkgVersion;

  private socket: Socket | null = null;
  private calls: Map<string, RTCPeerConnection> = new Map();
  private canvasPeers: Map<string, RTCPeerConnection> = new Map();
  private canvasNodeCheckers: Map<number, any> = new Map();
  private canvasCallbacksAttached = false;
  private assistDemandedRestart = false;
  private userStopped = false;
  private pendingStart: (() => void) | null = null;
  private titleNode: HTMLTitleElement | null = null;
  private titleObserver: MutationObserver | null = null;
  private endActiveCall: (() => void) | null = null;
  private callingState: CallingState = CallingState.False;
  private remoteControl: RemoteControl | null = null;
  private peerReconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private socketReconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private socketStableTimeout: ReturnType<typeof setTimeout> | null = null;
  private socketReconnectAttempts = 0;
  private agents: Record<string, Agent> = {};
  private config: RTCIceServer[] | undefined;
  private sessionConfirmed = false;
  private sessionConfirmWindow: ConfirmWindow | null = null;
  private readonly options: Options;
  private readonly canvasMap: Map<number, Canvas> = new Map();
  private iceCandidatesBuffer: Map<string, RTCIceCandidateInit[]> = new Map();
  private tabBus: BroadcastChannel | null = null;
  private tabState = {
    rcActive: undefined,
    isCallActive: false,
    agentIds: [] as string[],
  };

  constructor(
    private readonly app: App,
    options?: Partial<Options>,
    private readonly noSecureMode: boolean = false,
  ) {
    // @ts-ignore
    window.__OR_ASSIST_VERSION = this.version;
    this.options = Object.assign(
      {
        session_calling_peer_key: "__openreplay_calling_peer",
        session_control_peer_key: "__openreplay_control_peer",
        config: null,
        serverURL: null,
        onCallStart: () => {},
        onAgentConnect: () => {},
        onRemoteControlStart: () => {},
        onDragCamera: () => {},
        callConfirm: {},
        controlConfirm: {}, // TODO: clear options passing/merging/overwriting
        recordingConfirm: {},
        sessionConfirm: {},
        requestConfirm: false,
        singleStream: false,
        socketHost: "",
        compressionEnabled: false,
        compressionMinBatchSize: 5000,
        agentShortNames: false,
        ignoreAnonymous: false,
        autostart: Autostart.Auto,
      },
      options,
    );

    if (this.app.options.assistSocketHost) {
      this.options.socketHost = this.app.options.assistSocketHost;
    }

    if (this.options.requestConfirm) {
      this.sessionConfirmed = sessionStorage.getItem(SS_CONFIRM_KEY) === "1";
    }

    if (document.hidden !== undefined) {
      const sendActivityState = (): void =>
        this.emit("UPDATE_SESSION", { active: !document.hidden });
      app.attachEventListener(
        document,
        "visibilitychange",
        sendActivityState,
        false,
        false,
      );
    }
    if ("BroadcastChannel" in window) {
      const openTabBus = () => {
        this.tabBus = new BroadcastChannel("or-assist");
        this.tabBus.addEventListener("message", this.handleTabStateMessage);
      };
      openTabBus();
      // older trackers don't restart after the back-forward cache, which opens a new socket
      if (app.checkRequiredVersion("20.0.2")) {
        window.addEventListener("pagehide", () => {
          // a message to an open channel evicts the page from the cache
          this.tabBus?.close();
          this.tabBus = null;
          // a cached page's socket would keep this tab's place in the room; its handler would
          // restart the tracker in the page being left (singleStream)
          this.socket?.off("disconnect").disconnect();
        });
        window.addEventListener("pageshow", (e) => {
          if (e.persisted) openTabBus();
        });
      }
    }

    this.titleNode = document.querySelector("title");
    this.titleObserver = this.titleNode
      ? new MutationObserver(() => {
          this.emit("UPDATE_SESSION", { pageTitle: this.pageTitle() });
        })
      : null;
    app.attachStartCallback(() => {
      if (this.assistDemandedRestart || this.userStopped) {
        return;
      }
      // autostart gate: disabled never auto-connects, continuation only when
      // start() was called earlier this browser session
      if (!this.shouldAutoStart()) {
        return;
      }
      // postpone start until a userID is attached to the session
      if (this.options.ignoreAnonymous && !this.app.getSessionInfo().userID) {
        this.pendingStart = this.beginAssist;
        return;
      }
      this.beginAssist();
    });
    app.attachStopCallback(() => {
      if (this.assistDemandedRestart) {
        return;
      }
      // before clean(): its socket disconnect must not find a pause to resume
      this.pausableApp.setNetworkPaused?.(false);
      this.clean();
      // tracker stop => kill the connection completely; a genuine tracker
      // restart must reconnect with a fresh socket (new session/tab identity)
      // via onStart, not reuse this one.
      this.socket = null;
      this.titleObserver?.disconnect();
    });
    app.attachCommitCallback((messages) => {
      if (this.agentsConnected && this.sessionApproved) {
        const batchSize = messages.length;
        // @ts-ignore No need in statistics messages. TODO proper filter
        if (
          batchSize === 2 &&
          // @ts-ignore No need in statistics messages. TODO proper filter
          messages[0]._id === 0 &&
          // @ts-ignore No need in statistics messages. TODO proper filter
          messages[1]._id === 49
        ) {
          return;
        }
        if (
          batchSize > this.options.compressionMinBatchSize &&
          this.options.compressionEnabled
        ) {
          const toSend: any[] = [];
          if (batchSize > 10000) {
            const middle = Math.floor(batchSize / 2);
            const firstHalf = messages.slice(0, middle);
            const secondHalf = messages.slice(middle);

            toSend.push(firstHalf);
            toSend.push(secondHalf);
          } else {
            toSend.push(messages);
          }
          toSend.forEach((batch) => {
            const str = JSON.stringify(batch);
            const byteArr = textEncoder.encode(str);
            gzip(byteArr, { mtime: 0 }, (err, result) => {
              if (err) {
                this.emit("messages", batch);
              } else {
                this.emit("messages_gz", result);
              }
            });
          });
        } else {
          this.emit("messages", messages);
        }
      }
    });
    app.session.attachUpdateCallback((sessInfo) => {
      // ignoreAnonymous: fire the postponed start once a userID arrives
      if (this.pendingStart && sessInfo.userID) {
        const begin = this.pendingStart;
        this.pendingStart = null;
        begin();
      }
      this.emit("UPDATE_SESSION", sessInfo);
    });
  }

  /** Connects assist and wires up the title/cross-tab state watchers. */
  private beginAssist = () => {
    this.onStart();
    this.publishState({ type: "assist_state_check" });
    if (this.titleObserver && this.titleNode) {
      this.titleObserver.observe(this.titleNode, { childList: true });
    }
  };

  private get continuationEnabled(): boolean {
    return this.options.autostart === Autostart.Continuation;
  }

  /** Whether assist should connect automatically on tracker start. */
  private shouldAutoStart(): boolean {
    switch (this.options.autostart) {
      case Autostart.Disabled:
        return false;
      case Autostart.Continuation:
        return sessionStorage.getItem(SS_CONTINUE_KEY) === "1";
      case Autostart.Auto:
      default:
        return true;
    }
  }

  /**
   * Stops assist: disconnects the socket and cleans up all connections.
   * Assist won't restart automatically on the next tracker start until
   * start() is called. In Autostart.Continuation mode this also clears the
   * persisted flag, so a reload won't auto-continue.
   */
  public stop = () => {
    this.userStopped = true;
    this.pendingStart = null;
    if (this.continuationEnabled) {
      sessionStorage.removeItem(SS_CONTINUE_KEY);
    }
    if (this.options.requestConfirm) {
      // explicit stop revokes the approval; next start re-prompts
      sessionStorage.removeItem(SS_CONFIRM_KEY);
      this.sessionConfirmed = false;
    }
    this.clean();
    // clean() keeps the control grant for internal restarts
    sessionStorage.removeItem(this.options.session_control_peer_key);
  }

  /**
   * (Re)starts assist. No-op if the tracker itself isn't active yet (assist
   * will start together with the tracker). Reuses the existing socket (and
   * its handlers) when possible instead of re-running onStart, to avoid
   * duplicating node/socket callbacks. In Autostart.Continuation mode it
   * persists a flag so assist auto-continues across page reloads.
   */
  public start = () => {
    this.userStopped = false;
    // an explicit start supersedes any ignoreAnonymous postponement
    this.pendingStart = null;
    if (this.continuationEnabled) {
      sessionStorage.setItem(SS_CONTINUE_KEY, "1");
    }
    if (!this.app.active()) {
      return;
    }
    if (this.socket) {
      this.socket.connect();
      return;
    }
    this.beginAssist();
  }

  private emit(ev: string, args?: any, force = false): void {
    // requestConfirm mode: no replay/media data leaves the socket until the
    // user approves. Session metadata and the confirmation handshake still go
    // out, so the live-session list keeps receiving updates while waiting.
    if (
      !force &&
      !this.sessionApproved &&
      !PRE_CONFIRM_ALLOWED_EVENTS.has(ev)
    ) {
      return;
    }
    this.socket &&
      this.socket.emit(ev, {
        meta: { tabId: this.app.getTabId() },
        data: args,
      });
  }

  /**
   * False only in requestConfirm mode while the user hasn't approved yet.
   * Gates replay data, calls, remote control and canvas streams.
   */
  private get sessionApproved(): boolean {
    return !this.options.requestConfirm || this.sessionConfirmed;
  }

  /**
   * requestConfirm mode: shows the confirmation popup (once) and tells the
   * connected agents the session is waiting for the user's approval.
   */
  private requestSessionConfirm = (agentInfo?: AgentInfo) => {
    if (this.sessionApproved) {
      return;
    }
    // let every agent (including ones connecting while the popup is already
    // shown) know the session is waiting for user confirmation
    this.emit("session_confirm_pending", undefined, true);
    if (this.sessionConfirmWindow) {
      return;
    }
    this.sessionConfirmWindow = new ConfirmWindow(
      sessionConfirmDefault(this.options.sessionConfirm),
    );
    this.playNotificationSound();
    this.sessionConfirmWindow
      .mount()
      .then((answer) => this.answerSessionConfirm(answer, agentInfo))
      .catch(() => {}); // window removed without an answer
  };

  private answerSessionConfirm = (
    answer: boolean,
    agentInfo?: AgentInfo,
    fromAnotherTab = false,
  ) => {
    this.closeSessionConfirmWindow();
    if (answer) {
      if (this.sessionConfirmed) {
        return;
      }
      this.sessionConfirmed = true;
      sessionStorage.setItem(SS_CONFIRM_KEY, "1");
      this.emit("session_confirm_accepted", undefined, true);
      try {
        this.options.onSessionConfirmApprove?.(agentInfo || {});
      } catch (e) {
        this.app.debug.error(e);
      }
      // everything before the approval was suppressed; restart tracking so
      // the agents receive a full snapshot
      this.restartTracking(() =>
        this.remoteControl?.reconnect(Object.keys(this.agents)),
      );
    } else {
      this.emit("session_confirm_rejected", undefined, true);
      try {
        this.options.onSessionConfirmDeny?.(agentInfo || {});
      } catch (e) {
        this.app.debug.error(e);
      }
    }
    if (!fromAnotherTab) {
      this.publishState({
        type: "assist_state",
        update: "confirm",
        confirmAnswer: answer,
      });
      if (answer) {
        // the check sent at start was answered while this tab still discarded
        // call/RC state; ask again now that mirroring is allowed
        this.publishState({ type: "assist_state_check" });
      }
    }
  };

  private closeSessionConfirmWindow = () => {
    this.sessionConfirmWindow?.remove();
    this.sessionConfirmWindow = null;
  };

  private static readonly MAX_SOCKET_RECONNECT_ATTEMPTS = 5;
  private static readonly SOCKET_STABLE_MS = 10000;

  /** `connect` alone proves nothing: the server refuses only after accepting */
  private armSocketStableReset = () => {
    this.clearSocketStableReset();
    this.socketStableTimeout = setTimeout(() => {
      this.socketStableTimeout = null;
      this.socketReconnectAttempts = 0;
    }, Assist.SOCKET_STABLE_MS);
  };

  private clearSocketStableReset = () => {
    if (this.socketStableTimeout) {
      clearTimeout(this.socketStableTimeout);
      this.socketStableTimeout = null;
    }
  };

  private scheduleSocketReconnect = () => {
    if (
      this.userStopped ||
      this.socketReconnectAttempts >= Assist.MAX_SOCKET_RECONNECT_ATTEMPTS
    ) {
      this.app.debug.warn("Assist: giving up on reconnecting the socket");
      return;
    }
    if (this.socketReconnectTimeout) {
      clearTimeout(this.socketReconnectTimeout);
    }
    const delay = Math.min(1000 * 2 ** this.socketReconnectAttempts, 10000);
    this.socketReconnectAttempts++;
    this.socketReconnectTimeout = setTimeout(() => {
      this.socketReconnectTimeout = null;
      if (this.userStopped || !this.socket || this.socket.connected) {
        return;
      }
      this.socket.connect();
    }, delay);
  };

  /** socket reconnected with agents already watching: register, resend snapshot */
  private registerConnectedAgents = (
    connected: { socketId: string; agentInfo?: AgentInfo }[],
  ) => {
    if (connected.length === 0) {
      return;
    }
    this.cleanCanvasConnections();
    connected.forEach(({ socketId, agentInfo }) => {
      const known = this.agents[socketId];
      this.agents[socketId] = {
        ...known,
        agentInfo: agentInfo ?? known?.agentInfo,
        onDisconnect: known
          ? known.onDisconnect
          : this.options.onAgentConnect?.(agentInfo),
      };
    });
    if (!this.sessionApproved) {
      // restart (and snapshot) happens on approval instead
      this.requestSessionConfirm(connected[0].agentInfo);
      return;
    }
    this.restartTracking(() =>
      this.remoteControl?.reconnect(Object.keys(this.agents)),
    );
  };

  private restartInProgress = false;
  private pendingRestartCallbacks: (() => void)[] = [];

  /**
   * Restarts the tracker app so agents receive a full DOM snapshot.
   * Requests arriving while a restart is in flight (e.g. a second agent
   * connecting during the stop phase, when app.active() is false) don't
   * start another one — their callbacks run when the current restart ends.
   */
  private restartTracking(onRestarted?: () => void) {
    if (this.restartInProgress) {
      if (onRestarted) {
        this.pendingRestartCallbacks.push(onRestarted);
      }
      return;
    }
    if (!this.app.active()) {
      return;
    }
    this.restartInProgress = true;
    if (onRestarted) {
      this.pendingRestartCallbacks.push(onRestarted);
    }
    const finish = () => {
      this.restartInProgress = false;
      if (!this.app.active()) {
        // the restart failed: nothing may stay paused for a later tracker start
        this.pausableApp.setNetworkPaused?.(false);
      }
      const callbacks = this.pendingRestartCallbacks;
      this.pendingRestartCallbacks = [];
      return callbacks;
    };
    this.assistDemandedRestart = true;
    const app = this.pausableApp;
    const singleStream = this.options.singleStream && !!app.setNetworkPaused;
    try {
      if (singleStream) {
        // stop(false) leaves the worker's unsent batch behind
        this.app.forceFlushBatch();
      }
      this.app.stop(false);
      this.app.clearBuffers();
      if (singleStream) {
        app.setNetworkPaused?.(this.singleStreamWanted);
      }
    } catch (e) {
      // a throwing stop must not leave restartInProgress set forever
      this.assistDemandedRestart = false;
      finish();
      this.app.debug.error(e);
      return;
    }
    this.app.waitStatus(0).then(() => {
      this.app.allowAppStart();
      setTimeout(() => {
        // a hidden tab delays start(): the backend would get nothing until the user comes back
        (singleStream && app.startNow ? app.startNow() : this.app.start())
          .then(() => {
            this.assistDemandedRestart = false;
          })
          .then(() => {
            finish().forEach((cb) => {
              try {
                cb();
              } catch (e) {
                this.app.debug.error(e);
              }
            });
            // agents may have come or gone while the restart was in flight
            this.syncSingleStream();
          })
          .catch((e) => {
            this.assistDemandedRestart = false;
            finish();
            this.app.debug.error(e);
          });
      }, 100);
    });
  }

  /** trackers before 20.0.1 can't pause the network stream */
  private get pausableApp() {
    return this.app as App & {
      networkPaused?: boolean;
      setNetworkPaused?: (paused: boolean) => void;
      startNow?: () => Promise<unknown>;
    };
  }

  /** singleStream: true while the recording should reach the agents only */
  private get singleStreamWanted(): boolean {
    return (
      this.options.singleStream &&
      this.agentsConnected &&
      this.sessionApproved &&
      !!this.socket?.connected
    );
  }

  /**
   * singleStream: moves the recording between the backend and the agents.
   * Done through a tracker restart, so the new target gets a full snapshot.
   */
  private syncSingleStream() {
    const app = this.pausableApp;
    if (!this.options.singleStream || !app.setNetworkPaused) {
      return;
    }
    if (!!app.networkPaused !== this.singleStreamWanted) {
      this.restartTracking();
    }
  }

  /** trackers before 20.0 have no getSanitizedTitle */
  private pageTitle(): string {
    // @ts-ignore
    return this.app.getSanitizedTitle?.() ?? document.title;
  }

  private get agentsConnected(): boolean {
    return Object.keys(this.agents).length > 0;
  }

  private readonly setCallingState = (newState: CallingState): void => {
    this.callingState = newState;
  };
  private getHost(): string {
    if (this.options.socketHost) {
      return this.options.socketHost;
    }
    if (this.options.serverURL) {
      return new URL(this.options.serverURL).host;
    }
    return this.app.getHost();
  }
  private getBasePrefixUrl(): string {
    if (this.options.serverURL) {
      return new URL(this.options.serverURL).pathname;
    }
    return "";
  }

  callUI: CallWindow | null = null;
  annot: AnnotationCanvas | null = null;
  private onStart() {
    const app = this.app;
    const sessionId = app.getSessionID();
    // TODO: encapsulate
    let callConfirmWindow: ConfirmWindow | null = null;
    let callConfirmAnswer: Promise<boolean> | null = null;
    let callEndCallback: ReturnType<StartEndCallback> | null = null;

    if (!sessionId) {
      return app.debug.error("No session ID");
    }
    const peerID = `${app.getProjectKey()}-${sessionId}-${this.app.getTabId()}`;

    // SocketIO
    const socket = (this.socket = connect(this.getHost(), {
      path: this.getBasePrefixUrl() + "/ws-assist/socket",
      query: {
        peerId: peerID,
        identity: "session",
        tabId: app.getTabId(),
        sessionInfo: JSON.stringify({
          pageTitle: this.pageTitle(),
          active: true,
          assistOnly: app.socketMode,
          ...app.getSessionInfo(),
        }),
      },
      auth: (cb) =>
        cb({ token: app.getSessionToken() }),
      extraHeaders: {
        sessionId,
      },
      transports: ["websocket"],
      withCredentials: true,
      reconnection: true,
      reconnectionAttempts: 30,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 25000,
      randomizationFactor: 0.5,
    }));
    socket.onAny((...args) => {
      if (args[0] === "messages" || args[0] === "UPDATE_SESSION") {
        return;
      }
      if (args[0] !== "webrtc_call_ice_candidate") {
        app.debug.log("Socket:", ...args);
      }
    });
    socket.on("close", (e) => {
      app.debug.warn("Socket closed:", e);
    });

    let resumeWindowArmed = false;
    socket.on("connect", () => {
      this.armSocketStableReset();
      if (resumeWindowArmed) return;
      resumeWindowArmed = true;
      setTimeout(() => {
        if (this.callingState !== CallingState.True) {
          sessionStorage.removeItem(this.options.session_calling_peer_key);
        }
      }, CALL_RESUME_WINDOW);
    });

    socket.on("disconnect", () => {
      this.clearSocketStableReset();
      this.syncSingleStream();
    });

    // stale socket with our tabId still in the room (page reload); socket.io
    // never auto-reconnects after a server-side disconnect
    socket.on("SESSION_ALREADY_CONNECTED", () => {
      this.clearSocketStableReset();
      this.scheduleSocketReconnect();
    });

    const onGrand = (id: string) => {
      if (!this.callUI) {
        this.callUI = new CallWindow(app.debug.error, this.options.callUITemplate, this.options.agentShortNames);
      }
      if (this.remoteControl) {
        this.callUI?.showRemoteControl(this.remoteControl.releaseControl);
      }
      this.agents[id] = {
        ...this.agents[id],
        onControlReleased: this.options.onRemoteControlStart(
          this.agents[id]?.agentInfo,
        ),
      };
      this.emit("control_granted", id);
      this.annot = new AnnotationCanvas();
      this.annot.mount();
      return callingAgents.get(id);
    };
    const onRelease = (id?: string | null, isDenied?: boolean) => {
      if (id) {
        // agent may already be gone while RemoteControl still holds its id
        const agent = this.agents[id];
        const cb = agent?.onControlReleased;
        if (agent) {
          delete agent.onControlReleased;
        }
        typeof cb === "function" && cb();
        this.emit("control_rejected", id);
      }
      if (this.annot != null) {
        this.annot.remove();
        this.annot = null;
      }
      this.callUI?.hideRemoteControl();
      if (this.callingState !== CallingState.True) {
        this.callUI?.remove();
        this.callUI = null;
      }
      if (isDenied) {
        const info = id ? this.agents[id]?.agentInfo : {};
        this.options.onRemoteControlDeny?.(info || {});
      }
    };

    this.remoteControl = new RemoteControl(
      this.options,
      onGrand,
      onRelease,
      (id) => this.emit("control_busy", id),
      (activeId?: string) =>
        this.publishState({
          type: "assist_state",
          update: "rc",
          rcActive: activeId,
        }),
      // trackers before 20.0 have no inputMask
      (value) =>
        (app.sanitizer as { inputMask?: (v: string) => number }).inputMask?.(value) ??
        value.length,
    );

    const onAcceptRecording = () => {
      socket.emit("recording_accepted");
    };
    const onRejectRecording = (agentData: AgentInfo) => {
      socket.emit("recording_rejected");

      this.options.onRecordingDeny?.(agentData || {});
    };
    const recordingState = new ScreenRecordingState(
      this.options.recordingConfirm,
    );

    function processEvent(
      agentId: string,
      event: { meta: { tabId: string }; data?: any },
      callback?: (id: string, data: any) => void,
    ) {
      if (app.getTabId() === event.meta.tabId) {
        return callback?.(agentId, event.data);
      }
    }
    if (this.remoteControl !== null) {
      socket.on("request_control", (agentId, dataObj) => {
        if (!this.sessionApproved) return;
        processEvent(agentId, dataObj, this.remoteControl?.requestControl);
      });
      socket.on("release_control", (agentId, dataObj) => {
        processEvent(agentId, dataObj, (_, data) =>
          this.remoteControl?.releaseControl(data),
        );
      });
      socket.on("scroll", (id, event) =>
        processEvent(id, event, this.remoteControl?.scroll),
      );
      socket.on("click", (id, event) =>
        processEvent(id, event, this.remoteControl?.click),
      );
      socket.on("move", (id, event) =>
        processEvent(id, event, this.remoteControl?.move),
      );
      socket.on("startDrag", (id, event) =>
        processEvent(id, event, this.remoteControl?.startDrag),
      );
      socket.on("drag", (id, event) =>
        processEvent(id, event, this.remoteControl?.drag),
      );
      socket.on("stopDrag", (id, event) =>
        processEvent(id, event, this.remoteControl?.stopDrag),
      );
      socket.on("focus", (id, event) =>
        processEvent(id, event, (clientID, nodeID) => {
          const el = app.nodes.getNode(nodeID);
          if (el instanceof HTMLElement && this.remoteControl) {
            this.remoteControl.focus(clientID, el);
          }
        }),
      );
      socket.on("input", (id, event) =>
        processEvent(id, event, this.remoteControl?.input),
      );
      socket.on("select", (id, event) =>
        processEvent(id, event, this.remoteControl?.select),
      );
    }

    // TODO: restrict by id
    socket.on("moveAnnotation", (id, event) =>
      processEvent(id, event, (_, d) => this.annot && this.annot.move(d)),
    );
    socket.on("startAnnotation", (id, event) =>
      processEvent(id, event, (_, d) => this.annot?.start(d)),
    );
    socket.on("stopAnnotation", (id, event) =>
      processEvent(id, event, this.annot?.stop),
    );

    socket.on("WEBRTC_CONFIG", (config: string) => {
      if (config) {
        this.config = JSON.parse(config);
      }
    });

    socket.on("NEW_AGENT", (id: string, info: AgentInfo) => {
      this.cleanCanvasConnections();
      this.agents[id] = {
        onDisconnect: this.options.onAgentConnect?.(info),
        agentInfo: info, // TODO ?
      };
      if (!this.sessionApproved) {
        // nothing goes out until the user approves; the restart (and full
        // snapshot) happens on approval instead
        this.requestSessionConfirm(info);
        return;
      }
      this.restartTracking(() => this.remoteControl?.reconnect([id]));
    });

    socket.on("AGENTS_INFO_CONNECTED", (agentsInfo: AgentInfo[]) => {
      this.registerConnectedAgents(
        (agentsInfo || [])
          .filter((agentInfo) => agentInfo?.socketId)
          .map((agentInfo) => ({
            socketId: agentInfo.socketId as string,
            agentInfo,
          })),
      );
    });

    // servers without AGENTS_INFO_CONNECTED send socket ids only; deferred a
    // tick so the richer event wins where both are sent
    socket.on("AGENTS_CONNECTED", (ids: string[]) => {
      const announced = ids || [];
      setTimeout(() => {
        const unknown = announced.filter((id) => id && !this.agents[id]);
        if (unknown.length === 0) {
          // canvases recorded before this socket was connected
          if (announced.length && this.canvasCallbacksAttached) {
            app.nodes.scanTree((node) => {
              if (node && !this.canvasMap.has(app.nodes.getID(node)!)) captureCanvas(node);
            });
          }
          return;
        }
        this.registerConnectedAgents(
          unknown.map((socketId) => ({ socketId })),
        );
      }, 0);
    });

    socket.on("AGENT_DISCONNECTED", (id) => {
      this.remoteControl?.releaseControl();

      this.agents[id]?.onDisconnect?.();
      delete this.agents[id];

      this.calls.forEach((pc) => pc.close());
      this.calls.clear();

      recordingState.stopAgentRecording(id);
      endAgentCall({ socketId: id });
      if (!this.agentsConnected) {
        // no one left waiting for an answer
        this.closeSessionConfirmWindow();
      }
      this.syncSingleStream();
    });

    socket.on("NO_AGENT", () => {
      // before the agents wipe: onRelease needs the agent to run its callback
      this.remoteControl?.releaseControl();
      Object.values(this.agents).forEach((a) => a.onDisconnect?.());
      this.cleanCanvasConnections();
      this.agents = {};
      if (recordingState.isActive) recordingState.stopRecording();
      if (this.callingState !== CallingState.False || this.calls.size > 0) {
        handleCallEnd();
      }
      this.closeSessionConfirmWindow();
      this.syncSingleStream();
    });

    socket.on("call_end", (socketId, msg) => {
      if (!callingAgents.has(socketId) || !msg) {
        app.debug.warn("Received call_end from unknown agent", socketId);
        return;
      }
      const { data: callId } = msg;

      endAgentCall({ socketId, callId });
    });

    socket.on("_agent_name", (id, info) => {
      if (app.getTabId() !== info.meta.tabId) return;
      const name = info.data;
      callingAgents.set(id, name);
      updateCallerNames();
    });

    socket.on("webrtc_canvas_answer", async (_, data: { answer; id }) => {
      if (!this.sessionApproved) return;
      const pc = this.canvasPeers.get(data.id);
      if (pc) {
        try {
          await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
        } catch (e) {
          app.debug.error("Error adding ICE candidate", e);
        }
      }
    });

    socket.on(
      "webrtc_canvas_ice_candidate",
      async (_, data: { candidate; id }) => {
        if (!this.sessionApproved) return;
        const pc = this.canvasPeers.get(data.id);
        if (pc) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            app.debug.error("Error adding ICE candidate", e);
          }
        } else {
          this.iceCandidatesBuffer.set(
            data.id,
            this.iceCandidatesBuffer.get(data.id)?.concat([data.candidate]) || [
              data.candidate,
            ],
          );
        }
      },
    );

    // If a videofeed arrives, then we show the video in the ui
    socket.on("videofeed", (_, info) => {
      if (app.getTabId() !== info.meta.tabId) return;
      const feedState = info.data;
      this.callUI?.toggleVideoStream(feedState);
    });

    socket.on("request_recording", (id, info) => {
      if (!this.sessionApproved) return;
      if (app.getTabId() !== info.meta.tabId) return;
      const agentData = info.data;
      if (!recordingState.isActive) {
        this.options.onRecordingRequest?.(JSON.parse(agentData));
        recordingState.requestRecording(id, onAcceptRecording, () =>
          onRejectRecording(agentData),
        );
      } else {
        this.emit("recording_busy");
      }
    });
    socket.on("stop_recording", (id, info) => {
      if (app.getTabId() !== info.meta.tabId) return;
      if (recordingState.isActive) {
        recordingState.stopAgentRecording(id);
      }
    });

    socket.on(
      "webrtc_call_offer",
      async (
        senderId: string,
        data: { from: string; offer: RTCSessionDescriptionInit; resume?: boolean },
      ) => {
        if (!this.sessionApproved) return;
        if (!this.calls.has(data.from)) {
          await handleIncomingCallOffer(data.from, data.offer, senderId, data.resume);
        }
      },
    );

    socket.on(
      "webrtc_call_ice_candidate",
      async (_, data: { from: string; candidate: RTCIceCandidateInit }) => {
        if (!this.sessionApproved) return;
        const pc = this.calls.get(data.from);
        if (pc) {
          try {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
          } catch (e) {
            app.debug.error("Error adding ICE candidate", e);
          }
        } else {
          this.iceCandidatesBuffer.set(
            data.from,
            this.iceCandidatesBuffer
              .get(data.from)
              ?.concat([data.candidate]) || [data.candidate],
          );
        }
      },
    );

    const callingAgents: Map<string, string> = new Map(); // !! uses socket.io ID
    // TODO: merge peerId & socket.io id  (simplest way - send peerId with the name)
    const lStreams: Record<string, LocalStream> = {};

    const updateCallerNames = () => {
      this.callUI?.setAssistentName(callingAgents);
    }
    function endAgentCall({
      socketId,
      callId,
    }: {
      socketId: string;
      callId?: string;
    }) {
      callingAgents.delete(socketId);

      if (callingAgents.size === 0) {
        handleCallEnd();
      } else {
        updateCallerNames();
        if (callId) {
          handleCallEndWithAgent(callId);
        }
      }
    }

    const handleCallEndWithAgent = (id: string) => {
      this.calls.get(id)?.close();
      this.calls.delete(id);
    };

    // call end handling
    const handleCallEnd = () => {
      this.calls.forEach((pc) => pc.close());
      this.calls.clear();
      Object.values(lStreams).forEach((stream) => {
        stream.stop();
      });
      Object.keys(lStreams).forEach((peerId: string) => {
        delete lStreams[peerId];
      });
      // UI
      closeCallConfirmWindow();
      if (this.remoteControl?.status === RCStatus.Disabled) {
        this.callUI?.remove();
        this.annot?.remove();
        this.callUI = null;
        this.annot = null;
      } else {
        this.callUI?.hideControls();
      }

      this.emit("UPDATE_SESSION", { agentIds: [], isCallActive: false });
      this.setCallingState(CallingState.False);
      sessionStorage.removeItem(this.options.session_calling_peer_key);

      this.publishState({
        type: "assist_state",
        update: "call",
        isCallActive: false,
        agentIds: [],
      });
      callEndCallback?.();
    };
    const closeCallConfirmWindow = () => {
      if (callConfirmWindow) {
        callConfirmWindow.remove();
        callConfirmWindow = null;
        callConfirmAnswer = null;
      }
    };

    const renegotiateConnection = async ({
      pc,
      from,
    }: {
      pc: RTCPeerConnection;
      from: string;
    }) => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        this.emit("webrtc_call_offer", { from, offer });
      } catch (error) {
        app.debug.error("Error with renegotiation:", error);
      }
    };

    const handleIncomingCallOffer = async (
      from: string,
      offer: RTCSessionDescriptionInit,
      senderId: string,
      resume?: boolean,
    ) => {
      app.debug.log("handleIncomingCallOffer", from);
      let confirmAnswer: Promise<boolean>;
      const callingPeerIds = JSON.parse(
        sessionStorage.getItem(this.options.session_calling_peer_key) || "[]",
      );
      // the call id ends with the caller's socket id; dashboards that don't send
      // `resume` rely on the list expiring (CALL_RESUME_WINDOW)
      const resumesCall =
        resume !== false &&
        callingPeerIds.includes(from) &&
        from.endsWith(`-${senderId}-agent`);
      if (resumesCall || this.callingState === CallingState.True) {
        confirmAnswer = Promise.resolve(true);
      } else {
        // set the state to wait for confirmation
        this.setCallingState(CallingState.Requesting);
        // call the call confirmation window
        confirmAnswer = requestCallConfirm();
        // sound notification of a call
        this.playNotificationSound();

        // after 30 seconds we drop the call
        setTimeout(() => {
          if (this.callingState !== CallingState.Requesting) {
            return;
          }
          initiateCallEnd();
        }, 30000);
      }

      try {
        // waiting for a decision on accepting the challenge
        const agreed = await confirmAnswer;
        // if rejected, then terminate the call
        if (!agreed) {
          initiateCallEnd();
          this.options.onCallDeny?.();
          return;
        }
        // also an agent that never sent _agent_name is shown to the user
        if (!callingAgents.has(senderId)) {
          callingAgents.set(senderId, this.agents[senderId]?.agentInfo?.name || "Agent");
          updateCallerNames();
        }

        // create a new RTCPeerConnection with ice server config
        const pc = new RTCPeerConnection({
          iceServers: this.config,
        });
        this.calls.set(from, pc);

        if (!this.callUI) {
          this.callUI = new CallWindow(app.debug.error, this.options.callUITemplate, this.options.agentShortNames);
          this.callUI.setVideoToggleCallback((args: { enabled: boolean }) => {
            this.emit("videofeed", { streamId: from, enabled: args.enabled });
          });
        }
        // show buttons in the call window
        this.callUI.showControls(initiateCallEnd);
        if (!this.annot) {
          this.annot = new AnnotationCanvas();
          this.annot.mount();
        }

        // callUI.setLocalStreams(Object.values(lStreams))
        try {
          // if there are no local streams in lStrems then we set
          if (!lStreams[from]) {
            app.debug.log("starting new stream for", from);
            // request a local stream, and set it to lStreams
            lStreams[from] = await RequestLocalStream(
              pc,
              renegotiateConnection.bind(null, { pc, from }),
            );
          }
          // we pass the received tracks to Call ui
          this.callUI.setLocalStreams(Object.values(lStreams));
        } catch (e) {
          app.debug.error("Error requesting local stream", e);
          // if something didn't work out, we terminate the call
          initiateCallEnd();
          this.options.onCallDeny?.();
          return;
        }

        // get all local tracks and add them to RTCPeerConnection
        // When we receive local ice candidates, we emit them via socket
        pc.onicecandidate = (event) => {
          if (event.candidate) {
            socket.emit("webrtc_call_ice_candidate", {
              from,
              candidate: event.candidate,
            });
          }
        };

        // when we get a remote stream, add it to call ui
        pc.ontrack = (event) => {
          const rStream = event.streams[0];
          if (rStream && this.callUI) {
            this.callUI.addRemoteStream(rStream, from);
            const onInteraction = () => {
              this.callUI?.playRemote();
              document.removeEventListener("click", onInteraction);
            };
            document.addEventListener("click", onInteraction);
          }
        };

        // set remote description on incoming request
        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        // create a response to the incoming request
        const answer = await pc.createAnswer();
        // set answer as local description
        await pc.setLocalDescription(answer);
        // set the response as local
        socket.emit("webrtc_call_answer", { from, answer });

        this.applyBufferedIceCandidates(from);

        // If the state changes to an error, we terminate the call
        // pc.onconnectionstatechange = () => {
        //   if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
        //     initiateCallEnd();
        //   }
        // };

        // Update track when local video changes
        lStreams[from].onVideoTrack((vTrack) => {
          const sender = pc.getSenders().find((s) => s.track?.kind === "video");
          if (!sender) {
            app.debug.warn("No video sender found");
            return;
          }
          sender.replaceTrack(vTrack);
        });

        // when everything is set, we change the state to true
        this.setCallingState(CallingState.True);
        if (!callEndCallback) {
          callEndCallback = this.options.onCallStart?.();
        }
        const callingPeerIdsNow = Array.from(this.calls.keys());
        // in session storage we write down everyone with whom the call is established
        sessionStorage.setItem(
          this.options.session_calling_peer_key,
          JSON.stringify(callingPeerIdsNow),
        );
        this.emit("UPDATE_SESSION", {
          agentIds: callingPeerIdsNow,
          isCallActive: true,
        });
        this.publishState({
          type: "assist_state",
          update: "call",
          isCallActive: true,
          agentIds: callingPeerIdsNow,
        });
      } catch (reason) {
        app.debug.log(reason);
      }
    };

    // Functions for requesting confirmation, ending a call, notifying, etc.
    const requestCallConfirm = () => {
      if (callConfirmAnswer) {
        // If confirmation has already been requested
        return callConfirmAnswer;
      }
      callConfirmWindow = new ConfirmWindow(
        callConfirmDefault(
          this.options.callConfirm || {
            text: this.options.confirmText,
            style: this.options.confirmStyle,
          },
        ),
      );
      return (callConfirmAnswer = callConfirmWindow.mount().then((answer) => {
        closeCallConfirmWindow();
        return answer;
      }));
    };

    const initiateCallEnd = () => {
      this.emit("call_end");
      handleCallEnd();
    };
    this.endActiveCall = () => {
      if (this.callingState !== CallingState.False || this.calls.size > 0) {
        initiateCallEnd();
      }
    };

    const startCanvasStream = async (stream: MediaStream, id: number) => {
      // canvas streams go over WebRTC, not this.emit — gate them explicitly;
      // the restart on approval re-triggers the node callbacks
      if (!this.sessionApproved) return;
      for (const agent of Object.values(this.agents)) {
        if (!agent.agentInfo) continue;

        const uniqueId = `${agent.agentInfo.peerId}-${agent.agentInfo.id}-canvas-${id}`;

        if (!this.canvasPeers.has(uniqueId)) {
          const peer = new RTCPeerConnection({ iceServers: this.config });
          this.canvasPeers.set(uniqueId, peer);
          this.setupPeerListeners(uniqueId);
          this.applyBufferedIceCandidates(uniqueId);

          stream.getTracks().forEach((track) => {
            peer.addTrack(track, stream);
          });

          // Create SDP offer
          const offer = await peer.createOffer();
          await peer.setLocalDescription(offer);

          // Send offer via signaling server
          this.socket?.emit("webrtc_canvas_offer", { offer, id: uniqueId });
        }
      }
    };

    const isMaskedCanvas = (id: number) =>
      app.sanitizer.isHidden(id) || app.sanitizer.isObscured(id);
    // safe: captureStream() throws on a canvas with cross-origin content
    const captureCanvas = app.safe((node: Node) => {
      // an agent joining restarts the tracker, which calls this for every canvas again
      // agents known from the last socket may be gone: the server announces the ones still there
      if (!this.socket?.connected || !this.agentsConnected || !this.sessionApproved) return;
      const id = app.nodes.getID(node);
      if (id && hasTag(node, "canvas") && !isMaskedCanvas(id)) {
        this.stopCanvasStream(id);
        app.debug.log(`Creating stream for canvas ${id}`);
        const canvasHandler = new Canvas(
          node as unknown as HTMLCanvasElement,
          id,
          30,
          (stream: MediaStream) => {
            startCanvasStream(stream, id);
          },
          app.debug.error,
        );
        this.canvasMap.set(id, canvasHandler);
        const int = setInterval(() => {
          const isPresent = node.ownerDocument.defaultView && node.isConnected;
          if (!isPresent || app.nodes.getID(node) !== id || isMaskedCanvas(id)) {
            this.stopCanvasStream(id);
            clearInterval(int);
          }
        }, 1000);
        this.canvasNodeCheckers.set(id, int);
      }
    });
    // the tracker keeps node callbacks for good, and onStart runs again after every stop
    if (!app.options.canvas?.disableCanvas && !this.canvasCallbacksAttached) {
      this.canvasCallbacksAttached = true;
      app.nodes.attachNodeCallback(captureCanvas);
      app.attachResanitizeCallback?.((node, id) => {
        if (!hasTag(node, "canvas")) return;
        if (isMaskedCanvas(id)) {
          this.stopCanvasStream(id);
        } else if (!this.canvasMap.has(id)) {
          captureCanvas(node);
        }
      });
    }
  }

  private setupPeerListeners(id: string) {
    const peer = this.canvasPeers.get(id);
    if (!peer) return;
    // ICE candidates
    peer.onicecandidate = (event) => {
      if (event.candidate && this.socket) {
        this.socket.emit("webrtc_canvas_ice_candidate", {
          candidate: event.candidate,
          id,
        });
      }
    };
  }

  private playNotificationSound() {
    if ("Audio" in window) {
      new Audio("https://static.openreplay.com/tracker-assist/notification.mp3")
        .play()
        .catch((e) => {
          this.app.debug.warn(e);
        });
    }
  }

  // clear all data
  private clean() {
    this.closeSessionConfirmWindow();
    // sometimes means new agent connected, so we keep id for control
    this.remoteControl?.releaseControl(false, true);
    if (this.peerReconnectTimeout) {
      clearTimeout(this.peerReconnectTimeout);
      this.peerReconnectTimeout = null;
    }
    if (this.socketReconnectTimeout) {
      clearTimeout(this.socketReconnectTimeout);
      this.socketReconnectTimeout = null;
    }
    this.clearSocketStableReset();
    this.cleanCanvasConnections();
    // releases the mic and the calling state; a later start must prompt again
    this.endActiveCall?.();
    this.calls.forEach((pc) => pc.close());
    this.calls.clear();
    if (this.socket) {
      this.socket.disconnect();
      this.app.debug.log("Socket disconnected");
    }
    this.iceCandidatesBuffer.clear();
  }

  private cleanCanvasConnections() {
    this.canvasPeers.forEach((pc) => pc.close());
    this.canvasPeers.clear();
    this.canvasMap.forEach((canvas) => canvas.stop());
    this.canvasMap.clear();
    this.canvasNodeCheckers.forEach((int) => clearInterval(int));
    this.canvasNodeCheckers.clear();
    // canvas signalling bypasses emit(); gate it explicitly so nothing is
    // announced to agents before the user approved session viewing
    if (this.sessionApproved) {
      this.socket?.emit("webrtc_canvas_restart");
    }
  }

  private stopCanvasStream(id: number) {
    for (const agent of Object.values(this.agents)) {
      if (!agent.agentInfo) continue;

      const uniqueId = `${agent.agentInfo.peerId}-${agent.agentInfo.id}-canvas-${id}`;
      const peer = this.canvasPeers.get(uniqueId);
      if (peer) {
        this.socket?.emit("webrtc_canvas_stop", { id: uniqueId });
        peer.close();
        this.canvasPeers.delete(uniqueId);
      }
    }
    this.canvasMap.get(id)?.stop();
    this.canvasMap.delete(id);
    const interval = this.canvasNodeCheckers.get(id);
    if (interval) {
      clearInterval(interval);
      this.canvasNodeCheckers.delete(id);
    }
  }

  private applyBufferedIceCandidates(from) {
    const buffer = this.iceCandidatesBuffer.get(from);
    if (buffer) {
      buffer.forEach((candidate) => {
        this.calls.get(from)?.addIceCandidate(new RTCIceCandidate(candidate));
      });
      this.iceCandidatesBuffer.delete(from);
    }
  }

  private publishState = (state: any) => {
    Object.assign(this.tabState, state);
    this.tabBus?.postMessage(state);
  };

  private handleTabStateMessage = (msg: any) => {
    if (!msg) return;

    if (msg.data.type === "assist_state_check") {
      // one message per topic: spreading tabState would carry its own `type`
      // (and a stale `update`) back out and bounce the check between tabs
      if (this.tabState.isCallActive) {
        this.publishState({
          type: "assist_state",
          update: "call",
          isCallActive: true,
          agentIds: this.tabState.agentIds,
        });
      }
      if (this.tabState.rcActive) {
        this.publishState({
          type: "assist_state",
          update: "rc",
          rcActive: this.tabState.rcActive,
        });
      }
    }

    if (msg.data.type === "assist_state") {
      if (msg.data.update === "confirm" && this.options.requestConfirm) {
        // the user answered the session confirm popup in another tab
        if (msg.data.confirmAnswer) {
          if (!this.sessionConfirmed) {
            this.answerSessionConfirm(true, undefined, true);
          }
        } else if (this.sessionConfirmWindow) {
          this.answerSessionConfirm(false, undefined, true);
        }
      }
      // another tab may already be sharing; never mirror a call or remote
      // control into a tab whose user hasn't approved session viewing yet
      if (!this.sessionApproved) {
        Object.assign(this.tabState, msg.data);
        return;
      }
      if (msg.data.update === "call") {
        if (msg.data.isCallActive) {
          if (!this.callUI) {
            this.callUI = new CallWindow(this.app.debug.error, this.options.callUITemplate, this.options.agentShortNames);
          }
          const initiateCallEnd = () => {
            this.emit("call_end");
          }
          this.callUI.showControls(initiateCallEnd);
          if (!this.annot) {
            this.annot = new AnnotationCanvas();
            this.annot.mount();
          }
        } else {
          this.annot?.remove();
          this.annot = null;
          this.callUI?.hideControls();
          this.callUI?.remove();
          this.callUI = null;
        }
      }
      if (msg.data.update === "rc") {
        if (msg.data.rcActive) {
          this.remoteControl?.grantControl(msg.data.rcActive, true);
        } else {
          this.remoteControl?.releaseControl(false, false, true);
        }
      }
      Object.assign(this.tabState, msg.data);
    }
  };
}
