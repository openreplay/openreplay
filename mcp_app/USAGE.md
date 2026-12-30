# OpenReplay MCP App - Usage Guide

## Quick Start

### 1. Install and Build

```bash
cd player && npm install --omit=dev --no-package-lock
cd ../mcp_app && yarn install --frozen-lockfile
yarn build
```

Use yarn 1.x for `mcp_app` (`npx yarn@1.22.22` if it isn't installed): npm can't install
its `link:../player` dependency. The player install comes first because the replay engine
builds from `../player/src` and resolves that package's dependencies from
`../player/node_modules`.

`yarn build` typechecks, bundles the UI into a single `dist/index.html`, and bundles the
server into `dist-server/server.mjs`. The bundle loads its packages from
`mcp_app/node_modules`, so run it in place.

### 2. Configure Your Client

The app reads the `OPENREPLAY_URL` environment variable — the URL you type into your
browser, not the API host. If unset it uses the last configured instance (persisted in
`~/.openreplay-mcp/config.json`), falling back to `https://app.openreplay.com`. The API
base is derived automatically: `api.openreplay.com` for Cloud, `<host>/api` for
self-hosted. (`OPENREPLAY_BACKEND_URL` is still read as a legacy alias.)

Claude Desktop config file:
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "openreplay": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/openreplay/mcp_app/dist-server/server.mjs"
      ],
      "env": {
        "OPENREPLAY_URL": "https://your-openreplay-instance.com"
      }
    }
  }
}
```

If Node comes from nvm/fnm/asdf, use the absolute path from `node -p process.execPath` as
`"command"` — GUI apps don't load your shell profile.

Claude Code, Codex, Cursor, VS Code, Windsurf and Gemini CLI: see
[`docs/INSTALL.md`](docs/INSTALL.md), which has the exact command or config for each. Hosts
that only accept remote (HTTPS) MCP servers can't use this app — it speaks stdio only.

### 3. Restart Your Client

Completely quit and restart your client for the changes to take effect.

## Using the App

### Example Conversation Flow

**Step 1: Point it at your instance (if self-hosted)**
```
Configure OpenReplay to use https://openreplay.mycompany.com
```
Pass the browser-facing URL, not the API host.

**Step 2: Log in**
```
Log in to OpenReplay
```
You get an authorize URL to open yourself — approve access there, then give the assistant the
approval code the page shows. (A service account can set `OPENREPLAY_TOKEN` together with
`OPENREPLAY_URL` instead; no tool takes a token.)

**Step 3: Explore**
```
Show me sessions over the last 7 days for project MyApp
What are the top pages this week?
What's the drop-off from /pricing to /checkout?
Map the user journey from the landing page
How are Web Vitals on /checkout?
```

**Step 4: Drill into sessions and replay one**
```
Show me recent sessions from France with JS errors, then replay the second one
```

**Agents (Smart Issues / Smart Tests)**
```
What are the most impactful issues this week?
Which smart tests failed in the last 3 days, and why?
```

Every tool accepts `projectName`, so you can name the project instead of looking up its ID.

## UI Features

### Auth Overlay
- Set the OpenReplay instance URL (hosted or self-hosted)
- Log in through the browser — the overlay never asks for a password or token

### Charts
- Timeseries line chart, Sankey user journey, funnel, Web Vitals cards and ranked tables
- Follows the host's light/dark theme

### Session List
- User, time, device and location per session, with a play button that opens the replay

### Session Replay
- In-app DOM reconstruction using the same engine as the OpenReplay UI
- Timeline scrubber, play/pause, speed control, configurable skip interval
- Skip-inactivity toggle with inactive ranges marked on the timeline
- Fullscreen (when the host supports display modes)
- Auto-pauses when scrolled offscreen, resumes when it comes back
- "Reload replay" when the signed recording URLs have expired
- Renders inside an iframe sandboxed to `allow-same-origin` — no script execution

Web recordings only. Mobile (iOS/Android) sessions return a link to the full OpenReplay UI.

## Troubleshooting

### Server Won't Start
```bash
# Run the server from source
cd mcp_app
yarn serve
```

If stderr shows `OpenReplay MCP Server v<version> READY on stdio` followed by the tool list,
the server is working. stdout is reserved for the MCP protocol.

### Charts Empty
1. Check the project has data in the requested date range
2. Run `get_available_filters` for the project and make sure the filter names exist

### Authentication Fails
- Check `OPENREPLAY_URL` is the browser URL of your instance and uses `https`
- For self-hosted: make sure the instance is reachable from this machine
- Saved tokens expire — log in again

### Session Replay Won't Load
1. Check it's a web recording — mobile sessions aren't replayable in-app
2. If the error mentions expired URLs, click "Reload replay" to re-sign them
3. On instances with file encryption enabled, the replay metadata must include `fileKey`
4. Missing styles usually mean an external stylesheet host is unreachable or resolves into
   private address space, which the CSS proxy refuses to fetch

## Tool Reference

Dates are ISO 8601 (`2026-02-10`); a bare end date includes that whole day. Every
project-scoped tool takes `projectName` (a name or a project id); without it, the project of the
previous call is used (or the account's only project). Every date is optional: pass `period`
(`24h`, `7d`, `2w`, `3mo`, `today`, `yesterday`) or `startDate` / `endDate` (ISO 8601), or nothing
for the default (24 hours for sessions, events and logs, 7 days for analytics, 30 days for a
user's activity). Filters are `{ name, value?, operator?, properties? }` objects — call
`get_available_filters` to see the valid names for a project (`scope: "events"` for `list_events`,
whose feed has its own catalog); unknown names are rejected with
suggestions. `duration` takes `[minSeconds, maxSeconds]`, with 0 meaning no bound. An argument
a tool doesn't name is an error. The full tool list is in [`README.md`](README.md).

Failures come back as `{ type: "error", code, error, nextStep }`.

### `log_in`
```typescript
{
  code?: string,       // the approval code the page showed the user; omit to start a login
  state?: string,      // which login, default the latest
  timeoutMs?: number   // wait for a slow instance, default 15000, max 50000
}
```
Without `code` it returns an authorize URL for the configured instance; the assistant writes it
to the user before doing anything else. After approving, the page shows the user an approval
code, and `log_in` with that code collects the token and returns the account's projects. The
backend does not hand the token to a request without the code, so a link someone else wrote is
not enough to log in as the person who approved it. A service account can skip this with
`OPENREPLAY_TOKEN`.

### `log_out`
```typescript
{
  appUrl?: string  // also switch to this instance (as typed in a browser; https)
}
```

`Range` below is `{ period?: string, startDate?: string, endDate?: string }`,
`Project` is `{ projectName?: string }`.

### `view_recent_sessions`
```typescript
Project & Range & {
  limit?: number,        // default 10, max 50
  page?: number,         // default 1; a result with more has nextPage
  filters?: Filter[]
}
```
Returns `total` (all matches) next to the sessions. No match is a normal result.

### `view_chart`
```typescript
Project & Range & {
  filters?: Filter[],
  rankBy?: string,       // rank sessions instead of a trend: LOCATION, REQUEST, jsException
                         // (JS errors, most sessions first), referrer, userId, userBrowser,
                         // userCountry, userDevice, screenResolution
  limit?: number         // rows when ranking, default 20, max 100
}
```

### `view_web_vitals`
```typescript
Project & Range & { filters?: Filter[] }
```
The card measures one page: at most one `LOCATION` filter, plus attribute filters. Other event
filters are refused (`unsupported_filter`).

### `view_user_journey`
```typescript
Project & Range & {
  startPoint?: string,   // URL path to start from, e.g. "/pricing"
  filters?: Filter[]
}
```

### `view_funnel`
```typescript
Project & Range & {
  steps: Array<string | { type: string; value?: string; operator?: "is" | "contains" }>,
  filters?: Filter[]     // attributes only: every event in a funnel is a step
}
```

### `view_session_replay`
```typescript
Project & {
  sessionId: string,          // from an earlier session list
  startAt?: string | number   // "m:ss" from session start, or milliseconds
}
```

### `get_session_details`
```typescript
Project & {
  sessionId: string,
  types?: Array<"page" | "click" | "input" | "error" | "issue" | "custom">,
  from?: string | number,     // "m:ss" or milliseconds
  to?: string | number,
  limit?: number,             // timeline lines, default 150, max 300
  offset?: number             // skip this many lines: a cut result's nextOffset
}
```
Returns the session summary, every error and issue with its time, and a timeline with one
line per event (`"1:05 click \"Subscribe\""`).

### `list_events`
```typescript
Project & Range & {
  filters?: Filter[],    // names from get_available_filters with scope "events" ($user_id, $city, events…)
  limit?: number,        // default 50, max 200
  page?: number
}
```
One event with all its properties: `read_api` with `/v2/api/{projectId}/events/{eventId}`.

### `list_users`
```typescript
Project & {
  query?: string,        // part of a name, email or user id
  limit?: number,        // default 50, max 200
  page?: number
}
```

### `get_user`
```typescript
Project & Range & {       // activity range, default 30 days
  userId: string,
  limit?: number,        // activity events per page, default 30, max 200
  page?: number          // the profile comes with page 1
}
```

### `save_card` (opt-in: `OPENREPLAY_ALLOW_WRITES=true`)
```typescript
Project & {               // no date range: the dashboard sets it
  name: string,
  view: "view_chart" | "view_funnel" | "view_user_journey" | "view_web_vitals",
  filters?: Filter[],     // as for that view, with its limits
  rankBy?: string,        // view_chart only
  steps?: FunnelStep[],   // view_funnel only, required there
  startPoint?: string,    // view_user_journey only
  dashboard?: string      // dashboard name or id to add the card to
}
```
Returns the card's `metricId` and link, and the dashboard's when one was given.

### `add_card_to_dashboard` (opt-in: `OPENREPLAY_ALLOW_WRITES=true`)
```typescript
Project & {
  metricId: number,       // as save_card returns it
  dashboard: string       // name or id
}
```

### `view_logs`
```typescript
Project & Range & {       // last 24h by default, 30 days at most
  query?: string,         // words that must all be in the message
  severities?: ("fatal" | "error" | "warn" | "info" | "debug" | "trace")[],
  services?: string[],
  attributes?: { key: string, scope?: "log" | "resource", op?: "is" | "isNot" | "contains" | "exists", values?: string[] }[],
  valuesOf?: { key: string, scope?: "log" | "resource" },  // top values instead of lines
  limit?: number,         // newest lines read into the digest, default 100, max 500
  cursor?: string         // nextCursor of the previous page; keeps its time range
}
```

### `get_log_lines`
```typescript
Project & {
  ids: string[]           // up to 10, from view_logs patterns or latest lines
}
```

### `read_api`
```typescript
{
  endpoint: string,                                  // API path, e.g. "/v2/api/{projectId}/dashboards"
  params?: Record<string, string | number | boolean> // query parameters
}
```
GET only, cut at about 22k characters. The few GET routes that change data (bookmark toggle,
notification read, member reset, logout) are refused.
