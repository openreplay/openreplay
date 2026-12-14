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
approval code the page shows. (Advanced
users can instead log in with a raw JWT token.)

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
project-scoped tool takes `siteId` or `projectName`; with neither, the project of the previous
call is used (or the account's only project). Every date is optional: pass `period` (`24h`,
`7d`, `2w`, `3mo`, `today`, `yesterday`) or `startDate` / `endDate` (ISO 8601), or nothing for
the default (24 hours for sessions and events, 7 days for analytics and users). Filters are
`{ name, value?, operator?, properties? }` objects — call `get_available_filters` to see the
valid names for a project; unknown names are rejected with suggestions. `duration` takes
`[minSeconds, maxSeconds]`, with 0 meaning no bound. The full tool list is in
[`README.md`](README.md).

Failures come back as `{ type: "error", code, error, nextStep }`.

### `configure_backend`
```typescript
{
  appUrl: string // instance URL as typed in a browser; must be https
}
```

### `login_browser` / `complete_login`
`login_browser` takes no arguments and returns an authorize URL for the configured instance;
the assistant writes it to the user before doing anything else. After approving, the page
shows the user an approval code. `complete_login` (`{ code, state?, timeoutMs? }`) takes that
code, collects the token and returns the account's projects. The code is required: the
backend does not hand the token to a request without it, so a link someone else wrote is
not enough to log in as the person who approved it.

### `login_jwt`
```typescript
{
  jwt: string  // token the user pasted; checked against the API before it is saved
}
```

`Range` below is `{ period?: string, startDate?: string, endDate?: string }`,
`Project` is `{ siteId?: string, projectName?: string }`.

### `view_recent_sessions`
```typescript
Project & Range & {
  limit?: number,        // default 10, max 50
  filters?: Filter[]
}
```
Returns `total` (all matches) next to the sessions. No match is a normal result.

### `view_chart` / `view_web_vitals`
```typescript
Project & Range & { filters?: Filter[] }
```

### `view_table_chart`
```typescript
Project & Range & {
  metricOf: string,      // LOCATION, REQUEST, referrer, userId, userBrowser, userOs,
                         // userCountry, userDevice, screenResolution
  limit?: number,        // default 20
  filters?: Filter[]
}
```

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
  filters?: Filter[]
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
  limit?: number,             // timeline lines, default 150, max 500
  offset?: number             // skip this many lines: a cut result's nextOffset
}
```
Returns the session summary, every error and issue with its time, and a timeline with one
line per event (`"1:05 click \"Subscribe\""`).

### `fetch_events`
```typescript
Project & Range & {
  filters?: Filter[],
  userId?: string,       // that user's activity feed
  eventId?: string,      // one event with all its properties
  limit?: number,        // default 50, max 200
  page?: number
}
```

### `fetch_users`
```typescript
Project & Range & {
  query?: string,        // name, email or user id
  userId?: string,       // one user's profile and latest events
  limit?: number,        // default 50, max 200
  page?: number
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

### `fetch_chart_data`
```typescript
{
  endpoint: string,               // API path, e.g. "/v2/api/{siteId}/..."
  params?: Record<string, any>    // query parameters
}
```
