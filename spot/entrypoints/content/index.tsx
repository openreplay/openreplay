import { render } from "solid-js/web";
import {
  startLocationRecording,
  stopLocationRecording,
  startClickRecording,
  stopClickRecording,
} from "./eventTrackers";
import ControlsBox from "~/entrypoints/content/ControlsBox";
import { sendMessage, onMessage, removeAllListeners } from "~/utils/messaging";
import type { SaveResult } from "~/utils/messaging";
import { pageMessages } from "~/utils/pageMessages";
import { getChromeFullVersion } from "./utils";
import "./style.css";
import "~/assets/main.css";

export default defineContentScript({
  matches: ["*://*/*"],
  cssInjectionMode: "ui",

  async main(ctx) {
    if (!ctx.isValid) {
      console.error("Spot: context is invalidated on mount");
      return;
    }
    const ui = await createShadowRootUi(ctx, {
      name: "spot-ui",
      inheritStyles: true,
      position: "inline",
      anchor: "body",
      append: "first",
      onMount: (container, s, host) => {
        Object.assign(host.style, { visibility: "visible", display: "block" });
        return render(
          () => (
            <ControlsBox
              getMicStatus={getMicStatus}
              pause={pause}
              resume={resume}
              stop={stop}
              getVideoData={getVideoData}
              onClose={onClose}
              getClockStart={getClockStart}
              muteMic={muteMic}
              unmuteMic={unmuteMic}
              getInitState={() => recState}
              callRecording={countEnd}
              onRestart={onRestart}
              getErrorEvents={getErrorEvents}
              getAudioPerm={getAudioPerm}
              registerStop={registerStop}
            />
          ),
          container,
        );
      },
      onRemove: (unmount) => {
        unmount?.();
      },
    });
    // injected again meanwhile: only the newest copy may answer
    if (!ctx.isValid) return;
    ctx.onInvalidated(() => {
      teardown();
      removeAllListeners();
    });

    // 0 = no perm, 1 = muted, 2 = unmuted
    type AudioPermState = 0 | 1 | 2;
    let audioPerm: AudioPermState = 0;
    const getAudioPerm = (): AudioPermState => audioPerm;
    const { webapp, injected, notifications } = pageMessages;
    let clockStart = 0;
    type UiState = "stopped" | "count" | "recording" | "paused";
    let recState: UiState = "stopped";
    const getClockStart = () => clockStart;

    // The worker holds the recording's buffers and sleeps after 30s without
    // events, so it hears from the UI for as long as the UI is up.
    let keepAlive: ReturnType<typeof setInterval> | null = null;
    let reattach: ReturnType<typeof setInterval> | null = null;
    const mountUi = () => {
      if (ui.mounted) ui.remove();
      ui.mount();
      keepAlive ??= setInterval(() => {
        void sendMessage("ort:keepalive").catch(() => {});
      }, 10_000);
      // sites that swap <body> on navigation (Turbo, htmx) drop the UI with it
      reattach ??= setInterval(() => {
        if (!ui.shadowHost.isConnected) document.body?.prepend(ui.shadowHost);
      }, 500);
    };
    // The recording controls hand over their stop action while they are up, so
    // a stop asked for from outside either runs it or is known not to have.
    let stopFromUi: (() => void) | null = null;
    let stopOnMount = false;
    // from stop until the UI is gone: a late "start" must not remount over
    // the save dialog
    let finishing = false;
    const registerStop = (fn: (() => void) | null) => {
      stopFromUi = fn;
      if (fn && stopOnMount) {
        stopOnMount = false;
        fn();
      }
    };
    /** Stop every capture hook in the page and take the UI down. */
    const teardown = () => {
      stopFromUi = null;
      stopOnMount = false;
      finishing = false;
      stopClickRecording();
      stopLocationRecording();
      stopConsoleTracking();
      stopNetworkTracking();
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = null;
      if (reattach) clearInterval(reattach);
      reattach = null;
      recState = "stopped";
      ui.remove();
    };
    const notify = (message: string) =>
      window.postMessage({ type: notifications.display, message }, "*");

    let data: Record<string, any> | null = null;
    const videoChunks: string[] = [];
    let chunksReady = false;

    const getMicStatus = async (): Promise<boolean> => {
      const r = await sendMessage("ort:getMicStatus").catch(() => ({
        micStatus: false,
      }));
      return r.micStatus;
    };

    const getErrorEvents = async () => {
      return await sendMessage("ort:get-error-events").catch(() => []);
    };

    /** The video `stop` collected; handed over once, it is tens of MB. */
    const getVideoData = async (): Promise<any> => {
      const video = data;
      data = null;
      videoChunks.length = 0;
      chunksReady = false;
      return video;
    };

    /** Resolves to whether there is a video to show in the save dialog. */
    const stop = async (): Promise<boolean> => {
      finishing = true;
      recState = "stopped";
      stopClickRecording();
      stopLocationRecording();
      stopConsoleTracking();
      stopNetworkTracking();
      videoChunks.length = 0;
      chunksReady = false;
      data = null;
      const result = await sendMessage("ort:stop").catch(() => ({
        status: "error",
      }));
      const received =
        result.status === "ok" &&
        (await new Promise<boolean>((res) => {
          const startTime = Date.now();
          const interval = setInterval(() => {
            if (chunksReady) {
              data = Object.assign({}, result, {
                base64data: videoChunks.concat([]),
              });
              clearInterval(interval);
              res(true);
            } else if (Date.now() - startTime > 1000 * 60) {
              console.error("Spot: timed out waiting for video data");
              clearInterval(interval);
              res(false);
            }
          }, 100);
        }));
      if (!received) {
        // the worker already dropped a recording that has no video
        if (result.status === "ok") void sendMessage("ort:discard").catch(() => {});
        teardown();
        notify(
          result.status === "empty"
            ? "Nothing was recorded, please try again"
            : "Couldn't finish the recording, please try again",
        );
      }
      return received;
    };

    const pause = () => {
      if (recState !== "recording") return;
      recState = "paused";
      void sendMessage("ort:pause").catch(() => {});
    };
    const resume = () => {
      if (recState !== "paused") return;
      recState = "recording";
      void sendMessage("ort:resume").catch(() => {});
    };
    const muteMic = () => {
      void sendMessage("ort:mute-microphone").catch(() => {});
    };
    const unmuteMic = () => {
      void sendMessage("ort:unmute-microphone").catch(() => {});
    };

    const onClose = async (
      save: boolean,
      spotObj?: {
        name?: string;
        comment?: string;
        useHook?: boolean;
        thumbnail?: string;
        crop?: [number, number];
      },
    ): Promise<SaveResult> => {
      if (!save || !spotObj) {
        void sendMessage("ort:discard").catch(() => {});
        teardown();
        return { ok: true };
      }
      const { name, comment, useHook, thumbnail, crop } = spotObj;
      const resolution = `${window.screen.width}x${window.screen.height}`;
      const browserVersion = getChromeFullVersion();
      const spot = {
        name,
        comment,
        useHook,
        preview: thumbnail,
        resolution,
        browserVersion,
        crop,
      };

      const result = await sendMessage("ort:save-spot", { spot }).catch(
        (e): SaveResult => {
          console.error(e);
          return { ok: false, error: "Couldn't reach the extension, try again" };
        },
      );
      // on failure the dialog stays up with the recording, to be saved again
      if (result.ok) teardown();
      return result;
    };

    ctx.addEventListener(window, "message", async (event) => {
      // Every peer on this channel (the OpenReplay app, injected.js) posts from
      // this same window, so anything arriving from a frame, an opener or
      // another window is a spoof attempt and gets dropped.
      if (event.source !== window) return;
      if (!event.data || typeof event.data !== "object") return;
      if (event.data.type === webapp.ping) {
        window.postMessage({ type: webapp.pong }, "*");
      }
      if (event.data.type === webapp.token) {
        // The background checks this tab's real origin against the configured
        // ingest point, so a token is only acked once it was actually accepted.
        const accepted = await sendMessage("ort:login-token", {
          token: event.data.token,
        }).catch(() => false);
        if (accepted) {
          window.postMessage({ type: webapp.logged }, "*");
        }
      }
      if (event.data.type === webapp.invalidate) {
        void sendMessage("ort:invalidate-token").catch(() => {});
      }
      if (event.data.type === injected.bumpLogs) {
        void sendMessage("ort:bump-logs", { logs: event.data.logs }).catch(
          () => {},
        );
      }
      if (event.data.type === injected.bumpNetwork) {
        void sendMessage("ort:bump-network", { event: event.data.event }).catch(
          () => {},
        );
      }
    });

    let scriptInjected = false;
    function injectScript() {
      if (scriptInjected) return;
      scriptInjected = true;
      const scriptEl = document.createElement("script");
      scriptEl.src = browser.runtime.getURL("/injected.js");
      document.head.appendChild(scriptEl);
    }
    // the injected script needs a moment to load before it can be told to
    // start; a stop that comes first has to call the start off
    let consoleStart: ReturnType<typeof setTimeout> | null = null;
    let networkStart: ReturnType<typeof setTimeout> | null = null;
    function startConsoleTracking() {
      injectScript();
      if (consoleStart) clearTimeout(consoleStart);
      consoleStart = setTimeout(() => {
        consoleStart = null;
        window.postMessage({ type: injected.consoleStart });
      }, 100);
    }
    function startNetworkTracking() {
      injectScript();
      if (networkStart) clearTimeout(networkStart);
      networkStart = setTimeout(() => {
        networkStart = null;
        window.postMessage({ type: injected.networkStart });
      }, 100);
    }
    function stopConsoleTracking() {
      if (consoleStart) clearTimeout(consoleStart);
      consoleStart = null;
      if (scriptInjected) window.postMessage({ type: injected.consoleStop });
    }
    function stopNetworkTracking() {
      if (networkStart) clearTimeout(networkStart);
      networkStart = null;
      if (scriptInjected) window.postMessage({ type: injected.networkStop });
    }

    function onRestart() {
      teardown();
      void sendMessage("ort:restart").catch(() => {});
    }

    function mountNotifications() {
      const scriptEl = document.createElement("script");
      scriptEl.src = browser.runtime.getURL("/notifications.js");
      document.head.appendChild(scriptEl);
    }
    mountNotifications();

    let onEndObj: { area?: "tab" | "desktop"; mic?: boolean; audioId?: string } =
      {};
    async function countEnd(): Promise<boolean> {
      const r = await sendMessage("ort:countend", {
        area: onEndObj.area as "tab" | "desktop",
        mic: Boolean(onEndObj.mic),
        audioId: onEndObj.audioId ?? "",
      }).catch(() => false);
      onEndObj = {};
      return r;
    }

    onMessage("content:mount", ({ data: msg }) => {
      if (recState === "count") return;
      finishing = false;
      recState = "count";
      onEndObj = { area: msg.area, mic: msg.mic, audioId: msg.audioId };
      audioPerm = msg.audioPerm;
      mountUi();
    });

    onMessage("content:start", ({ data: msg }) => {
      if (finishing) return;
      if (recState !== "recording" && recState !== "paused") {
        clockStart = msg.time;
        recState = msg.state === "paused" ? "paused" : "recording";
        // a capture that has already ended has nothing left to collect
        if (msg.state !== "finished") {
          startClickRecording();
          startLocationRecording();
          if (msg.withConsole) startConsoleTracking();
          if (msg.withNetwork) startNetworkTracking();
        }
        void sendMessage("ort:started").catch(() => {});
        if (msg.shouldMount) mountUi();
      }
      // the capture ended while no tab could show the UI: go on to saving
      if (msg.state === "finished") {
        if (stopFromUi) stopFromUi();
        else stopOnMount = true;
      }
    });

    onMessage("notif:display", ({ data: msg }) => notify(msg.message));

    onMessage("content:unmount", () => teardown());

    onMessage("content:video-chunk", ({ data: msg }) => {
      videoChunks[msg.index] = msg.data;
      if (msg.total === msg.index + 1) chunksReady = true;
    });

    onMessage("content:spot-saved", ({ data: msg }) => {
      window.postMessage({ type: notifications.copy, url: msg.url }, "*");
    });

    onMessage("content:stop", () => {
      if (!stopFromUi) return false;
      stopFromUi();
      return true;
    });
  },
});
