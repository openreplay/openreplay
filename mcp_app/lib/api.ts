import {state, createPollAbortController, releasePollAbortController, savePersistedState, clearInstanceCaches, setLastProject, noteBrowserLogin } from "./state.js";
import {resolveCountryValue} from "./countries.js";
import {ApiError, EndpointMissingError, NotAuthenticatedError, ProxyBlockedError, UsageError, apiErrorDetail, looksLikeHtml, htmlTitle} from "./errors.js";

// Build a full API URL from the user-facing OpenReplay URL and an endpoint path.
//
// Two deployment shapes:
//   SaaS:        UI = app.openreplay.com   API = api.openreplay.com         (no /api segment in paths)
//   Self-hosted: UI = <host>               API = <host>/api                 (paths keep /api)
//
// Endpoint paths in this codebase use the self-hosted style with `/api` baked
// in (e.g. `/v2/api/<siteId>/...`, `/api/v1/login`, plain `/projects`). On
// SaaS we strip that `/api` segment so the path becomes `/v2/<siteId>/...`,
// `/v1/login`, etc., matching api.openreplay.com's routing.
export function buildApiUrl(appUrl: string, endpoint: string): string {
    // The endpoint is appended to the host verbatim, so anything but a plain
    // path (".evil.com/x", "@evil.com/x") would move the request, and the JWT
    // sent with it, to another host.
    if (!endpoint.startsWith('/') || endpoint.startsWith('//')) {
        throw new Error(`Invalid API endpoint "${endpoint}": must be a path starting with a single "/"`);
    }
    const trimmed = appUrl.replace(/\/+$/, '');
    let isSaas = false;
    let host = trimmed;

    try {
        const u = new URL(trimmed);
        if (u.hostname === 'app.openreplay.com') {
            isSaas = true;
            host = `${u.protocol}//api.openreplay.com`;
        }
    } catch {
        // fall through and treat as self-hosted
    }

    let url: string;
    if (isSaas) {
        const path = endpoint
            .replace(/^\/v2\/api\//, '/v2/')
            .replace(/^\/api\//, '/');
        url = `${host}${path}`;
    } else if (endpoint.startsWith('/v2/api/') || endpoint.startsWith('/api/') || endpoint.startsWith('/v2/smart-issues/')) {
        // Self-hosted: these paths already include the prefix. Smart issues sit
        // at the origin root, outside /api (the frontend's `noChalice` routing).
        url = `${host}${endpoint}`;
    } else {
        url = `${host}/api${endpoint}`;
    }

    if (new URL(url).host !== new URL(host).host) {
        throw new Error(`Invalid API endpoint "${endpoint}": resolves outside ${new URL(host).host}`);
    }
    return url;
}

// Answer before the MCP client's own 60s request timeout does, so the model
// gets a reason instead of a bare "request timed out".
const API_TIMEOUT_MS = 45_000;

// Helper function to make authenticated API requests
// A token being checked before it is adopted, with the instance it is for:
// the request goes there even if the configured instance changes meanwhile.
export type TokenCheck = {token: string; appUrl: string};

// `check` is for trying a candidate token; everything else uses the stored one.
// `emptyOk`: the endpoint answers 200 with no body at all (the Go API's
// ResponseOK, e.g. adding a card to a dashboard); that reads as {} instead of
// as a missing endpoint. Only for calls that expect it: the index.html
// fallback has a body, but an empty answer elsewhere still means something is wrong.
export async function makeApiRequest(endpoint: string, {emptyOk, ...options}: RequestInit & {emptyOk?: boolean} = {}, check?: TokenCheck) {
    if (!check) {
        if (!state.jwt) throw new NotAuthenticatedError();
    }

    const token = check?.token;
    const url = buildApiUrl(check?.appUrl ?? state.appUrl, endpoint);
    const headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "Authorization": `Bearer ${token ?? state.jwt}`,
        ...options.headers,
    };

    console.error(`[SERVER] Making API request to: ${url}`);

    const response = await fetch(url, {signal: AbortSignal.timeout(API_TIMEOUT_MS), ...options, headers});

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        console.error(`[SERVER] API request failed: ${response.status} ${response.statusText}`);
        // The API answers refusals in JSON. An HTML page with one of these
        // statuses is a WAF or access proxy in front of it (Cloudflare's block
        // page, for one); reading it as an expired login sends the user to log
        // in again for nothing.
        const refused = [401, 403, 407, 429, 451].includes(response.status);
        const html = (response.headers.get("content-type") || "").toLowerCase().includes("html") || looksLikeHtml(body);
        if (refused && html) throw new ProxyBlockedError(response.status, endpoint, htmlTitle(body));
        throw new ApiError(response.status, endpoint, apiErrorDetail(body) || response.statusText);
    }

    // Self-hosted instances answer unknown API paths with the frontend's
    // index.html and a 200, so the status alone doesn't prove we hit the API.
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    if (emptyOk && !contentType && (await response.clone().text()) === "") return {};
    if (!contentType.includes("json")) {
        // A redirect to HTML is an auth proxy (SSO, Cloudflare Access) sending
        // us to its login page, not a missing endpoint. Our JWT can't get past
        // it, so re-running OpenReplay's login wouldn't help either.
        if (response.redirected) {
            throw new Error(`API request to ${url} was redirected to ${response.url} (${contentType || "no content type"}) — the instance sits behind a login proxy this server can't authenticate with`);
        }
        throw new EndpointMissingError(endpoint, `${url} returned ${contentType || "no content type"} instead of JSON — the endpoint does not exist on this instance.`);
    }

    return response.json();
}

// --- Filter helpers ---

// Fetch filter definitions for a project
export async function fetchFilters(siteId: string) {
    console.error(`[SERVER] Fetching filters for site ${siteId}...`);


    const {data} = await makeApiRequest(`/v2/api/${siteId}/filters`);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error(`Unexpected filters response for project ${siteId}: expected an object keyed by category`);
    }
    state.projectFilters[siteId] = data;
    console.error(`[SERVER] Cached filters for site ${siteId}`);
    return data;
}

// Get filters from cache or fetch them. Throws when the definitions can't be
// loaded: callers build queries from them, and a query built without them
// either drops the filters or mislabels events.
export async function getOrFetchFilters(siteId: string) {
    if (state.projectFilters[siteId]) {
        return state.projectFilters[siteId];
    }
    try {
        return await fetchFilters(siteId);
    } catch (err) {
        console.error(`[SERVER] Failed to fetch filters for site ${siteId}:`, err);
        if (err instanceof ApiError || err instanceof NotAuthenticatedError) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`Could not load filter definitions for project ${siteId}: ${reason}`);
    }
}

async function getFiltersForQuery(siteId: string) {
    try {
        return await getOrFetchFilters(siteId);
    } catch (err) {
        if (err instanceof ApiError || err instanceof NotAuthenticatedError) throw err;
        throw new Error(`${(err as Error).message}. The query was not run, since it can't be built correctly without them.`);
    }
}

type ModelPropertyFilter = {
    name: string;
    value?: Array<string | number>;
    operator?: string;
};

type ModelFilter = ModelPropertyFilter & {
    properties?: ModelPropertyFilter[];
};

// The frontend sends every value as a string (FilterItem.toJson).
function resolveValues(name: string, value: Array<string | number> | undefined): string[] {
    if (!value) return [];
    if (name === "userCountry" || name === "$country") {
        return value.map((v) => (typeof v === "string" ? resolveCountryValue(v) : String(v)));
    }
    return value.map(String);
}

const NULLARY_OPERATORS = new Set(["isAny", "isUndefined"]);

// Numbers compare with "=" like the frontend; isNot stays, the backend turns it
// into != for numeric columns. Booleans match on the value with "is".
function resolveOperator(operator: string | undefined, dataType: string | undefined): string {
    const type = (dataType || "string").toLowerCase();
    if ((type === "number" || type === "integer") && (!operator || operator === "is")) return "=";
    return operator || "is";
}

// LOCATION, CLICK and INPUT match through their default property. The frontend
// sends events with an empty top-level value, so a bare value goes there instead.
const EVENT_DEFAULT_PROPERTY: Record<string, string> = {
    LOCATION: "urlPath",
    CLICK: "label",
    INPUT: "label",
};

function editDistance(a: string, b: string): number {
    const row = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let prev = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const tmp = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
            prev = tmp;
        }
    }
    return row[b.length];
}

// Up to three catalog names that look like what was asked for.
function closestNames(wanted: string, candidates: {name: string; label: string}[]): string[] {
    const w = wanted.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!w) return [];
    return candidates
        .map(({name, label}) => {
            const forms = [name, label].map((f) => f.toLowerCase().replace(/[^a-z0-9]/g, "")).filter(Boolean);
            const score = Math.min(...forms.map((f) =>
                f.includes(w) || w.includes(f) ? 1 : editDistance(w, f)));
            return {name, score};
        })
        .filter((c) => c.score <= Math.max(2, Math.floor(w.length / 3)))
        .sort((a, b) => a.score - b.score)
        .slice(0, 3)
        .map((c) => c.name);
}

// Resolve simplified model filters into full API filter objects.
// Events are identified by their category in the /filters response (the
// `events` category) — the API definitions themselves don't carry an
// `isEvent` flag. Event filters can carry `properties`, which we render
// into the API's nested `filters` array (sub-filters), looking up each
// property's dataType in the `event` (Event Properties) category.
// Which list a filter set is for. The catalog marks each category (or entry)
// with the lists it works in, like the frontend's useCatalogue(scope): session
// search and cards take "sessions", the events feed "events".
export type FilterScope = "sessions" | "events";

// The category's scope wins over the entry's; none = every list. Event
// properties are picked per event, so their scope doesn't apply.
export function inScope(categoryName: string, category: any, def: any, scope: FilterScope): boolean {
    if (categoryName === "event") return true;
    const allowed = category?.scope ?? def?.scope;
    return !Array.isArray(allowed) || allowed.includes(scope);
}

export async function resolveFilters(
    siteId: string,
    modelFilters: ModelFilter[],
    warnings: string[] = [],
    scope: FilterScope = "sessions",
): Promise<any[]> {
    if (modelFilters.length === 0) return [];
    const filterDefs = await getFiltersForQuery(siteId);

    // Index defs by name, remembering which category they came from.
    // First-seen wins so events take precedence over same-named entries
    // elsewhere (e.g. session-level "duration" vs event property "duration").
    // A name outside this scope can't be used at the top level here.
    const defsByName: Record<string, { def: any; category: string }> = {};
    const otherScope = new Set<string>();
    for (const [categoryName, category] of Object.entries(filterDefs) as [string, any][]) {
        if (!category?.list) continue;
        for (const def of category.list) {
            if (categoryName !== "event" && !inScope(categoryName, category, def, scope)) {
                otherScope.add(def.name);
                continue;
            }
            if (!defsByName[def.name]) {
                defsByName[def.name] = { def, category: categoryName };
            }
        }
    }

    // Event properties live in the `event` category — used to look up
    // dataType/autoCaptured for sub-filters inside an event.
    const eventPropertyDefs: Record<string, any> = {};
    const eventCategory = (filterDefs as any).event;
    if (eventCategory?.list) {
        for (const def of eventCategory.list) {
            eventPropertyDefs[def.name] = def;
        }
    }

    // A name the project doesn't have would go out as a string attribute nobody
    // has, and the answer (nothing, or everything) would read as a real result.
    const known = Object.keys(defsByName);
    const canonical = (name: string): string => {
        if (defsByName[name] || (name === "duration" && scope === "sessions")) return name;
        if (otherScope.has(name)) {
            throw new UsageError(
                `"${name}" isn't a filter for ${scope === "events" ? "the events feed" : "sessions and cards"}.`,
                `get_available_filters with scope "${scope}" lists the names that work here. The query was not run.`,
                "unknown_filter",
            );
        }
        const lower = name.toLowerCase();
        const match = known.find((k) => k.toLowerCase() === lower)
            ?? known.find((k) => String(defsByName[k].def.displayName ?? "").toLowerCase() === lower);
        if (match) return match;
        const near = closestNames(name, known.map((k) => ({name: k, label: String(defsByName[k].def.displayName ?? "")})));
        throw new UsageError(
            `Unknown filter "${name}" for this project.` + (near.length ? ` Did you mean: ${near.join(", ")}?` : ""),
            "Use a name from get_available_filters (events, attributes, segments or features). The query was not run.",
            "unknown_filter",
        );
    };
    modelFilters = modelFilters.map((mf) => ({...mf, name: canonical(mf.name)}));

    const buildPropertyFilter = (sf: ModelPropertyFilter) => {
        const def = eventPropertyDefs[sf.name] || defsByName[sf.name]?.def;
        // Custom event properties aren't all in the catalog, so this one only warns.
        if (!def) warnings.push(`Property "${sf.name}" isn't in this project's filter catalog; it was matched as a string.`);
        const dataType = def?.dataType || "string";
        return {
            value: resolveValues(sf.name, sf.value),
            operator: resolveOperator(sf.operator, dataType),
            dataType,
            propertyOrder: "and",
            filters: [],
            isEvent: false,
            name: sf.name,
            autoCaptured: def?.autoCaptured ?? true,
            isSegment: false,
        };
    };
    // Like the frontend, drop properties that would match on nothing.
    const hasCondition = (f: { value: string[]; operator: string }) =>
        f.value.some((v) => v !== "") || NULLARY_OPERATORS.has(f.operator);

    return modelFilters.map((mf) => {
        const lookup = defsByName[mf.name];
        const def = lookup?.def;
        const isEvent = lookup?.category === "events";

        // Segments and features are references, not attributes; these mirror the
        // frontend's shapes. The backend expands a filter with a searchId into
        // the segment's saved filters.
        if (lookup?.category === "segments") {
            return {
                value: [String(def.searchId)],
                operator: "is",
                dataType: "string",
                propertyOrder: "and",
                filters: [],
                isEvent: true,
                name: def.name,
                autoCaptured: false,
                isSegment: true,
                searchId: def.searchId,
            };
        }
        if (lookup?.category === "features") {
            const tagId = String(def.tagId);
            return {
                value: [tagId],
                operator: "is",
                dataType: "string",
                propertyOrder: "and",
                filters: [{name: "tagId", value: [tagId], operator: "is", dataType: "string", isEvent: false}],
                isEvent: true,
                name: "TAG_TRIGGER",
                autoCaptured: false,
                isSegment: false,
            };
        }

        // The model gives seconds, 0 meaning no bound; the API takes [minMs, maxMs]
        // with "=" and skips an empty bound ("0" would be a real one).
        // A single value is a minimum, or a maximum with "<" / "<=".
        if (mf.name === "duration" && !isEvent && (def?.autoCaptured ?? true)) {
            const secs = (mf.value || []).map((v) => Math.max(Number(v) || 0, 0));
            const [min = 0, max = 0] = secs.length === 1 && (mf.operator === "<" || mf.operator === "<=") ? [0, secs[0]] : secs;
            const bound = (s: number) => (s > 0 ? String(s * 1000) : "");
            return {
                value: [bound(min), bound(max)],
                operator: "=",
                dataType: "number",
                propertyOrder: "and",
                filters: [],
                isEvent: false,
                name: "duration",
                autoCaptured: true,
                isSegment: false,
            };
        }

        const dataType = def?.dataType || "string";
        let subFilters = (mf.properties || []).map(buildPropertyFilter).filter(hasCondition);
        let topValue = resolveValues(mf.name, mf.value);
        const defaultProperty = isEvent ? EVENT_DEFAULT_PROPERTY[mf.name] : undefined;
        if (defaultProperty && subFilters.length === 0 && topValue.length > 0) {
            subFilters = [buildPropertyFilter({name: defaultProperty, value: topValue, operator: mf.operator})];
            topValue = [];
        }
        // When an event has properties, matching happens through them.
        if (subFilters.length > 0) topValue = [];

        return {
            value: topValue,
            operator: isEvent && subFilters.length > 0 ? "is" : resolveOperator(mf.operator, dataType),
            dataType,
            propertyOrder: "and",
            filters: subFilters,
            isEvent,
            name: mf.name,
            autoCaptured: def?.autoCaptured ?? true,
            isSegment: false,
            ...(lookup?.category === "metadata" ? {source: def.displayName || def.name} : {}),
        };
    });
}

// --- Data fetching ---

export const DAY_MS = 24 * 60 * 60 * 1000;

export type DateRange = { startTs: number; endTs: number; custom: boolean };

// A bare "YYYY-MM-DD" is a whole calendar day in local time (the server runs on
// the user's machine): midnight as a start, the next midnight as an end.
// `new Date("2026-10-01")` would give UTC midnight, and as an end bound drop
// everything recorded that day.
function parseDateBound(value: string, isEnd: boolean): number {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!m) return new Date(value).getTime();
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (isEnd ? 1 : 0)).getTime();
}

const PERIOD_UNITS: Record<string, number> = {h: 60 * 60 * 1000, d: DAY_MS, w: 7 * DAY_MS, mo: 30 * DAY_MS};

// "24h", "7d", "2w", "3mo" back from now; "today" / "yesterday" are local calendar days.
function parsePeriod(period: string, now: number): {startTs: number; endTs: number} {
    const p = period.trim().toLowerCase();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    if (p === "today") return {startTs: midnight.getTime(), endTs: now};
    if (p === "yesterday") {
        const start = new Date(midnight);
        start.setDate(start.getDate() - 1);
        return {startTs: start.getTime(), endTs: midnight.getTime()};
    }
    const m = /^(\d+)\s*(h|d|w|mo)$/.exec(p);
    if (!m || Number(m[1]) === 0) {
        throw new UsageError(`Invalid period "${period}".`, "Use e.g. 24h, 7d, 2w, 3mo, today or yesterday, or pass startDate/endDate.");
    }
    return {startTs: now - Number(m[1]) * PERIOD_UNITS[m[2]], endTs: now};
}

// Turn the optional period / ISO start and end dates into a query range.
// Explicit dates win over period. A missing end is now, a missing start is
// `defaultSpanMs` before the end, and the end never runs past now.
export function parseDateRange(startDate?: string, endDate?: string, defaultSpanMs: number = DAY_MS, period?: string): DateRange {
    const now = Date.now();
    if (period && !startDate && !endDate) {
        return {...parsePeriod(period, now), custom: true};
    }
    // period with only an end date is "that long, ending then".
    if (period && endDate && !startDate) {
        const relative = parsePeriod(period, now);
        if (/^(today|yesterday)$/i.test(period.trim())) {
            throw new UsageError(`period "${period}" can't be combined with endDate.`, "Pass startDate and endDate, or the period alone.");
        }
        defaultSpanMs = relative.endTs - relative.startTs;
    }
    const endTs = Math.min(endDate ? parseDateBound(endDate, true) : now, now);
    const startTs = startDate ? parseDateBound(startDate, false) : endTs - defaultSpanMs;
    if (isNaN(startTs) || isNaN(endTs)) {
        throw new UsageError(`Invalid date. startDate="${startDate}", endDate="${endDate}".`, 'Use ISO 8601 like "2026-02-10", or period like "7d".');
    }
    if (startTs >= endTs) {
        throw new UsageError("startDate must be before endDate, and not in the future.", `Today is ${localDay(now)}.`);
    }
    return {startTs, endTs, custom: Boolean(startDate || endDate)};
}

function localDay(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// What a result reports back: ISO bounds for the model, local days for the view's title.
export function describeRange({startTs, endTs}: {startTs: number; endTs: number}) {
    return {
        range: {start: new Date(startTs).toISOString(), end: new Date(endTs).toISOString()},
        startDate: localDay(startTs),
        endDate: localDay(endTs - 1),
    };
}

// Resolve a tool's siteId/projectName pair to a project ID. With neither, the
// project of the last successful call is reused, or the only project there is.
// The project list is reloaded once on a miss, so a cold start or a newly
// created project still resolves.
export async function resolveSiteId(args: {siteId?: string; projectName?: string}): Promise<string> {
    const siteId = await findSiteId(args);
    // Only a project the account really has becomes the default: an id the
    // model mistyped would otherwise stick for every later call.
    if (state.projects.length === 0) await fetchProjects().catch(() => {});
    if (isKnownProject(siteId)) await setLastProject(siteId);
    return siteId;
}

async function findSiteId(args: {siteId?: string; projectName?: string}): Promise<string> {
    if (args.siteId) {
        // It goes into the request path as is.
        if (!/^\d+$/.test(args.siteId)) {
            throw new UsageError(`"${args.siteId}" is not a project ID.`, "Project IDs are numbers; pass the project's name as projectName instead.", "unknown_project");
        }
        return args.siteId;
    }
    if (args.projectName) {
        let projectId = getProjectIdByName(args.projectName);
        if (!projectId) {
            await fetchProjects();
            projectId = getProjectIdByName(args.projectName);
        }
        if (!projectId) {
            throw new UsageError(
                `Project "${args.projectName}" not found.`,
                `Available projects: ${projectList()}. Ask the user which one if it isn't obvious.`,
                "unknown_project",
            );
        }
        return projectId;
    }
    if (state.projects.length === 0) await fetchProjects();
    // A remembered project that is gone (deleted, or another account) is not used.
    if (state.lastProjectId && isKnownProject(state.lastProjectId)) return state.lastProjectId;
    if (state.projects.length === 1) return state.projects[0].projectId;
    if (state.projects.length === 0) {
        throw new UsageError("This account has no projects.", "The user has to create one in OpenReplay first.", "no_projects");
    }
    throw new UsageError(
        "No project was given and none has been used yet.",
        `Pass projectName. Available projects: ${projectList()}. Ask the user which one if they didn't say.`,
        "project_required",
    );
}

const isKnownProject = (siteId: string) => state.projects.some((p) => p.projectId === siteId);

function projectList(): string {
    return state.projects.map((p) => `${p.name} (${p.projectId})`).join(", ") || "none";
}

export function projectName(siteId: string): string | undefined {
    return state.projects.find((p) => p.projectId === siteId)?.name;
}

// What the session list renders plus what the model needs to pick a session.
// The search response carries far more, and the whole result lands in context.
const SESSION_FIELDS = [
    "sessionId", "userId", "userAnonymousId", "startTs", "duration", "eventsCount", "errorsCount",
    "pagesCount", "issueTypes", "userBrowser", "userOs", "userDeviceType", "userCountry", "userCity", "metadata",
];

// Fetch recent sessions from OpenReplay
export async function fetchRecentSessions(
    siteId: string,
    limit: number,
    filters: any[],
    range: DateRange,
    page: number = 1,
) {
    console.error(`[SERVER] Fetching recent sessions for site ${siteId}...`);


    const {startTs, endTs} = range;

    // Only the fields the sessions/search handler binds (the frontend's SEARCH_REQUEST_FIELDS).
    const searchPayload = {
        filters: filters,
        startTimestamp: Math.floor(startTs / 1000) * 1000,
        endTimestamp: Math.floor(endTs / 1000) * 1000,
        sort: "startTs",
        order: "desc",
        eventsOrder: "then",
        limit,
        page,
    };

    const {data} = await makeApiRequest(`/v2/api/${siteId}/sessions/search`, {
        method: "POST",
        body: JSON.stringify(searchPayload),
    });

    console.error(`[SERVER] Found ${data.sessions?.length || 0} sessions (total ${data.total})`);

    // Construct player URLs for each session — use the UI URL directly.
    // No JWT in the URL: the user opening the link is authenticated by their
    // existing OpenReplay browser session. Tokens in URLs leak into browser
    // history, server logs, and Referer headers.
    const baseUrl = state.appUrl.replace(/\/+$/, '');

    const sessions = (data.sessions ?? []).map((session: any) => ({
        ...Object.fromEntries(SESSION_FIELDS.filter((k) => session[k] !== undefined).map((k) => [k, session[k]])),
        startedAt: session.startTs ? new Date(session.startTs).toISOString() : undefined,
        replayUrl: `${baseUrl}/${siteId}/session/${session.sessionId}`,
    }));

    console.error(`[SERVER] Returning ${sessions.length} sessions`);

    return {sessions, total: Number(data.total ?? sessions.length)};
}

// Fetch projects from OpenReplay
export async function fetchProjects() {
    state.projects = await listProjects();
    return state.projects;
}

// The account's projects, without touching state when a candidate token is being checked.
export async function listProjects(check?: TokenCheck) {
    console.error("[SERVER] Fetching projects...");

    // The Go api accepts MCP tokens; chalice's /projects doesn't. Older
    // instances don't have the Go route yet (404, or index.html instead of
    // JSON), so fall back to chalice there. Anything else is a real failure.
    let data;
    try {
        ({data} = await makeApiRequest("/v2/api/projects", {}, check));
    } catch (error) {
        const missing = error instanceof EndpointMissingError || (error instanceof ApiError && error.status === 404);
        if (!missing) throw error;
        console.error(`[SERVER] /v2/api/projects not found, falling back to /projects: ${error}`);
        ({data} = await makeApiRequest("/projects", {}, check));
    }
    console.error(`[SERVER] Found ${data?.length || 0} projects`);

    return (data ?? []).map((project: any) => ({
        projectId: String(project.projectId),
        name: project.name,
    }));
}

// --- Cards ---
//
// A card is what the frontend's Widget.toJson sends: /cards/try charts it over
// a date range (the view tools) and /cards stores it (save_card). Both start
// from the same builder, so a saved card is the chart the user was shown.

export type Card = Record<string, any>;

// One series over the filters, as the frontend's FilterSeries sends it.
function cardSeries(filters: any[], name = "Series 1") {
    return {
        name,
        filter: {
            filters,
            excludes: [],
            eventsOrder: "then",
            startTimestamp: 0,
            endTimestamp: 0,
            page: 1,
            limit: 10,
        },
    };
}

export function timeseriesCard(filters: any[] = []): Card {
    return {
        metricOf: "sessionCount",
        metricValue: [],
        metricType: "timeseries",
        metricFormat: "sessionCount",
        viewType: "lineChart",
        name: "Sessions Over Time",
        series: [{seriesId: null, ...cardSeries(filters, "Sessions")}],
    };
}

export function pathAnalysisCard(startPoint?: string, filters: any[] = []): Card {
    return {
        metricOf: "sessionCount",
        metricValue: ["location"],
        metricType: "pathAnalysis",
        metricFormat: "sessionCount",
        viewType: "lineChart",
        name: "User Journey",
        series: [cardSeries(filters)],
        rows: 5,
        stepsBefore: 0,
        stepsAfter: 5,
        columns: 4,
        hideExcess: true,
        startType: "start",
        // The frontend puts the start path in LOCATION's urlPath property.
        startPoint: [
            {
                value: [],
                operator: "is",
                dataType: "string",
                propertyOrder: "and",
                filters: startPoint ? [buildPropertySubFilter("urlPath", startPoint, "is")] : [],
                isEvent: true,
                name: "LOCATION",
                autoCaptured: true,
            },
        ],
        excludes: [],
    };
}

export function webVitalsCard(filters: any[] = []): Card {
    // The endpoint needs exactly one event in the series (the frontend caps it
    // at one). Without a page filter from the caller, use the frontend's
    // default: LOCATION with urlPath "is any".
    const hasEvent = filters.some((f) => f.isEvent && f.name === "LOCATION");
    const locationFilter = {
        value: [],
        operator: "is",
        dataType: "string",
        propertyOrder: "and",
        filters: [{...buildPropertySubFilter("urlPath", "", "isAny"), value: []}],
        isEvent: true,
        name: "LOCATION",
        autoCaptured: true,
        isSegment: false,
    };
    return {
        metricOf: "webVitalUrl",
        metricValue: [],
        metricType: "webVital",
        metricFormat: "sessionCount",
        viewType: "chart",
        name: "Web Vitals",
        series: [cardSeries(hasEvent ? filters : [locationFilter, ...filters])],
    };
}

// A table card's series keeps the Filter default, "then", as in the frontend
// (metricStore.changeType leaves it alone), so the same filters match the
// same sessions as in session search and the trend chart.
export function tableCard(metricOf: string, filters: any[] = []): Card {
    return {
        metricOf,
        metricValue: [],
        metricType: "table",
        metricFormat: "sessionCount",
        viewType: "table",
        name: `Top ${metricOf}`,
        // Only the errors table reads it: most sessions first, for "top errors".
        ...(metricOf === "jsException" ? {sortBy: "sessions"} : {}),
        series: [cardSeries(filters)],
        rows: 5,
    };
}

export function funnelCard(stepFilters: any[], filters: any[] = []): Card {
    return {
        metricOf: "sessionCount",
        metricValue: [],
        metricType: "funnel",
        metricFormat: "sessionCount",
        viewType: "chart",
        name: "Funnel Analysis",
        series: [cardSeries([...stepFilters, ...filters])],
    };
}

// Chart a card over a date range, as the card editor's preview does.
async function chartCard(siteId: string, card: Card, query: {startTimestamp: number; endTimestamp: number; density: number; limit?: number}) {
    const {data} = await makeApiRequest(`/v2/api/${siteId}/cards/try`, {
        method: "POST",
        body: JSON.stringify({...card, page: 1, limit: 20, sortOrder: "desc", ...query}),
    });
    return data;
}

// Store a card. /cards/try reads a journey's settings at the top level, while
// /cards keeps them in card_info (backend/pkg/analytics/cards CardInfo).
export async function createCard(siteId: string, card: Card, name: string) {
    const {rows, stepsBefore, stepsAfter, startPoint, excludes} = card;
    const {data} = await makeApiRequest(`/v2/api/${siteId}/cards`, {
        method: "POST",
        body: JSON.stringify({...card, name, card_info: {rows, stepsBefore, stepsAfter, startPoint, excludes}}),
    });
    console.error(`[SERVER] Saved card ${data?.metricId} (${card.metricType})`);
    return data;
}

export async function fetchCard(siteId: string, metricId: number) {
    const {data} = await makeApiRequest(`/v2/api/${siteId}/cards/${metricId}`);
    return data;
}

export async function fetchDashboards(siteId: string): Promise<{dashboardId: number; name: string}[]> {
    const {data} = await makeApiRequest(`/v2/api/${siteId}/dashboards`);
    return Array.isArray(data) ? data : (data?.dashboards ?? []);
}

// The size the frontend gives a new widget (Widget.toJson config): funnels,
// journeys and the errors table take the full width, journeys two rows.
export function widgetConfig(card: {metricType: string; metricOf?: string}) {
    const wide = card.metricType === "funnel" || card.metricType === "pathAnalysis" || card.metricOf === "jsException";
    return {col: wide ? 4 : 2, row: card.metricType === "pathAnalysis" ? 2 : 1};
}

// Adding a card that is already on the dashboard changes nothing (AddCards skips it).
export async function addCardToDashboard(siteId: string, dashboardId: number, card: {metricId: number; metricType: string; metricOf?: string}) {
    await makeApiRequest(`/v2/api/${siteId}/dashboards/${dashboardId}/cards`, {
        method: "POST",
        body: JSON.stringify({metric_ids: [card.metricId], config: widgetConfig(card)}),
        emptyOk: true,
    });
    console.error(`[SERVER] Added card ${card.metricId} to dashboard ${dashboardId}`);
}

// Fetch sessions timeseries chart data
export async function fetchSessionsTimeseries(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    density: number = 24,
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching sessions timeseries for site ${siteId} (${startTimestamp} - ${endTimestamp}, density: ${density})...`);
    const data = await chartCard(siteId, timeseriesCard(filters), {startTimestamp, endTimestamp, density});
    console.error(`[SERVER] Got ${data?.length || 0} timeseries data points`);
    return data;
}

// Fetch path analysis (user journey / sankey) data
export async function fetchPathAnalysis(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    startPoint?: string,
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching path analysis for site ${siteId} (start point: ${startPoint || "auto"})...`);
    const data = await chartCard(siteId, pathAnalysisCard(startPoint, filters), {startTimestamp, endTimestamp, density: 5});
    console.error(`[SERVER] Got path analysis: ${data?.nodes?.length || 0} nodes, ${data?.links?.length || 0} links`);
    return data;
}

// Fetch Web Vitals data
export async function fetchWebVitals(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching web vitals for site ${siteId}...`);
    const data = await chartCard(siteId, webVitalsCard(filters), {startTimestamp, endTimestamp, density: 24});
    console.error(`[SERVER] Got web vitals data: ${Object.keys(data || {}).join(", ")}`);
    return data;
}

// Fetch table data (top pages, top browsers, top countries, top requests, etc.)
export async function fetchTableData(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    metricOf: string,
    limit: number = 20,
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching table data for site ${siteId}, metricOf=${metricOf}...`);
    const data = await chartCard(siteId, tableCard(metricOf, filters), {startTimestamp, endTimestamp, density: 24, limit});
    const table = normalizeTableData(data, metricOf);
    console.error(`[SERVER] Got table data: ${table.values.length} values, total=${table.total}`);
    return table;
}

// Table cards answer { values, total, count }, or, since breakdowns, the same
// under data.series[<first>] (flat or in $overall), like the frontend's
// transformTableSeriesFormat. Resolution rows carry no name.
function normalizeTableData(data: any, metricOf: string) {
    let table = data;
    if (data?.series && typeof data.series === "object") {
        const first: any = Object.values(data.series)[0];
        table = first?.$overall ?? first;
    }
    // The errors table answers {total, errors: [...]} (TableErrorsQueryBuilder); one row per error.
    if (metricOf === "jsException") {
        const values = (table?.errors ?? []).map((e: any) => ({
            name: [e.name, e.message].filter(Boolean).join(": ").slice(0, 200) || "(unnamed error)",
            total: e.sessions ?? 0,
            users: e.users,
            occurrences: e.total,
            lastOccurrence: e.lastOccurrence ? new Date(e.lastOccurrence).toISOString() : undefined,
            errorId: e.errorId,
        }));
        return {values, total: table?.total ?? values.length, count: values.length};
    }
    const values = (table?.values ?? []).map((v: any) => metricOf === "screenResolution"
        ? {...v, name: `${v.centerWidth}x${v.centerHeight}`, total: v.totalInGroup || v.total || 0}
        : v);
    return {values, total: table?.total ?? values.length, count: table?.count ?? 0};
}

// Build a property sub-filter object (e.g. urlPath, label) for an event step.
function buildPropertySubFilter(name: string, value: string, operator: string) {
    return {
        value: [value],
        operator,
        dataType: "string",
        propertyOrder: "and",
        filters: [],
        isEvent: false,
        name,
        autoCaptured: true,
        isSegment: false,
    };
}

export type FunnelStepInput = string | { type: string; value?: string; operator?: string };

// Resolve user-friendly funnel step descriptors into the API's filter shape.
// A bare string is shorthand for a LOCATION step matching a URL path.
// Object steps select an event by name; for autoCaptured=false (custom)
// events the value is ignored — only the event name is sent.
// autoCaptured events every project has; a funnel made only of these doesn't
// need the project's filter definitions.
const BUILTIN_EVENTS = new Set(["LOCATION", "CLICK", "INPUT", "ISSUE", "ERROR", "REQUEST", "PERFORMANCE"]);

export async function resolveFunnelSteps(
    siteId: string,
    steps: FunnelStepInput[],
): Promise<any[]> {
    const needsDefs = steps.some((step) => typeof step !== "string" && !BUILTIN_EVENTS.has(step.type));
    const filterDefs = needsDefs ? await getFiltersForQuery(siteId) : null;

    const eventDefs: Record<string, any> = {};
    const eventCategory = (filterDefs as any)?.events;
    if (eventCategory?.list) {
        for (const def of eventCategory.list) {
            eventDefs[def.name] = def;
        }
    }

    return steps.map((step) => {
        const isShorthand = typeof step === "string";
        const eventName = isShorthand ? "LOCATION" : step.type;
        const value = isShorthand ? step : step.value;
        const operator = isShorthand ? "is" : (step.operator || "is");

        const def = eventDefs[eventName];
        // Trust the project's filter defs; if the event isn't there, assume
        // it's a built-in (autoCaptured=true) and let the API surface any error.
        const autoCaptured = def?.autoCaptured ?? true;

        // Custom events (autoCaptured=false) — bare event reference, no value/sub-filters.
        if (!autoCaptured) {
            return {
                value: [],
                operator: "is",
                dataType: def?.dataType || "string",
                propertyOrder: "and",
                filters: [],
                isEvent: true,
                name: eventName,
                autoCaptured: false,
                isSegment: false,
            };
        }

        // autoCaptured event with a "natural" sub-filter (LOCATION/CLICK/INPUT).
        const propertyName = EVENT_DEFAULT_PROPERTY[eventName];
        const subFilters = propertyName && value
            ? [buildPropertySubFilter(propertyName, value, operator)]
            : [];

        // Top-level value is empty when sub-filters carry the value.
        const topValue = subFilters.length === 0 && value ? [value] : [];

        return {
            value: topValue,
            operator: subFilters.length > 0 ? "is" : operator,
            dataType: def?.dataType || "string",
            propertyOrder: "and",
            filters: subFilters,
            isEvent: true,
            name: eventName,
            autoCaptured: true,
            isSegment: false,
        };
    });
}

// Fetch funnel data (step-by-step conversion)
export async function fetchFunnel(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    stepFilters: any[],
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching funnel for site ${siteId}, ${stepFilters.length} step(s)...`);
    const data = await chartCard(siteId, funnelCard(stepFilters, filters), {startTimestamp, endTimestamp, density: 24});
    console.error(`[SERVER] Got funnel data: ${data?.stages?.length || 0} stages`);
    return data;
}

// Fetch session replay metadata
export async function fetchSessionReplay(siteId: string, sessionId: string) {
    console.error(`[SERVER] Fetching session replay for ${sessionId} in site ${siteId}...`);


    const {data} = await makeApiRequest(`/v2/api/${siteId}/sessions/${encodeURIComponent(sessionId)}/replay`);
    return data;
}

// Fetch session events (errors, events, incidents, issues, userEvents)
export async function fetchSessionEvents(siteId: string, sessionId: string) {
    console.error(`[SERVER] Fetching session events for ${sessionId} in site ${siteId}...`);


    const {data} = await makeApiRequest(`/v2/api/${siteId}/sessions/${encodeURIComponent(sessionId)}/events`);
    return data;
}

// Fetch recent events (data management / analytics)
export async function fetchEvents(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    limit: number = 50,
    page: number = 1,
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching events for site ${siteId}...`);

    const payload = {
        sortOrder: "desc",
        sortBy: "created_at",
        limit,
        startTimestamp,
        endTimestamp,
        columns: ["$city", "$os", "$auto_captured", "$user_id"],
        page,
        filters,
    };

    const {data} = await makeApiRequest(`/v2/api/${siteId}/events`, {
        method: "POST",
        body: JSON.stringify(payload),
    });

    console.error(`[SERVER] Got ${data?.events?.length || 0} events (total: ${data?.total || 0})`);
    return data;
}

// Fetch users (data management / analytics)
export async function fetchUsers(
    siteId: string,
    startTimestamp: number,
    endTimestamp: number,
    limit: number = 50,
    page: number = 1,
    query: string = "",
    filters: any[] = [],
) {
    console.error(`[SERVER] Fetching users for site ${siteId}...`);

    const payload = {
        sortOrder: "desc",
        sortBy: "$created_at",
        limit,
        startTimestamp,
        endTimestamp,
        columns: ["$avatar", "$email", "$state", "$city", "$country", "$created_at", "$name", "$last_seen"],
        page,
        filters,
        query,
    };

    const {data} = await makeApiRequest(`/v2/api/${siteId}/users`, {
        method: "POST",
        body: JSON.stringify(payload),
    });

    console.error(`[SERVER] Got ${data?.users?.length || 0} users (total: ${data?.total || 0})`);
    return data;
}

// One user's profile (the frontend's user page).
export async function fetchUser(siteId: string, userId: string) {
    const {data} = await makeApiRequest(`/v2/api/${siteId}/users/${encodeURIComponent(userId)}`);
    return data;
}

// One user's event feed, newest first.
export async function fetchUserActivity(
    siteId: string,
    userId: string,
    startTimestamp: number,
    endTimestamp: number,
    limit: number = 50,
    page: number = 1,
) {
    const {data} = await makeApiRequest(`/v2/api/${siteId}/users/${encodeURIComponent(userId)}/activity`, {
        method: "POST",
        body: JSON.stringify({
            sortOrder: "desc",
            sortBy: "created_at",
            limit,
            startTimestamp,
            endTimestamp,
            page,
            hideEvents: [],
        }),
    });
    return data;
}

export interface PollAttempt {
    attempt: number;
    status: number | null;       // HTTP status, or null if fetch threw
    elapsedMs: number;
    body: string;                // truncated to 200 chars
    error?: string;              // non-AbortError fetch errors
}

// Compact summary suitable for embedding in a tool response. Avoids per-attempt
// arrays so the JSON fits inside Claude Desktop's log truncation budget.
export interface PollSummary {
    totalAttempts: number;
    statusCounts: Record<string, number>;   // e.g. { "404": 30 } or { "fetch_error": 30 }
    lastStatus: number | "fetch_error" | null;
    lastBody: string;                       // truncated
    firstError?: string;                    // first non-Abort fetch error
}

export interface PollAuthResult {
    jwt: string | null;
    statusUrl: string;
    summary: PollSummary;
    durationMs: number;
    aborted: boolean;
    timedOut: boolean;
}

function summarize(trace: PollAttempt[]): PollSummary {
    const statusCounts: Record<string, number> = {};
    let lastStatus: number | "fetch_error" | null = null;
    let lastBody = "";
    let firstError: string | undefined;

    for (const a of trace) {
        if (a.error) {
            statusCounts["fetch_error"] = (statusCounts["fetch_error"] || 0) + 1;
            lastStatus = "fetch_error";
            if (!firstError) firstError = a.error;
        } else {
            const key = String(a.status);
            statusCounts[key] = (statusCounts[key] || 0) + 1;
            lastStatus = a.status;
            lastBody = a.body || "<empty>";
        }
    }

    return {
        totalAttempts: trace.length,
        statusCounts,
        lastStatus,
        lastBody: lastBody.length > 200 ? lastBody.slice(0, 200) + "...(truncated)" : lastBody,
        firstError,
    };
}

// Adopt a token: caches and the default project belong to the previous account, so they go.
export async function storeLogin(jwt: string) {
    state.jwt = jwt;
    noteBrowserLogin();
    // Anything still in flight for the previous token (the startup plan read) is stale now.
    state.authEpoch++;
    state.userData = {authenticated: true};
    state.pendingAuthCodes = [];
    state.lastProjectId = null;
    // The plan was the previous account's: unknown until this one's is read.
    state.planFeatures = null;
    clearInstanceCaches();
    await savePersistedState();
}

// The backend hands the token only to a request that carries the approval code,
// which it shows to the user on the page where they approved. The state alone
// is known to whoever wrote the link, so it proves nothing.
const authStatusUrl = (appUrl: string, authCode: string, clientId: string, approvalCode: string) =>
    `${buildApiUrl(appUrl, '/v1/mcp/auth-status')}?state=${encodeURIComponent(authCode)}` +
    `&client_id=${encodeURIComponent(clientId)}&code=${encodeURIComponent(approvalCode)}`;

// A token a login check produced is only good for the instance and the login
// it was asked for: the instance may have been switched, or the login
// finished or abandoned, while the request was out.
export function loginStillWanted(appUrl: string, authCode: string): boolean {
    return state.appUrl === appUrl && state.pendingAuthCodes.includes(authCode);
}

// Poll the backend for browser-based auth approval.
// `appUrl` is the user-facing OpenReplay URL — the API host is derived via getApiBase.
export async function pollForAuth(
    appUrl: string,
    authCode: string,
    clientId: string,
    approvalCode: string,
    timeoutMs: number = 60_000,
    intervalMs: number = 2_000,
): Promise<PollAuthResult> {
    const abortController = createPollAbortController();
    try {
        return await runAuthPoll(abortController, appUrl, authCode, clientId, approvalCode, timeoutMs, intervalMs);
    } finally {
        releasePollAbortController(abortController);
    }
}

async function runAuthPoll(
    abortController: AbortController,
    appUrl: string,
    authCode: string,
    clientId: string,
    approvalCode: string,
    timeoutMs: number,
    intervalMs: number,
): Promise<PollAuthResult> {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    const statusUrl = authStatusUrl(appUrl, authCode, clientId, approvalCode);
    const trace: PollAttempt[] = [];

    // The state and approval codes and the answer's body are enough to take the token, so none is logged.
    console.error(`[POLL] Starting auth polling`);
    console.error(`[POLL]   url: ${buildApiUrl(appUrl, '/v1/mcp/auth-status')}`);
    console.error(`[POLL]   timeout: ${timeoutMs}ms, interval: ${intervalMs}ms, deadline: ${new Date(deadline).toISOString()}`);

    let attempt = 0;
    while (Date.now() < deadline) {
        attempt++;
        if (abortController.signal.aborted) {
            console.error(`[POLL] [#${attempt}] aborted before fetch`);
            return { jwt: null, statusUrl, summary: summarize(trace), durationMs: Date.now() - startedAt, aborted: true, timedOut: false };
        }

        const attemptStart = Date.now();
        try {
            const res = await fetch(statusUrl, {signal: abortController.signal});
            const elapsedMs = Date.now() - attemptStart;
            const bodyText = await res.text().catch(() => "");
            const remaining = Math.max(0, deadline - Date.now());
            const truncatedBody = res.ok
                ? "<not logged>"
                : bodyText.length > 200 ? bodyText.slice(0, 200) + "...(truncated)" : bodyText;

            console.error(
                `[POLL] [#${attempt}] status=${res.status} elapsed=${elapsedMs}ms remaining=${remaining}ms ` +
                `body=${truncatedBody || "<empty>"}`
            );

            trace.push({ attempt, status: res.status, elapsedMs, body: truncatedBody });

            if (res.ok) {
                let parsed: any = null;
                try {
                    parsed = bodyText ? JSON.parse(bodyText) : null;
                } catch {
                    console.error(`[POLL] [#${attempt}] response body is not JSON, continuing to poll`);
                }

                if (parsed?.jwt) {
                    console.error(`[POLL] [#${attempt}] auth approved, jwt length=${String(parsed.jwt).length}`);
                    return { jwt: parsed.jwt, statusUrl, summary: summarize(trace), durationMs: Date.now() - startedAt, aborted: false, timedOut: false };
                }

                console.error(`[POLL] [#${attempt}] no jwt in response yet, continuing`);
            } else if (res.status === 404 || res.status === 408 || res.status === 422) {
                // The user only has a code once the approval exists, so these are final:
                // wrong or already used code (404), collected too late (408), refused (422).
                console.error(`[POLL] [#${attempt}] final answer, not polling further`);
                return { jwt: null, statusUrl, summary: summarize(trace), durationMs: Date.now() - startedAt, aborted: false, timedOut: false };
            } else {
                console.error(`[POLL] [#${attempt}] non-OK response, will keep polling`);
            }
        } catch (err: any) {
            const elapsedMs = Date.now() - attemptStart;
            if (err?.name === "AbortError") {
                console.error(`[POLL] [#${attempt}] aborted during fetch (elapsed=${elapsedMs}ms)`);
                return { jwt: null, statusUrl, summary: summarize(trace), durationMs: Date.now() - startedAt, aborted: true, timedOut: false };
            }
            const errorMsg = err?.message || String(err);
            console.error(`[POLL] [#${attempt}] fetch threw after ${elapsedMs}ms:`, errorMsg);
            trace.push({ attempt, status: null, elapsedMs, body: "", error: errorMsg });
        }

        await new Promise((r) => {
            const timer = setTimeout(r, intervalMs);
            abortController.signal.addEventListener("abort", () => {
                clearTimeout(timer);
                r(undefined);
            }, {once: true});
        });
    }

    const summary = summarize(trace);
    console.error(
        `[POLL] timed out after ${attempt} attempt(s) (~${timeoutMs}ms) ` +
        `statusCounts=${JSON.stringify(summary.statusCounts)} ` +
        `lastStatus=${summary.lastStatus} ` +
        `lastBody=${summary.lastBody || "<empty>"}`
    );
    return { jwt: null, statusUrl, summary, durationMs: Date.now() - startedAt, aborted: false, timedOut: true };
}

// Helper function to resolve project name to ID
export function getProjectIdByName(projectName: string): string | null {
    const wanted = projectName.trim().toLowerCase();
    const project = state.projects.find((p) => p.name.toLowerCase() === wanted)
        ?? state.projects.find((p) => p.projectId === wanted);
    return project ? project.projectId : null;
}
