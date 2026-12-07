import { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import net from "node:net";
import dns from "node:dns/promises";
import https from "node:https";
import type { IncomingMessage } from "node:http";
import { state, signOut, setAppUrl, generateAuthCode, assertHttpsUrl, allowMobUrls, isMobUrlAllowed, addPendingAuthCode, dropPendingAuthCode } from "./state.js";
import { makeApiRequest, fetchRecentSessions, fetchProjects, fetchSessionReplay, fetchSessionEvents, fetchSessionsTimeseries, fetchPathAnalysis, fetchWebVitals, fetchTableData, fetchFunnel, resolveFilters, resolveFunnelSteps, parseDateRange, describeRange, resolveSiteId, projectName, DAY_MS, getOrFetchFilters, fetchEvents, fetchEvent, fetchUsers, fetchUser, fetchUserActivity, pollForAuth, finishPendingLogin, storeLogin, listProjects, loginStillWanted } from "./api.js";
import { errorResult, describeError, UsageError } from "./errors.js";
import { buildTimeline, timelineLine, formatOffset, parseOffset } from "./sessionDigest.js";
import {
  ConfigureBackendSchema,
  LoginJwtSchema,
  CompleteLoginSchema,
  FetchChartDataSchema,
  GetSessionDetailsSchema,
  ViewRecentSessionsSchema,
  ViewSessionsChartSchema,
  ViewUserJourneySchema,
  ViewWebVitalsSchema,
  ViewTableChartSchema,
  ViewFunnelSchema,
  ViewSessionReplaySchema,
  ProjectSchema,
  FetchEventsSchema,
  FetchUsersSchema,
  SearchLogsSchema,
  GetLogLinesSchema,
  SearchDocsSchema,
  RefreshReplayUrlsSchema,
  FetchUrlSchema,
  FetchMobChunkSchema,
  ListSmartIssuesSchema,
  GetSmartIssueSchema,
  ListSmartTestsSchema,
  GetSmartTestSchema,
  ListSmartTestRunsSchema,
  GetSmartTestRunSchema,
  TriggerSmartTestRunSchema,
} from "./schemas.js";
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
const DOCS_INDEX_URL = "https://docs.openreplay.com/llms-full.txt";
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

const jsonResult = (data: unknown, meta?: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
  ...(meta ? { _meta: meta } : {}),
});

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

// Register UI tools
export function registerUITools(server: McpServer, resourceUri: string) {
  const ui = (visibility: ("model" | "app")[] = ["model"]) => ({
    ui: { resourceUri, visibility, csp: { connectDomains: uiConnectDomains() } },
  });
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  registerAppTool(
    server,
    "view_recent_sessions",
    {
      title: "OpenReplay Sessions",
      annotations: readOnly,
      description:
        "Find sessions and show them as a list the user can play from. Returns the sessions (user, start, duration, device, " +
        "location, error and event counts, issue types) plus `total`, the number that matched. " +
        "Covers the last 24 hours unless period or dates are given; widen it for one user's history or older sessions. " +
        "`filters` narrow by user, location, device, pages visited, clicks, requests, errors, duration or metadata; " +
        "take names from get_available_filters. " +
        "e.g. one user's month: period '30d', filters [{name:'userId', value:['jane@acme.com']}]. " +
        "Sessions with failed API calls: filters [{name:'REQUEST', properties:[{name:'status', value:[400], operator:'>='}]}]. " +
        "Follow up with get_session_details (what happened) or view_session_replay (watch it).",
      inputSchema: ViewRecentSessionsSchema,
      _meta: ui(),
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const limit = Math.min(Math.max(args.limit || 10, 1), 50);
      const range = rangeOf(args, DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, args.filters ?? [], warnings);

      const { sessions, total } = await fetchRecentSessions(siteId, limit, resolvedFilters, range);

      return jsonResult({
        type: "session_list",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        total,
        returned: sessions.length,
        ...(sessions.length === 0
          ? { hint: "Nothing matched. Widen the range (e.g. period '30d') or loosen the filters before telling the user there is nothing." }
          : {}),
        ...withWarnings(warnings),
        sessions,
      });
    })
  );

  registerAppTool(
    server,
    "view_chart",
    {
      title: "OpenReplay Sessions Chart",
      annotations: readOnly,
      description:
        "Line chart of the number of sessions over time; returns the points and the total. " +
        "Use for trends and 'how many sessions' questions, with the same `filters` as view_recent_sessions " +
        "(e.g. sessions from France on mobile, or sessions that reached /signup). Last 7 days by default.",
      inputSchema: ViewSessionsChartSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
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

  registerAppTool(
    server,
    "view_user_journey",
    {
      title: "OpenReplay User Journey",
      annotations: readOnly,
      description:
        "Sankey diagram of the pages users move through, starting from the most common entry pages or from `startPoint`. " +
        "Use for 'where do users go after /pricing' and where they leave the site. Returns a summary (top destinations, " +
        "biggest exit) with the nodes and links. For conversion through specific steps use view_funnel. Last 7 days by default.",
      inputSchema: ViewUserJourneySchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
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

      return jsonResult({
        type: "user_journey",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        startPoint: parsed.startPoint || null,
        summary: {
          startPoint: startingNode?.name || parsed.startPoint || "auto (most popular)",
          totalNodes: nodes.length,
          totalLinks: links.length,
          topDropOff: dropLinks[0] ? {
            sessions: dropLinks[0].sessionsCount,
            percentage: dropLinks[0].value,
          } : null,
          topDestinations,
        },
        ...withWarnings(warnings),
        nodes,
        links,
      });
    })
  );

  registerAppTool(
    server,
    "view_web_vitals",
    {
      title: "OpenReplay Web Vitals",
      annotations: readOnly,
      description:
        "Page speed as six cards: DOM Complete, TTFB, Speed Index, FCP, LCP and CLS, each with its median and a " +
        "good / medium / bad rating; returns P50, P75 and average per metric. Use for performance and loading-time questions. " +
        "`filters` narrow it to a page (LOCATION with urlPath), device, browser or country. Last 7 days by default.",
      inputSchema: ViewWebVitalsSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);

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

  registerAppTool(
    server,
    "view_table_chart",
    {
      title: "OpenReplay Top Analytics",
      annotations: readOnly,
      description:
        "Ranked bars for 'top X' and breakdown questions: most visited pages, top referrers, browsers, countries, devices, " +
        "most active users, most frequent network requests. `metricOf` picks what is ranked; counts are sessions. " +
        "Call it once per dimension. Last 7 days by default.",
      inputSchema: ViewTableChartSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);

      const data = await fetchTableData(siteId, range.startTs, range.endTs, parsed.metricOf, parsed.limit, resolvedFilters);

      const titleMap: Record<string, string> = {
        LOCATION: "Top Pages",
        REQUEST: "Top Network Requests",
        userBrowser: "Top Browsers",
        userCountry: "Top Countries",
        userOs: "Top Operating Systems",
        userDevice: "Top Devices",
        userId: "Top Users",
        referrer: "Top Referrers",
        screenResolution: "Top Screen Resolutions",
      };
      const title = titleMap[parsed.metricOf] || `Top ${parsed.metricOf}`;

      const values = data?.values || [];
      const summaryLines = values.slice(0, 10).map((v: any, i: number) =>
        `${i + 1}. ${v.name ?? "(empty)"}: ${v.total} sessions`
      );

      return jsonResult({
        type: "table_chart",
        siteId,
        project: projectName(siteId),
        ...describeRange(range),
        metricOf: parsed.metricOf,
        title,
        ...withWarnings(warnings),
        data,
        summary: summaryLines.join("\n"),
      });
    })
  );

  registerAppTool(
    server,
    "view_funnel",
    {
      title: "OpenReplay Funnel",
      annotations: readOnly,
      description:
        "Conversion funnel through ordered steps: how many sessions reach each step and where they drop. " +
        "A step is a URL path (page view), or an event: {type:'CLICK', value:'Subscribe'} matches the element's label, " +
        "INPUT its label, ISSUE an issue type (e.g. js_exception), and a custom event is {type:'<event name>'} alone. " +
        "At least two steps. Use view_user_journey instead when the steps aren't known. Last 7 days by default.",
      inputSchema: ViewFunnelSchema,
      _meta: ui(),
    },
    guard(async (parsed) => {
      const siteId = await resolveSiteId(parsed);
      const range = rangeOf(parsed, 7 * DAY_MS);
      const warnings: string[] = [];
      const resolvedFilters = await resolveFilters(siteId, parsed.filters ?? [], warnings);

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

  registerAppTool(
    server,
    "view_logs",
    {
      title: "Logs",
      annotations: readOnly,
      description:
        "Search backend logs (the OpenTelemetry log lines the user's services send to OpenReplay) and show them in a list " +
        "the user can expand. Returns a digest, not raw lines: counts per level and where errors peak, the newest lines' " +
        "messages grouped into patterns (with count, service and an example line id), the latest lines in one line each, " +
        "and the services and attribute keys seen, to filter on. Full lines (attributes, stack traces) come from " +
        "get_log_lines with those ids. `query` words must all be in the message; severities, services and attributes " +
        "narrow it. `valuesOf` returns an attribute's top values instead. Last 24 hours by default, 30 days at most. " +
        "e.g. checkout errors: severities ['error','fatal'], services ['checkout']; where they come from: the same with " +
        "valuesOf {key:'http.route'}.",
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

  registerAppTool(
    server,
    "view_session_replay",
    {
      title: "OpenReplay Session Replay",
      annotations: readOnly,
      description:
        "Play one session in an inline player: the recorded page, cursor and clicks on a timeline. " +
        "Takes a sessionId from a session list, a Smart Issue or the user. `startAt` opens it at a moment, e.g. '2:05', " +
        "an error's time from get_session_details, or a Smart Issue's issueAtMs. " +
        "Returns who the session belongs to and a link to it in OpenReplay, not the recording: read get_session_details " +
        "to say what happened. While the user watches, the player tells you where they paused; use that time with " +
        "get_session_details (from/to) to answer 'what happened here?'. Web sessions only.",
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

const MAX_RAW_RESULT_CHARS = 100_000;

// Login links handed out and not used yet. complete_login reads this to tell a
// call made right behind login_browser (the model chaining tools without
// writing the link to the user) from one made after the user had it.
const LINK_GRACE_MS = 10_000;
const issuedLinks = new Map<string, { authorizeUrl: string; at: number; reminded: boolean }>();

function rememberIssuedLink(authCode: string, authorizeUrl: string) {
  for (const code of issuedLinks.keys()) {
    if (!state.pendingAuthCodes.includes(code)) issuedLinks.delete(code);
  }
  issuedLinks.set(authCode, { authorizeUrl, at: Date.now(), reminded: false });
}
const POLL_DEFAULT_MS = 40_000;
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
  const readOnly = { readOnlyHint: true, openWorldHint: true };

  // Fresh signed URLs for the widget: on first load when the host didn't pass
  // them along, after they expire, and after a server restart.
  registerAppTool(
    server,
    "_refresh_replay_urls",
    {
      annotations: readOnly,
      description: "Re-fetch signed mob file URLs for a session replay (internal use by UI only)",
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

  // Proxy mob file fetches for the UI (sandbox CSP blocks direct fetch)
  registerAppTool(
    server,
    "_fetch_mob_file",
    {
      annotations: readOnly,
      description: "Read a mob file by URL in base64 chunks (internal use by UI only)",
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
  registerAppTool(
    server,
    "_fetch_css",
    {
      annotations: readOnly,
      description: "Fetch an external stylesheet by URL and return base64 (internal use by UI only)",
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

  server.registerTool(
    "configure_backend",
    {
      title: "Set OpenReplay Instance",
      annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
      description:
        "Point this connector at another OpenReplay instance: the URL the user opens in their browser " +
        "(https://app.openreplay.com for cloud, their own host when self-hosted). Only when the user names an instance; " +
        "switching signs out of the current one.",
      inputSchema: ConfigureBackendSchema,
    },
    guard(async (parsed) => {
      const switched = await setAppUrl(assertHttpsUrl(parsed.appUrl));
      return jsonResult({
        appUrl: state.appUrl,
        switched,
        ...(switched ? { next: "Signed out of the previous instance. Call login_browser to log in to this one." } : {}),
      });
    })
  );

  server.registerTool(
    "login_jwt",
    {
      title: "Log In With Token",
      annotations: { readOnlyHint: false, openWorldHint: true },
      description:
        "Log in with an OpenReplay token the user pasted. The token is checked before it is kept. " +
        "Without a token from the user, use login_browser.",
      inputSchema: LoginJwtSchema,
    },
    guard(async (parsed) => {
      const check = { token: parsed.jwt.trim(), appUrl: state.appUrl };
      const epoch = state.authEpoch;
      let projects;
      try {
        projects = await listProjects(check);
      } catch (err) {
        const info = describeError(err);
        throw new UsageError(
          info.isAuthError
            ? `${state.appUrl} did not accept that token. It was not saved.`
            : `Could not check the token against ${state.appUrl}: ${info.error} It was not saved.`,
          "Check the token and that it belongs to this instance (configure_backend switches instance), or use login_browser.",
          "invalid_token",
        );
      }
      // A sign-out or instance switch while the check was out cancels this login.
      if (state.authEpoch !== epoch) {
        throw new UsageError("Signed out or switched instance while the token was being checked. It was not saved.", "Call login_jwt again if the login is still wanted.", "login_cancelled");
      }
      await storeLogin(check.token);
      state.projects = projects;
      return jsonResult({ type: "auth_success", appUrl: state.appUrl, projects, currentProject: null });
    })
  );

  // Returns the URL immediately. No browser is launched from here: spawning a
  // shell to "open" a model-influenced URL is an injection risk.
  server.registerTool(
    "login_browser",
    {
      title: "Log In",
      annotations: { readOnlyHint: false, openWorldHint: false },
      description:
        "Start a login: returns a link the user has to open and approve. Write the link to the user straight away, " +
        "before calling anything else: they can't approve what they haven't been shown. After they approve, the next " +
        "request is logged in on its own; complete_login can wait for it. " +
        "Logs in to the configured instance (get_auth_status shows which).",
    },
    guard(async () => {
      const appUrl = assertHttpsUrl(state.appUrl);

      const authCode = generateAuthCode();
      addPendingAuthCode(authCode);
      // Built from the validated instance host, so it is same-origin with the backend.
      const authorizeUrl = `${appUrl}/mcp/authorize?state=${authCode}&client_id=${state.clientId}&app_name=${encodeURIComponent("OpenReplay MCP")}`;
      rememberIssuedLink(authCode, authorizeUrl);

      return jsonResult({
        type: "auth_pending",
        authorizeUrl,
        state: authCode,
        appUrl,
        next: "Write authorizeUrl to the user now as a clickable link and ask them to approve it. Do this before any " +
          "other tool call: nothing can be approved until they see the link. Then you may call complete_login once to wait.",
      });
    })
  );

  server.registerTool(
    "complete_login",
    {
      title: "Finish Login",
      annotations: { readOnlyHint: false, openWorldHint: true },
      description:
        "Wait for the user to approve the link from login_browser (up to about 40 seconds) and finish the login. " +
        "Only after the link has been written to the user. Returns auth_success with the account's projects, or " +
        "auth_pending: then tell the user the link is still waiting and stop, their approval is picked up by the next request.",
      inputSchema: CompleteLoginSchema,
    },
    guard(async (parsed) => {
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
        throw new UsageError("No login in progress.", "Call login_browser first.", "no_pending_login");
      }

      // A code this process doesn't know (the server restarted since login_browser) is tracked from here.
      if (!state.pendingAuthCodes.includes(authCode)) addPendingAuthCode(authCode);

      // Called right behind login_browser: the user has not been shown the link
      // yet, so waiting would only keep it from them. Answer at once, once.
      const issued = issuedLinks.get(authCode);
      if (issued && !issued.reminded && Date.now() - issued.at < LINK_GRACE_MS) {
        issued.reminded = true;
        return jsonResult({
          type: "auth_pending",
          authorizeUrl: issued.authorizeUrl,
          next: "The user can't have approved yet: write authorizeUrl to them as a clickable link first. " +
            "After that you may call complete_login again to wait for the approval.",
        });
      }

      const appUrl = state.appUrl;
      const epoch = state.authEpoch;
      const timeoutMs = Math.min(Math.max(parsed.timeoutMs ?? POLL_DEFAULT_MS, 1_000), POLL_MAX_MS);
      const result = await pollForAuth(appUrl, authCode, state.clientId!, timeoutMs);

      if (result.jwt) {
        // The instance was switched, or this login was finished or dropped, while waiting:
        // the token belongs to a login nobody is waiting for any more.
        if (state.authEpoch !== epoch || !loginStillWanted(appUrl, authCode)) {
          if (state.jwt) return loggedIn();
          throw new UsageError("That login was cancelled while waiting.", "Call login_browser to start again.", "login_cancelled");
        }
        await storeLogin(result.jwt);
        return loggedIn();
      }

      // The approval may have been redeemed elsewhere while this poll ran; the code then goes dead.
      if (state.jwt && !state.pendingAuthCodes.includes(authCode)) return loggedIn();

      const { lastStatus, firstError } = result.summary;
      if (lastStatus === 408) {
        dropPendingAuthCode(authCode);
        throw new UsageError("The login link expired before it was approved.", "Call login_browser for a new link.", "login_link_expired");
      }
      if (result.aborted) {
        throw new UsageError("The login was cancelled (signed out or instance switched).", "Call login_browser to start again.", "login_cancelled");
      }
      const unreachable = lastStatus === "fetch_error" || (typeof lastStatus === "number" && lastStatus >= 500);
      return jsonResult({
        type: "auth_pending",
        waitedMs: result.durationMs,
        ...(unreachable
          ? {
              problem: `${state.appUrl} isn't answering the login check (${firstError || `HTTP ${lastStatus}`}).`,
              next: "Check the instance URL with the user; configure_backend changes it.",
            }
          : {
              next: "Not approved yet, the link stays valid. Don't keep waiting: tell the user it is still open and " +
                "end your turn. Their approval is picked up by the next request.",
            }),
      });
    })
  );

  server.registerTool(
    "get_auth_status",
    {
      title: "Connection Status",
      annotations: readOnly,
      description:
        "Whether this connector is logged in, to which OpenReplay instance, and the project calls currently default to. " +
        "The login is checked against the instance, not just read from disk.",
    },
    guard(async () => {
      if (!state.jwt) await finishPendingLogin();
      const base = { appUrl: state.appUrl };
      if (!state.jwt) {
        return jsonResult({
          authenticated: false,
          ...base,
          loginPending: state.pendingAuthCodes.length > 0,
          next: state.pendingAuthCodes.length > 0
            ? "A login link was issued and not approved yet. If the user has it, complete_login waits for the approval; otherwise call login_browser and write them the new link."
            : "Call login_browser and write the link it returns to the user before any other tool call.",
        });
      }
      try {
        const overview = await projectsOverview();
        return jsonResult({
          authenticated: true,
          ...base,
          tokenExpiresAt: tokenExpiry(state.jwt),
          currentProject: overview.currentProject,
          projects: overview.projects.length,
        });
      } catch (err) {
        const info = describeError(err);
        return jsonResult({ authenticated: !info.isAuthError, ...base, problem: info.error, next: info.nextStep });
      }
    })
  );

  server.registerTool(
    "logout",
    {
      title: "Log Out",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description: "Sign out and delete the stored token. The instance URL is kept.",
    },
    guard(async () => {
      await signOut();
      return jsonResult({ loggedOut: true, appUrl: state.appUrl });
    })
  );

  server.registerTool(
    "list_projects",
    {
      title: "List Projects",
      annotations: readOnly,
      description:
        "The account's projects (name and id) and the one calls currently default to. Other tools take projectName " +
        "and keep using the last project when it is omitted, so this is only needed to choose one.",
    },
    guard(async () => {
      const overview = await projectsOverview();
      return jsonResult({ count: overview.projects.length, ...overview });
    })
  );

  server.registerTool(
    "fetch_chart_data",
    {
      title: "Raw API GET",
      annotations: readOnly,
      description:
        "Raw GET against the OpenReplay API, for data no other tool returns. `endpoint` is a path such as " +
        "/v2/api/{projectId}/...; the JSON comes back as is. Prefer the dedicated tools: they resolve projects, " +
        "dates and filters, and keep results small.",
      inputSchema: FetchChartDataSchema,
    },
    guard(async (parsed) => {
      let endpoint = parsed.endpoint;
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

  server.registerTool(
    "get_session_details",
    {
      title: "Session Details",
      annotations: readOnly,
      description:
        "What happened in one session. Returns who and where (user, device, location, duration), counts per kind, " +
        "every error and issue with its time, and a timeline of pages, clicks, inputs and custom events, one line each: " +
        "'1:05 click \"Subscribe\"'. Times are m:ss from session start and work as view_session_replay's startAt. " +
        "Long sessions are cut at `limit` lines: continue with `offset`, read a part with from/to (e.g. from '1:30'), or only some `types`.",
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

      const limit = Math.min(Math.max(parsed.limit || 150, 1), 500);
      const offset = Math.max(Math.floor(parsed.offset || 0), 0);
      const shown = selected.slice(offset, offset + limit);
      const nextOffset = offset + shown.length;
      const cut = selected.length > nextOffset;

      // Errors and issues are what "why did it fail" needs, so they are listed
      // in full whatever part of the timeline was asked for.
      const problems = all.filter((e) => e.kind === "error" || e.kind === "issue");

      return jsonResult({
        type: "session_details",
        session: sessionSummary(siteId, parsed.sessionId, replay),
        counts,
        problems: problems.slice(0, 60).map(timelineLine),
        ...(problems.length > 60 ? { problemsOmitted: problems.length - 60 } : {}),
        timeline: shown.map(timelineLine),
        ...(cut
          ? {
              truncated: true,
              matching: selected.length,
              // A position in the list, not a time: several entries can share one timestamp.
              nextOffset,
              next: `Call again with the same arguments and offset ${nextOffset} for the rest, or narrow with from/to or types.`,
            }
          : {}),
      });
    })
  );

  server.registerTool(
    "get_available_filters",
    {
      title: "Available Filters",
      annotations: readOnly,
      description:
        "The filter names a project accepts, for the `filters` of every data tool. Read it once per project before " +
        "filtering; unknown names are rejected. Groups: 'events' (LOCATION, CLICK, INPUT, REQUEST, custom events), " +
        "narrowed through `properties` whose names come from 'eventProperties' (urlPath, label, status, ...); " +
        "'attributes' (userId, userCountry, userBrowser, metadata, duration, ...) take a `value` array; " +
        "'segments' and 'features' are used by name alone. Operators default to is; contains, startsWith, regex, " +
        "isAny and numeric comparisons are available. Countries can be full names; duration is in seconds.",
      inputSchema: ProjectSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const filterData = await getOrFetchFilters(siteId);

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
          // Session search and cards only offer filters scoped to sessions. Like the
          // frontend, the category's scope wins over the entry's (none = all).
          // Event properties are picked per event, so their scope doesn't apply.
          const scope = category.scope ?? filter.scope;
          if (bucket !== eventProperties && Array.isArray(scope) && !scope.includes("sessions")) continue;
          bucket.push(buildEntry(filter, categoryDisplayName));
        }
      }

      return jsonResult({
        siteId,
        project: projectName(siteId),
        usage: "events: {name, properties:[{name, value, operator}]}. attributes: {name, value, operator}. " +
          "segments and features: {name}. dataType is string unless given.",
        events,
        eventProperties,
        attributes,
        segments,
        features,
      });
    })
  );

  server.registerTool(
    "fetch_events",
    {
      title: "Events",
      annotations: readOnly,
      description:
        "Event feed from product analytics, newest first: page views, clicks and custom events with time, user, session, " +
        "city and OS, plus the total. Use it to see what is tracked or what users did recently. Optional: `filters` " +
        "(same grammar as sessions), `userId` for one user's activity (not together with filters), `eventId` for one " +
        "event with all its properties. " +
        "Last 24 hours by default.",
      inputSchema: FetchEventsSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);

      if (args.eventId) {
        return jsonResult({ siteId, event: await fetchEvent(siteId, args.eventId) });
      }

      const range = rangeOf(args, DAY_MS);
      const limit = Math.min(Math.max(args.limit || 50, 1), 200);
      const page = args.page || 1;

      if (args.userId) {
        // The activity feed takes no filters; answering without them would read as a filtered result.
        if (args.filters?.length) {
          throw new UsageError(
            "fetch_events can't combine userId with filters.",
            "For one user's events of a kind, call it with userId alone and pick from the feed, or use view_recent_sessions with a userId filter plus the event filter.",
          );
        }
        const data = await fetchUserActivity(siteId, args.userId, range.startTs, range.endTs, limit, page);
        return jsonResult({
          siteId, userId: args.userId, ...describeRange(range), total: data?.total ?? 0, page, limit,
          events: data?.events ?? [],
        });
      }

      const warnings: string[] = [];
      const filters = await resolveFilters(siteId, args.filters ?? [], warnings);
      const data = await fetchEvents(siteId, range.startTs, range.endTs, limit, page, filters);

      return jsonResult({
        siteId, ...describeRange(range), total: data?.total ?? 0, page, limit,
        ...withWarnings(warnings),
        events: data?.events ?? [],
      });
    })
  );

  server.registerTool(
    "fetch_users",
    {
      title: "Users",
      annotations: readOnly,
      description:
        "Identified users from product analytics: id, name, email, location, first and last seen, plus the total. " +
        "`query` searches name, email or id. `userId` returns one user's full profile with their latest events instead. " +
        "Their sessions come from view_recent_sessions with a userId filter. Last 7 days by default.",
      inputSchema: FetchUsersSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);

      if (args.userId) {
        const range = rangeOf(args, 30 * DAY_MS);
        const [user, activity] = await Promise.all([
          fetchUser(siteId, args.userId),
          fetchUserActivity(siteId, args.userId, range.startTs, range.endTs, 30, 1)
            .catch((err) => ({ unavailable: describeError(err).error })),
        ]);
        return jsonResult({
          siteId,
          user,
          recentActivity: activity && "unavailable" in activity
            ? { unavailable: activity.unavailable }
            : { ...describeRange(range), total: activity?.total ?? 0, events: activity?.events ?? [] },
          next: "Sessions: view_recent_sessions with filters [{name:'userId', value:[<id>]}] and a wide period.",
        });
      }

      const range = rangeOf(args, 7 * DAY_MS);
      const limit = Math.min(Math.max(args.limit || 50, 1), 200);
      const page = args.page || 1;
      const data = await fetchUsers(siteId, range.startTs, range.endTs, limit, page, args.query || "");

      return jsonResult({
        siteId, ...describeRange(range), total: data?.total ?? 0, page, limit,
        users: data?.users ?? [],
      });
    })
  );

  server.registerTool(
    "get_log_lines",
    {
      title: "Log Lines",
      annotations: readOnly,
      description:
        "Full log lines by id, as view_logs returns them in its patterns and latest lines: the message, attributes and " +
        "stack traces, what emitted the line (service, version, host, pod), the trace id, and a link that opens the line " +
        "in OpenReplay. Lines come whole when they fit in about 40k characters; otherwise long values are clipped. " +
        "Up to 10 ids per call.",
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

  server.registerTool(
    "search_docs",
    {
      title: "Search OpenReplay Docs",
      annotations: readOnly,
      description:
        "Search the OpenReplay documentation: SDK setup and methods, deployment, integrations, privacy and data " +
        "sanitization, features, plans. Use it for questions about OpenReplay itself rather than the user's data. " +
        "Returns the matching sections, each with a docs.openreplay.com link to cite.",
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
        content: top.join("\n\n").slice(0, 30000),
      });
    })
  );
}

const MAX_AGENT_PAGE = 100;
const clampLimit = (n: number, max = MAX_AGENT_PAGE) => Math.min(Math.max(Math.floor(n), 1), max);

// Smart Issues and Smart Tests (the UI's "Agents" section). Data only: no
// view, the model formats the result.
export function registerAgentTools(server: McpServer) {
  server.registerTool(
    "list_smart_issues",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description:
        "List Smart Issues: problems OpenReplay's AI agent found by watching session replays (errors, UI/UX friction, slowness), " +
        "ranked by impact. Returns issue ids, impact, affected sessions, labels and links. Defaults to the last 7 days. " +
        "Use get_smart_issue for an issue's description and example sessions.",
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

  server.registerTool(
    "get_smart_issue",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description:
        "Get one Smart Issue: its description plus example sessions, each with a journey summary, steps, " +
        "the moment the issue happened (issueAtMs from session start) and a replay link. " +
        "Play one with view_session_replay, startAt set to its issueAtMs.",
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

  server.registerTool(
    "list_smart_tests",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description:
        "List Smart Tests: AI-driven browser tests that run written scenarios against the user's site, manually or on a cron schedule. " +
        "Returns status, schedule, environments, last/next run and links. Use get_smart_test for steps and recent runs.",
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

  server.registerTool(
    "get_smart_test",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description: "Get one Smart Test: scenario, steps, expected result, environments and its most recent runs.",
      inputSchema: GetSmartTestSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const data = await fetchSmartTest(siteId, args.testId, clampLimit(args.runsLimit, 50));
      return jsonResult({ siteId, ...data });
    })
  );

  server.registerTool(
    "list_smart_test_runs",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description:
        "List Smart Test runs, newest first, across the project or for one test. Filter by status to find failures. " +
        "Use get_smart_test_run for step-by-step results.",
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

  server.registerTool(
    "get_smart_test_run",
    {
      annotations: { readOnlyHint: true, openWorldHint: true },
      description:
        "Get one Smart Test run: the runner's summary, per-step results with the agent's actions, " +
        "the failing step and its error, JS errors and failed network requests.",
      inputSchema: GetSmartTestRunSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const data = await fetchSmartTestRun(siteId, args.runId);
      return jsonResult({ siteId, run: data });
    })
  );

  server.registerTool(
    "trigger_smart_test_run",
    {
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
      description:
        "Start a Smart Test run now. It drives a real browser against the live site, and tests with hasSideEffects " +
        "create real data (orders, accounts, payments), so only call this when the user asked for a run. " +
        "Returns on dispatch; follow up with list_smart_test_runs filtered by testId.",
      inputSchema: TriggerSmartTestRunSchema,
    },
    guard(async (args) => {
      const siteId = await resolveSiteId(args);
      const result = await triggerSmartTestRun(siteId, args.testId);
      return jsonResult({ siteId, testId: args.testId, status: result?.status ?? "dispatched" });
    })
  );
}
