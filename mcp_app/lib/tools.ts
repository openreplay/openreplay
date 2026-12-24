import { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import net from "node:net";
import dns from "node:dns/promises";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { state, signOut, setAppUrl, generateAuthCode, assertHttpsUrl, allowMobUrls, isMobUrlAllowed, addPendingAuthCode, dropPendingAuthCode } from "./state.js";
import { makeApiRequest, fetchRecentSessions, fetchProjects, fetchSessionReplay, fetchSessionEvents, fetchSessionsTimeseries, fetchPathAnalysis, fetchWebVitals, fetchTableData, fetchFunnel, resolveFilters, inScope, resolveFunnelSteps, parseDateRange, describeRange, resolveSiteId, projectName, DAY_MS, getOrFetchFilters, fetchEvents, fetchUsers, fetchUser, fetchUserActivity, pollForAuth, storeLogin, loginStillWanted, createCard, fetchCard, fetchDashboards, addCardToDashboard, timeseriesCard, tableCard, funnelCard, pathAnalysisCard, webVitalsCard, type Card, type FunnelStepInput } from "./api.js";
import { errorResult, describeError, UsageError } from "./errors.js";
import { APP_VERSION } from "./version.js";
import { buildTimeline, timelineLine, formatOffset, parseOffset } from "./sessionDigest.js";
import {
  NoArgsSchema,
  LogInSchema,
  LogOutSchema,
  ReadApiSchema,
  GetSessionDetailsSchema,
  ViewRecentSessionsSchema,
  ViewChartSchema,
  ViewUserJourneySchema,
  ViewWebVitalsSchema,
  ViewFunnelSchema,
  ViewSessionReplaySchema,
  GetAvailableFiltersSchema,
  ListEventsSchema,
  ListUsersSchema,
  GetUserSchema,
  SearchLogsSchema,
  GetLogLinesSchema,
  SearchDocsSchema,
  RefreshReplayUrlsSchema,
  FetchUrlSchema,
  FetchMobChunkSchema,
  WidgetDataSchema,
  ListSmartIssuesSchema,
  GetSmartIssueSchema,
  ListSmartTestsSchema,
  GetSmartTestSchema,
  ListSmartTestRunsSchema,
  GetSmartTestRunSchema,
  RunSmartTestSchema,
  SaveCardSchema,
  AddCardToDashboardSchema,
  type SAVABLE_VIEWS,
} from "./schemas.js";
import { scoped, applyScope, refreshPlanFeatures, isListed, offered } from "./toolsets.js";
import { buildLogsFilter, searchLogs, fetchLogsHistogram, fetchLogsFacets, fetchLogValues, summarizeHistogram, summarizeFacets, logsPageUrl, widgetLines, detailLines, digestLogs, fetchLogLines, lineUrl, MAX_LINE_IDS, packCursor, unpackCursor, topValues, TOP_VALUE_CHARS, LOG_TEXT_NOTE } from "./logs.js";
import { fetchSmartIssues, fetchSmartIssue, fetchSmartTests, fetchSmartTest, fetchSmartTestRuns, fetchSmartTestRun, triggerSmartTestRun } from "./agents.js";

// Format timestamp for chart x-axis labels based on time range
function formatChartTimestamp(ts: number, rangeHours: number): string {
  const d = new Date(ts);
  if (rangeHours <= 48) {
    // Show hours: "Feb 18, 14:00"
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" }) +
      ", " + d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  if (rangeHours <= 24 * 30) {
    // Show days: "Feb 18"
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  // Show month/day for longer ranges: "Feb 18"
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// The backend drops empty timeseries buckets. Rebuild the requested grid and
// zero-fill the holes, as the frontend's fillTimeseriesGaps does.
function fillTimeseriesGaps(points: any[], start: number, end: number, density: number): any[] {
  if (density < 2 || end <= start || points.length >= density) return points;
  const step = Math.floor((end - start) / density);
  if (step <= 0) return points;

  const seriesKeys = new Set<string>();
  for (const point of points) {
    for (const key of Object.keys(point)) if (key !== "timestamp") seriesKeys.add(key);
  }

  const bySlot = new Map<number, any>();
  for (const point of points) {
    const slot = Math.min(Math.max(Math.round((point.timestamp - start) / step), 0), density - 1);
    // two points in one slot: the response isn't on this grid, leave it be
    if (bySlot.has(slot)) return points;
    bySlot.set(slot, point);
  }

  return Array.from({ length: density }, (_, i) => {
    const point = bySlot.get(i);
    if (point) return point;
    const empty: any = { timestamp: start + i * step };
    for (const key of seriesKeys) empty[key] = 0;
    return empty;
  });
}

// In-memory cache for the OpenReplay docs index (llms-full.txt).
// File is small (~40 KB) and updates infrequently, so a 12h TTL is plenty.
// Overridable so the e2e test can serve the index itself.
const DOCS_INDEX_URL = process.env.OPENREPLAY_DOCS_INDEX_URL || "https://docs.openreplay.com/llms-full.txt";
const DOCS_CACHE_TTL_MS = 60 * 60 * 12 * 1000;
let docsCache: { content: string; fetchedAt: number } | null = null;

async function getOpenReplayDocsIndex(): Promise<string> {
  const now = Date.now();
  if (docsCache && now - docsCache.fetchedAt < DOCS_CACHE_TTL_MS) {
    return docsCache.content;
  }
  // Not the user's instance: a failure here must not read as "can't reach OpenReplay".
  let content: string;
  try {
    const response = await fetch(DOCS_INDEX_URL, { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    content = await response.text();
  } catch (err) {
    throw new UsageError(
      `Could not load the OpenReplay documentation index (${err instanceof Error ? err.message : err}).`,
      "Retry once; otherwise point the user to https://docs.openreplay.com.",
      "docs_unavailable",
    );
  }
  docsCache = { content, fetchedAt: now };
  return content;
}

// Stop-words that produce noisy matches when queries are phrased as questions.
const DOCS_STOP_WORDS = new Set([
  "the", "and", "for", "what", "how", "are", "can", "with", "from", "this",
  "that", "does", "openreplay", "open", "replay", "use", "using", "you", "your",
]);

// Validate a mob-file URL before fetching it server-side.
//
// Mob files (replay recordings) are served from blob storage whose host differs
// from the configured OpenReplay instance, so the host can't be pinned to
// state.appUrl. Instead we only fetch URLs this server itself minted from the
// authenticated /replay endpoint (see allowMobUrls). That makes the UI unable
// to steer the fetch anywhere, whatever it passes.
function assertFetchableMobUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Invalid mob file URL: ${raw}`);
  }
  if (u.protocol !== "https:") {
    throw new Error("Mob file URL must use https");
  }
  if (!isMobUrlAllowed(u.toString())) {
    throw new Error(
      "Refusing to fetch a URL this server did not issue. Mob file URLs come from view_session_replay."
    );
  }
  return u.toString();
}

// IPv4/IPv6 ranges that must never be reachable through the CSS proxy.
function isPrivateAddress(addr: string): boolean {
  const family = net.isIP(addr);
  if (family === 4) {
    const [a, b] = addr.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0) return true; // 192.0.0.0/24 IETF protocol assignments
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
    if (a >= 224) return true; // multicast + reserved
    return false;
  }
  if (family === 6) {
    const lower = addr.toLowerCase();
    // IPv4-mapped (::ffff:10.0.0.1) — test the embedded address
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    // NAT64 64:ff9b::/96 (64:ff9b::a00:1 is 10.0.0.1) — test the embedded address
    const nat64 = lower.match(/^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/);
    if (nat64) {
      const hi = parseInt(nat64[1] ?? "0", 16);
      const lo = parseInt(nat64[2], 16);
      return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // Only global unicast 2000::/3 is public, minus Teredo 2001::/32 and 6to4 2002::/16 (embedded IPv4)
    const first = parseInt(lower.split(":")[0] || "0", 16);
    if (first < 0x2000 || first > 0x3fff) return true;
    return first === 0x2002 || /^2001:0*:/.test(lower);
  }
  return true;
}

// Validate a stylesheet URL before the server fetches it on the UI's behalf.
//
// These hrefs come out of the *recorded page*, so they are attacker-influenced
// by whoever's site was recorded. Require https and reject IP literals here;
// publicLookup rejects hostnames that resolve into private space.
function assertProxyableCssUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`Invalid stylesheet URL: ${raw}`);
  }
  if (u.protocol !== "https:") {
    throw new Error("Stylesheet URL must use https");
  }
  // Strip brackets from IPv6 literals (e.g. "[::1]") before testing.
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) !== 0) {
    throw new Error("Refusing to fetch a stylesheet from a raw IP address");
  }
  return u.toString();
}

// Runs as the socket's own lookup, so the addresses checked are the ones connected to
// (fetch() would resolve the name again after any earlier check).
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }).then(
    (resolved) => {
      if (resolved.length === 0 || resolved.some((r) => isPrivateAddress(r.address))) {
        callback(new Error(`Refusing to fetch a stylesheet from a non-public host: ${hostname}`), "");
      } else if (options.all) {
        callback(null, resolved);
      } else {
        callback(null, resolved[0].address, resolved[0].family);
      }
    },
    (err) => callback(err, ""),
  );
};

const MAX_MOB_FILE_BYTES = 128 * 1024 * 1024;

// Recordings go to the widget in pieces: hosts cap the size of one tool
// result, and a whole session base64'd into a single frame can exceed it.
const MOB_CHUNK_BYTES = 512 * 1024;
const MOB_CACHE_TTL_MS = 2 * 60_000;
const MOB_CACHE_MAX_ENTRIES = 3;

// Files being read, so each is downloaded once however many chunks it takes.
// An entry goes when its last chunk is served, when it ages out, or when a
// fourth file arrives.
const mobCache = new Map<string, { bytes: Promise<Uint8Array>; at: number }>();

function loadMobFile(url: string, fresh: boolean): Promise<Uint8Array> {
  const cached = mobCache.get(url);
  if (cached && !fresh && Date.now() - cached.at <= MOB_CACHE_TTL_MS) {
    cached.at = Date.now();
    return cached.bytes;
  }
  mobCache.delete(url);
  while (mobCache.size >= MOB_CACHE_MAX_ENTRIES) {
    mobCache.delete(mobCache.keys().next().value!);
  }
  const bytes = fetchCapped(url, MAX_MOB_FILE_BYTES);
  const entry = { bytes, at: Date.now() };
  mobCache.set(url, entry);
  const forget = () => {
    if (mobCache.get(url) === entry) mobCache.delete(url);
  };
  bytes.catch(forget);
  // An abandoned read must not hold the file in memory until the next one.
  const sweep = () => {
    if (mobCache.get(url) !== entry) return;
    if (Date.now() - entry.at > MOB_CACHE_TTL_MS) mobCache.delete(url);
    else setTimeout(sweep, MOB_CACHE_TTL_MS).unref();
  };
  setTimeout(sweep, MOB_CACHE_TTL_MS + 1_000).unref();
  return bytes;
}
const MAX_CSS_BYTES = 5 * 1024 * 1024;
const MAX_CSS_REDIRECTS = 5;
const CSS_TIMEOUT_MS = 20_000;

// the deadline covers connect, headers and body; aborting it errors the response stream
function getCss(url: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    https
      .get(
        url,
        {
          lookup: publicLookup,
          headers: { "user-agent": "node" },
          signal: AbortSignal.timeout(CSS_TIMEOUT_MS),
        },
        resolve,
      )
      .on("error", reject);
  });
}

// Redirects are followed here so every hop gets the same checks as the recorded URL.
async function fetchCss(url: string): Promise<Uint8Array> {
  for (let hop = 0; hop <= MAX_CSS_REDIRECTS; hop++) {
    const response = await getCss(assertProxyableCssUrl(url));
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url).toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new Error(`HTTP ${status}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_CSS_BYTES) {
        throw new Error(`Response too large: more than ${MAX_CSS_BYTES} bytes`);
      }
      chunks.push(chunk);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }
  throw new Error("Too many redirects");
}

// Fetch with a hard ceiling on the response body. Without this a single large
// (or hostile) response is base64-encoded straight into a JSON-RPC frame.
async function fetchCapped(url: string, maxBytes: number): Promise<Uint8Array> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Response too large: ${declared} bytes (max ${maxBytes})`);
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new Error(`Response too large: ${buffer.byteLength} bytes (max ${maxBytes})`);
  }
  return new Uint8Array(buffer);
}

// CSP connect-src for the UI resource. Derived from the configured instance so
// self-hosted deployments aren't pinned to the SaaS domain.
export function uiConnectDomains(): string[] {
  const domains = new Set<string>(["*.openreplay.com"]);
  try {
    const host = new URL(state.appUrl).hostname;
    domains.add(host);
    const parts = host.split(".");
    if (parts.length > 2) {
      domains.add(`*.${parts.slice(-2).join(".")}`);
    }
  } catch {
    // state.appUrl is validated on write; ignore anything unparseable
  }
  return Array.from(domains);
}

// Platforms the embedded engine can replay. Mobile recordings need
// IOSMessageManager and a video track, neither of which this app implements.
function isMobilePlatform(platform: unknown): boolean {
  return typeof platform === "string" && /ios|android/i.test(platform);
}

// What one result may put in the model's context. Over it, the longest array is
// cut and the result says so; the widget's share (_meta) is not counted.
export const MAX_RESULT_CHARS = 24_000;

// null fields are boilerplate to the model; leaving them out loses nothing.
const dropNulls = (_key: string, value: unknown) => (value === null ? undefined : value);

type Rec = Record<string, unknown>;
const isRecord = (v: unknown): v is Rec => !!v && typeof v === "object" && !Array.isArray(v);

// The largest array anywhere in the result (get_user's activity.events, a ranking's data.values).
function longestArray(node: Rec, path: string[] = []): { path: string[]; size: number } | undefined {
  let best: { path: string[]; size: number } | undefined;
  for (const [key, value] of Object.entries(node)) {
    const found = Array.isArray(value)
      ? { path: [...path, key], size: JSON.stringify(value, dropNulls)?.length ?? 0 }
      : isRecord(value) ? longestArray(value, [...path, key]) : undefined;
    if (found && (!best || found.size > best.size)) best = found;
  }
  return best;
}

const setIn = (node: Rec, path: string[], value: Rec): Rec =>
  path.length === 0 ? value : { ...node, [path[0]]: setIn(node[path[0]] as Rec, path.slice(1), value) };

export function fitResult(data: unknown, max = MAX_RESULT_CHARS, hint?: string): string {
  const text = JSON.stringify(data, dropNulls);
  if (text.length <= max || !isRecord(data)) return text;
  const found = longestArray(data);
  if (!found) return text;
  const parentPath = found.path.slice(0, -1);
  const key = found.path[found.path.length - 1];
  const record = parentPath.reduce((node, k) => node[k] as Rec, data);
  const items = record[key] as unknown[];
  const field = found.path.join(".");
  // A paged list cut here would make "next page" skip the rows that didn't fit,
  // so the page hints go and the way to page without gaps is a smaller limit.
  const paged = typeof record.limit === "number" || typeof record.page === "number" || "nextPage" in record;
  const withCut = (n: number) => {
    const { nextPage: _next, ...rest } = record;
    const cut = {
      ...(paged ? rest : record),
      [key]: items.slice(0, n),
      ...("returned" in record ? { returned: n } : {}),
    };
    return JSON.stringify({
      ...setIn(data, parentPath, cut),
      truncated: {
        field, returned: n, of: items.length,
        hint: hint ?? (paged
          ? `Only ${n} of these ${items.length} fit the context. To page through without gaps, ask again with limit ${Math.max(n, 1)}.`
          : "Cut to fit the context. Narrow the request (filters, period, limit)."),
      },
    }, dropNulls);
  };
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (withCut(mid).length <= max) lo = mid;
    else hi = mid - 1;
  }
  return withCut(lo);
}

const jsonResult = (data: unknown, meta?: Record<string, unknown>, cutHint?: string) => ({
  content: [{ type: "text" as const, text: fitResult(data, MAX_RESULT_CHARS, cutHint) }],
  ...(meta ? { _meta: meta } : {}),
});

// Funnels and web vitals read every event in their series as part of the card
// (a step, the measured page), so `filters` there may only narrow by attributes.
function eventFilterNames(resolved: any[]): string[] {
  return resolved.filter((f) => f.isEvent).map((f) => (f.isSegment ? `segment ${f.name}` : f.name));
}

// Every event in a funnel's series is a step, so an event filter would add one.
function assertFunnelFilters(resolved: any[]) {
  const eventNames = eventFilterNames(resolved);
  if (eventNames.length) {
    throw new UsageError(
      `In a funnel, events are steps, so these filters would add steps: ${eventNames.join(", ")}.`,
      "Put them in steps if they are steps; filters only take attributes (user, device, country, metadata, duration).",
      "unsupported_filter",
    );
  }
}

// The web vitals card measures one page: at most one event, a LOCATION (the frontend caps it at one).
function assertOnePage(resolved: any[]) {
  const events = resolved.filter((f) => f.isEvent);
  if (events.length > 1 || events.some((f) => f.name !== "LOCATION" || f.isSegment)) {
    throw new UsageError(
      `Web vitals are measured per page; these event filters can't narrow them: ${eventFilterNames(resolved).join(", ")}.`,
      "Pass at most one LOCATION filter (urlPath) for the page, plus attribute filters such as device, browser or country.",
      "unsupported_filter",
    );
  }
}

// Every tool is registered through these, so its listing follows lib/toolsets.ts.
const appTool = ((server: McpServer, name: string, config: any, cb: any) =>
  scoped(name, registerAppTool(server, name, config, cb))) as unknown as typeof registerAppTool;
const toolsOf = (server: McpServer) =>
  ((name: string, config: any, cb: any) => scoped(name, server.registerTool(name, config, cb))) as unknown as McpServer["registerTool"];

// Hints are set on every tool. Reads only touch the user's own OpenReplay
// instance, a closed world; the docs index and recorded pages' CSS are not.
// idempotentHint is only meaningful on writes (MCP spec), so reads leave it out.
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const READ_WEB = { ...READ, openWorldHint: true };
// save_card makes a new card on every call; adding a card a dashboard already has changes nothing.
const CREATE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const ADD = { ...CREATE, idempotentHint: true };

// Every handler goes through this, so whatever it throws reaches the model as
// the same {type:"error", code, error, nextStep} shape (lib/errors.ts).
function guard<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (err) {
      return errorResult(err);
    }
  };
}

type RangeArgs = { period?: string; startDate?: string; endDate?: string };
const rangeOf = (args: RangeArgs, defaultSpanMs: number) =>
  parseDateRange(args.startDate, args.endDate, defaultSpanMs, args.period);

const withWarnings = (warnings: string[]) => (warnings.length ? { warnings } : {});

const sessionLink = (siteId: string, sessionId: string) =>
  `${state.appUrl.replace(/\/+$/, "")}/${siteId}/session/${sessionId}`;
const cardLink = (siteId: string, metricId: number) =>
  `${state.appUrl.replace(/\/+$/, "")}/${siteId}/metrics/${metricId}`;
const dashboardLink = (siteId: string, dashboardId: number) =>
  `${state.appUrl.replace(/\/+$/, "")}/${siteId}/dashboard/${dashboardId}`;

// Signed recording URLs and the decryption key are for the widget only.
function replayFiles(replay: any) {
  const useDomUrls = !!replay.domURL?.length;
  const fileUrls: string[] = (useDomUrls ? replay.domURL : replay.mobsUrl) || [];
  allowMobUrls(fileUrls);
  return {
    fileUrls,
    startTs: replay.startTs,
    duration: replay.duration,
    fileKey: useDomUrls ? replay.fileKey : undefined,
    trackerVersion: replay.trackerVersion,
  };
}

function sessionSummary(siteId: string, sessionId: string, replay: any) {
  return {
    sessionId,
    siteId,
    user: replay.userId || replay.userAnonymousId || replay.userUuid || "Anonymous",
    startedAt: replay.startTs ? new Date(replay.startTs).toISOString() : undefined,
    duration: formatOffset(replay.duration ?? 0),
    durationMs: replay.duration,
    platform: replay.platform,
    browser: replay.userBrowser,
    os: replay.userOs,
    device: replay.userDeviceType || replay.userDevice,
    country: replay.userCountry,
    city: replay.userCity,
    pagesCount: replay.pagesCount,
    eventsCount: replay.eventsCount,
    errorsCount: replay.errorsCount,
    issueTypes: replay.issueTypes,
    metadata: replay.metadata && Object.keys(replay.metadata).length ? replay.metadata : undefined,
    live: replay.live || undefined,
    replayUrl: sessionLink(siteId, sessionId),
  };
}

// The user journey for view_user_journey and for the widget's _widget_data:
// what the model reads, and the nodes and links only the widget draws.
type JourneyArgs = { projectName?: string; period?: string; startDate?: string; endDate?: string; filters?: any[]; startPoint?: string };
async function journey(parsed: JourneyArgs) {
  const siteId = await resolveSiteId(parsed);
  const range = rangeOf(parsed, 7 * DAY_MS);
  const warnings: string[] = [];
  const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);

  let data = await fetchPathAnalysis(siteId, range.startTs, range.endTs, parsed.startPoint, resolvedFilters);

  // Unwrap new series format if present
  if (data?.series && typeof data.series === "object" && !data.nodes) {
    const firstSeries = Object.values(data.series)[0] as any;
    if (firstSeries?.nodes) data = firstSeries;
  }

  const nodes = data?.nodes || [];
  const links = data?.links || [];
  const startingNode = nodes.find((n: any) => n.startingNode);

  const dropLinks = links.filter((l: any) => {
    const target = nodes.find((n: any) => n.id === l.target);
    return target?.eventType === "DROP";
  }).sort((a: any, b: any) => b.sessionsCount - a.sessionsCount);

  const depth1Links = links.filter((l: any) => {
    const target = nodes.find((n: any) => n.id === l.target);
    return target && target.depth === 1 && target.eventType === "LOCATION";
  }).sort((a: any, b: any) => b.sessionsCount - a.sessionsCount);

  const topDestinations = depth1Links.slice(0, 5).map((l: any) => {
    const target = nodes.find((n: any) => n.id === l.target);
    return { path: target?.name, sessions: l.sessionsCount, percentage: l.value };
  });

  // Every node and link is for the widget; the model reads the biggest transitions.
  const nodeName = (id: unknown) => {
    const node = nodes.find((n: any) => n.id === id);
    return node ? (node.eventType === "DROP" ? "(exit)" : node.name) : String(id);
  };
  const topTransitions = [...links]
    .sort((a: any, b: any) => (b.sessionsCount ?? 0) - (a.sessionsCount ?? 0))
    .slice(0, 15)
    .map((l: any) => ({ from: nodeName(l.source), to: nodeName(l.target), sessions: l.sessionsCount, percentage: l.value }));

  return {
    data: {
      type: "user_journey",
      siteId,
      project: projectName(siteId),
      ...describeRange(range),
      startPoint: parsed.startPoint,
      summary: {
        startPoint: startingNode?.name || parsed.startPoint || "auto (most popular)",
        totalNodes: nodes.length,
        totalLinks: links.length,
        topDropOff: dropLinks[0] ? {
          sessions: dropLinks[0].sessionsCount,
          percentage: dropLinks[0].value,
        } : undefined,
        topDestinations,
      },
      ...withWarnings(warnings),
      topTransitions,
    },
    view: { nodes, links },
  };
}

// Register UI tools
// The card a view tool charts for the same arguments, with the same checks, so a
// saved card is what the user was shown (the builders are in lib/api.ts).
type SaveCardArgs = {
  view: (typeof SAVABLE_VIEWS)[number];
  filters?: any[];
  rankBy?: string;
  steps?: FunnelStepInput[];
  startPoint?: string;
};
const VIEW_ONLY = { rankBy: "view_chart", steps: "view_funnel", startPoint: "view_user_journey" } as const;

async function savableCard(siteId: string, args: SaveCardArgs, warnings: string[]): Promise<Card> {
  for (const [key, view] of Object.entries(VIEW_ONLY)) {
    if (args[key as keyof typeof VIEW_ONLY] !== undefined && args.view !== view) {
      throw new UsageError(`${key} is for ${view}, not ${args.view}.`, `Drop ${key}, or set view to ${view}.`);
    }
  }
  if (args.view === "view_funnel" && !args.steps) {
    throw new UsageError("A funnel card needs its steps.", "Pass the same steps as to view_funnel.");
  }
  const resolved = await resolveFilters(siteId, args.filters ?? [], warnings);
  switch (args.view) {
    case "view_chart":
      return args.rankBy ? tableCard(args.rankBy, resolved) : timeseriesCard(resolved);
    case "view_user_journey":
      return pathAnalysisCard(args.startPoint, resolved);
    case "view_web_vitals":
      assertOnePage(resolved);
      return webVitalsCard(resolved);
    case "view_funnel":
      assertFunnelFilters(resolved);
      return funnelCard(await resolveFunnelSteps(siteId, args.steps ?? []), resolved);
  }
}

// A dashboard by id or by name (case ignored), as resolveSiteId does for projects.
async function resolveDashboard(siteId: string, wanted: string) {
  const dashboards = await fetchDashboards(siteId);
  const byName = dashboards.filter((d) => d.name?.toLowerCase() === wanted.trim().toLowerCase());
  const found = dashboards.find((d) => String(d.dashboardId) === wanted.trim()) ?? (byName.length === 1 ? byName[0] : undefined);
  if (found) return found;
  if (byName.length > 1) {
    throw new UsageError(
      `Several dashboards are called "${wanted}".`,
      `Pass the id instead, one of: ${byName.map((d) => d.dashboardId).join(", ")}.`,
      "ambiguous_dashboard",
    );
  }
  const list = dashboards.map((d) => `${d.name} (${d.dashboardId})`).join(", ");
  throw new UsageError(
    `Dashboard "${wanted}" not found.`,
    list
      ? `Dashboards in this project: ${list}. Ask the user which one if it isn't obvious.`
      : "This project has no dashboards yet; the user can create one in OpenReplay.",
    "unknown_dashboard",
  );
}

export function registerUITools(server: McpServer, resourceUri: string) {
  // CSP is declared on the UI resource (server.ts), which is where hosts read it.
  const ui = (visibility: ("model" | "app")[] = ["model"]) => ({
    ui: { resourceUri, visibility },
  });

  // view_chart with rankBy: the table card, sessions ranked by one dimension.
  type ChartArgs = { projectName?: string; period?: string; startDate?: string; endDate?: string; filters?: any[]; rankBy: string; limit?: number };
  async function rankSessions(parsed: ChartArgs) {
    const siteId = await resolveSiteId(parsed);
    const range = rangeOf(parsed, 7 * DAY_MS);
    const warnings: string[] = [];
    const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);

    const limit = Math.min(Math.max(Math.floor(parsed.limit || 20), 1), 100);
    const data = await fetchTableData(siteId, range.startTs, range.endTs, parsed.rankBy, limit, resolvedFilters);

    const titleMap: Record<string, string> = {
      LOCATION: "Top Pages",
      jsException: "Top JS Errors",
      REQUEST: "Top Network Requests",
      userBrowser: "Top Browsers",
      userCountry: "Top Countries",
      userDevice: "Top Devices",
      userId: "Top Users",
      referrer: "Top Referrers",
      screenResolution: "Top Screen Resolutions",
    };
    const title = titleMap[parsed.rankBy] || `Top ${parsed.rankBy}`;

    const values = data?.values || [];
    const summaryLines = values.slice(0, 10).map((v: any, i: number) =>
      `${i + 1}. ${v.name ?? "(empty)"}: ${v.total} sessions`
    );

    return jsonResult({
      type: "table_chart",
      siteId,
      project: projectName(siteId),
      ...describeRange(range),
      metricOf: parsed.rankBy,
      title,
      ...withWarnings(warnings),
      data,
      summary: summaryLines.join("\n"),
    });
  }

  appTool(
    server,
    "view_recent_sessions",
    {
      title: "Sessions",
      annotations: READ,
      description:
        "Find sessions and list them for the user to play: user, start, duration, device, location, counts, issue " +
        "types, and the total matched. Default 24h. Next: get_session_details or view_session_replay.",
      inputSchema: ViewRecentSessionsSchema,
      _meta: ui(),
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const limit = Math.min(Math.max(args.limit || 10, 1), 50);
      const range = rangeOf(args, DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, args.filters ?? [], warnings);

      const page = Math.max(Math.floor(args.page || 1), 1);
      const { sessions, total } = await fetchRecentSessions(siteId, limit, resolvedFilters, range, page);
      const more = total > (page - 1) * limit + sessions.length;

      return jsonResult({
        type: "session_list",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        total,
        page,
        limit,
        returned: sessions.length,
        ...(more && sessions.length ? { nextPage: page + 1 } : {}),
        ...(sessions.length === 0
          ? { hint: "Nothing matched. Widen the range (e.g. period '30d') or loosen the filters before telling the user there is nothing." }
          : {}),
        ...withWarnings(warnings),
        sessions,
      });
    })
  );

  appTool(
    server,
    "view_chart",
    {
      title: "Sessions Chart",
      annotations: READ,
      description:
        "Session counts over time, or ranked by rankBy (top pages, requests, referrers, browsers, countries, devices, " +
        "users). Default 7d.",
      inputSchema: ViewChartSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      if (parsed.rankBy) return rankSessions(parsed as typeof parsed & { rankBy: string });
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const { startTs, endTs } = range;

      const rangeHours = (endTs - startTs) / (1000 * 60 * 60);
      let density: number;
      if (rangeHours <= 48) {
        density = Math.max(Math.ceil(rangeHours), 12);
      } else if (rangeHours <= 24 * 14) {
        density = Math.ceil(rangeHours / 4);
      } else {
        density = Math.min(Math.ceil(rangeHours / 24), 90);
      }

      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);
      const rawData = await fetchSessionsTimeseries(siteId, startTs, endTs, density, resolvedFilters);

      // New API format: { series: { "Series 1": { timestamp: value, ... } } }
      // Legacy format: [{ "Sessions": count, "timestamp": ms }, ...]
      // ChartView expects: { chart: [{ time, timestamp, ...values }], namesMap: [...] }
      let chartPoints: any[];
      let seriesNames: string[];

      if (rawData && rawData.series && typeof rawData.series === "object" && !Array.isArray(rawData.series)) {
        const seriesObj = rawData.series;
        const seriesKeys = Object.keys(seriesObj);
        const tsSet = new Set<string>();

        for (const key of seriesKeys) {
          const seriesContent = seriesObj[key];
          if (seriesContent && typeof seriesContent === "object") {
            for (const ts of Object.keys(seriesContent)) {
              if (ts !== "$overall") tsSet.add(ts);
            }
          }
        }

        const timestamps = Array.from(tsSet).sort((a, b) => Number(a) - Number(b));
        seriesNames = seriesKeys;

        chartPoints = timestamps.map(ts => {
          const point: any = { timestamp: Number(ts) };
          for (const key of seriesKeys) {
            point[key] = seriesObj[key]?.[ts] ?? 0;
          }
          return point;
        });
      } else if (Array.isArray(rawData)) {
        chartPoints = rawData;
        seriesNames = chartPoints.length > 0
          ? Object.keys(chartPoints[0]).filter((k: string) => k !== "timestamp")
          : ["Sessions"];
      } else {
        chartPoints = [];
        seriesNames = ["Sessions"];
      }

      const chart = fillTimeseriesGaps(chartPoints, startTs, endTs, density).map((point: any) => ({
        ...point,
        time: formatChartTimestamp(point.timestamp, rangeHours),
      }));

      const totals = Object.fromEntries(seriesNames.map((name) => [
        name,
        chart.reduce((sum: number, point: any) => sum + (Number(point[name]) || 0), 0),
      ]));

      return jsonResult({
        type: "chart",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        totals,
        ...withWarnings(warnings),
        chart,
        namesMap: seriesNames,
      });
    })
  );

  appTool(
    server,
    "view_user_journey",
    {
      title: "User Journey",
      annotations: READ,
      description:
        "Sankey of the pages users move through from the top entry pages or startPoint, with the biggest transitions " +
        "and exits. Known steps: view_funnel. Default 7d.",
      inputSchema: ViewUserJourneySchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const { data, view } = await journey(parsed);
      return jsonResult(data, { view });
    })
  );

  appTool(
    server,
    "view_web_vitals",
    {
      title: "Web Vitals",
      annotations: READ,
      description:
        "Page speed: P50, P75 and average with good/medium/bad ratings for DOM complete, TTFB, speed index, FCP, LCP " +
        "and CLS. One page: a LOCATION urlPath filter. Default 7d.",
      inputSchema: ViewWebVitalsSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);
      assertOnePage(resolvedFilters);

      const data = await fetchWebVitals(siteId, range.startTs, range.endTs, resolvedFilters);
      const vitals = (data?.series ? Object.values(data.series)[0] : data) as any;

      const metricNames: Record<string, string> = {
        domBuildingTime: "DOM Complete",
        ttfb: "TTFB",
        speedIndex: "Speed Index",
        firstContentfulPaintTime: "FCP",
        lcp: "LCP",
        cls: "CLS",
      };
      const summaryLines = Object.keys(metricNames).map(key => {
        const m = vitals?.[key];
        if (!m) return `${metricNames[key]}: no data`;
        return `${metricNames[key]}: P50=${m.P50} (${m.P50Status}), P75=${m.P75} (${m.P75Status}), Avg=${m.Avg?.toFixed(1)} (${m.AvgStatus})`;
      });

      return jsonResult({
        type: "web_vitals",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        ...withWarnings(warnings),
        data,
        summary: summaryLines.join("\n"),
      });
    })
  );

  appTool(
    server,
    "view_funnel",
    {
      title: "Funnel",
      annotations: READ,
      description:
        "Conversion through ordered steps and where sessions drop. A step is a URL path or {type, value}: CLICK/INPUT " +
        "match the element label, ISSUE an issue type; a custom event is {type:'name'}. Default 7d.",
      inputSchema: ViewFunnelSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);
      assertFunnelFilters(resolvedFilters);

      const stepFilters = await resolveFunnelSteps(siteId, parsed.steps);
      let data = await fetchFunnel(siteId, range.startTs, range.endTs, stepFilters, resolvedFilters);

      // Unwrap new series format: { series: { "Series 1": { stages: [...] } } }
      if (data?.series && typeof data.series === "object" && !Array.isArray(data.series)) {
        const firstSeries = Object.values(data.series)[0] as any;
        if (firstSeries?.stages) {
          data = firstSeries;
        } else if (firstSeries?.$overall?.stages) {
          data = firstSeries.$overall;
        }
      }

      const stepLabel = (s: typeof parsed.steps[number]): string => {
        if (typeof s === "string") return s;
        return s.value ? `${s.type} "${s.value}"` : s.type;
      };

      const stages = data?.stages || [];
      const firstCount = stages[0]?.count || 0;
      const summaryLines = stages.map((stage: any, i: number) => {
        const label = stage.value?.[0] || stepLabel(parsed.steps[i]) || `Step ${i + 1}`;
        const pctOfFirst = firstCount > 0 ? ((stage.count / firstCount) * 100).toFixed(1) : "0";
        const dropInfo = stage.dropPct != null ? ` (${stage.dropPct.toFixed(1)}% dropped)` : '';
        return `Step ${i + 1} "${label}": ${stage.count} sessions (${pctOfFirst}% of start)${dropInfo}`;
      });

      const lastCount = stages[stages.length - 1]?.count || 0;
      const overallConversion = firstCount > 0 ? ((lastCount / firstCount) * 100).toFixed(1) : "0";
      summaryLines.push(`Overall conversion: ${overallConversion}% (${lastCount} of ${firstCount})`);

      return jsonResult({
        type: "funnel",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        steps: parsed.steps,
        ...withWarnings(warnings),
        data,
        summary: summaryLines.join("\n"),
      });
    })
  );

  appTool(
    server,
    "view_logs",
    {
      title: "Logs",
      annotations: READ,
      description:
        "Search backend (OpenTelemetry) logs and show them. Returns a digest: level counts, error peaks, message " +
        "patterns with example line ids, latest lines, services, keys. valuesOf: an attribute's top values. Default " +
        "24h.",
      inputSchema: SearchLogsSchema,
      _meta: ui(),
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const warnings: string[] = [];
      const paged = args.cursor ? unpackCursor(args.cursor) : null;
      const filter = buildLogsFilter(args, paged ?? rangeOf(args, DAY_MS), warnings);
      const head = {
        siteId,
        project: projectName(siteId),
        ...describeRange({ startTs: filter.startTime, endTs: filter.endTime }),
      };
      const logsUrl = logsPageUrl(siteId, filter);

      if (args.valuesOf) {
        const { key, scope } = args.valuesOf;
        const data = await fetchLogValues(siteId, filter, scope, key);
        const values = topValues(data);
        return jsonResult({
          type: "log_values",
          ...head, key, scope,
          ...(data?.sampled ? { countsSampled: true } : {}),
          ...withWarnings(warnings),
          values,
          ...(values.some((v) => v.clipped)
            ? { hint: `Values with clipped: true are their first ${TOP_VALUE_CHARS} characters: filter on them with op contains, not is.` }
            : {}),
          note: LOG_TEXT_NOTE,
          logsUrl,
        });
      }

      const limit = Math.min(Math.max(Math.floor(args.limit || 100), 1), 500);
      const firstPage = !args.cursor;
      const extra = (what: string, load: () => Promise<any>) =>
        firstPage
          ? load().catch((err) => {
              warnings.push(`${what} unavailable: ${describeError(err).error}`);
              return null;
            })
          : null;
      const [page, histogram, facets] = await Promise.all([
        searchLogs(siteId, filter, limit, paged?.cursor ?? args.cursor),
        extra("Counts", () => fetchLogsHistogram(siteId, filter)),
        extra("Services and keys", () => fetchLogsFacets(siteId, filter)),
      ]);

      const counts = histogram ? summarizeHistogram(histogram) : null;
      const filtered = Boolean(filter.query || filter.services || filter.severities || filter.attributes);
      const hint = page.logs.length > 0
        ? undefined
        : !firstPage
          ? "No older lines."
          : filtered
            ? "Nothing matched. Widen the period (up to 30d) or loosen the filters before concluding."
            : "No log lines in this range. Widen the period (up to 30d); if it stays empty, this project receives no OpenTelemetry logs.";
      const widget = widgetLines(page.logs);

      return jsonResult(
        {
          type: "logs",
          ...head,
          ...(counts ? {
            total: counts.total,
            levels: counts.levels,
            ...(counts.errorPeaks ? { errorPeaks: counts.errorPeaks } : {}),
            ...(counts.busiest ? { busiest: counts.busiest, bucket: counts.step } : {}),
          } : {}),
          returned: page.logs.length,
          ...(page.nextCursor ? { nextCursor: packCursor(page.nextCursor, filter) } : {}),
          ...(hint ? { hint } : {}),
          ...withWarnings(warnings),
          ...(facets ? summarizeFacets(facets) : {}),
          ...digestLogs(page.logs),
          note: LOG_TEXT_NOTE,
          logsUrl,
        },
        { logs: { lines: widget.lines, resource: widget.resource, timeline: counts?.timeline, ...(firstPage ? {} : { older: true }) } },
      );
    })
  );

  appTool(
    server,
    "view_session_replay",
    {
      title: "Session Replay",
      annotations: READ,
      description:
        "Play one session inline, optionally from startAt (an error's time from get_session_details, or a Smart Issue's " +
        "issueAtMs). Returns its owner and link, not its content. Web sessions only.",
      inputSchema: ViewSessionReplaySchema,
      _meta: ui(["model", "app"]),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const replay = await fetchSessionReplay(siteId, parsed.sessionId);
      const replayUrl = sessionLink(siteId, parsed.sessionId);

      // Mobile recordings are a different format (message stream + video
      // track, replayed by IOSMessageManager). Feeding videoURL to the web
      // parser yields garbage, so say so instead of rendering a broken player.
      if (isMobilePlatform(replay.platform)) {
        throw new UsageError(
          `This is a ${replay.platform} session; the inline player only plays web recordings.`,
          `Give the user this link to watch it in OpenReplay: ${replayUrl}`,
          "unsupported_platform",
        );
      }

      const files = replayFiles(replay);
      if (!files.fileUrls.length) {
        throw new UsageError(
          "This session has no recording files (it may still be live, or the recording was not kept).",
          `get_session_details still returns its events. Link: ${replayUrl}`,
          "no_recording",
        );
      }

      let startAtMs: number | undefined;
      if (parsed.startAt !== undefined) {
        const offset = parseOffset(parsed.startAt);
        if (offset === null) {
          throw new UsageError(`Invalid startAt "${parsed.startAt}".`, "Use 'm:ss' from session start, or milliseconds.");
        }
        startAtMs = Math.min(offset, Math.max((replay.duration ?? 0) - 1000, 0));
      }

      // The model gets the summary; the files go to the widget in _meta.
      return jsonResult(
        { type: "session_replay", ...sessionSummary(siteId, parsed.sessionId, replay), startAtMs },
        { replay: files },
      );
    })
  );
}

const MAX_RAW_RESULT_CHARS = 22_000;

// A few of the API's GET routes change something: the frontend calls them to
// toggle a bookmark, mark a notification read, reset a member or sign out.
// read_api is listed as read-only, so it refuses those.
const MUTATING_GET = /\/(favorite|logout|signup|reset|view|delete|remove|revoke|toggle|unsubscribe)(\/|$)/i;
// Others answer with credentials: third-party integration keys, Smart Test
// environments (the runner's logins and headers, which agents.ts never
// returns), ingest keys, webhooks, Assist TURN credentials, the account's keys.
const SECRET_GET = /\/(integrations?|environments|ingest-keys|webhooks|credentials|client)(\/|$)/i;

// What a URL path may hold (RFC 3986 pchar and "/"). The URL parser in fetch()
// drops or rewrites anything else (tab, newline, trailing space, "\" -> "/")
// after the guards have read the string, so such an endpoint is refused.
const PATH_CHARS = /^[A-Za-z0-9\-._~%!$&'()*+,;=:@/]*$/;

// The API routes on the decoded path, so the guards look at it decoded too:
// "/sessions/1/%66avorite" is "/sessions/1/favorite" to the router.
function routedPath(endpoint: string): string {
  let path = endpoint.split(/[?#]/, 1)[0];
  if (!PATH_CHARS.test(path)) {
    throw new UsageError(
      `${JSON.stringify(endpoint)} has characters a URL path can't hold.`,
      "Pass the path with letters, digits, / and - . _ ~ only.",
      "invalid_endpoint",
    );
  }
  // Dot segments resolved as the request will resolve them.
  path = new URL(path, "http://path.invalid").pathname;
  for (let i = 0; i < 4; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      throw new UsageError(`${endpoint} has a malformed %-escape.`, "Pass the path as plain text.", "invalid_endpoint");
    }
    if (decoded === path) return path;
    path = decoded;
  }
  throw new UsageError(`${endpoint} is encoded too many times.`, "Pass the path as plain text.", "invalid_endpoint");
}

// The approval already exists when the user has its code, so this only covers a slow instance.
const POLL_DEFAULT_MS = 15_000;
// Stay under the MCP client's 60s request timeout, or the wait ends as a transport error.
const POLL_MAX_MS = 50_000;

// `exp` from the token, for telling the user when the login runs out. Display only.
function tokenExpiry(jwt: string | null): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(String(jwt).split(".")[1] ?? "", "base64url").toString("utf-8"));
    return typeof payload?.exp === "number" ? new Date(payload.exp * 1000).toISOString() : undefined;
  } catch {
    return undefined;
  }
}

async function projectsOverview() {
  const projects = await fetchProjects();
  return {
    projects: projects.map((p) => ({ name: p.name, projectId: p.projectId })),
    currentProject: state.lastProjectId ? projectName(state.lastProjectId) ?? state.lastProjectId : null,
  };
}

// Register internal tools
export function registerInternalTools(server: McpServer) {
  const appOnly = { ui: { visibility: ["app" as const] } };
  const tool = toolsOf(server);

  // Fresh signed URLs for the widget: on first load when the host didn't pass
  // them along, after they expire, and after a server restart.
  appTool(
    server,
    "_refresh_replay_urls",
    {
      title: "Refresh Replay Files",
      annotations: READ,
      description:
        "Re-fetch signed mob file URLs for a session replay (internal use by UI only)",
      inputSchema: RefreshReplayUrlsSchema,
      _meta: appOnly,
    },
    guard(async (args) => {
      if (!args.siteId) throw new UsageError("No siteId available");
      const replay = await fetchSessionReplay(args.siteId, args.sessionId);
      if (isMobilePlatform(replay.platform)) {
        throw new UsageError(`Unsupported platform for embedded replay: ${replay.platform}`);
      }
      const files = replayFiles(replay);
      if (!files.fileUrls.length) throw new UsageError("No recording files found");
      return jsonResult(files);
    })
  );

  // What a widget draws but the model never reads travels in the result's _meta.
  // A host that drops _meta leaves the widget without it; the widget then asks here.
  appTool(
    server,
    "_widget_data",
    {
      title: "Widget Data",
      annotations: READ,
      description: "Re-run a view tool and return the data only its widget draws (internal use by UI only)",
      inputSchema: WidgetDataSchema,
      _meta: appOnly,
    },
    guard(async (args) => {
      const parsed = ViewUserJourneySchema.safeParse(args.arguments);
      if (!parsed.success) throw new UsageError(`Invalid arguments for ${args.tool}: ${parsed.error.message}`);
      const { data, view } = await journey(parsed.data);
      return { content: [{ type: "text" as const, text: JSON.stringify({ ...data, ...view }) }] };
    })
  );

  // Proxy mob file fetches for the UI (sandbox CSP blocks direct fetch)
  appTool(
    server,
    "_fetch_mob_file",
    {
      title: "Read Replay File",
      annotations: READ,
      description:
        "Read a mob file by URL in base64 chunks (internal use by UI only)",
      inputSchema: FetchMobChunkSchema,
      _meta: appOnly,
    },
    async (args) => {
      let url: string;
      try {
        url = assertFetchableMobUrl(args.url as string);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: JSON.stringify({ code: "invalid_url", error: err.message }) }],
          isError: true,
        };
      }
      try {
        // offset 0 starts a read, so it never serves a copy left from an earlier one
        const bytes = await loadMobFile(url, args.offset === 0);
        const chunk = bytes.subarray(args.offset, args.offset + MOB_CHUNK_BYTES);
        const hasMore = args.offset + chunk.byteLength < bytes.byteLength;
        if (!hasMore) mobCache.delete(url);
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              bytes: Buffer.from(chunk).toString("base64"),
              offset: args.offset,
              byteCount: chunk.byteLength,
              totalBytes: bytes.byteLength,
              hasMore,
            }),
          }],
        };
      } catch (err: any) {
        console.error(`[SERVER] _fetch_mob_file error:`, err);
        // Signed mob URLs expire; the UI re-requests fresh ones on `expired`
        // rather than string-matching the message.
        const expired = /HTTP 40[13]/.test(err.message ?? "");
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ code: expired ? "expired" : "fetch_failed", error: err.message }),
          }],
          isError: true,
        };
      }
    }
  );

  // Proxy external stylesheet fetches for the replay iframe. Separate from
  // _fetch_mob_file because these URLs come from the recorded page, not from
  // this server — see assertProxyableCssUrl.
  appTool(
    server,
    "_fetch_css",
    {
      title: "Fetch Stylesheet",
      annotations: READ_WEB,
      description:
        "Fetch an external stylesheet by URL and return base64 (internal use by UI only)",
      inputSchema: FetchUrlSchema,
      _meta: appOnly,
    },
    async (args) => {
      let url: string;
      try {
        url = assertProxyableCssUrl(args.url as string);
      } catch (err: any) {
        return {
          content: [{ type: "text", text: JSON.stringify({ code: "invalid_url", error: err.message }) }],
          isError: true,
        };
      }
      try {
        const bytes = await fetchCss(url);
        return {
          content: [{ type: "text", text: Buffer.from(bytes).toString("base64") }],
        };
      } catch (err: any) {
        return {
          content: [{ type: "text", text: JSON.stringify({ code: "fetch_failed", error: err.message }) }],
          isError: true,
        };
      }
    }
  );

  // Signing out and switching instance are one tool: a switch always signs out,
  // and log_in takes no URL, so the model can't move the login to another host
  // while logging in.
  tool(
    "log_out",
    {
      title: "Log Out",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Sign out and delete the stored login. With appUrl, also switch to that OpenReplay instance. Only when the user " +
        "asks to sign out or names another instance.",
      inputSchema: LogOutSchema,
    },
    guard(async (parsed) => {
      if (!parsed.appUrl) {
        await signOut();
        applyScope(server);
        return jsonResult({ loggedOut: true, appUrl: state.appUrl });
      }
      const switched = await setAppUrl(assertHttpsUrl(parsed.appUrl));
      if (!switched) await signOut();
      // The new instance's plan isn't known yet, so its tools are listed again until it is.
      applyScope(server);
      return jsonResult({
        loggedOut: true,
        appUrl: state.appUrl,
        switched,
        next: "Call log_in to log in to this instance.",
      });
    })
  );

  // One tool for both steps of a browser login. The second step needs the code
  // the approval page shows the user, so it can't be chained behind the first.
  // Tokens are never taken as an argument: OPENREPLAY_TOKEN covers service accounts.
  tool(
    "log_in",
    {
      title: "Log In",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description:
        "Log in to the configured instance. Without code: returns a link; write it to the user and end your turn. After " +
        "they approve, the page shows them a code: call again with it. Another instance: log_out with its appUrl first.",
      inputSchema: LogInSchema,
    },
    guard(async (parsed) => {
      if (parsed.code) return finishLogin({ ...parsed, code: parsed.code });
      return startLogin();
    })
  );

  // Returns the URL immediately. No browser is launched from here: spawning a
  // shell to "open" a model-influenced URL is an injection risk.
  async function startLogin() {
    const appUrl = assertHttpsUrl(state.appUrl);

    const authCode = generateAuthCode();
    addPendingAuthCode(authCode);
    // Built from the validated instance host, so it is same-origin with the backend.
    // app_version tells the approval page whether this app can take the approval code
    // (1.2.0 and later); a link without it comes from an older app. It only picks the
    // message shown: the backend requires the code whatever the link says.
    const authorizeUrl = `${appUrl}/mcp/authorize?state=${authCode}&client_id=${state.clientId}&app_name=${encodeURIComponent("OpenReplay MCP")}&app_version=${encodeURIComponent(APP_VERSION)}`;

    return jsonResult({
      type: "auth_pending",
      authorizeUrl,
      state: authCode,
      appUrl,
      next: "Write authorizeUrl to the user now as a clickable link. Ask them to approve it and to tell you the " +
        "approval code the page shows afterwards, then end your turn: nothing can be approved until they see the link. " +
        "When they give you the code, call log_in with it.",
    });
  }

  async function finishLogin(parsed: { code: string; state?: string; timeoutMs?: number }) {
    // The first request after a login is also the first proof that the API
    // takes the token; when it fails, say so here rather than on the next call.
    const loggedIn = async () => {
      try {
        return jsonResult({ type: "auth_success", appUrl: state.appUrl, ...(await projectsOverview()) });
      } catch (err) {
        const info = describeError(err);
        return jsonResult({
          type: "auth_success",
          appUrl: state.appUrl,
          warning: `The login went through, but the first request after it failed. ${info.error}`,
          next: info.nextStep,
        });
      }
    };

    const authCode = parsed.state || state.pendingAuthCodes[state.pendingAuthCodes.length - 1];
    // Finished already: another call (or another poll) picked the approval up.
    if (state.jwt && (!authCode || !state.pendingAuthCodes.includes(authCode))) return loggedIn();
    if (!authCode) {
      throw new UsageError("No login in progress.", "Call log_in without a code first.", "no_pending_login");
    }

    // A code this process doesn't know (the server restarted since the link was issued) is tracked from here.
    if (!state.pendingAuthCodes.includes(authCode)) addPendingAuthCode(authCode);

    const appUrl = state.appUrl;
    const epoch = state.authEpoch;
    const timeoutMs = Math.min(Math.max(parsed.timeoutMs ?? POLL_DEFAULT_MS, 1_000), POLL_MAX_MS);
    const result = await pollForAuth(appUrl, authCode, state.clientId!, parsed.code.trim(), timeoutMs);

    if (result.jwt) {
      // The instance was switched, or this login was finished or dropped, while waiting:
      // the token belongs to a login nobody is waiting for any more.
      if (state.authEpoch !== epoch || !loginStillWanted(appUrl, authCode)) {
        if (state.jwt) return loggedIn();
        throw new UsageError("That login was cancelled while waiting.", "Call log_in without a code to start again.", "login_cancelled");
      }
      await storeLogin(result.jwt);
      applyScope(server);
      void refreshPlanFeatures(server);
      return loggedIn();
    }

    // The approval may have been redeemed elsewhere while this poll ran; the code then goes dead.
    if (state.jwt && !state.pendingAuthCodes.includes(authCode)) return loggedIn();

    const { lastStatus, firstError } = result.summary;
    if (lastStatus === 408) {
      dropPendingAuthCode(authCode);
      throw new UsageError("The approval code was entered too late and the login expired.", "Call log_in without a code for a new link.", "login_link_expired");
    }
    if (lastStatus === 404 || lastStatus === 422) {
      throw new UsageError(
        "That approval code was not accepted: it doesn't match this login, or it was already used.",
        "Ask the user to read the code again from the approval page. If it still fails, call log_in without a code for a new link.",
        "login_code_rejected",
      );
    }
    if (result.aborted) {
      throw new UsageError("The login was cancelled (signed out or instance switched).", "Call log_in without a code to start again.", "login_cancelled");
    }
    const unreachable = lastStatus === "fetch_error" || (typeof lastStatus === "number" && lastStatus >= 500);
    return jsonResult({
      type: "auth_pending",
      waitedMs: result.durationMs,
      ...(unreachable
        ? {
            problem: `${state.appUrl} isn't answering the login check (${firstError || `HTTP ${lastStatus}`}).`,
            next: "Check the instance URL with the user; log_out with appUrl changes it.",
          }
        : {
            next: "The login check did not finish in time. Call log_in again with the same code.",
          }),
    });
  }

  tool(
    "list_projects",
    {
      title: "Projects and Login",
      annotations: READ,
      description:
        "Projects, the one calls default to, the instance in use and whether the login works (checked live). Tools take " +
        "projectName and reuse the last one.",
      inputSchema: NoArgsSchema,
    },
    guard(async () => {
      const base = { appUrl: state.appUrl };
      if (!state.jwt) {
        return jsonResult({
          authenticated: false,
          ...base,
          loginPending: state.pendingAuthCodes.length > 0,
          next: state.pendingAuthCodes.length > 0
            ? "A login link was issued and not finished. If the user approved it, ask them for the approval code the page showed and call log_in with it; otherwise call log_in and write them the new link."
            : "Call log_in and write the link it returns to the user before any other tool call.",
        });
      }
      const overview = await projectsOverview();
      return jsonResult({
        authenticated: true,
        ...base,
        tokenExpiresAt: tokenExpiry(state.jwt),
        count: overview.projects.length,
        ...overview,
      });
    })
  );

  tool(
    "read_api",
    {
      title: "Read API",
      annotations: READ,
      description:
        "Raw GET on the OpenReplay API for data no tool returns, e.g. /v2/api/{projectId}/dashboards or " +
        "/v2/api/{projectId}/events/{eventId} (one event in full). Cut at 24k characters.",
      inputSchema: ReadApiSchema,
    },
    guard(async (parsed) => {
      let endpoint = parsed.endpoint;
      const path = routedPath(endpoint);
      if (MUTATING_GET.test(path)) {
        throw new UsageError(
          `${endpoint} changes data on a GET (a bookmark, a notification, a member or the login), so read_api won't call it.`,
          "Use the OpenReplay UI for it.",
          "not_read_only",
        );
      }
      if (SECRET_GET.test(path)) {
        throw new UsageError(
          `${endpoint} returns credentials or keys, so read_api won't call it.`,
          "Use the OpenReplay UI for it.",
          "not_allowed",
        );
      }
      if (parsed.params) {
        const entries: [string, string][] = Object.entries(parsed.params).map(
          ([key, value]) => [key, String(value)]
        );
        endpoint += `?${new URLSearchParams(entries).toString()}`;
      }

      const data = await makeApiRequest(endpoint);
      const text = JSON.stringify(data);
      if (text.length > MAX_RAW_RESULT_CHARS) {
        return jsonResult({
          truncated: true,
          totalChars: text.length,
          note: "Response cut; narrow the request with query parameters.",
          partial: text.slice(0, MAX_RAW_RESULT_CHARS),
        });
      }
      return { content: [{ type: "text" as const, text }] };
    })
  );

  tool(
    "get_session_details",
    {
      title: "Session Details",
      annotations: READ,
      description:
        "One session: who and where, counts, every error and issue with its time, and a timeline of pages, clicks, " +
        "inputs and custom events (m:ss). Long ones are cut: page with offset, or narrow with from/to or types.",
      inputSchema: GetSessionDetailsSchema,
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);

      const [replay, events] = await Promise.all([
        fetchSessionReplay(siteId, parsed.sessionId),
        fetchSessionEvents(siteId, parsed.sessionId),
      ]);

      const all = buildTimeline(events, replay.startTs ?? 0);
      const counts: Record<string, number> = {};
      for (const entry of all) counts[entry.kind] = (counts[entry.kind] ?? 0) + 1;

      const from = parseOffset(parsed.from);
      const to = parseOffset(parsed.to);
      if ((parsed.from !== undefined && from === null) || (parsed.to !== undefined && to === null)) {
        throw new UsageError("Invalid from/to.", "Use 'm:ss' from session start, or milliseconds.");
      }
      const types = parsed.types?.length ? new Set<string>(parsed.types) : null;
      const selected = all.filter((e) =>
        (!types || types.has(e.kind)) && (from === null || e.ms >= from) && (to === null || e.ms <= to));

      const limit = Math.min(Math.max(parsed.limit || 150, 1), 300);
      const offset = Math.max(Math.floor(parsed.offset || 0), 0);

      // Errors and issues are what "why did it fail" needs, so they are listed
      // in full whatever part of the timeline was asked for.
      const problems = all.filter((e) => e.kind === "error" || e.kind === "issue");

      // Lines with long labels can outgrow the result cap before `limit`; the
      // page then ends earlier and nextOffset still points at the next line.
      const page = (count: number) => {
        const shown = selected.slice(offset, offset + count);
        const nextOffset = offset + shown.length;
        return {
          type: "session_details",
          session: sessionSummary(siteId, parsed.sessionId, replay),
          counts,
          problems: problems.slice(0, 60).map(timelineLine),
          ...(problems.length > 60 ? { problemsOmitted: problems.length - 60 } : {}),
          timeline: shown.map(timelineLine),
          ...(selected.length > nextOffset
            ? {
                truncated: true,
                matching: selected.length,
                // A position in the list, not a time: several entries can share one timestamp.
                nextOffset,
                next: `Call again with the same arguments and offset ${nextOffset} for the rest, or narrow with from/to or types.`,
              }
            : {}),
        };
      };
      let count = limit;
      while (count > 10 && fitResult(page(count)).length > MAX_RESULT_CHARS - 500) count = Math.floor(count * 0.8);
      return jsonResult(page(count));
    })
  );

  tool(
    "get_available_filters",
    {
      title: "Available Filters",
      annotations: READ,
      description:
        "Filter names this project accepts in `filters`: events (narrowed by properties from eventProperties), " +
        "attributes (take value), segments and features (name alone). Read once per project.",
      inputSchema: GetAvailableFiltersSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const filterData = await getOrFetchFilters(siteId);
      const scope = args.scope ?? "sessions";

      // Grouped by how a name is used: top-level `name` comes from events and
      // attributes, `properties[].name` inside an event from eventProperties.
      const events: any[] = [];
      const eventProperties: any[] = [];
      const attributes: any[] = [];
      const segments: any[] = [];
      const features: any[] = [];

      const buildEntry = (filter: any, categoryDisplayName: string) => {
        const entry: any = { name: filter.name };
        if (filter.displayName && filter.displayName !== filter.name) entry.displayName = filter.displayName;
        entry.category = categoryDisplayName;
        if (filter.dataType && filter.dataType !== "string") entry.dataType = filter.dataType;
        if (filter.possibleValues?.length) {
          entry.possibleValues = filter.possibleValues.slice(0, 20);
          if (filter.possibleValues.length > 20) {
            entry.totalValues = filter.possibleValues.length;
          }
        }
        return entry;
      };

      for (const [categoryName, category] of Object.entries(filterData) as [string, any][]) {
        if (!category?.list) continue;
        const categoryDisplayName = category.displayName || categoryName;
        const bucket =
          categoryName === "events" ? events :
          categoryName === "event" ? eventProperties :
          categoryName === "segments" ? segments :
          categoryName === "features" ? features :
          attributes;
        for (const filter of category.list) {
          // Only what works in this scope's list, as the frontend's pickers show it.
          if (!inScope(categoryName, category, filter, scope)) continue;
          bucket.push(buildEntry(filter, categoryDisplayName));
        }
      }

      const usage = "events: {name, properties:[{name, value, operator}]}. attributes: {name, value, operator}. " +
        "segments and features: {name}. dataType is string unless given. Operators default to is (= for numbers); " +
        "contains, startsWith, regex, isAny and numeric comparisons exist. Countries can be full names; duration is " +
        "[minSeconds, maxSeconds], 0 = no bound.";
      const groups = { events, eventProperties, attributes, segments, features };
      // A big catalog sheds detail before names: values first, then everything but the name.
      const shapes: [Record<string, any[]>, string | undefined][] = [
        [groups, undefined],
        [Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, list.map(({ possibleValues: _v, totalValues: _t, ...e }) => e)])),
          "possibleValues left out to fit."],
        [Object.fromEntries(Object.entries(groups).map(([k, list]) => [k, list.map((e) => e.name)])),
          "Names only, to fit; dataType and values left out."],
      ];
      const head = { siteId, project: projectName(siteId), scope, usage };
      const [lists, note] = shapes.find(([g]) => JSON.stringify({ ...head, ...g }).length <= MAX_RESULT_CHARS - 300) ?? shapes[2];
      return jsonResult(
        { ...head, ...(note ? { note } : {}), ...lists },
        undefined,
        "Some names didn't fit. Names you know still work: an unknown name is answered with the closest ones.",
      );
    })
  );

  tool(
    "list_events",
    {
      title: "Events",
      annotations: READ,
      description:
        "Product-analytics event feed, newest first: page views, clicks and custom events with time, user, session, " +
        "city and OS, plus the total. One user's activity: get_user. Default 24h.",
      inputSchema: ListEventsSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const range = rangeOf(args, DAY_MS);
      const limit = Math.min(Math.max(args.limit || 50, 1), 200);
      const page = args.page || 1;
      const warnings: string[] = [];
      const filters = await resolveFilters(siteId, args.filters ?? [], warnings, "events");
      const data = await fetchEvents(siteId, range.startTs, range.endTs, limit, page, filters);
      const events = data?.events ?? [];

      return jsonResult({
        siteId, ...describeRange(range), total: data?.total ?? 0, page, limit,
        ...withWarnings(warnings),
        ...(events.length && isListed("read_api") ? { hint: `One event with all its properties: read_api /v2/api/${siteId}/events/<eventId>.` } : {}),
        events,
      });
    })
  );

  tool(
    "list_users",
    {
      title: "Users",
      annotations: READ,
      description:
        "Identified users: id, name, email, location, first and last seen, plus the total. query matches part of a " +
        "name, email or user id. One user's profile and activity: get_user.",
      inputSchema: ListUsersSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const range = rangeOf({}, 7 * DAY_MS);
      const limit = Math.min(Math.max(args.limit || 50, 1), 200);
      const page = args.page || 1;
      const data = await fetchUsers(siteId, range.startTs, range.endTs, limit, page, args.query || "");

      return jsonResult({
        siteId, total: data?.total ?? 0, page, limit,
        users: data?.users ?? [],
      });
    })
  );

  tool(
    "get_user",
    {
      title: "User",
      annotations: READ,
      description:
        "One user's profile and activity feed, newest first and paged. " +
        (offered("view_recent_sessions") ? "Their sessions: view_recent_sessions with a userId filter. " : "") +
        "Activity covers the last 30 days by default.",
      inputSchema: GetUserSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const range = rangeOf(args, 30 * DAY_MS);
      const limit = Math.min(Math.max(args.limit || 30, 1), 200);
      const page = args.page || 1;
      const [user, activity] = await Promise.all([
        page === 1 ? fetchUser(siteId, args.userId) : Promise.resolve(undefined),
        fetchUserActivity(siteId, args.userId, range.startTs, range.endTs, limit, page)
          .catch((err) => ({ unavailable: describeError(err).error })),
      ]);
      return jsonResult({
        siteId,
        ...(user !== undefined ? { user } : {}),
        activity: activity && "unavailable" in activity
          ? { unavailable: activity.unavailable }
          : { ...describeRange(range), total: activity?.total ?? 0, page, limit, events: activity?.events ?? [] },
        ...(isListed("view_recent_sessions")
          ? { next: "Sessions: view_recent_sessions with filters [{name:'userId', value:[<id>]}] and a wide period." }
          : {}),
      });
    })
  );

  // Opt-in writes (OPENREPLAY_ALLOW_WRITES): listed with the view tools whose charts they save.
  tool(
    "save_card",
    {
      title: "Save Card",
      annotations: CREATE,
      description:
        "Save a chart as a card, only when the user asks: view is the view tool that drew it, with its filters, rankBy, " +
        "steps or startPoint. A card keeps no date range. dashboard also adds it there.",
      inputSchema: SaveCardSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const warnings: string[] = [];
      const card = await savableCard(siteId, args, warnings);
      // Found before saving, so a wrong dashboard doesn't leave a card behind.
      const dashboard = args.dashboard ? await resolveDashboard(siteId, args.dashboard) : undefined;
      const saved = await createCard(siteId, card, args.name);
      const metricId = Number(saved?.metricId);
      if (!Number.isInteger(metricId)) throw new Error("OpenReplay answered the save without the card's id.");
      const result = {
        type: "card_saved",
        siteId,
        project: projectName(siteId),
        metricId,
        name: args.name,
        metricType: card.metricType,
        url: cardLink(siteId, metricId),
        ...withWarnings(warnings),
      };
      if (!dashboard) return jsonResult(result);
      const where = { dashboardId: dashboard.dashboardId, name: dashboard.name };
      try {
        await addCardToDashboard(siteId, dashboard.dashboardId, { metricId, metricType: card.metricType, metricOf: card.metricOf });
      } catch (err) {
        // The card exists now: saving again would make a second one.
        return jsonResult({
          ...result,
          dashboard: { ...where, added: false, error: describeError(err).error },
          nextStep: `The card is saved. Retry with add_card_to_dashboard (metricId ${metricId}), not save_card.`,
        });
      }
      return jsonResult({ ...result, dashboard: { ...where, added: true, url: dashboardLink(siteId, dashboard.dashboardId) } });
    })
  );

  tool(
    "add_card_to_dashboard",
    {
      title: "Add Card to Dashboard",
      annotations: ADD,
      description:
        "Add a saved card (metricId) to a dashboard, by the dashboard's name or id, only when the user asks. A card " +
        "already on it stays as it is.",
      inputSchema: AddCardToDashboardSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const dashboard = await resolveDashboard(siteId, args.dashboard);
      const card = await fetchCard(siteId, args.metricId);
      await addCardToDashboard(siteId, dashboard.dashboardId, { metricId: args.metricId, metricType: card?.metricType, metricOf: card?.metricOf });
      return jsonResult({
        type: "card_added",
        siteId,
        project: projectName(siteId),
        metricId: args.metricId,
        name: card?.name,
        dashboard: { dashboardId: dashboard.dashboardId, name: dashboard.name, url: dashboardLink(siteId, dashboard.dashboardId) },
      });
    })
  );

  tool(
    "get_log_lines",
    {
      title: "Log Lines",
      annotations: READ,
      description:
        "Full log lines by id from view_logs: message, attributes, stack traces, emitter, trace id and a link to the " +
        "line. Up to 10 ids; long values are clipped.",
      inputSchema: GetLogLinesSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const ids = [...new Set(args.ids)];
      if (ids.length > MAX_LINE_IDS) {
        throw new UsageError(`At most ${MAX_LINE_IDS} ids per call.`, "Ask for the lines that matter in a few calls.");
      }
      const { logs, missing } = await fetchLogLines(siteId, ids);
      const { lines, clipped } = detailLines(logs);
      const notIncluded = logs.slice(lines.length).map((l) => l.id);
      const hints = [
        ...(missing.length ? ["notFound lines are gone (retention) or their ids were changed: pass ids exactly as view_logs returned them."] : []),
        ...(notIncluded.length ? ["notIncluded lines didn't fit: ask for them in another call."] : []),
        ...(clipped ? [lines.length > 1
          ? "Long values (…) were clipped to fit: ask for one id to read that line whole."
          : "This line is too long to send whole, so long values (…) were clipped: its url opens it whole in OpenReplay."] : []),
      ];
      return jsonResult({
        siteId,
        project: projectName(siteId),
        returned: lines.length,
        ...(missing.length ? { notFound: missing } : {}),
        ...(notIncluded.length ? { notIncluded } : {}),
        ...(hints.length ? { hint: hints.join(" ") } : {}),
        note: LOG_TEXT_NOTE,
        lines: lines.map((l) => ({ ...l, url: lineUrl(siteId, l.id, l.time) })),
      });
    })
  );

  tool(
    "search_docs",
    {
      title: "Search Docs",
      annotations: READ_WEB,
      description:
        "Search the OpenReplay docs (SDK setup, deployment, integrations, privacy, features, plans) for questions about " +
        "OpenReplay itself. Returns sections with docs.openreplay.com links.",
      inputSchema: SearchDocsSchema,
    },
    guard(async (args) => {
      const query: string | undefined = args.query?.trim();
      const indexContent = await getOpenReplayDocsIndex();

      // Split into sections by `## ` heading (lookahead keeps the heading attached)
      const sections = indexContent.split(/(?=^## )/m).filter(s => s.trim().length > 0);
      const headings = sections
        .map((s) => /^## +(.+)$/m.exec(s)?.[1]?.trim())
        .filter((h): h is string => !!h);

      if (!query) {
        return jsonResult({ type: "docs_sections", hint: "Pass a `query` to read sections.", sections: headings });
      }

      const queryTerms = query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(t => t.length > 2 && !DOCS_STOP_WORDS.has(t));
      const allTerms = queryTerms.length > 0 ? queryTerms : [query.toLowerCase()];

      const scored = sections
        .map(section => {
          const lower = section.toLowerCase();
          let score = 0;
          for (const term of allTerms) {
            score += lower.split(term).length - 1;
          }
          return { section, score };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (scored.length === 0) {
        return jsonResult({
          type: "docs_search",
          query,
          matchedSections: 0,
          hint: "Nothing matched. Retry with keywords from one of these section titles.",
          sections: headings,
        });
      }

      const top = scored.slice(0, 6).map(x => x.section);
      return jsonResult({
        type: "docs_search",
        query,
        matchedSections: scored.length,
        returnedSections: top.length,
        content: top.join("\n\n").slice(0, 20000),
      });
    })
  );
}

const MAX_AGENT_PAGE = 100;
const clampLimit = (n: number, max = MAX_AGENT_PAGE) => Math.min(Math.max(Math.floor(n), 1), max);

// Smart Issues and Smart Tests (the UI's "Agents" section). Data only: no
// view, the model formats the result.
export function registerAgentTools(server: McpServer) {
  const tool = toolsOf(server);
  tool(
    "list_smart_issues",
    {
      title: "Smart Issues",
      annotations: READ,
      description:
        "Problems OpenReplay's AI found in replays (errors, UI/UX friction, slowness), ranked by impact, with affected " +
        "sessions and links. One in full: get_smart_issue. Default 7d.",
      inputSchema: ListSmartIssuesSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const { startTs, endTs } = rangeOf(args, 7 * DAY_MS);
      const limit = clampLimit(args.limit);
      const data = await fetchSmartIssues(siteId, {
        range: [startTs, endTs],
        limit,
        page: args.page,
        sortBy: args.sortBy,
        visibility: args.visibility,
        query: args.query,
        category: args.category,
        critical: args.critical,
      });
      return jsonResult({
        siteId,
        range: { start: new Date(startTs).toISOString(), end: new Date(endTs).toISOString() },
        page: args.page,
        limit,
        ...data,
      });
    })
  );

  tool(
    "get_smart_issue",
    {
      title: "Smart Issue",
      annotations: READ,
      description:
        "One Smart Issue: description and example sessions with journey summary, steps, issueAtMs and a replay link." +
        (offered("view_session_replay") ? " Play one with view_session_replay, startAt = issueAtMs." : ""),
      inputSchema: GetSmartIssueSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const { startTs, endTs } = rangeOf(args, 7 * DAY_MS);
      const data = await fetchSmartIssue(siteId, args.issueId, [startTs, endTs], {
        limit: clampLimit(args.sessionsLimit, 50),
        query: args.sessionQuery,
      });
      return jsonResult({
        siteId,
        range: { start: new Date(startTs).toISOString(), end: new Date(endTs).toISOString() },
        ...data,
      });
    })
  );

  tool(
    "list_smart_tests",
    {
      title: "Smart Tests",
      annotations: READ,
      description:
        "Smart Tests (AI browser tests of the user's site, manual or scheduled): status, schedule, environments, last " +
        "and next run. Steps and runs: get_smart_test.",
      inputSchema: ListSmartTestsSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const limit = clampLimit(args.limit);
      const data = await fetchSmartTests(siteId, {
        limit,
        page: args.page,
        name: args.name,
        status: args.status,
        tags: args.tags,
        needsReview: args.needsReview,
      });
      return jsonResult({ siteId, page: args.page, limit, ...data });
    })
  );

  tool(
    "get_smart_test",
    {
      title: "Smart Test",
      annotations: READ,
      description:
        "One Smart Test: scenario, steps, expected result, environments and its most recent runs. Reading it clears its " +
        "'new' badge in OpenReplay, as opening it there does.",
      inputSchema: GetSmartTestSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const data = await fetchSmartTest(siteId, args.testId, clampLimit(args.runsLimit, 50));
      return jsonResult({ siteId, ...data });
    })
  );

  tool(
    "list_smart_test_runs",
    {
      title: "Smart Test Runs",
      annotations: READ,
      description:
        "Smart Test runs, newest first, across the project or for one test; filter by status to find failures. " +
        "get_smart_test_run: step-by-step results of one run.",
      inputSchema: ListSmartTestRunsSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const limit = clampLimit(args.limit);
      let from: string | undefined;
      let to: string | undefined;
      if (args.period || args.startDate || args.endDate) {
        const { startTs, endTs } = rangeOf(args, 7 * DAY_MS);
        from = new Date(startTs).toISOString();
        to = new Date(endTs).toISOString();
      }
      const data = await fetchSmartTestRuns(siteId, {
        limit,
        page: args.page,
        testId: args.testId,
        status: args.status,
        name: args.name,
        from,
        to,
      });
      return jsonResult({ siteId, page: args.page, limit, ...data });
    })
  );

  tool(
    "get_smart_test_run",
    {
      title: "Smart Test Run",
      annotations: READ,
      description:
        "One Smart Test run: the runner's summary, per-step results with the agent's actions, the failing step and its " +
        "error, JS errors and failed network requests.",
      inputSchema: GetSmartTestRunSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const data = await fetchSmartTestRun(siteId, args.runId);
      return jsonResult({ siteId, run: data });
    })
  );

  tool(
    "run_smart_test",
    {
      title: "Run Smart Test",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      description:
        "Start a Smart Test run, only when the user asks for one. It drives a real browser against the live site, and " +
        "tests with hasSideEffects create real orders, accounts or payments. Returns on dispatch; then " +
        "list_smart_test_runs.",
      inputSchema: RunSmartTestSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const result = await triggerSmartTestRun(siteId, args.testId);
      return jsonResult({ siteId, testId: args.testId, status: result?.status ?? "dispatched" });
    })
  );
}
