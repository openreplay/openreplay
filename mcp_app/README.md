# OpenReplay MCP App

An interactive MCP (Model Context Protocol) app for exploring OpenReplay analytics and watching session replays. Connect it to your OpenReplay instance — SaaS or self-hosted — and query sessions, build charts, map user journeys, and replay recordings without leaving Claude Desktop or any MCP-enabled host.

## Features

- 🔐 **Authentication**: browser-based login, or a service-account token set with `OPENREPLAY_URL` + `OPENREPLAY_TOKEN`
- ⚙️ **Configurable**: works against OpenReplay Cloud and self-hosted instances
- 📊 **Analytics**: timeseries charts, Sankey user journeys, funnels, Web Vitals, and ranked tables
- 🎬 **Session replay**: full DOM reconstruction in-app, using the same player engine as the OpenReplay UI
- 🔎 **Session search**: filter by user, country, browser, device, events, metadata, and issues
- 🎨 **Theme integration**: adapts to the host's light/dark theme
- 📚 **Docs search**: answers questions from the OpenReplay documentation index

## Installation

Copy this text to your agent:

```text
Read https://github.com/openreplay/openreplay/tree/dev/mcp_app/docs/INSTALL.md and follow it to install this MCP.
```

### Prerequisites

- Node.js 20.19+ (or 22.12+) — required by Vite 8
- Yarn 1.x (`npx yarn@1.22.22` works too) — npm can't install the `link:` dependency below
- Claude Desktop or another MCP-enabled host
- An OpenReplay account (Cloud or self-hosted)

### Setup

1. **Install dependencies** (player first, then this app):
   ```bash
   cd ../player && npm install --omit=dev --no-package-lock
   cd ../mcp_app && yarn install --frozen-lockfile
   ```

   `@openreplay/player` is a `link:` dependency on `../player` in this monorepo, so the
   replay engine always builds against live player source. Its own dependencies resolve
   from `../player/node_modules`, which is why the player install comes first.

2. **Build the UI and the server bundle:**
   ```bash
   yarn build
   ```

   This typechecks, bundles the React app into a single `dist/index.html` (served as a
   `ui://` resource), and bundles the server to `dist-server/server.mjs`.

3. **Configure Claude Desktop:**

   Add this to `~/Library/Application Support/Claude/claude_desktop_config.json`:

   ```json
   {
     "mcpServers": {
       "openreplay": {
         "command": "node",
         "args": [
           "/path/to/openreplay/mcp_app/dist-server/server.mjs"
         ],
         "env": {
           "OPENREPLAY_URL": "https://app.openreplay.com"
         }
       }
     }
   }
   ```

   Replace `/path/to/openreplay/mcp_app` with the actual path, and `OPENREPLAY_URL` with
   your instance URL if you self-host. See `claude_desktop_config.example.json`. If Node
   comes from nvm/fnm/asdf, set `"command"` to the absolute path from
   `node -p process.execPath` — Claude Desktop doesn't load your shell profile. Run the
   server from `mcp_app/` in place: the bundle loads its packages from `mcp_app/node_modules`.

4. **Restart Claude Desktop**

Alternatively, `./pack.sh` produces `openreplay-mcp-desktop.mcpb`, a bundle Claude Desktop
can install directly. It prompts for the instance URL via `user_config` in `manifest.json`.

## Usage

### 1. Point it at your instance (self-hosted only)

```
Configure OpenReplay to use https://openreplay.my-company.com
```

Give it the URL you type into your browser — **not** the API host. The API base is derived
automatically (`api.openreplay.com` for Cloud, `<host>/api` otherwise). This is only needed
if you didn't set `OPENREPLAY_URL` in the host config.

### 2. Log in

```
Log in to OpenReplay
```

You get an authorize URL to open yourself. Approve access in the OpenReplay tab, then give the
assistant the approval code the page shows. A service account can set `OPENREPLAY_TOKEN` (with
`OPENREPLAY_URL`) in the app's settings instead; no tool takes a token.

### 3. Explore analytics

```
Show me sessions over the last 7 days for project MyApp
Show me the top browsers this week
What's the drop-off in the signup funnel?
How are Web Vitals trending on the checkout page?
Map the user journey from the landing page
```

### 4. Watch a replay

```
Show me recent sessions with JS errors, then replay the second one
```

The replay runs in-app: mob files are fetched through the server, parsed, and reconstructed
into a sandboxed iframe with a timeline, speed control, skip-inactivity, and fullscreen.

## Available MCP Tools

### UI tools

These render a view alongside the result.

| Tool | Purpose |
|------|---------|
| `view_recent_sessions` | Session list with user info, timing, device, play buttons |
| `view_chart` | Sessions over time, or ranked by `rankBy` (top pages, browsers, countries…) |
| `view_user_journey` | Sankey diagram of navigation paths |
| `view_web_vitals` | Core Web Vitals cards + percentile table |
| `view_funnel` | Step-by-step conversion funnel |
| `view_logs` | Backend logs (OpenTelemetry): the model gets counts and message patterns, the widget the lines |
| `view_session_replay` | Interactive replay with DOM reconstruction |

### Server tools

| Tool | Purpose |
|------|---------|
| `log_in` | Browser login: without `code` returns the link; with the approval code finishes it |
| `log_out` | Sign out; with `appUrl` also switch instance |
| `list_projects` | Projects, the default one, the instance and the login state (every tool takes `projectName`) |
| `get_available_filters` | Filter catalog for a project |
| `get_session_details` | Session summary, errors and issues with times, event timeline |
| `list_events` | Product-analytics event feed |
| `list_users` / `get_user` | User search; one user's profile and paged activity |
| `get_log_lines` | Full log lines by id (attributes, stack traces) |
| `read_api` | Raw GET for anything no tool covers (GETs that change data are refused) |
| `search_docs` | Search the OpenReplay documentation index |

### Agent tools

Smart Issues and Smart Tests (the "Agents" section of the OpenReplay UI). No view: they return
compact JSON and the model presents it.

| Tool | Purpose |
|------|---------|
| `list_smart_issues` | AI-detected issues ranked by impact (default last 7 days) |
| `get_smart_issue` | Issue description + example sessions with journey steps and replay links |
| `list_smart_tests` | AI browser tests: status, schedule, environments, last/next run |
| `get_smart_test` | Scenario, steps, expected result + recent runs |
| `list_smart_test_runs` | Runs across the project or for one test, filterable by status |
| `get_smart_test_run` | Per-step results, failing step and error, JS errors, failed requests |
| `run_smart_test` | Start a run now |

### Card tools (opt-in)

Listed only with `OPENREPLAY_ALLOW_WRITES=true` (the `allow_writes` setting). They save what a
view tool drew, so the team can find it in OpenReplay.

| Tool | Purpose |
|------|---------|
| `save_card` | Save the chart of `view_chart`, `view_funnel`, `view_user_journey` or `view_web_vitals` as a card (same arguments, no date range); optionally add it to a dashboard by name or id |
| `add_card_to_dashboard` | Add a saved card to a dashboard |

Tools prefixed with `_` (`_refresh_replay_urls`, `_fetch_mob_file`, `_fetch_css`, `_widget_data`) are app-only
(`visibility: ["app"]`): the UI calls them and hosts hide them from the model.

### Which tools are listed

- Smart Issues / Smart Tests tools appear only when the account's plan has them
  (`/account` → `plan.features`, as in the OpenReplay UI); FOSS and EE don't list them.
- `OPENREPLAY_TOOLSETS` (or the `toolsets` setting): comma list of `sessions`, `analytics`, `logs`,
  `agents`, `raw`. Unset = all. Login, projects and docs are always there.
- `OPENREPLAY_READ_ONLY=true` (the `read_only` setting) hides every tool that changes something on
  the instance: `run_smart_test` and the card tools.
- `OPENREPLAY_ALLOW_WRITES=true` (the `allow_writes` setting) lists the card tools (`save_card`,
  `add_card_to_dashboard`). Off by default; `OPENREPLAY_READ_ONLY` wins over it.
- `OPENREPLAY_TOKEN` (the `token` setting): a token for service accounts instead of the browser login.
  It is used only together with `OPENREPLAY_URL`, the instance it belongs to, and never written to
  disk. A browser login replaces it until the token setting changes.

Tool calls with an argument the schema doesn't name fail before any request. `node --test
--test-concurrency=1 test/*.test.mjs` runs the end-to-end checks against a local mock API.

## Architecture

### Server (`server.ts`, `lib/`)

- MCP server over stdio, built on the MCP SDK v2 packages (`@modelcontextprotocol/server`, `client`, `core`) and `@modelcontextprotocol/ext-apps` 2.x
- Registers all tools (`lib/tools.ts`), talks to the OpenReplay REST API (`lib/api.ts`)
- Holds auth and caches in memory (`lib/state.ts`), persisting the JWT to disk
- Serves the bundled React UI as a single `ui://` resource

### Client (`src/`)

- React 19 + TypeScript, bundled to one HTML file by Vite + `vite-plugin-singlefile`
- ECharts (tree-shaken, SVG renderer) for charts; plain CSS for the rest
- Replay engine (`src/player/`) driving the managers from `@openreplay/player`
- Theme-aware styling via the host's CSS variables

### Data flow

```
Model → MCP tool call → server → OpenReplay API
                                    ↓
                          JSON with a `type` field
                                    ↓
                    useOpenReplayApp.handleToolResult
                                    ↓
                       the matching React view
```

## Development

### Scripts

- `yarn typecheck` — typecheck this app (ignores `../player`'s pre-existing errors)
- `yarn build` — typecheck + build UI + build server bundle
- `yarn serve` — run the server from source with `tsx`
- `yarn dev` — build, then serve
- `./pack.sh` — build and produce the `.mcpb` desktop bundle

### Project structure

```
openreplay-mcp-app/
├── server.ts               # MCP server entry point
├── manifest.json           # Desktop bundle manifest (.mcpb)
├── lib/                    # Tools, API client, state, schemas
├── scripts/typecheck.mjs   # tsc wrapper scoped to this app
├── src/
│   ├── main.tsx            # React entry point
│   ├── App.tsx             # View router + host integration
│   ├── hooks/              # useOpenReplayApp (state + result dispatch)
│   ├── components/         # One component per view
│   ├── player/             # ReplayEngine + mob file pipeline
│   ├── styles/             # Theme and per-view CSS
│   └── utils/              # Host logging, formatting
├── dist/                   # Built single-file UI (generated)
├── dist-server/            # Built server bundle (generated)
└── vite.config.ts
```

`AGENTS.md` has the detailed guide: API shapes, the filter system, replay internals, and
the quirks worth knowing before changing anything.

## Skills and prompts

The server ships agent skills (`skills/`) with worked examples of every tool call, served
through the MCP Skills extension to hosts that support it:

- `search-sessions`: finding sessions by user id, metadata, page URL, button click, errors or requests
- `session-replay`: reading a session and opening the player at the moment that matters
- `product-analytics`: trends, rankings, journeys, funnels and web vitals, and drilling down to sessions
- `investigate-user`, `debug-errors`, `conversion-dropoff`, `feature-adoption`, `product-digest`: workflows that combine them

The same files are listed as resources (`skill://openreplay/<name>/SKILL.md`). Six prompts
(`investigate_user`, `explain_session`, `daily_digest`, `debug_error`, `conversion_dropoff`,
`feature_adoption`) are available in hosts with a prompt picker or slash commands; each one
brings its skill along.

## Security notes

- The JWT is persisted to `~/.openreplay-mcp/config.json` so the session survives restarts.
  The directory is created `0700` and the file written `0600` (owner read/write only). Run
  `log_out` to remove the token (the instance URL is kept).
- JWTs are sent only via the `Authorization: Bearer` header — never embedded in replay or
  session URLs.
- Browser login returns an authorize URL for you to open; the server never launches a
  browser process.
- The configured instance URL must be `https`.
- The replay iframe is sandboxed with `allow-same-origin` only — no `allow-scripts` — so a
  crafted recording cannot execute JavaScript.
- Server-side fetch proxies are scoped: `_fetch_mob_file` will only fetch URLs the server
  itself issued from the authenticated replay endpoint, and `_fetch_css` (used for
  stylesheet hrefs found inside a *recorded page*) rejects non-https URLs, IP literals, and
  hostnames resolving into private, loopback, or link-local space. Both cap response size.
- Recordings from instances with file encryption enabled are decrypted in the browser; the
  key travels with the replay metadata and is never written to disk.

## Limitations

- **Mobile sessions** (iOS/Android) aren't replayable in-app — the engine handles web DOM
  recordings only. `view_session_replay` returns a link to the OpenReplay UI instead.
- **Canvas elements** render blank; canvas replay needs the separate canvas tarballs.
- **Signed mob URLs expire** after ~15 minutes. The replay view offers a "Reload replay"
  button that re-signs them.
- **Long sessions** load slowly — whole mob files are transferred in one response, with no
  streaming yet.
- **Nested event filters** (e.g. sessions with 4xx requests to a specific path) are only
  partially supported by the filter resolver.

## Troubleshooting

### "Not authenticated"
Log in first (`log_in`, or `OPENREPLAY_TOKEN` for a service-account token). Persisted JWTs expire — the
auth overlay handles re-auth.

### Replay won't load
Check that the session is a web recording (mobile isn't supported), and that the mob URLs
haven't expired — use "Reload replay". If the instance encrypts recording files, make sure
the replay metadata includes `fileKey`.

### Charts empty
Verify the project has data in the requested range, and that filters resolved — run
`get_available_filters` to see valid filter names for the project.

### MCP server not connecting
1. Check the path in `claude_desktop_config.json` points at `dist-server/server.mjs`
2. Make sure you ran `yarn build`
3. Restart Claude Desktop
4. Check the logs: `~/Library/Logs/Claude/`
