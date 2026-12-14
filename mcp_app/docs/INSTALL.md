# Installing the OpenReplay MCP server — instructions for AI agents

This file is written for an AI coding agent (Claude Code, Codex, Cursor, Gemini CLI, …)
that a user asked to install the OpenReplay MCP server. Work through the steps in order.
Each step says what to run and how to check it worked. Do the work yourself; stop and ask
the user only where a step says so.

## What you are installing

- A local **stdio** MCP server (Node.js) from the `mcp_app/` folder of
  `https://github.com/openreplay/openreplay`, branch `dev`. It is **not published to npm** —
  you clone and build it. The build also needs the sibling `player/` folder.
- It lets the user search sessions, build analytics charts, funnels, user journeys and Web
  Vitals reports, replay sessions, and read Smart Issues / Smart Tests from their
  OpenReplay instance (Cloud or self-hosted).
- Hosts that support the MCP Apps extension (for example Claude Desktop) render interactive
  views. Other hosts get the same data as text.

Placeholders used below — replace them with real values everywhere:

| Placeholder | Meaning |
|---|---|
| `<INSTALL_DIR>` | Absolute path of the clone. Default: `$HOME/openreplay-mcp` |
| `<OPENREPLAY_URL>` | The user's OpenReplay URL (step 1) |
| `<NODE>` | Absolute path to the `node` binary (step 6) |
| `<SERVER>` | `<INSTALL_DIR>/mcp_app/dist-server/server.mjs` |

## 1. Ask the user (one message, only what you can't infer)

1. **OpenReplay URL** — the address they open in the browser, not the API host.
   - OpenReplay Cloud: `https://app.openreplay.com` (use this if they say "cloud" or don't know).
   - Self-hosted: e.g. `https://openreplay.example.com`. It must be `https`.
2. **Which host(s)** to register the server with — only if it isn't obvious. Default: the
   host you are running in.

Tell them (don't ask) that you'll clone into `<INSTALL_DIR>`. Never ask for their OpenReplay
password or a token — login happens later, in their browser.

## 2. Check prerequisites

```bash
git --version
node -v      # needs >= 20.19, or >= 22.12
yarn -v      # yarn 1.x
```

- If `yarn` is missing, use `npx --yes yarn@1.22.22` wherever this guide says `yarn`.
- **Do not use npm for `mcp_app`.** `npm install` there fails with
  `EUNSUPPORTEDPROTOCOL Unsupported URL Type "link:"` (it depends on `link:../player`).
- If Node is missing or too old, ask the user before installing or switching Node versions.

## 3. Get the source

```bash
git clone --depth 1 --filter=blob:none --sparse --branch dev \
  https://github.com/openreplay/openreplay.git "$HOME/openreplay-mcp"
cd "$HOME/openreplay-mcp"
git sparse-checkout set mcp_app player
```

Check: `<INSTALL_DIR>` contains `mcp_app/` and `player/`.

If `<INSTALL_DIR>` already holds this clone, update it instead (see [Updating](#updating)).
If the user already has a full openreplay checkout, you may build from its `mcp_app/`
instead — then `<INSTALL_DIR>` is that checkout.

## 4. Install dependencies and build

```bash
cd "<INSTALL_DIR>/player"
npm install --omit=dev --no-package-lock

cd "<INSTALL_DIR>/mcp_app"
yarn install --frozen-lockfile
yarn build
```

Check: `mcp_app/dist/index.html` and `mcp_app/dist-server/server.mjs` exist.

The server bundle loads its dependencies from `mcp_app/node_modules`, so run it **in
place** — don't copy or move `server.mjs` elsewhere.

## 5. Smoke-test the server

```bash
cd "<INSTALL_DIR>/mcp_app"
(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 3) \
  | node dist-server/server.mjs 2>/dev/null \
  | grep -oE '"(openreplay-mcp-app|login_browser|view_recent_sessions)"' | sort -u
```

Expected output — all three lines:

```
"login_browser"
"openreplay-mcp-app"
"view_recent_sessions"
```

The server logs to stderr; stdout carries only MCP protocol messages.

## 6. Resolve absolute paths

```bash
node -p process.execPath                                   # <NODE>
echo "<INSTALL_DIR>/mcp_app/dist-server/server.mjs"        # <SERVER>
```

Use absolute paths in every host config. GUI apps (Claude Desktop, Cursor, Windsurf, VS
Code started from the Dock) don't load the shell profile, so a bare `node` installed via
nvm / fnm / asdf / volta is often not found, and `~` is not expanded in JSON. On Windows,
write paths in JSON with forward slashes or escaped backslashes (`C:\\Users\\...`).

`OPENREPLAY_URL` is optional for OpenReplay Cloud (it is the fallback), but set it anyway
so the config is explicit.

## 7. Register the server with the host

Rules for every host:

- Name the server `openreplay`. If an `openreplay` entry already exists, update it.
- **Merge** into existing config files — keep the other servers. Back the file up first and
  make sure it is still valid JSON/TOML after editing.
- Prefer the user-level (global) config over a project config: the paths are specific to
  this machine and don't belong in a shared repository.

### Claude Code

```bash
claude mcp add openreplay --scope user -e OPENREPLAY_URL=<OPENREPLAY_URL> -- "<NODE>" "<SERVER>"
claude mcp get openreplay
```

New servers load when a session starts — the user needs to restart Claude Code (or start a
new session). `/mcp` inside Claude Code shows the connection state.

### Claude Desktop

Edit (create if missing):

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "openreplay": {
      "command": "<NODE>",
      "args": ["<SERVER>"],
      "env": { "OPENREPLAY_URL": "<OPENREPLAY_URL>" }
    }
  }
}
```

The user must fully quit Claude Desktop (Cmd+Q on macOS, quit from the tray on Windows —
closing the window is not enough) and reopen it. Server logs: `~/Library/Logs/Claude/` on
macOS, `%APPDATA%\Claude\logs\` on Windows.

Alternative: `cd <INSTALL_DIR>/mcp_app && ./pack.sh` builds `openreplay-mcp-desktop.mcpb`,
an extension bundle the user opens in Claude Desktop to install (it asks for the URL).

### Codex (CLI, IDE extension, desktop app)

```bash
codex mcp add openreplay --env OPENREPLAY_URL=<OPENREPLAY_URL> -- "<NODE>" "<SERVER>"
codex mcp list
```

Or add to `~/.codex/config.toml`:

```toml
[mcp_servers.openreplay]
command = "<NODE>"
args = ["<SERVER>"]
env = { OPENREPLAY_URL = "<OPENREPLAY_URL>" }
```

Restart Codex afterwards.

### Cursor

Edit `~/.cursor/mcp.json` (all projects) or `<project>/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "openreplay": {
      "command": "<NODE>",
      "args": ["<SERVER>"],
      "env": { "OPENREPLAY_URL": "<OPENREPLAY_URL>" }
    }
  }
}
```

Then check that `openreplay` is enabled in Cursor's MCP settings.

### VS Code (GitHub Copilot agent mode)

```bash
code --add-mcp '{"name":"openreplay","type":"stdio","command":"<NODE>","args":["<SERVER>"],"env":{"OPENREPLAY_URL":"<OPENREPLAY_URL>"}}'
```

Or edit the user `mcp.json` (command palette → "MCP: Open User Configuration"). Note the
top-level key is `servers`, not `mcpServers`:

```json
{
  "servers": {
    "openreplay": {
      "type": "stdio",
      "command": "<NODE>",
      "args": ["<SERVER>"],
      "env": { "OPENREPLAY_URL": "<OPENREPLAY_URL>" }
    }
  }
}
```

The user may have to start or trust the server from "MCP: List Servers".

### Windsurf

Edit `~/.codeium/windsurf/mcp_config.json` with the same `mcpServers` block as Cursor, then
refresh the MCP servers in Cascade.

### Gemini CLI

Edit `~/.gemini/settings.json` (or `<project>/.gemini/settings.json`) and add the same
`mcpServers` block as Cursor. Restart Gemini CLI; `/mcp` lists connected servers.

### Any other MCP host

Configure a local stdio server with command `<NODE>`, arguments `["<SERVER>"]` and the
environment variable `OPENREPLAY_URL=<OPENREPLAY_URL>`.

Hosts that accept only remote (HTTPS) MCP servers, such as web-only chat apps, can't use
this server directly — it speaks stdio only.

## 8. Hand over to the user

Most hosts load new MCP servers only on restart, so you usually can't use the tools in the
current session. Tell the user:

1. Restart the host (exact steps from step 7).
2. Ask it to **"Log in to OpenReplay"**. The `login_browser` tool returns an authorize URL,
   which the agent writes to the user; the user opens it in their own browser, approves
   access and gives the agent the approval code the page shows, which the agent passes to
   `complete_login`. Don't open or approve that URL for them. The token is saved to
   `~/.openreplay-mcp/config.json` (owner-only permissions) and survives restarts.
3. Try it: "Show me recent sessions", "Show me sessions over the last 7 days", "What are
   the top pages this week?".

If your host does pick up the new server without a restart, call `get_auth_status` to
confirm it is connected, then start the login.

## Updating

```bash
cd "<INSTALL_DIR>" && git pull --ff-only
cd "<INSTALL_DIR>/player" && npm install --omit=dev --no-package-lock
cd "<INSTALL_DIR>/mcp_app" && yarn install --frozen-lockfile && yarn build
```

Then restart the host. The paths don't change, so the host config stays as it is.

## Uninstalling

1. Remove the `openreplay` entry from the host config (`claude mcp remove openreplay -s user`,
   `codex mcp remove openreplay`, or delete it from the JSON file).
2. Ask the user before deleting files, then remove `<INSTALL_DIR>` and
   `~/.openreplay-mcp/` (saved token and instance URL).

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `EUNSUPPORTEDPROTOCOL Unsupported URL Type "link:"` | npm was used in `mcp_app`. Use yarn. |
| `failed to resolve import "fflate"` (or another package) from `player/src/...` | Player dependencies missing — run the `player` install from step 4. |
| Vite refuses to run / Node version error | Node is too old — needs 20.19+ or 22.12+. |
| Host shows the server failed, `spawn node ENOENT` | Use the absolute `<NODE>` path from step 6. |
| `Cannot find package '@modelcontextprotocol/...'` | `server.mjs` was moved out of `mcp_app/`, or `yarn install` didn't run. |
| Tools don't appear | Restart the host fully; check its MCP logs or status panel. |
| "Not authenticated" | Log in (step 8). Saved tokens expire; log in again. |
| Data comes from the wrong instance | Fix `OPENREPLAY_URL`, or ask the agent to "Configure OpenReplay to use `<url>`" (`configure_backend` tool). Use the browser URL, not the API host. |
