import {z} from "zod";

// Every tool's inputSchema lives here and is passed to registerTool as-is, so
// what the model sees and what the handler receives can't drift apart. Keep
// descriptions short: they ship in every conversation's tool list, and the
// filter grammar is spelled out once, in get_available_filters.
//
// Examples go in `.meta({examples})`: it lands in the JSON schema, which hosts
// hand to the model. A tool's `_meta.examples` is read by no host.

const SiteId = z.string().optional().describe("Project ID, when known. Wins over projectName.");
const ProjectName = z.string().optional().describe("Project name. Omit to stay on the project of the previous call (or the account's only project).");
const Period = (fallback: string) => z.string().optional()
    .describe(`Range ending now: 24h, 7d, 2w, 3mo, today, yesterday. Default ${fallback}.`);
const StartDate = z.string().optional().describe("ISO 8601 date for an explicit range instead of period, e.g. '2026-02-10'.");
const EndDate = z.string().optional().describe("ISO 8601 date; a bare date includes that whole day. Defaults to now.");

// What backend/pkg/analytics/model Filter.Operator accepts; anything else is a 400.
const Operator = z.enum(["is", "isNot", "isAny", "isUndefined", "contains", "notContains", "startsWith", "endsWith", "regex", "=", "<", ">", "<=", ">="])
    .optional().describe("Defaults to is (= for numbers). Booleans: is with value ['true'] or ['false']");

export const FilterPropertySchema = z.object({
    name: z.string().describe("Event property from get_available_filters 'eventProperties', e.g. urlPath, label, status"),
    value: z.array(z.union([z.string(), z.number()])),
    operator: Operator,
});

export const FilterItemSchema = z.object({
    name: z.string().describe("A name from get_available_filters: attribute (userCountry, userId), event (LOCATION, CLICK), segment or feature"),
    value: z.array(z.union([z.string(), z.number()])).optional().describe("Omit for events narrowed by properties, and for segments/features. duration takes [minSeconds, maxSeconds], 0 = no bound; a single value with < or <= is a maximum"),
    operator: Operator,
    properties: z.array(FilterPropertySchema).optional().describe("Events only, e.g. LOCATION with [{name:'urlPath', value:['/signup'], operator:'contains'}]"),
});

const Filters = z.array(FilterItemSchema).optional();

// Examples ride on one tool only: the schema is inlined per tool, so repeating
// them on every `filters` would ship the same block seven times.
const FiltersWithExamples = Filters.meta({
    examples: [
        [{name: "userId", value: ["jane@acme.com"]}],
        [{name: "userCountry", value: ["France", "Germany"]}, {name: "userDeviceType", value: ["mobile"]}],
        [{name: "LOCATION", properties: [{name: "urlPath", value: ["/signup"], operator: "contains"}]}],
        [{name: "REQUEST", properties: [{name: "urlPath", value: ["/api/users"]}, {name: "status", value: [400], operator: ">="}]}],
        [{name: "duration", value: [1200]}],
    ],
});

export const ViewRecentSessionsSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    limit: z.number().optional().default(10).describe("Max 50"),
    period: Period("24h"),
    startDate: StartDate,
    endDate: EndDate,
    filters: FiltersWithExamples,
});

export const ViewSessionsChartSchema = z.object({
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    siteId: SiteId,
    projectName: ProjectName,
    filters: Filters,
});

export const ViewUserJourneySchema = z.object({
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    siteId: SiteId,
    projectName: ProjectName,
    startPoint: z.string().optional().describe("URL path to start from, e.g. '/pricing'. Omit for the most popular paths."),
    filters: Filters,
});

export const ViewWebVitalsSchema = z.object({
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    siteId: SiteId,
    projectName: ProjectName,
    filters: Filters,
});

export const ViewTableChartSchema = z.object({
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    metricOf: z.string().describe("What to rank: LOCATION (pages), REQUEST (network requests), referrer, userId, userBrowser, userOs, userCountry, userDevice, screenResolution"),
    siteId: SiteId,
    projectName: ProjectName,
    limit: z.number().optional().default(20),
    filters: Filters,
});

export const FunnelStepSchema = z.union([
    z.string().describe("URL path, shorthand for a LOCATION step"),
    z.object({
        type: z.string().describe("LOCATION, CLICK, INPUT, ISSUE, or a custom event name"),
        value: z.string().optional().describe("Matches urlPath (LOCATION), label (CLICK/INPUT) or issue type (ISSUE); ignored for custom events"),
        operator: z.enum(["is", "contains"]).optional().default("is"),
    }),
]);

export const ViewFunnelSchema = z.object({
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    steps: z.array(FunnelStepSchema).min(2).describe("Ordered steps").meta({
        examples: [
            ["/cart", "/checkout", "/confirm"],
            ["/pricing", {type: "CLICK", value: "Subscribe"}, {type: "purchase_completed"}],
        ],
    }),
    siteId: SiteId,
    projectName: ProjectName,
    filters: Filters,
});

const SessionRef = {
    sessionId: z.string().describe("Exactly as returned by a session list or Smart Issue; also when the user refers to one by position"),
    siteId: SiteId,
    projectName: ProjectName,
};

const SessionTime = z.union([z.string(), z.number()]);

export const ViewSessionReplaySchema = z.object({
    ...SessionRef,
    startAt: SessionTime.optional().describe("Where to open the replay: 'm:ss' from session start, or milliseconds (a Smart Issue's issueAtMs)"),
});

export const GetSessionDetailsSchema = z.object({
    ...SessionRef,
    types: z.array(z.enum(["page", "click", "input", "error", "issue", "custom"])).optional().describe("Only these timeline entries. Default all."),
    from: SessionTime.optional().describe("Timeline start: 'm:ss' from session start, or milliseconds"),
    to: SessionTime.optional().describe("Timeline end, same format"),
    limit: z.number().optional().default(150).describe("Max timeline entries, up to 500"),
    offset: z.number().optional().default(0).describe("Skip this many matching entries: a cut result's nextOffset, with the other arguments unchanged"),
});

export const ProjectSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
});

export const FetchEventsSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    period: Period("24h"),
    startDate: StartDate,
    endDate: EndDate,
    filters: Filters,
    userId: z.string().optional().describe("Only this user's events (their activity feed). Not combinable with filters."),
    eventId: z.string().optional().describe("Return this one event with all its properties; other arguments are ignored"),
    limit: z.number().optional().default(50).describe("Max 200"),
    page: z.number().optional().default(1),
});

export const FetchUsersSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    period: Period("7d"),
    startDate: StartDate,
    endDate: EndDate,
    query: z.string().optional().default("").describe("Matches name, email or user ID"),
    userId: z.string().optional().describe("Return this one user's full profile and latest events instead of a list"),
    limit: z.number().optional().default(50).describe("Max 200"),
    page: z.number().optional().default(1),
});

// SeverityText is derived from SeverityNumber at insert (otel.logs), so it is one of these or empty.
export const LOG_SEVERITIES = ["fatal", "error", "warn", "info", "debug", "trace"] as const;

const LogScope = z.enum(["log", "resource"]).optional().default("log")
    .describe("log: the line's own attributes. resource: what emitted it (service.version, host.name, k8s.pod.name)");

const LogAttributeSchema = z.object({
    key: z.string().describe("Attribute key, e.g. http.route, http.response.status_code, user.id"),
    scope: LogScope,
    op: z.enum(["is", "isNot", "contains", "exists"]).optional().default("is"),
    values: z.array(z.string()).optional().describe("Any of these; omit for exists"),
});

export const SearchLogsSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    period: Period("24h"),
    startDate: StartDate,
    endDate: EndDate,
    query: z.string().optional().describe("Words that must all be in the message, case-insensitive. Whole words only: no phrases, OR or prefixes"),
    severities: z.array(z.enum(LOG_SEVERITIES)).optional().describe("Any of these levels"),
    services: z.array(z.string()).optional().describe("Any of these service names, as a first page's `services` lists them"),
    attributes: z.array(LogAttributeSchema).optional().describe("All must match. Keys from a first page's `attributeKeys`").meta({
        examples: [
            [{key: "http.response.status_code", values: ["500", "502", "503"]}],
            [{key: "http.route", op: "contains", values: ["/checkout"]}, {key: "deployment.environment.name", scope: "resource", values: ["production"]}],
            [{key: "exception.type", op: "exists"}],
        ],
    }),
    valuesOf: z.object({key: z.string(), scope: LogScope}).optional()
        .describe("Return this attribute's top values with line counts instead of lines, e.g. which routes the errors come from"),
    limit: z.number().optional().default(100).describe("Newest lines to read into the digest, max 500"),
    cursor: z.string().optional().describe("A result's nextCursor for the next (older) page. It keeps that search's time range; pass the same filters"),
});

export const GetLogLinesSchema = z.object({
    ids: z.array(z.string()).min(1).describe("Line ids from view_logs (a pattern's example.id or a latest line's id), up to 10"),
    siteId: SiteId,
    projectName: ProjectName,
});

export const FetchChartDataSchema = z.object({
    endpoint: z.string().describe("API path, e.g. /v2/api/{projectId}/..."),
    params: z.looseRecord(z.string(), z.any()).optional().describe("Query parameters"),
});

export const SearchDocsSchema = z.object({
    query: z.string().optional().describe("Keywords or the user's question, e.g. 'react sdk install'. Omit for the list of sections."),
});

export const ConfigureBackendSchema = z.object({
    appUrl: z.string().describe("Instance URL as opened in the browser, e.g. https://openreplay.your-company.com"),
});

export const CompleteLoginSchema = z.object({
    code: z.string().min(1).describe("Approval code the page showed the user after they approved the link. Ask the user for it; never guess one."),
    state: z.string().optional().describe("State code from login_browser; defaults to the latest"),
    timeoutMs: z.number().optional().describe("How long to keep trying when the instance is slow to answer. Default 15000, max 50000."),
});

export const LoginJwtSchema = z.object({
    jwt: z.string().describe("Token the user pasted"),
});

// Called by the UI only (registered app-only, hidden from the model).
export const RefreshReplayUrlsSchema = z.object({
    sessionId: z.string(),
    siteId: z.string().optional(),
});

export const FetchUrlSchema = z.object({
    url: z.string(),
});

export const FetchMobChunkSchema = z.object({
    url: z.string(),
    offset: z.number().int().min(0).optional().default(0),
});

// Smart Issues / Smart Tests (the UI's "Agents" section).
const AgentStartDate = z.string().optional().describe("ISO 8601 date for an explicit range instead of period");
const AgentEndDate = z.string().optional().describe("ISO 8601 date, a bare date includes that day. Defaults to now.");

export const ListSmartIssuesSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    period: Period("7d"),
    startDate: AgentStartDate,
    endDate: AgentEndDate,
    query: z.string().optional().describe("Matches issue names"),
    category: z.enum(["Errors", "UI/UX", "Slowness"]).optional(),
    critical: z.boolean().optional().describe("Only issues flagged critical"),
    sortBy: z.enum(["impact", "count", "recency", "firstSeen"]).optional().default("impact"),
    visibility: z.enum(["active", "hidden", "all"]).optional().default("active"),
    limit: z.number().optional().default(20).describe("Max 100"),
    page: z.number().optional().default(1),
});

export const GetSmartIssueSchema = z.object({
    issueId: z.string().describe("From list_smart_issues"),
    siteId: SiteId,
    projectName: ProjectName,
    period: Period("7d"),
    startDate: AgentStartDate,
    endDate: AgentEndDate,
    sessionsLimit: z.number().optional().default(10).describe("Example sessions to include, max 50"),
    sessionQuery: z.string().optional().describe("Rank example sessions by relevance to this text (AI search); omit for newest first"),
});

const TestStatus = z.enum(["draft", "approved", "rejected", "active", "paused"]);
const RunStatus = z.enum(["dispatched", "running", "passed", "failed", "error", "timeout"]);

export const ListSmartTestsSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    name: z.string().optional().describe("Matches test names"),
    status: TestStatus.optional(),
    tags: z.array(z.string()).optional().describe("Tests having any of these tags"),
    needsReview: z.boolean().optional().describe("true: only tests with a runner-proposed change awaiting review"),
    limit: z.number().optional().default(25).describe("Max 100"),
    page: z.number().optional().default(1),
});

const TestRef = {
    testId: z.string().describe("From list_smart_tests"),
    siteId: SiteId,
    projectName: ProjectName,
};

export const GetSmartTestSchema = z.object({
    ...TestRef,
    runsLimit: z.number().optional().default(5).describe("Recent runs to include, max 50"),
});

export const TriggerSmartTestRunSchema = z.object(TestRef);

export const ListSmartTestRunsSchema = z.object({
    siteId: SiteId,
    projectName: ProjectName,
    testId: z.string().optional().describe("Only runs of this test"),
    status: z.array(RunStatus).optional().describe("Any of these, e.g. ['failed','error','timeout'] for all failures"),
    name: z.string().optional().describe("Matches test names"),
    period: z.string().optional().describe("Range ending now: 24h, 7d, 2w, 3mo, today, yesterday. Omit it and the dates for all time."),
    startDate: z.string().optional().describe("ISO 8601 date; bounds run start"),
    endDate: z.string().optional().describe("ISO 8601 date, a bare date includes that day"),
    limit: z.number().optional().default(25).describe("Max 100"),
    page: z.number().optional().default(1),
});

export const GetSmartTestRunSchema = z.object({
    runId: z.string().describe("From list_smart_test_runs or get_smart_test"),
    siteId: SiteId,
    projectName: ProjectName,
});
