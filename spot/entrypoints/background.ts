import { isTokenExpired } from "~/utils/jwt";
import {
  startTrackingNetwork,
  getFinalRequests,
  stopTrackingNetwork,
} from "~/utils/networkTracking";
import { capBodies, mergeRequests } from "~/utils/networkTrackingUtils";
import type { SpotNetworkRequest } from "~/utils/networkTrackingUtils";
import { safeApiUrl, webappUrl } from "~/utils/smallUtils";
import { videoTime, toVideoClock } from "~/utils/timeline";
import {
  getSenderOrigin,
  isTrustedWebappSender,
  trustedWebappOrigins,
} from "~/utils/trustedOrigin";
import {
  attachDebuggerToTab,
  stopDebugger,
  getRequests as getDebuggerRequests,
  resetMap,
} from "~/utils/networkDebuggerTracking";
import { onMessage, sendMessage, notifyPopup } from "~/utils/messaging";
import type {
  SpotLog,
  SpotClick,
  SpotLocation,
  SpotMeta,
  SaveResult,
} from "~/utils/messaging";
import {
  settingsStore,
  patchSettings,
  jwtTokenStore,
  recStateStore,
  pendingSpotStore,
  DEFAULT_REC_STATE,
  DEFAULT_SETTINGS,
  type Settings,
  type RecState,
  type PendingSpot,
} from "~/utils/storage";

export default defineBackground(() => {
  const VER = browser.runtime.getManifest().version;

  const ALARM_REFRESH = "spot-refresh";
  const ALARM_PING = "spot-ping";
  /** Refresh a little before the token runs out, not after a request failed. */
  const TOKEN_LEEWAY_S = 30;

  interface SpotBuffers {
    logs: SpotLog[];
    clicks: SpotClick[];
    locations: SpotLocation[];
    vitals: { name: string; value: number }[];
  }
  const makeBuffers = (): SpotBuffers => ({
    logs: [],
    clicks: [],
    locations: [],
    vitals: [],
  });
  let buffers = makeBuffers();
  let injectNetworkRequests: SpotNetworkRequest[] = [];
  /** The stopped recording waiting in the save dialog (mirrored in storage). */
  let pending: PendingSpot | null = null;
  let networkCapture: "none" | "webRequest" | "debugger" = "none";

  let jwtToken = "";
  let micStatus: "on" | "off" = "off";
  let settingsCache: Settings = DEFAULT_SETTINGS;
  const slackChannels: { name: string; webhookId: number }[] = [];
  let lastStartReq: {
    area: "tab" | "desktop";
    mic: boolean;
    audioId: string;
    permissions: boolean;
  } | null = null;

  // Mirror of the session-persisted recording state for synchronous reads.
  let recState: RecState = { ...DEFAULT_REC_STATE };
  const recStateReady = recStateStore.getValue().then((s) => {
    recState = { ...DEFAULT_REC_STATE, ...s };
  });
  async function setRecState(patch: Partial<RecState>): Promise<RecState> {
    await recStateReady;
    recState = { ...recState, ...patch };
    await recStateStore.setValue(recState);
    return recState;
  }
  async function resetRecState(): Promise<void> {
    await setRecState({ ...DEFAULT_REC_STATE, audioPerm: recState.audioPerm });
  }

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const permToState = (permissions: boolean, mic: boolean): 0 | 1 | 2 =>
    permissions ? (mic ? 2 : 1) : 0;

  async function resolveTabId(
    explicit?: number | null,
  ): Promise<number | undefined> {
    if (explicit != null) return explicit;
    let tabs = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tabs.length) tabs = await browser.tabs.query({});
    return tabs[0]?.id;
  }

  /** The tab holding the recording UI. */
  const uiTab = (rec: RecState): number | null =>
    rec.area === "desktop" ? rec.previousTab : rec.activeTabId;

  async function reinjectContent(tabId: number): Promise<void> {
    try {
      await browser.scripting.executeScript({
        target: { tabId },
        files: ["/content-scripts/content.js"],
      });
    } catch (e) {
      // chrome://, store pages, etc. — nothing we can do.
    }
  }

  /**
   * Deliver a message the recording UI depends on. Retries while the content
   * script spins up and re-injects it once if it never answers, so delivery
   * survives a service-worker restart. Resolves to whether it was delivered.
   */
  async function sendToTab(
    type: any,
    data: any,
    explicitTabId?: number | null,
    /** Checked before every attempt: true once the message is out of date. */
    stale?: () => boolean,
  ): Promise<boolean> {
    const tabId = await resolveTabId(explicitTabId);
    if (tabId == null) return false;
    let reinjected = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      if (stale?.()) return false;
      try {
        await sendMessage(type, data, tabId);
        return true;
      } catch (e) {
        // Only re-inject after the content script has had ~1.5s to load and
        // register its listeners, so a slow page doesn't get a duplicate UI.
        if (!reinjected && attempt >= 15) {
          reinjected = true;
          await reinjectContent(tabId);
        }
        await delay(100);
      }
    }
    console.warn("Spot: content script unreachable in tab", tabId, type);
    return false;
  }

  /** Single-attempt delivery for non-critical pushes (notifications, chunks). */
  async function pushToTab(
    type: any,
    data: any,
    explicitTabId?: number | null,
  ): Promise<boolean> {
    const tabId = await resolveTabId(explicitTabId);
    if (tabId == null) return false;
    try {
      await sendMessage(type, data, tabId);
      return true;
    } catch (e) {
      return false;
    }
  }

  function armAlarms() {
    void browser.alarms.create(ALARM_REFRESH, { periodInMinutes: 1 });
    void browser.alarms.create(ALARM_PING, { periodInMinutes: 1 });
  }
  function disarmAlarms() {
    void browser.alarms.clear(ALARM_REFRESH);
    void browser.alarms.clear(ALARM_PING);
  }

  function setJWTToken(token: string) {
    jwtToken = token;
    if (token && token.length) {
      void jwtTokenStore.setValue(token);
      notifyPopup("popup:login");
      armAlarms();
    } else {
      void jwtTokenStore.removeValue();
      notifyPopup("popup:no-login");
      disarmAlarms();
    }
  }

  /**
   * Make sure the stored token is usable. The backend rotates the refresh id on
   * every refresh, so a second request with the old one is rejected and would
   * log the user out: every caller shares one request.
   */
  let refreshing: { forced: boolean; promise: Promise<boolean> } | null = null;
  let refreshedAt = 0;
  function refreshToken(force = false): Promise<boolean> {
    // a request sent just before a refresh fails with the old token: the
    // token it would ask for is already here
    if (force && Date.now() - refreshedAt < 10_000) force = false;
    if (refreshing) {
      if (!force || refreshing.forced) return refreshing.promise;
      return refreshing.promise.then((ok) => (ok ? refreshToken(true) : ok));
    }
    const promise = doRefresh(force).finally(() => {
      refreshing = null;
    });
    refreshing = { forced: force, promise };
    return promise;
  }

  async function doRefresh(force: boolean): Promise<boolean> {
    const [token, settings] = await Promise.all([
      jwtTokenStore.getValue(),
      settingsStore.getValue(),
    ]);
    settingsCache = settings;
    if (!token) {
      setJWTToken("");
      return false;
    }
    if (!force && !isTokenExpired(token, TOKEN_LEEWAY_S)) {
      jwtToken = token;
      return true;
    }
    const refreshUrl = `${safeApiUrl(settings.ingestPoint)}/api/spot/refresh`;
    try {
      const resp = await fetch(refreshUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (resp.status === 401 || resp.status === 403) {
        setJWTToken("");
        return false;
      }
      if (resp.ok) {
        const dataObj = await resp.json();
        if (typeof dataObj?.jwt === "string" && dataObj.jwt.length) {
          setJWTToken(dataObj.jwt);
          refreshedAt = Date.now();
          return true;
        }
      }
    } catch (e) {
      console.error("Spot: refresh failed", e);
    }
    // the server is unreachable or failing: keep the login and try again later
    jwtToken = token;
    return !isTokenExpired(token);
  }

  async function pingJWT(): Promise<void> {
    const [token, settings] = await Promise.all([
      jwtTokenStore.getValue(),
      settingsStore.getValue(),
    ]);
    if (!token) {
      disarmAlarms();
      return;
    }
    const url = safeApiUrl(`${settings.ingestPoint}/spot/v1/ping`);
    try {
      const r = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, "Ext-Version": VER },
      });
      // rejected while still valid by its own clock: a login elsewhere replaced it
      if (r.status === 401 || r.status === 403) void refreshToken(true);
    } catch (e) {
      // offline; the next ping will tell
    }
  }

  let checkBusy = false;
  async function checkTokenValidity(): Promise<void> {
    if (checkBusy) return;
    checkBusy = true;
    try {
      const token = await jwtTokenStore.getValue();
      if (!token) {
        notifyPopup("popup:no-login");
        return;
      }
      jwtToken = token;
      if (await refreshToken()) armAlarms();
    } finally {
      checkBusy = false;
    }
  }

  function startNetworkCapture(tabId: number | null) {
    stopNetworkCapture();
    if (settingsCache.useDebugger) {
      networkCapture = "debugger";
      resetMap();
      if (tabId != null) {
        attachDebuggerToTab(tabId).catch((e) =>
          console.warn("Spot: can't attach the debugger", e),
        );
      }
    } else {
      networkCapture = "webRequest";
      startTrackingNetwork();
    }
  }

  function stopNetworkCapture() {
    if (networkCapture === "debugger") stopDebugger();
    // also covers listeners left by a worker that was restarted mid-recording
    stopTrackingNetwork();
    networkCapture = "none";
  }

  function collectNetwork(rec: RecState): SpotNetworkRequest[] {
    let network: SpotNetworkRequest[] = [];
    if (networkCapture === "debugger") {
      network = getDebuggerRequests() as SpotNetworkRequest[];
    } else if (networkCapture === "webRequest") {
      network = mergeRequests(
        getFinalRequests(
          rec.area === "tab" ? (rec.activeTabId ?? undefined) : undefined,
        ),
        injectNetworkRequests,
      );
    }
    stopNetworkCapture();
    injectNetworkRequests = [];
    return capBodies(network);
  }

  async function setPending(next: PendingSpot | null): Promise<void> {
    pending = next;
    try {
      if (next) await pendingSpotStore.setValue(next);
      else await pendingSpotStore.removeValue();
    } catch (e) {
      // Session storage is capped at 10 MB. The copy only matters if this
      // worker restarts, so keep the requests without their bodies then.
      try {
        await pendingSpotStore.setValue({
          ...next!,
          network: next!.network.map((n) => ({
            ...n,
            body: "",
            responseBody: "",
          })),
        });
      } catch (e2) {
        console.error("Spot: can't keep a copy of the stopped recording", e2);
      }
    }
  }
  const getPending = async (): Promise<PendingSpot | null> =>
    pending ?? (await pendingSpotStore.getValue());

  /** Drop everything about the current recording, on either side of stop. */
  async function discardRecording(): Promise<void> {
    void sendMessage("offscr:stop-discard").catch(() => {});
    stopNetworkCapture();
    buffers = makeBuffers();
    injectNetworkRequests = [];
    await setPending(null);
    await resetRecState();
  }

  async function failStart(
    message: string,
    tabId: number | null,
  ): Promise<void> {
    await discardRecording();
    await pushToTab("content:unmount", undefined, tabId);
    await pushToTab("notif:display", { message }, tabId);
    notifyPopup("popup:stopped");
  }

  async function startRecording(
    area: "tab" | "desktop",
    microphone: boolean,
    audioId: string,
    activeTabId: number | null,
  ): Promise<boolean> {
    const usedTab = (await resolveTabId(activeTabId)) ?? null;
    try {
      await ensureOffscreenDocument();
      const streamId =
        area === "tab"
          ? await browser.tabCapture.getMediaStreamId({
              targetTabId: usedTab ?? undefined,
            })
          : "";
      const resp = await sendMessage("offscr:start-recording", {
        data: streamId,
        area,
        microphone,
        audioId,
      });
      if (!resp?.success) {
        await failStart("Error starting recording", usedTab);
        return false;
      }
      await setRecState({
        recording: "recording",
        // events are placed on the video by this, so it has to be the moment
        // the capture really began (the screen picker can take a while)
        startTs: resp.time,
        area,
        activeTabId: area === "tab" ? usedTab : null,
        trackedTab: area === "tab" ? usedTab : null,
        previousTab: usedTab,
        microphone,
        withNetwork: settingsCache.networkLogs,
        withConsole: settingsCache.consoleLogs,
      });
      await sendToTab(
        "content:start",
        {
          microphone,
          time: 0,
          slackChannels,
          activeTabId,
          withConsole: settingsCache.consoleLogs,
          withNetwork: settingsCache.networkLogs,
          state: "recording",
          // mount already happened via the countdown flow
          shouldMount: false,
        },
        usedTab,
      );
      return true;
    } catch (e) {
      console.error("Spot: error starting recording", e, activeTabId);
      await failStart("Error starting recording", usedTab);
      return false;
    }
  }

  /** Put the recording UI (back) into a tab. */
  async function mountUi(
    rec: RecState,
    tabId: number | null,
  ): Promise<boolean> {
    // the staleness check below reads the in-memory mirror
    await recStateReady;
    const { recording } = recState;
    const status = await sendMessage("offscr:check-status").catch(() => ({
      status: false,
      time: 0,
    }));
    return sendToTab(
      "content:start",
      {
        microphone: rec.microphone,
        time: status.time,
        slackChannels,
        activeTabId: rec.area === "desktop" ? null : rec.activeTabId,
        withConsole: rec.withConsole,
        withNetwork: rec.withNetwork,
        state: rec.recording,
        shouldMount: true,
      },
      tabId,
      // the retries can outlive the state they were started for
      () => stopping || recState.recording !== recording,
    );
  }

  /**
   * End the recording from outside the recording UI (popup button, capture
   * stream ended, time limit). The UI drives stop and save, so hand over to it;
   * when no tab can show it, end the capture and let the UI finish the flow
   * the next time it mounts.
   */
  async function finishFromOutside(): Promise<void> {
    const rec = await recStateStore.getValue();
    if (rec.recording === "stopped") return;
    const tabId = await resolveTabId(uiTab(rec));
    // A content script can be there without the recording UI (the page is
    // still loading): only a stop the UI says it started counts.
    const started =
      tabId != null &&
      (await sendMessage("content:stop", undefined, tabId).catch(() => false));
    if (started === true) return;
    await sendMessage("offscr:finish-capture").catch(() => {});
    const finished = await setRecState({ recording: "finished" });
    // if the UI can come up in that tab, it goes straight on to saving
    void mountUi(finished, uiTab(finished));
  }

  // Listeners registered synchronously so they survive a service-worker
  // restart; they read the persisted recording state and no-op when idle.

  /** Re-mount the recording UI after the followed tab finishes navigating. */
  browser.webNavigation.onCompleted.addListener(async (details) => {
    if (details.frameId !== 0) return; // top frame only
    const rec = await recStateStore.getValue();
    if (rec.recording === "stopped") {
      // a reload took the save dialog with it: bring it back, unless a save it started goes through
      await saving;
      if ((await getPending())?.tabId === details.tabId) {
        await mountUi({ ...rec, recording: "finished" }, details.tabId);
      }
      return;
    }
    if (rec.area === "desktop" && details.tabId !== rec.previousTab) {
      // e.g. a new tab page, which could not take the UI when it was opened
      if ((await frontTab()) === details.tabId) follow();
      return;
    }
    if (
      rec.area === "tab" &&
      (rec.trackedTab == null || details.tabId !== rec.trackedTab)
    ) {
      return;
    }
    await mountUi(rec, uiTab(rec));
  });

  const frontTab = async (): Promise<number | undefined> =>
    (await browser.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;

  /** Desktop recording: move the UI to whichever tab the user switches to. */
  let following: Promise<void> = Promise.resolve();
  let stopping = false;
  async function followFront(): Promise<void> {
    const rec = await recStateStore.getValue();
    if (rec.recording === "stopped" || rec.area !== "desktop") return;
    // the tab that ended the recording is waiting for its video
    if (stopping) return;
    // asked now, not taken from the event: focus and tab events can cross
    const tabId = await frontTab();
    if (tabId == null || tabId === rec.previousTab) return;

    if (networkCapture === "debugger" && rec.withNetwork) {
      attachDebuggerToTab(tabId).catch(() => {});
    }
    // a tab that can't host the UI (chrome://, the web store) leaves it where
    // it is, so the recording can still be stopped and keeps collecting
    if (!(await mountUi(rec, tabId))) return;
    if (rec.previousTab != null) {
      void pushToTab("content:unmount", undefined, rec.previousTab);
    }
    await setRecState({ previousTab: tabId });
  }
  function follow() {
    // one at a time: quick tab switches would otherwise each read a stale
    // previous tab and leave the UI mounted in several of them
    following = following.then(followFront).catch(() => {});
  }
  browser.tabs.onActivated.addListener(follow);
  browser.windows.onFocusChanged.addListener(follow);

  /** Closing the recorded tab discards; closing the one with the UI moves it. */
  browser.tabs.onRemoved.addListener(async (tabId) => {
    const rec = await recStateStore.getValue();
    if (rec.area === "desktop" && tabId === rec.previousTab) follow();
    if (rec.area !== "tab" || tabId !== rec.trackedTab) return;
    if (rec.recording !== "stopped" || (await getPending())) {
      await discardRecording();
      notifyPopup("popup:stopped");
    }
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === ALARM_REFRESH) void refreshToken();
    else if (alarm.name === ALARM_PING) void pingJWT();
  });

  onMessage("popup:start", async ({ data }) => {
    const pageId = await resolveTabId();
    // refused at once where extensions can't run: chrome://, the web store
    const allowed = await browser.scripting
      .executeScript({
        target: { tabId: pageId! },
        func: () => {},
        injectImmediately: true,
      })
      .catch(() => null);
    if (!allowed) return false;

    lastStartReq = {
      area: data.area,
      mic: data.mic,
      audioId: data.audioId,
      permissions: data.permissions,
    };
    await discardRecording();
    await setRecState({
      ...DEFAULT_REC_STATE,
      audioPerm: permToState(data.permissions, data.mic),
    });

    if (data.area === "tab") await setRecState({ activeTabId: pageId });

    const mounted = await sendToTab(
      "content:mount",
      {
        area: data.area,
        mic: data.mic,
        audioId: data.audioId,
        audioPerm: permToState(data.permissions, data.mic),
      },
      recState.activeTabId,
    );
    if (!mounted) {
      await resetRecState();
      notifyPopup("popup:stopped");
    }
    return mounted;
  });

  onMessage("ort:countend", async ({ data, sender }) => {
    const senderTab = sender?.tab?.id ?? null;
    if (!(await refreshToken())) {
      await failStart("Log in to OpenReplay to record a Spot", senderTab);
      return false;
    }

    buffers = makeBuffers();
    injectNetworkRequests = [];
    micStatus = data.mic ? "on" : "off";

    let tabId: number | null = null;
    if (data.area === "tab") {
      tabId = recState.activeTabId ?? senderTab;
      if (tabId == null) tabId = (await resolveTabId()) ?? null;
      await setRecState({ activeTabId: tabId, area: "tab" });
    } else {
      await setRecState({ area: "desktop", activeTabId: null });
    }
    if (settingsCache.networkLogs) {
      startNetworkCapture(tabId ?? senderTab ?? (await resolveTabId()) ?? null);
    }
    return startRecording(
      data.area,
      data.mic,
      data.audioId,
      data.area === "tab" ? tabId : senderTab,
    );
  });

  onMessage("popup:check-status", async () => {
    // Read persisted state: right after an idle service-worker wake the
    // in-memory caches may not be rehydrated yet.
    const [token, rec] = await Promise.all([
      jwtTokenStore.getValue(),
      recStateStore.getValue(),
    ]);
    if (token) {
      notifyPopup("popup:login");
      if (rec.recording !== "stopped") notifyPopup("popup:started");
    } else {
      notifyPopup("popup:no-login");
    }
  });

  onMessage("popup:stop", () => finishFromOutside());
  onMessage("offscr:capture-ended", () => finishFromOutside());

  onMessage("ort:check-new-tab", async () => {
    const settings = await settingsStore.getValue();
    return Boolean(settings.openInNewTab);
  });

  onMessage("ort:started", () => notifyPopup("popup:started"));
  onMessage("ort:stopped", () => notifyPopup("popup:stopped"));
  // Sent while the recording UI is up; receiving it is what keeps the worker
  // (and the buffers it holds) alive.
  onMessage("ort:keepalive", () => "pong");

  onMessage("popup:get-audio-perm", () => {
    void browser.tabs.create({
      url: browser.runtime.getURL("/audio.html"),
      active: true,
    });
  });

  onMessage("audio:audio-perm", () => notifyPopup("popup:audio-perm"));

  onMessage("ort:login-token", async ({ data, sender }) => {
    const settings = await settingsStore.getValue();
    const senderOrigin = getSenderOrigin(sender);
    if (!isTrustedWebappSender(sender, settings.ingestPoint)) {
      console.warn(
        `Spot: refused a login token from untrusted origin ${senderOrigin ?? "unknown"}. ` +
          `Trusted: ${trustedWebappOrigins(settings.ingestPoint).join(", ") || "none"}. ` +
          "A self-hosted instance has to be set as the Ingest Point in Spot settings first.",
      );
      return false;
    }
    if (typeof data.token !== "string" || !data.token.length) return false;
    setJWTToken(data.token);
    // The verified origin is the deployment the token belongs to, so keep the
    // ingest point pointed at it (app.openreplay.com <-> api.openreplay.com).
    settingsCache =
      senderOrigin && senderOrigin !== settings.ingestPoint
        ? await patchSettings({ ingestPoint: senderOrigin })
        : settings;
    return true;
  });

  onMessage("ort:invalidate-token", async ({ sender }) => {
    const settings = await settingsStore.getValue();
    if (!isTrustedWebappSender(sender, settings.ingestPoint)) return;
    setJWTToken("");
  });

  onMessage("ort:getMicStatus", () => ({ micStatus: micStatus === "on" }));

  onMessage("ort:settings", async ({ data }) => {
    const before = (await settingsStore.getValue()).ingestPoint;
    settingsCache = await patchSettings(data.settings);
    // the token belongs to the instance it was issued by
    if (settingsCache.ingestPoint !== before) setJWTToken("");
  });

  onMessage("ort:bump-logs", ({ data }) => {
    if (recState.recording !== "stopped") buffers.logs.push(...data.logs);
    return "pong";
  });
  onMessage("ort:bump-network", ({ data }) => {
    if (recState.recording !== "stopped")
      injectNetworkRequests.push(data.event);
    return "pong";
  });
  onMessage("ort:bump-clicks", ({ data }) => {
    if (recState.recording !== "stopped") buffers.clicks.push(...data.clicks);
    return "pong";
  });
  onMessage("ort:bump-location", ({ data }) => {
    if (recState.recording !== "stopped") {
      buffers.locations.push(data.location);
    }
    return "pong";
  });
  onMessage("ort:bump-vitals", ({ data }) => {
    if (recState.recording !== "stopped") {
      buffers.vitals.push({ name: data.vitals.name, value: data.vitals.value });
    }
    return "pong";
  });

  onMessage("ort:discard", () => discardRecording());

  onMessage("ort:restart", async ({ sender }) => {
    const tabId = uiTab(recState) ?? sender?.tab?.id ?? null;
    await discardRecording();
    if (lastStartReq) {
      await setRecState({
        audioPerm: permToState(lastStartReq.permissions, lastStartReq.mic),
        activeTabId: lastStartReq.area === "tab" ? tabId : null,
      });
      await sendToTab(
        "content:mount",
        {
          area: lastStartReq.area,
          mic: lastStartReq.mic,
          audioId: lastStartReq.audioId,
          audioPerm: permToState(lastStartReq.permissions, lastStartReq.mic),
        },
        tabId,
      );
    }
  });

  onMessage("ort:get-error-events", async () => {
    const spot = await getPending();
    if (!spot) return [];
    const events: { title: string; time: number }[] = [];
    const add = (title: string, time: number) => {
      const t = videoTime(time, spot.startTs, spot.pauses);
      if (t !== null && t >= 0) events.push({ title, time: t / 1000 });
    };
    spot.logs.forEach((l) => l.level === "error" && add("JS Error", l.time));
    spot.network.forEach(
      (n) => (n.statusCode >= 400 || n.error) && add("Network Error", n.time),
    );
    return events.sort((a, b) => a.time - b.time);
  });

  onMessage("ort:stop", ({ sender }) => {
    stopping = true;
    return stopRecording(sender?.tab?.id).finally(() => {
      stopping = false;
    });
  });
  async function stopRecording(tabId?: number) {
    await recStateReady;
    const kept = await getPending();
    if (kept) {
      // the page with the save dialog was reloaded: it only needs the video
      pending = kept;
      const video = await sendMessage("offscr:stop-recording").catch(() => ({
        status: "error" as const,
      }));
      if (video.status !== "ok") await discardRecording();
      return video;
    }
    if (recState.recording === "stopped") {
      console.error("Spot: stop called on a stopped recording");
      return { status: "stopped" };
    }
    // the tab that ended the recording gets the video
    const rec =
      recState.area === "desktop" && tabId != null
        ? await setRecState({ previousTab: tabId })
        : recState;
    const network = collectNetwork(rec);
    const r = await sendMessage("offscr:stop-recording").catch(() => ({
      status: "error" as const,
    }));
    if (r.status !== "ok") {
      // nothing was captured: there is nothing to save, so end the session
      await discardRecording();
      notifyPopup("popup:stopped");
      return r;
    }
    await setPending({
      ...buffers,
      network,
      startTs: rec.startTs,
      pauses: rec.pauses.map((p) =>
        p.end === null ? { ...p, end: Date.now() } : p,
      ),
      duration: r.duration ?? 0,
      tabId: uiTab(rec) ?? tabId ?? null,
    });
    buffers = makeBuffers();
    await setRecState({ recording: "stopped" });
    return r;
  }

  // The preview in the save dialog needs the video; the upload does not, it
  // goes out from the offscreen document that recorded it.
  onMessage("offscr:video-data-chunk", ({ data }) => {
    // chunks can arrive before the stop that produced them has returned
    const tabId =
      recState.recording !== "stopped" ? uiTab(recState) : pending?.tabId;
    void pushToTab(
      "content:video-chunk",
      {
        data: data.data,
        index: data.index,
        total: data.total,
        mtype: data.mtype,
      },
      tabId ?? null,
    );
  });

  onMessage("ort:pause", async () => {
    void sendMessage("offscr:pause-recording").catch(() => {});
    await recStateReady;
    const { pauses } = recState;
    await setRecState({
      recording: "paused",
      pauses: pauses.some((p) => p.end === null)
        ? pauses
        : [...pauses, { start: Date.now(), end: null }],
    });
  });
  onMessage("ort:resume", async () => {
    void sendMessage("offscr:resume-recording").catch(() => {});
    await recStateReady;
    const end = Date.now();
    await setRecState({
      recording: "recording",
      pauses: recState.pauses.map((p) => (p.end === null ? { ...p, end } : p)),
    });
  });

  onMessage("ort:mute-microphone", () => {
    micStatus = "off";
    void sendMessage("offscr:mute-microphone").catch(() => {});
    // The recording UI reads mic state via ort:getMicStatus (on toggle / on
    // re-mount), so there is no separate push to the content script.
    notifyPopup("popup:mic-status", { status: false });
  });
  onMessage("ort:unmute-microphone", () => {
    micStatus = "on";
    void sendMessage("offscr:unmute-microphone").catch(() => {});
    notifyPopup("popup:mic-status", { status: true });
  });

  let saving: Promise<unknown> | null = null;
  onMessage("ort:save-spot", ({ data }) => {
    const result = saveSpot(data.spot);
    saving = result.catch(() => {});
    return result;
  });

  /**
   * Create the Spot and hand the upload to the offscreen document. Nothing is
   * dropped until the Spot exists, so a failure here can simply be retried
   * from the save dialog.
   */
  async function saveSpot(meta: SpotMeta): Promise<SaveResult> {
    const spot = await getPending();
    if (!spot) {
      return { ok: false, error: "The recording is no longer available" };
    }
    const settings = await settingsStore.getValue();
    settingsCache = settings;
    if (!(await refreshToken())) {
      return { ok: false, error: "Log in to OpenReplay, then save again" };
    }
    // checked first: every retry past this point would create one more Spot
    const { hasVideo } = await sendMessage("offscr:check-status").catch(() => ({
      hasVideo: false,
    }));
    if (!hasVideo) {
      return { ok: false, error: "The recorded video is no longer available" };
    }

    const crop = meta.crop ?? null;
    const onVideo = <T extends { time: number }>(events: T[]): T[] =>
      toVideoClock(events, spot.startTs, spot.pauses, crop);
    const vendor = await browser.runtime.getPlatformInfo();
    const mobData = {
      clicks: onVideo(spot.clicks),
      logs: onVideo(spot.logs),
      network: onVideo(spot.network),
      locations: onVideo(spot.locations),
      startTs: spot.startTs,
      resolution: meta.resolution,
      browserVersion: meta.browserVersion,
      platform: `${vendor.os} ${vendor.arch}`,
    };

    const ingestUrl = safeApiUrl(settings.ingestPoint);
    let created: { id?: string; mobURL?: string; videoURL?: string };
    try {
      const resp = await fetch(`${ingestUrl}/spot/v1/spots`, {
        method: "POST",
        body: JSON.stringify({
          name: meta.name,
          comment: meta.comment,
          preview: meta.preview,
          duration: crop ? crop[1] - crop[0] : spot.duration,
          crop,
          vitals: spot.vitals,
        }),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwtToken}`,
          "Ext-Version": VER,
        },
      });
      if (resp.status === 401 || resp.status === 403) {
        setJWTToken("");
        return { ok: false, error: "Log in to OpenReplay, then save again" };
      }
      if (!resp.ok) {
        return {
          ok: false,
          error: `Couldn't create the Spot (${resp.status})`,
        };
      }
      created = await resp.json();
    } catch (e) {
      console.error(e);
      return { ok: false, error: "Couldn't reach OpenReplay, try again" };
    }
    if (!created?.id || !created.mobURL || !created.videoURL) {
      return { ok: false, error: "Couldn't create the Spot" };
    }

    const viewUrl = `${webappUrl(settings.ingestPoint)}/view-spot/${created.id}`;
    const accepted = await sendMessage("offscr:upload", {
      videoURL: created.videoURL,
      mobURL: created.mobURL,
      mob: JSON.stringify(mobData),
      doneURL: `${ingestUrl}/spot/v1/spots/${created.id}/uploaded`,
      token: jwtToken,
      // echoed back with the result: this worker may not live that long
      ctx: { viewUrl, focus: settings.openInNewTab, tabId: spot.tabId },
    }).catch(() => false);
    if (!accepted) {
      return { ok: false, error: "The recorded video is no longer available" };
    }

    await setPending(null);
    await resetRecState();
    // copied now, while the click on Save still counts as a user gesture
    void pushToTab("content:spot-saved", { url: viewUrl }, spot.tabId);
    return { ok: true };
  }

  onMessage("offscr:renew-token", async ({ data }) => {
    const stored = await jwtTokenStore.getValue();
    await refreshToken(stored === data.rejected);
    // the user may have moved to another instance since the upload began
    const { ingestPoint } = await settingsStore.getValue();
    return data.url.startsWith(`${safeApiUrl(ingestPoint)}/`) ? jwtToken : "";
  });

  onMessage("offscr:upload-result", ({ data }) => {
    const { ok, error, retrying, ctx } = data;
    if (!ok) {
      const message = retrying
        ? "Uploading your Spot failed, still trying…"
        : `Error uploading Spot: ${error ?? "unknown error"}`;
      void pushToTab("notif:display", { message }, ctx.tabId);
      return;
    }
    void browser.tabs.create({ url: ctx.viewUrl, active: ctx.focus });
  });

  /**
   * The offscreen document holds the recorder and the recorded video, so it is
   * only ever created when missing: this worker restarts all the time.
   */
  let creatingOffscreen: Promise<void> | null = null;
  function ensureOffscreenDocument(): Promise<void> {
    creatingOffscreen ??= (async () => {
      const existing = await browser.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
      });
      if (existing.length) return;
      try {
        await browser.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["DISPLAY_MEDIA", "USER_MEDIA", "BLOBS", "AUDIO_PLAYBACK"],
          justification: "Recording from chrome.tabCapture API",
        });
      } catch (e) {
        console.error("Spot: can't create new offscreen document", e);
      }
    })().finally(() => {
      creatingOffscreen = null;
    });
    return creatingOffscreen;
  }

  browser.runtime.setUninstallURL("https://forms.gle/sMo8da2AvrPg5o7YA");

  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    if (reason === "install") {
      await browser.tabs.create({
        url: "https://openreplay.com/platform/spot/welcome?ref=extension",
        active: true,
      });
    }
    // Restore the content script into already-open tabs after install/update.
    for (const tab of await browser.tabs.query({})) {
      if (!tab.id || tab.url?.match(/(chrome|chrome-extension):\/\//gi))
        continue;
      await reinjectContent(tab.id);
    }
  });

  // Rehydrate the in-memory caches whenever the worker (re)starts.
  void settingsStore.getValue().then((s) => {
    settingsCache = s;
    if (!settingsCache) {
      settingsCache = DEFAULT_SETTINGS;
      void settingsStore.setValue(DEFAULT_SETTINGS);
    }
  });
  void checkTokenValidity();
  void ensureOffscreenDocument();
});
