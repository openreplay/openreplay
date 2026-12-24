# OpenReplay MCP App — Agent Guide

Reference: https://modelcontextprotocol.github.io/ext-apps/api/documents/Patterns.html

---

## Project Structure

```
server.ts                    MCP server entry point (stdio transport)
lib/
  tools.ts                   All tool registrations (UI + internal + agent)
  api.ts                     OpenReplay REST API client functions
  agents.ts                  Smart Issues / Smart Tests API calls + compaction for the model
  logs.ts                    OTel logs API calls, filter checks, compaction for the model
  state.ts                   In-memory state (auth, projects, filter cache, mob-URL allowlist)
  schemas.ts                 Zod validation schemas for tool inputs
  errors.ts                  Typed errors + describeError: every failure -> {code, error, nextStep}
  sessionDigest.ts           Session events -> one-line-per-event timeline for the model
  toolsets.ts                Which tools a caller sees: toolsets, read-only, plan features
  instructions.ts            Server instructions, built from the tools this caller sees
  prompts.ts                 MCP prompts
  version.ts                 APP_VERSION, read from package.json at runtime
  countries.ts               Country name <-> ISO code resolver
  countriesList.ts           Raw country code -> name map (data only)
skills/
  <name>/SKILL.md            Agent skills served through the MCP Skills extension
  <name>/references/*.md     Longer examples a skill points to
scripts/
  typecheck.mjs              tsc wrapper that ignores ../player's pre-existing errors
test/
  tools.e2e.test.mjs         End-to-end tool checks over stdio against a mock API (node --test)
src/
  App.tsx                    Main React component (view router)
  vite-env.d.ts              Declares __APP_VERSION__ (injected by vite define)
  hooks/useOpenReplayApp.ts  State management + tool result dispatcher
  components/
    ChartView.tsx            ECharts timeseries line chart
    SankeyView.tsx           ECharts Sankey / user journey diagram
    TableChartView.tsx       Pure CSS ranked bar list (top X)
    WebVitalsView.tsx        Pure CSS vitals cards + percentile table
    FunnelView.tsx           Pure CSS step-by-step conversion bars
    LogsView.tsx             Log lines (expandable), level counts and timeline; top values
    SessionList.tsx          Session list with play buttons
    SessionReplayView.tsx    Interactive session replay player
    ErrorView.tsx            Inline notice: failed request (Retry) or sign-in prompt
    LoadingView.tsx          What the pending tool call is fetching, from its arguments
    IdleView.tsx             Empty state placeholder
    chart.schema             API reference for /cards/try endpoint
  player/
    ReplayEngine.ts          Playback loop, per-tab DOM routing, CSS proxy
    fetchAndParseMobFiles.ts Fetch (via server proxy) + decrypt + parse mob files
    replayDigest.ts          Pages / clicks / failed requests / console errors from the mob
                             messages; the text sent to the model for a player position
  styles/
    index.css                Stylesheet imports
    base.css                 Base HTML element and layout styles
    theme.css                CSS custom properties (--or-*) + dark mode
    forms.css                Form element styling
    charts.css               Shared view classes + chart-specific CSS
    logs.css                 Logs view
    session-list.css         Session list layout
    replay.css               Session replay player layout + controls
    utilities.css            Utility classes
  utils/
    debugger.ts              Host logging helper via app.sendLog
    formatDate.ts            Date-range label formatting
    hostFormat.ts            Dates and numbers in the host's locale and time zone
    describeToolInput.ts     Tool arguments -> loading title and chips
    countries.ts             Country code -> display name (UI side)
```

Everything else the replay needs — `Screen`, `PagesManager`, `DOMManager`, `VirtualDOM`,
`MobFileParser`, `MFileReader`, `rewriteMessage`, `messageOrder`, `unpack`, `crypto` —
comes from the **`@openreplay/player` package** (`../player`, a `link:` dependency, so
`node_modules/@openreplay/player` is a symlink to live source, never a stale copy).
Vite resolves it through the `resolve.alias` in `vite.config.ts`; `tsc` through `paths`
in `tsconfig.json`. Do not vendor copies of those files into this app — a fork silently
drifts from the player (new message types, ordering fixes) and breaks replay.

### Build

Vite builds the React app into a **single HTML file** (`dist/index.html`) via `vite-plugin-singlefile`. The server reads this file and serves it as a `ui://` resource. No separate asset hosting needed.

Run: `npm run build` — typecheck, then Vite (UI), then esbuild (server bundle).
Type check only: `npm run typecheck`.

`npm run typecheck` wraps `tsc --noEmit` via `scripts/typecheck.mjs`. `tsc` follows
imports into `../player/src` and reports that package's ~35 pre-existing type errors;
the wrapper drops diagnostics anchored outside this directory and fails on anything in
mcp_app's own files. Run bare `npx tsc --noEmit` if you want to see the player's too.

---

## Data Flow

1. **Model calls a tool** -> `server.ts` routes to handler in `lib/tools.ts`
2. **Tool handler** calls API functions from `lib/api.ts`, returns JSON as `text` content
3. **Host renders UI** -> React app receives the result via `ontoolresult` callback
4. **`useOpenReplayApp.handleToolResult`** parses `data.type` and routes to the right view:
   - `"session_list"` -> SessionList
   - `"chart"` -> ChartView
   - `"user_journey"` -> SankeyView
   - `"web_vitals"` -> WebVitalsView
   - `"table_chart"` -> TableChartView
   - `"funnel"` -> FunnelView
   - `"logs"`, `"log_values"` -> LogsView
   - `"session_replay"` -> SessionReplayView
   - `"error"` (or any `isError` result) -> ErrorView above the current view; with
     `isAuthError: true` it is the sign-in prompt

Two results aren't all text. In `view_session_replay` the model-visible `content` holds the
session summary, and the signed file URLs + `fileKey` travel in the result's `_meta.replay`,
which hosts pass to the widget but not to the model. A host that drops `_meta` still works: the
view calls `_refresh_replay_urls` itself. In `view_logs` the model gets a digest and the lines
the widget lists travel in `_meta.logs`; without them the widget lists the digest's latest lines.

---

## Tools

### UI Tools (`registerAppTool`)

Registered with `registerAppTool()`. The host renders the React app alongside the tool result. All share the same `resourceUri` (`ui://openreplay/app`). Each returns JSON with a `type` field the React app uses to pick the view.

| Tool | View | Purpose |
|------|------|---------|
| `view_recent_sessions` | SessionList | Session list with user info, timing, play buttons |
| `view_chart` | ChartView / TableChartView | Sessions over time; with `rankBy` ranked bars (top pages, browsers, countries...) |
| `view_user_journey` | SankeyView | Sankey flow diagram (page navigation paths) |
| `view_web_vitals` | WebVitalsView | Core Web Vitals cards (LCP, CLS, TTFB, etc.) |
| `view_funnel` | FunnelView | Step-by-step conversion funnel |
| `view_logs` | LogsView | Backend log lines, level counts, timeline; top values of an attribute |
| `view_session_replay` | SessionReplayView | Interactive session replay with DOM reconstruction |

### Internal Tools (`server.registerTool`)

No UI — return plain text/JSON to the model.

| Tool | Purpose |
|------|---------|
| `log_in` | No `code`: start a login and return the authorize URL, which the model must write to the user first. With the approval code the user read on the page: finish it and list projects |
| `log_out` | Drop the token; the instance URL and client id stay. With `appUrl`: switch instance (which signs out) |
| `list_projects` | Projects + the one calls default to, the instance, and the login checked against it, with token expiry |
| `read_api` | Raw GET for anything no tool covers; refuses the GET routes that change data (`MUTATING_GET`) |
| `get_session_details` | Session summary, all errors/issues with times, capped timeline (`from`/`to`/`types`) |
| `get_available_filters` | Filter catalog for a project (events, event properties, attributes, segments, features) |
| `list_events` | Event feed with `filters`; one event in full goes through `read_api` |
| `list_users` | User search (`query`); no date range, the API ignores it without event filters |
| `get_user` | One user's profile (page 1) and paged activity feed |
| `save_card` | Opt-in write. Saves a view tool's chart as a card: the card comes from the same builder in `lib/api.ts` that the view charts through `/cards/try`, posted to `/cards` (a journey's settings go in `card_info`). `dashboard` (name or id) is resolved before saving, then `/dashboards/{id}/cards` with the frontend's widget size. If only the add fails, the result says so and points at `add_card_to_dashboard` |
| `add_card_to_dashboard` | Opt-in write. Reads the card for its type (widget size), then adds it; one already on the dashboard is skipped by the API |
| `get_log_lines` | Full log lines by id (from `view_logs`), with a link to each line on the Logs page. See Logs |
| `search_docs` | Search the OpenReplay docs index |

### Agent Tools (`registerAgentTools`, plain `server.registerTool`)

Smart Issues and Smart Tests — the UI's "Agents" section. No view: they return compact JSON
and the model formats it. The frontend clients are the contract
(`frontend/app/components/SmartAlerts/api.ts`, `frontend/app/components/Client/SmartTests/api.ts`).

| Tool | Purpose |
|------|---------|
| `list_smart_issues` / `get_smart_issue` | Issue list; one issue + example sessions (`/search`) |
| `list_smart_tests` / `get_smart_test` | Test list; one test + recent runs |
| `list_smart_test_runs` / `get_smart_test_run` | Run list; one run's step results from the runner's `results.json` |
| `run_smart_test` | A write listed by default. Runs against the live site, so it's described as user-initiated only and marked destructive |

`lib/agents.ts` trims every response to what the model needs: environment `variables` are
never returned (they hold the runner's login credentials and headers), runner text is clipped,
labels below the UI's 70% ratio floor are dropped. `GET /tests/{id}` stamps the test's
write-once `seenAt`, so `get_smart_test` clears the UI's "new" badge, same as opening it there.

App-only tools (`registerAppTool` with `visibility: ["app"]`, hidden from the model):

| Tool | Purpose |
|------|---------|
| `_refresh_replay_urls` | Re-fetch signed mob file URLs + fileKey when they expire |
| `_fetch_mob_file` | Read a mob file in 512 KB base64 chunks: `{url, offset}` -> `{bytes, offset, byteCount, totalBytes, hasMore}`. Only reads URLs this server minted (see `allowMobUrls`), capped at 128 MB |
| `_fetch_css` | Fetch an external stylesheet for the replay iframe, return base64. Stricter guard — these URLs come from the recorded page (see `assertProxyableCssUrl`), capped at 5 MB |
| `_widget_data` | Re-run `view_user_journey` and return its nodes and links, for a host that dropped the result's `_meta` |

Don't add tools that overlap an existing one: every definition ships in each conversation's
context. `view_table_chart` (now `view_chart` with `rankBy`), `login_browser` + `complete_login`
(`log_in`), `configure_backend` + `logout` (`log_out`), `get_auth_status` (`list_projects`) and
`login_jwt` (`OPENREPLAY_TOKEN`) were folded in for that reason, as were `fetch_sessions`,
`get_project_id`, `get_session_replay` and `fetch_event_definitions` before them — `view_recent_sessions` already returns compact session JSON,
every tool resolves `projectName`, sessions carry `replayUrl`, and `get_available_filters`
reads the same catalog.

### Tool scope, schemas and results

Every tool is registered through `appTool` / `tool` (`lib/tools.ts`), which hands it to
`scoped()` (`lib/toolsets.ts`). A tool must have an entry in `TOOL_SCOPES` or registration
throws. A tool is listed (and callable: the SDK refuses calls to a disabled tool) when:

- its toolset is on: `OPENREPLAY_TOOLSETS` lists `sessions`, `analytics`, `logs`, `agents`, `raw`;
  unset means all, and `core` (login, projects, docs) is always on;
- it isn't a write while `OPENREPLAY_READ_ONLY` is set (`run_smart_test` and the card tools;
  logging in and out only touch this connector's own state);
- it isn't opt-in (`optIn`, the card tools) unless `OPENREPLAY_ALLOW_WRITES` is set. Read-only
  wins over it;
- the account plan has its feature. `refreshPlanFeatures` reads `/v2/api/account` ->
  `plan.features` (the field the frontend's `split-utils` reads) after connect and after a
  login, persists it, and sends `tools/list_changed` when the list changes. Unknown plan (first
  start, failed read) = listed. FOSS and EE accounts carry no agent features, so they don't list
  Smart Issues / Smart Tests.

`serverInstructions` and the MCP prompts are built from the same table (`isNamed`): a tool
waiting on an unknown plan is listed but not named, so instructions never point at a tool that
then disappears. They are fixed at initialize; a restart picks up a changed plan.

Schemas are strict at every level (`z.strictObject`), so an argument the schema doesn't name
fails validation before the handler. `listed()` in `lib/schemas.ts` drops the `$schema` key the
SDK adds. Annotations are explicit on every tool: reads are `READ` (closed world: the user's own
instance) or `READ_WEB` (docs index, recorded pages' CSS); writes also set `idempotentHint`.
Descriptions stay under 250 characters and say what the schema doesn't.

Results go through `fitResult`: nulls dropped, and over `MAX_RESULT_CHARS` (24k) the longest
array is cut with a `truncated` note. A paged list that gets cut loses `nextPage` (it would skip
the rows that didn't fit) and the note gives the limit that pages without gaps.
`get_session_details` shortens its own page instead so `nextOffset` stays right, and
`get_available_filters` drops values, then everything but names, before anything is cut. What only
the widget draws travels in `_meta` (`replay`, `logs`, and `view` for the journey's nodes and
links), never in the model's text. A host that drops `_meta` still works: the replay view calls
`_refresh_replay_urls`, the logs view lists the digest's lines, and the journey view calls the
app-only `_widget_data`, which re-runs the journey and returns its nodes and links.

`read_api` decodes the path before its checks (the API routes on the decoded path) and refuses
the GET routes that change data (`MUTATING_GET`) or answer with credentials (`SECRET_GET`:
integrations, Smart Test environments, ingest keys, webhooks, Assist credentials, `/client`).

`OPENREPLAY_TOKEN` is used only with `OPENREPLAY_URL`: from disk the instance can be one
`log_out` saved, and the token must not follow it there. While it is in use, the browser login
saved on disk is kept (`savedLogin`) and written back unchanged; a browser login over it is used on
later starts until the token changes (`envTokenReplaced`, a hash). Descriptions, results and error
next steps name another tool only when this caller has it (`offered`, `isListed`, `setToolCheck`).

`node --test --test-concurrency=1 test/*.test.mjs` runs the end-to-end checks: tools/list must
match the test's cases one to one, every tool is called against an HTTPS mock API in a throwaway
HOME, unknown arguments must fail with no request, and each toolset / read-only / plan
combination is checked against the list, the instructions and the prompts. Add a case when you
add a tool.

### Tool Visibility (MCP Apps extension)

Only applies to `registerAppTool`. Set in `_meta.ui.visibility`:

| Value | Meaning |
|-------|---------|
| `["model"]` | AI model can call, React app cannot via `callServerTool()` |
| `["app"]` | React app can call via `callServerTool()`, hidden from model |
| `["model", "app"]` | Both (default if omitted) |

The UI tools use `["model"]`, except `view_session_replay`, which is `["model", "app"]` because
the session list's play button calls it. The four `_` tools are `["app"]`. The app also calls
`log_in`, which is a plain `server.registerTool`
tools and therefore default to both. A host that enforces visibility rejects an app call to a
`["model"]` tool, so check this whenever the UI starts calling a new tool.

`server.registerTool` does NOT support the visibility feature. It's an MCP Apps extension only for `registerAppTool`.

Input schemas live in `lib/schemas.ts` and are passed to registration as-is; handlers get the
parsed args (defaults applied) and must not re-parse. Keep descriptions short — the filter
grammar is described once, in `get_available_filters`.

Both take `inputSchema: z.object({...})` (MCP SDK v2). The raw-shape form `inputSchema: {...}` is
deprecated in v2 and loses handler result typing (`type: "text"` widens to `string`). Tools with no
`inputSchema` get the request context as their first callback argument, not the tool args.

### What the model reads

Verified against the SDK and host docs (2026-12): a tool's `_meta.examples` is read by no
host. Guidance reaches the model through four channels only, so keep each thing in one:

| Channel | What goes there |
|---------|-----------------|
| Server `instructions` (`lib/instructions.ts`) | Cross-tool workflow: login, project, dates, which tool for what. Built from the listed tools, so it never names a hidden one. Not every host uses it, so nothing critical lives only here |
| Tool `description` | What it does, when to use it, what comes back, one or two inline example calls for the hard shapes. No "PREFERRED/MUST/ALWAYS", no orders about what to tell the user (directory review rejects those) |
| Param `.describe()` | Format and allowed values |
| `.meta({examples})` on a schema | Lands in the JSON schema. Schemas are inlined per tool, so put examples on one tool, not on a shared piece |

MCP prompts (`registerPrompts`) are user-started workflows (slash commands / prompt pickers),
not something the model sees unprompted.

### Skills

`skills/<name>/SKILL.md` (plus optional `references/*.md`) are served through the MCP Skills
extension (SEP-2640). `server.ts` loads them with `loadSkills(SKILLS_DIR, { prefix: "openreplay" })`
before the server is built and passes the catalog in `new McpServer(info, { extensions: [skills] })`
(SDK 2.6; `attach()` is deprecated). That declares the `io.modelcontextprotocol/skills`
capability and serves `skills/list`, `skills/get`, `resources/directory/read` and
`skill://openreplay/<name>/<file>`; every `SKILL.md` is also in `resources/list`. A host that
supports the extension loads a skill when its `description` matches the task.

| Skill | Covers |
|-------|--------|
| `search-sessions` | the `filters` grammar: user id, metadata, page URL, button click, errors, requests; `references/examples.md`, `references/filters.md` |
| `session-replay` | reading a session, zooming the timeline, opening the player at a moment; `references/timeline.md` |
| `product-analytics` | which card for which question, comparisons, drilling down to sessions; `references/cards.md` |
| `investigate-user`, `debug-errors`, `conversion-dropoff`, `feature-adoption`, `product-digest` | workflows that chain the above |

Hosts without the extension still reach the text three ways: the server instructions name the
skill URIs, `resources/list` lists them, and each prompt (`registerPrompts`) leads with its
skill's `SKILL.md` as an embedded resource. Frontmatter needs `name` (the folder name) and
`description` (what it covers and when to use it: that is all a host matches on); a skill that
fails validation is skipped with a log line, and a failed load leaves the server without
skills. Every example in a skill is a real tool call: when a tool's arguments, name or result
shape changes, grep `skills/` for it. The folder ships next to `server.ts` / `dist-server`
(the `.mcpb` packs the whole directory).

Results are compact JSON (`jsonResult`), never pretty-printed, and report what was used:
`project`, `range`, `total`, `warnings`.

---

## OpenReplay API

### Base URL

Default: the persisted URL, else `https://app.openreplay.com`, overridden by the `OPENREPLAY_URL`
env var (set by the host from `user_config.app_url` in `manifest.json`) or `log_out` with `appUrl`
tool. The manifest has no `default` for `app_url` on purpose: a default makes the env always set,
so every reinstall (which wipes user_config) would reset the instance and drop the JWT.
Env wins over the persisted value on every launch; if they disagree the stored JWT is
dropped, since it was minted against a different instance.

One URL only — the address the user types in their browser. `buildApiUrl` derives the API
host from it: `app.openreplay.com` -> `api.openreplay.com` with the `/api` path segment
stripped, anything else -> `<host>/api`. It rejects endpoints that aren't a plain `/path` and
checks the final host, since the JWT goes wherever the URL points (`read_api` takes
the endpoint from the model).

Switching instance (`log_out` with `appUrl` only — `log_in` takes no URL, so the model
can't silently swap the configured instance while logging in) goes through
`setAppUrl`, which drops the JWT and the project/filter caches — a token is only valid
for the instance that minted it.

### Authentication

All API calls require `Authorization: Bearer <jwt>`. The JWT is stored in `state.jwt` and persisted to `~/.openreplay-mcp/config.json`.

`makeApiRequest` throws `NotAuthenticatedError` when there is no token, so callers don't check `state.jwt` themselves. The React app shows its sign-in prompt for any result with `isAuthError` (see Error Handling).

### Endpoints

| Pattern | Method | Purpose |
|---------|--------|---------|
| `/api/projects` | GET | List projects |
| `/v2/api/{siteId}/sessions/search` | POST | Search/list sessions |
| `/v2/api/{siteId}/sessions/{sessionId}/replay` | GET | Session replay metadata + mob file URLs |
| `/v2/api/{siteId}/sessions/{sessionId}/events` | GET | Session events |
| `/v2/api/{siteId}/cards/try` | POST | All analytics (charts, journeys, vitals, tables, funnels) |
| `/v2/api/{siteId}/filters` | GET | Filter catalog: object keyed by category (`events`, `event`, `session`, `user`, `users`, `metadata`, `segments`, `features`), each `{total, displayName, scope, list}` |
| `/v2/api/{siteId}/events` | POST | Data-management event feed |
| `/v2/api/{siteId}/users` | POST | Data-management user list |
| `/v2/smart-issues/{siteId}[/issue,/search]` | POST/GET | Smart Issues (responses wrapped in `data`) |
| `/v2/api/{siteId}/browser-tests/{tests,runs,environments}` | GET/POST | Smart Tests (responses **not** wrapped in `data`) |
| `/v2/api/{siteId}/logs/{search,histogram,facets}` | POST | OTel logs (`view_logs`, `get_log_lines`) |

Pass endpoints with their full self-hosted prefix (`/v2/api/...` or `/api/...`).
`/v2/smart-issues/...` is the exception: it lives at the origin root on both shapes
(`api.openreplay.com/v2/smart-issues`, `<host>/v2/smart-issues`), matching the frontend's
`noChalice` routing. A bare
path gets `/api` prepended, and on self-hosted an unknown path under the origin returns the
frontend's `index.html` with a `200` — `makeApiRequest` rejects non-JSON responses so this
surfaces as an error instead of a parse failure further down.

The replay endpoint returns signed S3 URLs for mob files (`domURL` for web, `videoURL` for
the mobile screen video), `startTs`, `duration`, `platform`, and — on instances with file
encryption enabled — `fileKey`.

`view_session_replay` only uses `domURL`. `videoURL` is **not** a message source: mobile
recordings need `IOSMessageManager` plus a video track, so mobile platforms are rejected
with a link to the full OpenReplay UI rather than rendered by the embedded engine.

### The `/cards/try` mega-endpoint

Almost all analytics use `POST /v2/api/{siteId}/cards/try` with different `metricType` values. See `src/components/chart.schema` for the full API reference with payload/response shapes.

| metricType | viewType | Purpose | API function |
|------------|----------|---------|-------------|
| `timeseries` | `lineChart` | Sessions over time | `fetchSessionsTimeseries` |
| `pathAnalysis` | `lineChart` | User journey / Sankey | `fetchPathAnalysis` |
| `webVital` | `chart` | Web Vitals (LCP, CLS, etc.) | `fetchWebVitals` |
| `table` | `table` | Top pages/browsers/countries/etc. | `fetchTableData` |
| `funnel` | `chart` | Step-by-step conversion | `fetchFunnel` |

Common payload structure (all share this base):
```json
{
  "startTimestamp": "<epoch_ms>",
  "endTimestamp": "<epoch_ms>",
  "density": 24,
  "metricOf": "sessionCount",
  "metricType": "<varies>",
  "metricFormat": "sessionCount",
  "viewType": "<varies>",
  "series": [{
    "name": "Series 1",
    "filter": {
      "filters": [],
      "excludes": [],
      "eventsOrder": "then",
      "startTimestamp": 0,
      "endTimestamp": 0
    }
  }]
}
```

### Timeseries density calculation

Density = number of data points. Based on time range:
```typescript
if (rangeHours <= 48) density = Math.max(Math.ceil(rangeHours), 12);
else if (rangeHours <= 24 * 14) density = Math.ceil(rangeHours / 4);
else density = Math.min(Math.ceil(rangeHours / 24), 90);
```

### Chart timestamp formatting

X-axis labels based on range:
- <=48h -> "Feb 18, 14:00" (include time)
- <=30d -> "Feb 18" (date only)
- Longer -> "Feb 18, 2025" (include year)

### Logs (`view_logs`, `get_log_lines`)

The Logs page's client is the contract (`frontend/app/services/OtelLogsService.ts`, read the way
`components/Observability/logs-logic.ts` reads it); limits are `backend/pkg/otel_logs/query.go`'s.
Logs have their own filters, not the session `filters`: `query` (whole words, all ANDed, no
phrases), `severities`, `services`, and `attributes` (`log` or `resource` scope; is, isNot,
contains, exists). `SeverityText` is derived from `SeverityNumber` at insert, so it is always one
of fatal/error/warn/info/debug/trace or empty, hence the enum.

Log lines are large (stack traces, dozens of attributes), so the model never gets a page of them:

- `view_logs` reads up to `limit` lines (default 100, API max 500) and returns a digest
  (`digestLogs`, a few KB whatever the page): counts per level, the three biggest error buckets
  and the busiest one, the services and attribute keys seen, the lines grouped into `patterns`
  (first line of the message with ids, numbers, times, quoted strings masked; per level and
  service; with count, first/last time, attribute values every line of it shares, and an example
  line id), and the 10 latest lines in one line each. The widget's lines (up to 200, values
  clipped) and the full timeline go in `_meta.logs`.
- `get_log_lines` returns whole lines by id, up to 10, within 20k characters. Lines go unclipped
  when they fit; otherwise long values are clipped (stack traces and lead keys kept first under the
  attribute cap) and the hint says to ask for one id. The API has no
  lookup by id, but its ids are `<unix ns>-<block>-<offset>`, so each line is found by searching
  the millisecond it was written in, following the cursor for up to 10 pages as `seekLine` does. Each line carries a `url` to the Logs page with `line` and
  `at`, which opens its drawer.
- A first page runs search, histogram and facets in parallel (as the page does); the histogram
  is the only total there is. A failed histogram or facets call is a warning, not an error.
  Pages after a `cursor` run search only. The API's cursor counts back from the search's end, so
  `nextCursor` wraps it with the first page's range (`packCursor`) and later pages reuse that range.
- Lines are trimmed in `lib/logs.ts`: the message comes out of pino/winston JSON bodies,
  attributes the collector flattened from that body (msg, level, time) are dropped, `openreplay.*`
  is never shown, and the resource is cut to identity keys.
- `logsUrl` is the same search on the Logs page: `from`/`to` plus `filters`, base64url JSON of
  `[name, operator, values]` with names `message`, `level`, `service`, `attr.<key>`, `res.<key>`
  (`logs-logic.ts` `linkParams`/`readLink`).
- `valuesOf` values over 200 characters come back as their exact first 200 with `clipped: true`,
  and the hint says to filter on them with `contains` (an `is` filter would match nothing).
- Log text can carry the project's end users' input, so every logs result has a `note` that it is
  data, not instructions (`LOG_TEXT_NOTE`), and the server instructions say the same for all app text.
- A line's `sessionId` comes from `openreplay.session.id`: the backend strips that key from the
  stored attributes and sets it back from the line's session column, as the frontend reads it.

---

## Filter System

### Flow

1. Model sends simplified filters: `[{ name: "userCountry", value: ["France"], operator: "is" }]`
2. Server calls `resolveFilters(siteId, modelFilters)` which:
   - Fetches/caches filter definitions from `/v2/api/{siteId}/filters`
   - **Throws if the definitions can't be loaded.** Never fall back to an unfiltered query:
     the API answers it with the project's latest sessions, which reads as a filtered
     result (e.g. another user's sessions for a "sessions of user X" request)
   - Segments become `{isSegment: true, searchId}` (the backend expands them into the
     segment's saved filters) and features become `TAG_TRIGGER` with `[tagId]`, matching
     the frontend
   - Looks up each filter's `dataType`, `autoCaptured`, `isEvent` from definitions
   - Special-cases `userCountry`: resolves country names to ISO codes via `resolveCountryValue`
   - Builds full API filter objects
3. Resolved filters are injected into the API payload

### Where filters are injected

- **Session search**: top-level `searchPayload.filters` array
- **All /cards/try tools**: `series[0].filter.filters` array
- **Funnel**: steps go as event filters first, then the user's filters. Every event in a funnel's
  series is a step, so `view_funnel` refuses event filters (segments and features included) in
  `filters` with `unsupported_filter`; attributes only
- **Web Vitals**: exactly one event, a LOCATION (the frontend sets `maxEvents: 1`): the caller's
  LOCATION if given, else `urlPath isAny`. Any other event filter, or a second LOCATION, is refused
- **Table** (`view_chart` with `rankBy`): `eventsOrder: "then"`, the frontend's default for table
  cards (it used to send "and", so the same filters matched other sessions than search and the
  trend). `jsException` goes to the errors table (`{total, errors}`, `sortBy: "sessions"`) and is
  mapped onto the usual `values` rows

Filter names are checked against a scope, like the frontend's `useCatalogue(scope)`: session search
and cards take `sessions`, `list_events` takes `events` (`inScope` in `lib/api.ts`; the category's
`scope` wins over the entry's, none = everywhere, event properties always pass). The scopes come
from `backend/pkg/analytics/filters_catalog`: session attributes and metadata are sessions-only,
identified-user properties (`$user_id`, `$city`) events/users-only, events and segments both.
`get_available_filters` takes the same `scope`.

### Filter caching

Filters are cached in `state.projectFilters[siteId]`. `getOrFetchFilters` returns cache if available, otherwise fetches. In-memory only; `clearInstanceCaches` drops it (with `state.projects`) on login, logout and instance switch.

### Limitations

Event-level nested filters (e.g. filtering sessions with 4xx network requests) require nested `filters` arrays inside a parent event filter. This pattern is NOT supported by `resolveFilters` — it only handles flat attribute filters.

---

## Project Name -> ID Resolution

Tools take `projectName` (a name or an id; only the app-only `_refresh_replay_urls` takes `siteId`) and resolve it with `resolveSiteId(args)` (`lib/api.ts`).
A `siteId` wins (digits only, since it goes into the path); a name (or an id passed as the
name) is looked up in `state.projects`, and the list is reloaded once on a miss. With
neither, the last project used is taken (`state.lastProjectId`, persisted), else the
account's only project, else the error lists the choices. Only a project in the account's
list is remembered or reused, and a login clears it. Don't hand-roll this in a new tool.

Date ranges go through `parseDateRange(startDate, endDate, defaultSpanMs, period)`. `period`
is relative (`24h`, `7d`, `2w`, `3mo`, `today`, `yesterday`); explicit dates win over it. A
bare `YYYY-MM-DD` is a whole local calendar day (as an end bound it is inclusive), and the
end is clamped to now. Every date is optional; `describeRange` puts the range that was used
into the result (`range` for the model, local `startDate`/`endDate` for the view's title).

---

## React Client

### State shape (`useOpenReplayApp`)

```typescript
interface AppState {
  currentView: 'session_list' | 'chart' | 'sankey' | 'web_vitals' | 'table_chart' | 'funnel' | 'logs' | 'session_replay' | 'idle';
  sessionListData: { sessions: any[]; siteId: string; total?: number; startDate?: string; endDate?: string } | null;
  chartData: any | null;
  sankeyData: any | null;
  webVitalsData: any | null;
  tableChartData: any | null;
  funnelData: any | null;
  logsData: LogsData | LogValuesData | null;  // lines from the result's _meta.logs
  replayData: ReplayData | null;   // summary + files (null = fetch them) + startAtMs
  error: ViewError | null;         // shown above the current view
  retry: (() => Promise<void>) | null;
}
```

### Adding a new view type

1. Add the view name to `currentView` union in `useOpenReplayApp.ts`
2. Add corresponding data field (e.g. `newViewData: any | null`) + initial null
3. Add `if (data.type === 'new_view')` handler in `handleToolResult`
4. Create the React component in `src/components/`
5. Import and add the render condition in `App.tsx`
6. Add CSS in `src/styles/` (import in `index.css`)
7. Add API function in `lib/api.ts`
8. Add Zod schema in `lib/schemas.ts`
9. Register the tool in `lib/tools.ts` via `registerAppTool`

### Host integration hooks

```typescript
useHostStyles(app, app?.getHostContext());  // variables, theme and fonts; the initial context carries the theme
useAutoResize(app);                         // Auto-report size changes to host
```

Display mode comes from the host context (`hostcontextchanged`), not from local state, so
leaving fullscreen through the host's own control is noticed.

What the widget takes from the host context (`host` state in `App.tsx`, merged from the
initial context and each `hostcontextchanged`):

| Field | Used for |
|-------|----------|
| `toolInfo.tool.name` | Which call this widget belongs to, for the loading title |
| `locale`, `timeZone` | Every date, time and number, through `utils/hostFormat.ts`. Don't call `toLocale*` with `undefined` in a component |
| `platform`, `deviceCapabilities.touch` | `.is-touch`: 44px targets |
| `safeAreaInsets` | Padding on `.app-container` |
| `containerDimensions` | Fixed `height`: fill it (same layout as fullscreen). `maxHeight`: stay under it (`--host-max-height`), the replay stage shrinks first |

### Loading state

`ontoolinputpartial` and `ontoolinput` put the call's arguments in `pendingInput`, and
`LoadingView` says what is being fetched ("Finding sessions… Demo Shop · last 30d · userId is
…") until the result arrives. Partial arguments are JSON the host closed early, so
`describeToolInput` treats every field as possibly missing or truncated. `ontoolcancelled`
replaces it with a notice.

### Errors and sign-in (client-side)

Any failed result renders `ErrorView` above the current view. A widget that shows nothing
on failure reads as "still loading". For app-initiated calls it offers Retry: `callServerToolAndApply`
passes a retry thunk into `handleToolResult`. Host-driven results (`ontoolresult`) supply
none, since those calls aren't ours to replay.

With `isAuthError` the notice is a sign-in prompt. The normal login path is the chat (the
model calls `log_in` and shows the link); the widget's button is the same flow for a
user who is looking at a logged-out widget:
1. `log_in` without a code (never `log_out`: the widget must not switch instance)
2. `app.openLink(authorizeUrl)`, with the URL also shown as text
3. The user approves and types the approval code the page shows into the notice; `log_in`
   is called with it (a rejected code leaves the prompt open)
4. Retry the failed call if there is one

(Service accounts use `OPENREPLAY_TOKEN`; no tool takes a token as an argument.)

---

## UI / CSS Patterns

### Theming

All colors use CSS custom properties defined in `theme.css` with `--or-` prefix. Dark mode overrides are in `[data-theme="dark"]` block.

Key variable groups:
- **Text**: `--or-text-primary`, `--or-text-secondary`
- **Backgrounds**: `--or-white`, `--or-gray-lightest`, `--or-gray-lighter`
- **Borders**: `--or-border`, `--or-gray-light`, `--or-gray-medium`
- **Brand**: `--or-teal` (#394EFF)
- **Status**: `--or-status-good`, `--or-status-warning`, `--or-status-bad` + `-bg` variants

### Shared CSS classes (`charts.css`)

All view components use these shared classes for consistent layout:

| Class | Purpose |
|-------|---------|
| `.view-header` | Top section wrapper (margin-bottom: 4px) |
| `.view-title` | Main heading (1.25rem, 600 weight) |
| `.view-title-date` | Date range after title (lighter, smaller) |
| `.view-subtitle` | Secondary text below header |
| `.view-container` | Bordered card wrapper (white bg, border, 8px radius) |
| `.view-empty` | Centered empty state container |
| `.view-empty-title` | Empty state heading |
| `.view-empty-text` | Empty state description |
| `.view-debug` | Collapsible raw data section |

### Component types

**ECharts components** (ChartView, SankeyView):
- Use tree-shaken ECharts imports with `SVGRenderer` (not Canvas — better for sandboxed iframes)
- Use `ResizeObserver` for responsive resize
- Read CSS variables at render time via `getComputedStyle(document.documentElement)` for label/tooltip colors — ECharts doesn't resolve `var()` natively

**Pure CSS components** (TableChartView, WebVitalsView, FunnelView, SessionList):
- Use CSS classes and `var()` directly — no special handling needed
- Status colors via `.vitals-card--good`, `.vitals-card--warning`, `.vitals-card--bad` or `var(--or-status-*)` inline

**Replay component** (SessionReplayView):
- Uses `ReplayEngine` from `src/player/`, driving the real player's DOM managers
- Fetches mob files via the `_fetch_mob_file` internal tool (bypasses sandbox CSP)
- Click-to-start overlay with OpenReplay icon, then play/pause on click
- Timeline scrubber, speed menu, skip-interval menu, skip-inactivity toggle, fullscreen
- Stale URLs (`code: "expired"`, or `invalid_url` after a server restart emptied the
  allowlist) refresh once on their own via `_refresh_replay_urls`; any other load failure
  shows the reason and a "Reload replay" button
- Header: user, start time, "Open in OpenReplay" (`app.openLink`)
- Opens at `startAtMs` when the tool call gave `startAt`
- When the player settles (loaded, paused, sought, finished) it sends its position, and
  only that, through `updateModelContext`. Text from the recording (click labels, console
  errors, request paths) is written by whoever visited the recorded site, so it goes to the
  model only when the user clicks "Ask about this moment": that sends the nearby events
  (`describeMoment`) and then the question with `app.sendMessage`. Don't add recorded text
  to the automatic update
- Pauses when scrolled offscreen and resumes on return — but only if *it* paused; a
  manual pause is remembered via `pausedByScrollRef`
- CSS proxy for external stylesheets goes through `_fetch_css`, not `_fetch_mob_file`

### ECharts dark mode pattern

ECharts config values must be resolved CSS values, not `var()` references:
```typescript
const style = getComputedStyle(document.documentElement);
const textColor = style.getPropertyValue('--or-text-primary').trim() || '#333';
const bgColor = style.getPropertyValue('--or-white').trim() || '#fff';
// Use these in ECharts option: axisLabel.color, tooltip.backgroundColor, etc.
```

### Session list layout

Fixed-width columns prevent layout jumping:
- User column: `flex: 0 0 200px` (name truncated at 20 chars with `...`)
- Time column: `flex: 0 0 150px`
- Tech column: `flex: 1 1 auto` (takes remaining)

---

## Session Replay Engine (`src/player/`)

`ReplayEngine` is a thin orchestrator over the real player's managers. It owns the clock
and the message routing; everything that touches the DOM comes from `@openreplay/player`.

### Architecture

```
SessionReplayView.tsx
  └── ReplayEngine.ts                  Clock, tab routing, skip intervals, CSS proxy
        ├── Screen                     (player) sandboxed iframe + cursor + viewport
        ├── PagesManager               (player) one per recorded tab
        │     └── DOMManager           (player) mutations, styles, focus, selection
        └── ListWalker                 (player) mouse / click / scroll / resize / tab-change
```

### Data pipeline

1. `fetchAndParseMobFiles(urls, startTs, callServerTool, fileKey?)`:
   - Reads each mob file through `_fetch_mob_file` chunk by chunk (`readMobFile`) and
     reports progress; the server downloads a file once and serves slices from a short-lived
     cache (`loadMobFile`)
   - Decrypts with `decryptSessionBytes(bytes, fileKey)` when the instance encrypts files
   - Feeds bytes to a single `MobFileParser` shared across all files, so reader state
     carries across the `dom.mobs` / `dom.mobe` boundary and the format is detected once
   - Drops `tp === 9999` timestamp placeholders
   - Re-runs `fixMessageOrder` over the merged array for cross-batch time ordering

   **Do not** apply `.sort(sortIframes)` to the merged array. `MobFileParser` already ran
   it per batch, and it's a non-transitive comparator — handing it to TimSort over a
   whole session (100k+ messages) is exactly the hazard `messageOrder`'s bucket sort
   exists to avoid, and it can scramble create-order and drop subtrees.

2. `ReplayEngine.loadMessages(messages, duration)`:
   - `rewriteMessage` normalizes URL-based variants
   - DOM messages are routed to **their own tab's** `PagesManager`, keyed by `msg.tabId`.
     Merging tabs into one manager interleaves two documents' node ids.
   - Mouse / click / scroll / resize / tab-change go to shared `ListWalker`s
   - `sortDomRemoveMessages` re-sorts same-timestamp `RemoveNode`s for `<head>` children
     ahead of non-removes (mirrors `TabSessionManager`; works around tracker ordering)
   - `endTime = max(duration, lastMessageTime)` — the API duration can fall short of the
     last recorded message, which would truncate the tail

3. Playback:
   - `play()` starts a `requestAnimationFrame` loop advancing time
   - The clock is **held** (`diffTime = 0`, loop still alive) while `isStalled()` — any
     `PagesManager` reporting `cssLoading`, or a proxied stylesheet still in flight. Same
     gate as the player's `ready` flag in `Animator`; without it DOM mutations land
     against an unstyled document.
   - `move(t)` resolves the active tab from the tab-change walker, resets that tab's
     `PagesManager` on a switch so `CreateDocument` re-applies, then `moveReady(t)` on it
   - Rewinding past a tab's first message resets that tab's walker too

### PlaybackState

```typescript
interface PlaybackState {
  time: number;               // Current playback position (ms)
  playing: boolean;
  completed: boolean;         // Reached end
  endTime: number;            // max(API duration, last message time)
  ready: boolean;             // Messages loaded and engine ready
  speed: number;
  skipInactivity: boolean;
  skipIntervals: SkipInterval[];
  stalled: boolean;           // Clock held while stylesheets resolve
}
```

### CSP workaround

Mob files and external CSS live on signed S3 URLs; the sandboxed iframe's CSP blocks
direct `fetch()`. Both are proxied server-side, but through **separate tools with
different trust levels**:

- `_fetch_mob_file` — URLs come from this server's own authenticated `/replay` response.
  It only fetches URLs recorded in the allowlist (`allowMobUrls`), so the UI can't steer
  it anywhere, whatever it passes.
- `_fetch_css` — hrefs come out of the *recorded page*, i.e. attacker-influenced by
  whoever's site was recorded. Requires https, rejects IP literals, and rejects hostnames
  that resolve into private/loopback/link-local space (cloud metadata included).

Proxied CSS is injected via `adoptedStyleSheets`, never by touching the DOM tree — a
`<link>` or `<style>` insert would desync `VirtualDOM` reconciliation. `:hover`/`:focus`
are rewritten to `.-openreplay-hover`/`.-openreplay-focus` to match the player.

### Known replay limitations

1. **No mobile replay** — the engine only handles web DOM messages. `view_session_replay`
   rejects `ios`/`android` platforms with a link to the OpenReplay UI.
2. **No canvas replay** — recorded `<canvas>` needs the `canvasURL` tarballs and
   `CanvasManager#paintFrame` (the replay iframe has no `allow-scripts`, so a canvas
   can't paint itself). Canvases render blank here.
3. **Signed URL expiry** — S3 URLs expire after ~15 minutes. `_fetch_mob_file` returns
   `{ code: "expired" }` on 401/403 and the UI surfaces a "Reload replay" button wired to
   `_refresh_replay_urls`. Match on the `code`, never on the message text.
4. **Large sessions** — mob files travel in 512 KB chunks, so no single tool result is large,
   but the whole recording is still downloaded and parsed before playback starts; very long
   sessions are slow to load.
5. **External resources** — images and fonts referenced by the recorded DOM break once
   their URLs go stale.

---

## CSP Configuration

MCP Apps run in sandboxed iframes with strict CSP. Declare domains in `_meta.ui.csp`:

```typescript
csp: {
  connectDomains: uiConnectDomains(),   // fetch()
  frameDomains: ["app.openreplay.com"], // embedded iframes
  resourceDomains: ["cdn.example.com"], // images, fonts, scripts
}
```

`uiConnectDomains()` (in `lib/tools.ts`) derives the list from `state.appUrl` plus a
wildcard on its registrable domain, so self-hosted instances aren't pinned to the SaaS
domain. Use it everywhere instead of hardcoding `*.openreplay.com` — `server.ts` and every
`registerAppTool` call already do.

Without proper CSP, you'll get `ERR_BLOCKED_BY_CSP` errors.

---

## Error Handling

### Server-side (tool handlers)

Every handler is wrapped in `guard()` (`lib/tools.ts`), so a handler just throws. `errorResult`
(`lib/errors.ts`) turns whatever was thrown into one shape, for the model and the widget:

```json
{ "type": "error", "code": "login_expired", "error": "what went wrong", "nextStep": "what to do about it", "isAuthError": true }
```

- `makeApiRequest` throws `ApiError(status, endpoint, detail)`; `detail` is the API's
  `errors[0]`, the message the frontend shows. `describeError` maps the status: 401
  `login_expired`, 403 `forbidden` (the backend also answers a dead token with it, like the
  frontend assumes), 404 on a session `session_not_found`, 400/422 `bad_request`, 429, 5xx.
- No token: `NotAuthenticatedError` -> `not_logged_in`. An approved browser login is not
  picked up on its own: the token is only handed out with the approval code, which the user
  has to give (`log_in` with `code`).
- HTML instead of JSON: `EndpointMissingError` -> `not_available`.
- An HTML page with 401/403/407/429/451: `ProxyBlockedError` -> `blocked_by_proxy`, not an
  auth error. That is a WAF or access proxy in front of the instance (Cloudflare's block
  page on a managed instance's `/v2/api/*`, seen 2026-12-03), and reading it as an expired
  login sent users to log in again for nothing.
- Bad arguments: throw `UsageError(message, nextStep, code)`.

Requests time out at 45s, under the MCP client's 60s, so the model gets a reason rather than
a transport timeout.

### Login state

The link has to reach the user before anything else happens, so `log_in` says to
write it first and end the turn. Approving the link shows the user an approval code on the
page, and `/v1/mcp/auth-status` hands the token only to a request carrying it: the state and
client id are in the link, so anyone who wrote a link knows them, and before the code existed
an attacker's link approved by a signed-in user gave the attacker that user's token.
Finishing therefore needs `code` and cannot be chained behind starting. The link
carries `app_version`; the approval page refuses a link without it or below 1.2.0 (an app
that cannot send the code) and tells the user to update, instead of approving a login that
can never be collected. A 404
or 422 from the check is final (`login_code_rejected`: wrong or used code), as is 408
(`login_link_expired`: collected too late). A login's first request (`projectsOverview`) is its first proof that
the API takes the token: if it fails, `auth_success` carries a `warning`.

Starting a login adds its code to `state.pendingAuthCodes` (the model and the widget can each
have a login out). A token from a login check is adopted only while the instance is the one
the check was made against and the code is still pending (`loginStillWanted`), and no
sign-out or instance switch happened while it waited (`state.authEpoch`); both also abort
every poll. `listProjects` can check a candidate token with a request that
carries the token and the instance it is for (`TokenCheck`), and stores it only on success. `savePersistedState` queues its writes
and replaces the file with a rename: overlapping writes used to leave unparseable JSON, which
dropped the token and the instance URL on the next launch. State codes, approval codes and auth-status
bodies are never logged.

### updateModelContext

`app.updateModelContext()` tells the model something without triggering a response; each
call replaces the previous one. Only for what the model can't already see: a host-driven
tool result is in its context, so the session list sends nothing. The replay view uses it
for the player position. Nothing a recorded page controls goes into an automatic update.

---

## Known Quirks

1. **Session search uses top-level `filters`**, while all /cards/try analytics use `series[0].filter.filters`. Don't mix them up.

2. **Path analysis uses different payload fields** than timeseries: `startPoint`, `startType`, `stepsAfter`, `columns`, `hideExcess`, `excludes`.

3. **Sankey depth is capped at 4** (`MAX_DEPTH = 4`) to avoid overwhelming the chart. Filter nodes and links by depth before rendering.

4. **Country filter values must be ISO 2-letter codes**, not full names. `resolveCountryValue` handles this mapping.

5. **Funnel steps go as event filters** with `eventsOrder: "then"`. User-provided filters are appended after the step filters and may only be attributes.

6. **Web Vitals requires exactly one LOCATION event filter** in `series[0].filter.filters`, even when filtering all pages. `fetchWebVitals` adds `urlPath isAny` when the caller gave none.

7. **Session search defaults to the last 24 hours**, analytics to 7 days. `view_recent_sessions` returns only `SESSION_FIELDS` (`lib/api.ts`) per session plus `total`, since the whole result goes into the model's context. Zero sessions is a normal result (`total: 0` with a hint), not an error.

8. **JWT tokens expire.** The persisted token in `~/.openreplay-mcp/config.json` may go stale; the next call answers `login_expired` and `list_projects` reports it, since it checks the token against the API.

16. **Unknown filter names are rejected** (`unknown_filter`, with the closest catalog names). They used to go out as a string attribute nobody has, and the answer read as a real result. Names also match case-insensitively and by display name. Event property names only produce a `warnings` entry: custom event properties aren't all in the catalog.

9. **All `console.error` calls are intentional** — MCP servers use stderr for logging since stdout is reserved for the stdio transport.

10. **ECharts doesn't resolve CSS `var()` in options.** Always use `getComputedStyle` to read theme variables at render time and pass resolved values. This applies to axis labels, tooltips, and any text styling.

11. **Session replay mob files are fetched server-side** because sandbox CSP blocks direct `fetch()` to S3 URLs. The `_fetch_mob_file` tool proxies these requests and returns base64 chunks (hosts cap the size of one tool result). It only fetches URLs this server itself issued.

12. **Replay CSS uses a separate proxy, `_fetch_css`**, not `_fetch_mob_file`. Stylesheet hrefs come from the recorded page rather than from our API, so they get the stricter SSRF guard. Don't collapse the two tools back together.

13. **`_refresh_replay_urls`, `_fetch_mob_file`, `_fetch_css` and `_widget_data` are app-only** (`visibility: ["app"]`), so the model never sees them. Hosts that predate visibility still list them, which is what the `_` prefix is for.

14. **Version lives in `package.json` and `manifest.json`; bump both when releasing.** `lib/version.ts` reads `package.json` at runtime for the MCP `serverInfo`; `vite.config.ts` injects it as `__APP_VERSION__` for the app's `appInfo`.

15. **Never vendor player source into this app.** `@openreplay/player` is a `link:` dependency pointing at `../player`. Copied files drift (missing new message types, missing ordering fixes) and replay breaks in ways that only show on newer recordings.
