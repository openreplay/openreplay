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
You get an authorize URL to open yourself — approve access there and return. (Advanced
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
project-scoped tool takes `siteId` or `projectName`. Filters are
`{ name, value?, operator?, properties? }` objects — call `get_available_filters` to see the
valid names for a project. `duration` takes `[minSeconds, maxSeconds]`, with 0 meaning no
bound. The full tool list is in [`README.md`](README.md).

### `configure_backend`
```typescript
{
  appUrl: string // instance URL as typed in a browser; must be https
}
```

### `login_browser` / `complete_login`
`login_browser` takes no arguments and returns an authorize URL for the configured instance.
After the user approves, `complete_login` (`{ state?, timeoutMs? }`) finishes the login.

### `login_jwt`
```typescript
{
  jwt: string  // raw JWT token (advanced / service-account flow)
}
```

### `view_recent_sessions`
```typescript
{
  siteId?: string,
  projectName?: string,
  limit?: number,        // default 10, max 50
  startDate?: string,    // default: 24 hours before endDate
  endDate?: string,      // default: now
  filters?: Filter[]
}
```

### `view_chart` / `view_web_vitals`
```typescript
{ startDate: string, endDate: string, siteId?, projectName?, filters?: Filter[] }
```

### `view_table_chart`
```typescript
{
  startDate: string,
  endDate: string,
  metricOf: string,      // LOCATION, REQUEST, referrer, userId, userBrowser, userCountry,
                         // userDevice, screenResolution
  limit?: number,        // default 20
  siteId?, projectName?, filters?: Filter[]
}
```

### `view_user_journey`
```typescript
{
  startDate: string,
  endDate: string,
  startPoint?: string,   // URL path to start from, e.g. "/pricing"
  siteId?, projectName?, filters?: Filter[]
}
```

### `view_funnel`
```typescript
{
  startDate: string,
  endDate: string,
  steps: Array<string | { type: string; value?: string; operator?: "is" | "contains" }>,
  siteId?, projectName?, filters?: Filter[]
}
```

### `view_session_replay` / `get_session_details`
```typescript
{
  sessionId: string,     // from an earlier session list
  siteId?: string,
  projectName?: string
}
```

### `fetch_chart_data`
```typescript
{
  endpoint: string,               // API path, e.g. "/v2/api/{siteId}/..."
  params?: Record<string, any>,   // query parameters
  siteId?: string
}
```
