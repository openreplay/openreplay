import {z} from "zod";

// Every tool's inputSchema lives here and is passed to registerTool as-is, so
// what the model sees and what the handler receives can't drift apart.
//
// Objects are strict at every level: an argument the schema doesn't name fails
// validation before the handler runs, so a typo never turns into an unfiltered
// query against the instance. Descriptions say format and allowed values only;
// they ship in every conversation's tool list. The filter grammar is spelled
// out once, in get_available_filters, and examples ride on one tool each.

// The SDK lists schemas as draft 2020-12 with a `$schema` key on each; hosts
// don't need it, so it is dropped from the listed JSON Schema only.
function listed<T extends z.ZodType>(schema: T): T {
    const std = schema["~standard"] as any;
    const strip = (json: Record<string, unknown>) => {
        const {$schema: _drop, ...rest} = json;
        return rest;
    };
    const lean = Object.create(schema);
    Object.defineProperty(lean, "~standard", {
        value: {
            ...std,
            jsonSchema: {
                input: (opts: unknown) => strip(std.jsonSchema.input(opts)),
                output: (opts: unknown) => strip(std.jsonSchema.output(opts)),
            },
        },
    });
    return lean;
}

const tool = <S extends z.ZodRawShape>(shape: S) => listed(z.strictObject(shape));

// Name or id; omitted, the last project is reused (the server instructions say so once).
const ProjectName = z.string().optional();
// The period and date formats are spelled out in the server instructions;
// a value the server can't read comes back as an error saying the format.
const Period = (fallback: string) => z.string().optional().describe(`e.g. 7d. Default ${fallback}`);
const StartDate = z.string().optional();
const EndDate = z.string().optional();
const range = (fallback: string) => ({period: Period(fallback), startDate: StartDate, endDate: EndDate});

// What backend/pkg/analytics/model Filter.Operator accepts; anything else is a 400.
const OPERATORS = ["is", "isNot", "isAny", "isUndefined", "contains", "notContains", "startsWith", "endsWith", "regex", "=", "<", ">", "<=", ">="] as const;
const Operator = z.enum(OPERATORS).optional();
// The list ships once per filters schema; a property's operator is checked
// against it the same way, without repeating it in the JSON Schema.
const PropertyOperator = z.string()
    .refine((op) => (OPERATORS as readonly string[]).includes(op), {message: `operator must be one of ${OPERATORS.join(", ")}`})
    .optional().describe("Same as the filter's operator");

const FilterValue = z.array(z.union([z.string(), z.number()]));

export const FilterPropertySchema = z.strictObject({
    name: z.string().describe("e.g. urlPath, label, status"),
    value: FilterValue,
    operator: PropertyOperator,
});

export const FilterItemSchema = z.strictObject({
    name: z.string(),
    value: FilterValue.optional().describe("duration: [minSec, maxSec]"),
    operator: Operator,
    properties: z.array(FilterPropertySchema).optional().describe("Events only"),
});

const Filters = z.array(FilterItemSchema).optional().describe("Names from get_available_filters");

const FiltersWithExamples = Filters.meta({
    examples: [
        [{name: "userId", value: ["jane@acme.com"]}],
        [{name: "LOCATION", properties: [{name: "urlPath", value: ["/signup"], operator: "contains"}]}],
        [{name: "REQUEST", properties: [{name: "status", value: [400], operator: ">="}]}],
    ],
});

export const ViewRecentSessionsSchema = tool({
    projectName: ProjectName,
    ...range("24h"),
    filters: FiltersWithExamples,
    limit: z.number().optional().default(10).describe("Max 50"),
    page: z.number().optional().default(1),
});

// Dimensions the table card ranks sessions by (the frontend's "Top" card).
// userOs is not one: the backend's MetricOfTable rejects it. jsException ranks
// JS errors by sessions (the frontend's errors table).
export const RANK_BY = ["LOCATION", "REQUEST", "jsException", "referrer", "userId", "userBrowser", "userCountry", "userDevice", "screenResolution"] as const;

export const ViewChartSchema = tool({
    projectName: ProjectName,
    ...range("7d"),
    filters: Filters,
    rankBy: z.enum(RANK_BY).optional().describe("LOCATION = pages, REQUEST = network requests, jsException = JS errors"),
    limit: z.number().optional().default(20).describe("Rows when ranking, max 100"),
});

export const ViewUserJourneySchema = tool({
    projectName: ProjectName,
    ...range("7d"),
    filters: Filters,
    startPoint: z.string().optional().describe("URL path, e.g. /pricing"),
});

export const ViewWebVitalsSchema = tool({
    projectName: ProjectName,
    ...range("7d"),
    filters: Filters,
});

// The step grammar is in view_funnel's description, so it isn't repeated here.
export const FunnelStepSchema = z.union([
    z.string(),
    z.strictObject({
        type: z.string(),
        value: z.string().optional(),
        operator: z.enum(["is", "contains"]).optional().default("is"),
    }),
]);

export const ViewFunnelSchema = tool({
    projectName: ProjectName,
    ...range("7d"),
    filters: Filters,
    steps: z.array(FunnelStepSchema).min(2).describe("Ordered steps").meta({
        examples: [
            ["/cart", "/checkout", "/confirm"],
            ["/pricing", {type: "CLICK", value: "Subscribe"}, {type: "purchase_completed"}],
        ],
    }),
});

// Saving cards (opt-in writes). A saved card keeps no date range: the
// dashboard it sits on sets one, so the view tools' period and dates are not taken.
export const SAVABLE_VIEWS = ["view_chart", "view_funnel", "view_user_journey", "view_web_vitals"] as const;
const Dashboard = z.string().min(1);

export const SaveCardSchema = tool({
    projectName: ProjectName,
    name: z.string().min(1).describe("Card title"),
    view: z.enum(SAVABLE_VIEWS).describe("The view tool whose chart to save"),
    filters: Filters,
    rankBy: z.enum(RANK_BY).optional().describe("view_chart only"),
    steps: z.array(FunnelStepSchema).min(2).optional().describe("view_funnel only, required there"),
    startPoint: z.string().optional().describe("view_user_journey only"),
    dashboard: Dashboard.optional().describe("Dashboard name or id to add the card to"),
});

export const AddCardToDashboardSchema = tool({
    projectName: ProjectName,
    metricId: z.number().int().positive().describe("The card's id, as save_card returns it"),
    dashboard: Dashboard.describe("Dashboard name or id"),
});

const SessionId = z.string();
const SessionTime = z.union([z.string(), z.number()]);

export const ViewSessionReplaySchema = tool({
    sessionId: SessionId,
    projectName: ProjectName,
    startAt: SessionTime.optional().describe("'m:ss' or ms"),
});

export const GetSessionDetailsSchema = tool({
    sessionId: SessionId,
    projectName: ProjectName,
    types: z.array(z.enum(["page", "click", "input", "error", "issue", "custom"])).optional().describe("Default all"),
    from: SessionTime.optional().describe("'m:ss' from session start, or ms"),
    to: SessionTime.optional().describe("Same format as from"),
    limit: z.number().optional().default(150).describe("Timeline lines, max 300"),
    offset: z.number().optional().default(0).describe("A cut result's nextOffset"),
});

export const GetAvailableFiltersSchema = tool({
    projectName: ProjectName,
    scope: z.enum(["sessions", "events"]).optional().describe("events: for list_events. Default sessions"),
});

export const NoArgsSchema = tool({});

export const ListEventsSchema = tool({
    projectName: ProjectName,
    ...range("24h"),
    filters: Filters.describe("Names from get_available_filters, scope events"),
    limit: z.number().optional().default(50).describe("Max 200"),
    page: z.number().optional().default(1),
});

// No date range: the users API applies one only to event-filter joins, and this
// tool sends none, so a range would read as a bound that isn't there.
export const ListUsersSchema = tool({
    projectName: ProjectName,
    query: z.string().optional().default("").describe("Part of a name, email or user id"),
    limit: z.number().optional().default(50).describe("Max 200"),
    page: z.number().optional().default(1),
});

export const GetUserSchema = tool({
    userId: z.string(),
    projectName: ProjectName,
    ...range("30d"),
    limit: z.number().optional().default(30).describe("Activity events per page, max 200"),
    page: z.number().optional().default(1).describe("Activity page; the profile comes with page 1"),
});

// SeverityText is derived from SeverityNumber at insert (otel.logs), so it is one of these or empty.
export const LOG_SEVERITIES = ["fatal", "error", "warn", "info", "debug", "trace"] as const;

const LogScopePlain = z.enum(["log", "resource"]).optional().default("log");
const LogScope = LogScopePlain.describe("log: the line's attributes. resource: its emitter (service.version, host.name)");

const LogAttributeSchema = z.strictObject({
    key: z.string().describe("e.g. http.route, http.response.status_code"),
    scope: LogScope,
    op: z.enum(["is", "isNot", "contains", "exists"]).optional().default("is"),
    values: z.array(z.string()).optional().describe("Any of these; omit for exists"),
});

export const SearchLogsSchema = tool({
    projectName: ProjectName,
    ...range("24h"),
    query: z.string().optional().describe("Whole words, all must be in the message"),
    severities: z.array(z.enum(LOG_SEVERITIES)).optional(),
    services: z.array(z.string()).optional().describe("As a first page's services lists them"),
    attributes: z.array(LogAttributeSchema).optional().describe("All must match; keys from attributeKeys").meta({
        examples: [
            [{key: "http.response.status_code", values: ["500", "502", "503"]}],
        ],
    }),
    valuesOf: z.strictObject({key: z.string(), scope: LogScopePlain}).optional(),
    limit: z.number().optional().default(100).describe("Newest lines to digest, max 500"),
    cursor: z.string().optional().describe("nextCursor of the previous page; same filters"),
});

export const GetLogLinesSchema = tool({
    ids: z.array(z.string()).min(1),
    projectName: ProjectName,
});

export const ReadApiSchema = tool({
    endpoint: z.string().describe("API path"),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query parameters"),
});

export const SearchDocsSchema = tool({
    query: z.string().optional().describe("Keywords or the question. Omit to list the sections."),
});

export const LogInSchema = tool({
    code: z.string().min(1).optional().describe("Approval code the user read on the approval page. Never guess one."),
    state: z.string().optional().describe("The login's state; default the latest"),
    timeoutMs: z.number().optional().describe("Wait for a slow instance, default 15000, max 50000"),
});

export const LogOutSchema = tool({
    appUrl: z.string().optional().describe("Switch to this instance, e.g. https://openreplay.acme.com"),
});

// Called by the UI only (registered app-only, hidden from the model).
export const RefreshReplayUrlsSchema = tool({
    sessionId: z.string(),
    siteId: z.string().optional(),
});

export const FetchUrlSchema = tool({
    url: z.string(),
});

// view_user_journey is the only view whose widget data stays out of the model's text.
export const WidgetDataSchema = tool({
    tool: z.enum(["view_user_journey"]),
    arguments: z.record(z.string(), z.unknown()),
});

export const FetchMobChunkSchema = tool({
    url: z.string(),
    offset: z.number().int().min(0).optional().default(0),
});

// Smart Issues / Smart Tests (the UI's "Agents" section).
export const ListSmartIssuesSchema = tool({
    projectName: ProjectName,
    ...range("7d"),
    query: z.string().optional().describe("Matches issue names"),
    category: z.enum(["Errors", "UI/UX", "Slowness"]).optional(),
    critical: z.boolean().optional(),
    sortBy: z.enum(["impact", "count", "recency", "firstSeen"]).optional().default("impact"),
    visibility: z.enum(["active", "hidden", "all"]).optional().default("active"),
    limit: z.number().optional().default(20).describe("Max 100"),
    page: z.number().optional().default(1),
});

export const GetSmartIssueSchema = tool({
    issueId: z.string(),
    projectName: ProjectName,
    ...range("7d"),
    sessionsLimit: z.number().optional().default(10).describe("Example sessions, max 50"),
    sessionQuery: z.string().optional().describe("Rank example sessions by relevance to this text"),
});

const TestStatus = z.enum(["draft", "approved", "rejected", "active", "paused"]);
const RunStatus = z.enum(["dispatched", "running", "passed", "failed", "error", "timeout"]);

export const ListSmartTestsSchema = tool({
    projectName: ProjectName,
    name: z.string().optional().describe("Matches test names"),
    status: TestStatus.optional(),
    tags: z.array(z.string()).optional(),
    needsReview: z.boolean().optional().describe("Only tests with a proposed change to review"),
    limit: z.number().optional().default(25).describe("Max 100"),
    page: z.number().optional().default(1),
});

const TestId = z.string();

export const GetSmartTestSchema = tool({
    testId: TestId,
    projectName: ProjectName,
    runsLimit: z.number().optional().default(5).describe("Recent runs, max 50"),
});

export const RunSmartTestSchema = tool({
    testId: TestId,
    projectName: ProjectName,
});

export const ListSmartTestRunsSchema = tool({
    projectName: ProjectName,
    testId: z.string().optional(),
    status: z.array(RunStatus).optional().describe("e.g. ['failed','error','timeout']"),
    name: z.string().optional().describe("Matches test names"),
    period: z.string().optional().describe("Range ending now, e.g. 7d. Default all time."),
    startDate: StartDate,
    endDate: EndDate,
    limit: z.number().optional().default(25).describe("Max 100"),
    page: z.number().optional().default(1),
});

export const GetSmartTestRunSchema = tool({
    runId: z.string(),
    projectName: ProjectName,
});
