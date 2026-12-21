import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const CONFIG_DIR = path.join(os.homedir(), ".openreplay-mcp");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

// Project interface
export interface Project {
  projectId: string;
  name: string;
}

// Mob-file URLs this server itself minted (from the /replay endpoint).
// `_fetch_mob_file` will only fetch URLs present here, so the UI can never
// steer the server at an arbitrary host. Bounded so a long session doesn't
// grow it without limit; signed URLs expire anyway.
const MOB_URL_ALLOWLIST_MAX = 256;
const mobUrlAllowlist = new Set<string>();

export function allowMobUrls(urls: string[]) {
  for (const url of urls) {
    if (mobUrlAllowlist.size >= MOB_URL_ALLOWLIST_MAX) {
      // Drop the oldest entry (insertion-ordered Set)
      const oldest = mobUrlAllowlist.values().next().value;
      if (oldest !== undefined) mobUrlAllowlist.delete(oldest);
    }
    mobUrlAllowlist.add(url);
  }
}

export function isMobUrlAllowed(url: string): boolean {
  return mobUrlAllowlist.has(url);
}

// Login polls in flight. Each has its own controller, so a widget poll and a
// model poll don't cancel each other; switching instance, signing out and
// shutdown stop them all.
const pollControllers = new Set<AbortController>();

export function createPollAbortController(): AbortController {
  const controller = new AbortController();
  pollControllers.add(controller);
  return controller;
}

export function releasePollAbortController(controller: AbortController) {
  pollControllers.delete(controller);
}

export function abortAllPolls() {
  for (const controller of pollControllers) controller.abort();
  pollControllers.clear();
}

// One URL only — the OpenReplay instance the user types into their browser
// (e.g. https://app.openreplay.com for SaaS)
// The API base is derived from this in lib/api.ts.
//
// Supplied by the launcher via OPENREPLAY_URL (Claude Desktop user_config).
// Legacy: OPENREPLAY_BACKEND_URL is still accepted so existing configs don't
// break. When set, env wins over disk on every launch.
const ENV_APP_URL_RAW =
  process.env.OPENREPLAY_URL ||
  process.env.OPENREPLAY_BACKEND_URL ||
  null;

// Guard against a launcher passing an unresolved template (e.g. the literal
// "${user_config.app_url}") or any other non-http value — fall back to the
// SaaS default in that case.
const ENV_APP_URL =
  ENV_APP_URL_RAW && /^https?:\/\//.test(ENV_APP_URL_RAW) ? ENV_APP_URL_RAW : null;

const DEFAULT_URL = "https://app.openreplay.com";

// A token for service accounts and headless setups, given by the launcher
// (manifest user_config `token`) rather than through a tool argument. Never
// written to disk. It belongs to the instance the launcher names, so it is only
// used together with OPENREPLAY_URL: with the URL from disk it would follow
// whatever instance was last saved there (log_out with appUrl saves one).
const ENV_TOKEN_RAW = (process.env.OPENREPLAY_TOKEN || "").trim();
const ENV_TOKEN = ENV_TOKEN_RAW && !ENV_TOKEN_RAW.includes("${") ? ENV_TOKEN_RAW : null;
// Remembers "the user logged in in the browser over this env token" without storing it.
const ENV_TOKEN_ID = ENV_TOKEN ? crypto.createHash("sha256").update(ENV_TOKEN).digest("hex").slice(0, 16) : null;

// In-memory state for configuration and authentication
export const state = {
  clientId: null as string | null,
  appUrl: ENV_APP_URL || DEFAULT_URL,
  jwt: null as string | null,
  userData: null as any,
  projects: [] as Project[],
  projectFilters: {} as Record<string, any>,
  // Project the last successful call used; tools fall back to it when none is named.
  lastProjectId: null as string | null,
  // Logins started by log_in and not finished yet, newest last (the
  // model and the widget can each have one out). Not persisted — short-lived.
  pendingAuthCodes: [] as string[],
  // Bumped by every sign-out and instance switch. A login that started under
  // an earlier value was cancelled while it waited on the network.
  authEpoch: 0,
  // The account plan's feature keys (`/account` -> plan.features), which decide
  // whether the Smart Issues / Smart Tests tools are listed. null = not known
  // yet for this instance. Persisted so a restart lists the same tools.
  planFeatures: null as string[] | null,
  // The token came from OPENREPLAY_TOKEN; it is not persisted.
  tokenFromEnv: false,
  // While the env token is in use, the browser login saved on disk, written back as is.
  savedLogin: null as { jwt: string; userData: any } | null,
  // ENV_TOKEN_ID of an env token the user replaced with a browser login: that
  // login is used on later starts until the env token changes.
  envTokenReplaced: null as string | null,
};

const MAX_PENDING_LOGINS = 3;

export function addPendingAuthCode(code: string) {
  state.pendingAuthCodes = [...state.pendingAuthCodes, code].slice(-MAX_PENDING_LOGINS);
}

export function dropPendingAuthCode(code: string) {
  state.pendingAuthCodes = state.pendingAuthCodes.filter((c) => c !== code);
}

// Projects and filter definitions belong to one instance and account; anything
// that switches either must drop them, or lookups resolve against the old one.
export function clearInstanceCaches() {
  state.projects = [];
  state.projectFilters = {};
}

function normalizeUrl(raw: string): string {
  try {
    return new URL(raw).href.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

// Point the server at another instance. A JWT is only valid for the instance
// that minted it, so switching drops it (as loadPersistedState does on launch)
// rather than sending it to the new host. Returns whether the URL changed.
export async function setAppUrl(appUrl: string): Promise<boolean> {
  if (normalizeUrl(appUrl) === normalizeUrl(state.appUrl)) return false;
  console.error(`[SERVER] setAppUrl ${state.appUrl} -> ${appUrl}`);
  state.appUrl = appUrl;
  state.jwt = null;
  state.userData = null;
  state.lastProjectId = null;
  state.pendingAuthCodes = [];
  state.planFeatures = null;
  state.tokenFromEnv = false;
  state.savedLogin = null;
  state.authEpoch++;
  // A poll still running would hand the old instance's token to the new one.
  abortAllPolls();
  clearInstanceCaches();
  await savePersistedState();
  return true;
}

export async function setLastProject(projectId: string) {
  if (state.lastProjectId === projectId) return;
  state.lastProjectId = projectId;
  await savePersistedState();
}

// Load persisted state from disk
export async function loadPersistedState() {
  let diskAppUrl: string | undefined;
  try {
    const data = await fs.readFile(CONFIG_FILE, "utf-8");
    const config = JSON.parse(data);
    state.clientId = config.clientId || null;

    // Accept both the new `appUrl` and legacy `backendUrl`/`frontendUrl` from disk.
    // If env supplied a URL, env always wins; if it differs from disk, the persisted
    // JWT was minted against a different instance — drop it.
    diskAppUrl =
      config.appUrl || config.frontendUrl || config.backendUrl;

    if (!ENV_APP_URL && diskAppUrl) {
      state.appUrl = diskAppUrl;
    }

    const launcherOverrodeUrl =
      ENV_APP_URL && diskAppUrl && diskAppUrl !== ENV_APP_URL;

    if (launcherOverrodeUrl) {
      console.error(
        `[SERVER] Launcher URL differs from persisted (env=${ENV_APP_URL} disk=${diskAppUrl}); ` +
        `discarding stored JWT`
      );
    } else {
      state.lastProjectId = config.lastProjectId || null;
      state.planFeatures = Array.isArray(config.planFeatures) ? config.planFeatures : null;
      state.envTokenReplaced = typeof config.envTokenReplaced === "string" ? config.envTokenReplaced : null;
      if (config.jwt) {
        state.jwt = config.jwt;
        state.userData = config.userData || null;
        console.error("[SERVER] Loaded persisted authentication from disk");
      }
    }
  } catch (err) {
    // File doesn't exist or is invalid - that's fine
    console.error("[SERVER] No persisted state found (first run or token expired)");
  }

  // One line, so the host's per-chunk timestamp covers all of it.
  console.error(
    `[SERVER] startup pid=${process.pid} env=${JSON.stringify(process.env.OPENREPLAY_URL)} ` +
    `accepted=${!!ENV_APP_URL} disk=${diskAppUrl ?? "-"} appUrl=${state.appUrl}`
  );

  if (ENV_TOKEN && !ENV_APP_URL) {
    console.error("[SERVER] OPENREPLAY_TOKEN ignored: it is only used with OPENREPLAY_URL, the instance it belongs to");
  } else if (ENV_TOKEN && state.envTokenReplaced === ENV_TOKEN_ID && state.jwt) {
    console.error("[SERVER] Keeping the browser login that replaced the OPENREPLAY_TOKEN token");
  } else if (ENV_TOKEN) {
    if (state.jwt) state.savedLogin = { jwt: state.jwt, userData: state.userData };
    state.jwt = ENV_TOKEN;
    state.userData = { authenticated: true };
    state.tokenFromEnv = true;
    console.error("[SERVER] Using the token from OPENREPLAY_TOKEN");
  }

  // Generate and persist a client_id if one doesn't exist yet
  if (!state.clientId) {
    state.clientId = crypto.randomUUID();
    await savePersistedState();
    console.error(`[SERVER] Generated new client_id: ${state.clientId}`);
  }
}

// Save state to disk. Saves run one after another and replace the file in one
// step: two overlapping writes of different lengths left a file that no longer
// parsed, and the next launch then dropped the token and the instance URL.
let saveQueue: Promise<void> = Promise.resolve();

export function savePersistedState(): Promise<void> {
  saveQueue = saveQueue.then(writeConfig);
  return saveQueue;
}

async function writeConfig() {
  const tmpFile = `${CONFIG_FILE}.${process.pid}.tmp`;
  try {
    // The config file holds the JWT — keep the directory and file owner-only.
    await fs.mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      tmpFile,
      JSON.stringify({
        clientId: state.clientId,
        jwt: state.tokenFromEnv ? state.savedLogin?.jwt ?? null : state.jwt,
        appUrl: state.appUrl,
        userData: state.tokenFromEnv ? state.savedLogin?.userData ?? null : state.userData,
        lastProjectId: state.lastProjectId,
        planFeatures: state.planFeatures,
        envTokenReplaced: state.envTokenReplaced,
      }, null, 2),
      { mode: 0o600 }
    );
    await fs.rename(tmpFile, CONFIG_FILE);
    console.error("[SERVER] Saved authentication to disk");
  } catch (err) {
    console.error("[SERVER] Failed to save state:", err);
    await fs.unlink(tmpFile).catch(() => {});
  }
}

// A browser login while an env token is configured replaces it, also on later starts.
export function noteBrowserLogin() {
  state.tokenFromEnv = false;
  state.savedLogin = null;
  if (ENV_TOKEN_ID) state.envTokenReplaced = ENV_TOKEN_ID;
}

// Generate a random auth code for browser-based login
export function generateAuthCode(): string {
  return crypto.randomBytes(32).toString("hex");
}

// Validate and normalize a user/model-supplied OpenReplay instance URL.
// Only https URLs are accepted — the value flows into authorize URLs and API
// requests, so a non-http(s) or malformed value must be rejected at the source.
export function assertHttpsUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (u.protocol !== "https:") {
    throw new Error(`OpenReplay URL must use https (got "${u.protocol}//" in ${raw})`);
  }
  return u.toString().replace(/\/+$/, "");
}

// Sign out but keep the instance URL and client id: dropping the file would
// send a self-hosted setup back to the SaaS default on the next launch.
export async function signOut() {
  state.jwt = null;
  state.tokenFromEnv = false;
  state.savedLogin = null;
  // The configured token applies again on the next start.
  state.envTokenReplaced = null;
  state.userData = null;
  state.pendingAuthCodes = [];
  state.lastProjectId = null;
  state.planFeatures = null;
  state.authEpoch++;
  abortAllPolls();
  clearInstanceCaches();
  await savePersistedState();
}
