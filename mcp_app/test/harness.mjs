// Mock OpenReplay API (HTTPS) and the MCP server over stdio, for the e2e test
// and for driving the widget in a browser by hand.
import https from "node:https";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(APP_DIR, "node_modules", ".bin", "tsx");
export const SESSION = "7340150452131234567";
export const START_TS = 1_700_000_000_000;

// ---- mock API ----------------------------------------------------------------

const json = (data, status = 200) => ({ status, body: JSON.stringify(data) });

function mockRoutes(mock, method, url, body) {
  const { pathname } = new URL(url, "https://mock");
  const p = pathname;
  if (p === "/llms-full.txt") return { status: 200, body: "## Install the tracker\nnpm i @openreplay/tracker\n\n## Sessions\nReplays.", type: "text/plain" };
  if (p === "/mob/1.mobs") return { status: 200, body: Buffer.from([1, 2, 3, 4]), type: "application/octet-stream" };
  if (p.endsWith("/v1/mcp/auth-status")) return json({ jwt: "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.new" });
  if (p === "/v2/api/projects") return json({ data: [{ projectId: 1, name: "Demo" }] });
  if (p === "/v2/api/account") return json({ data: { name: "Tester", plan: mock.features ? { features: mock.features } : undefined } });
  if (p === "/v2/api/1/filters") {
    return json({
      data: {
        // Scopes as backend/pkg/analytics/filters_catalog sets them.
        events: { displayName: "Events", scope: ["sessions", "events", "users"], list: [
          { name: "LOCATION", isEvent: true, autoCaptured: true },
          { name: "CLICK", isEvent: true, autoCaptured: true },
          { name: "REQUEST", isEvent: true, autoCaptured: true },
        ] },
        event: { displayName: "Event properties", list: [{ name: "urlPath" }, { name: "label" }, { name: "status", dataType: "number" }] },
        session: { displayName: "Session", scope: ["sessions"], list: [
          { name: "userId", autoCaptured: true },
          { name: "userCountry", autoCaptured: true },
          { name: "duration", dataType: "number", autoCaptured: true },
          ...(mock.bigCatalog
            ? Array.from({ length: 1200 }, (_, i) => ({ name: `attr${i}`, possibleValues: Array.from({ length: 20 }, (_, j) => `value-${j}`) }))
            : []),
        ] },
        // Product-analytics properties: the events feed and users list, not session search.
        user: { displayName: "User", scope: ["events", "users"], list: [
          { name: "$user_id", autoCaptured: true },
          { name: "$city", autoCaptured: true },
        ] },
        segments: { displayName: "Segments", scope: ["sessions", "events"], list: [{ name: "Checkout visitors", searchId: 9 }] },
      },
    });
  }
  if (p === "/v2/api/1/sessions/search") {
    const total = mock.manySessions ? 300 : mock.sessionTotal ?? 1;
    const first = ((body?.page ?? 1) - 1) * (body?.limit ?? 10);
    const n = mock.manySessions ? 300 : Math.max(Math.min(body?.limit ?? 10, total - first), 0);
    const sessions = Array.from({ length: n }, (_, i) => ({
      sessionId: String(BigInt(SESSION) + BigInt(i)), userId: "jane@acme.com", startTs: START_TS, duration: 60_000,
      eventsCount: 12, errorsCount: 1, pagesCount: 3, userBrowser: "Chrome", userOs: "Mac OS X", userCountry: "FR",
      metadata: mock.manySessions ? { note: "x".repeat(200) } : {},
    }));
    return json({ data: { total, sessions } });
  }
  if (p === `/v2/api/1/sessions/${SESSION}/replay`) {
    return json({ data: { startTs: START_TS, duration: 60_000, platform: "web", userId: "jane@acme.com", domURL: [`${mock.url}/mob/1.mobs`] } });
  }
  if (p === `/v2/api/1/sessions/${SESSION}/events`) {
    const events = Array.from({ length: mock.manySessions ? 2000 : 3 }, (_, i) => ({
      type: "CLICK", label: `Button ${i} ${"y".repeat(mock.manySessions ? 80 : 0)}`, timestamp: START_TS + i * 10,
    }));
    return json({ data: { events: [{ type: "LOCATION", url: "/pricing", timestamp: START_TS }, ...events], errors: [{ name: "TypeError", message: "x is undefined", timestamp: START_TS + 5000 }] } });
  }
  if (p === "/v2/api/1/cards/try") {
    const type = body?.metricType;
    if (type === "timeseries") return json({ data: { series: { "Series 1": { [START_TS]: 4, [START_TS + 3_600_000]: 6 } } } });
    if (type === "table" && body.metricOf === "jsException") {
      return json({ data: { total: 1, errors: [{ errorId: "err1", name: "TypeError", message: "x is undefined", sessions: 5, users: 3, total: 9, lastOccurrence: START_TS }] } });
    }
    if (type === "table") return json({ data: { values: [{ name: "/pricing", total: 10 }, { name: "/", total: 7 }], total: 17 } });
    if (type === "pathAnalysis") {
      return json({ data: {
        nodes: [{ id: 0, name: "/", depth: 0, eventType: "LOCATION", startingNode: true }, { id: 1, name: "/pricing", depth: 1, eventType: "LOCATION" }, { id: 2, name: "drop", depth: 1, eventType: "DROP" }],
        links: [{ source: 0, target: 1, sessionsCount: 8, value: 80 }, { source: 0, target: 2, sessionsCount: 2, value: 20 }],
      } });
    }
    if (type === "webVital") return json({ data: { lcp: { P50: 1200, P50Status: "good", P75: 2000, P75Status: "medium", Avg: 1500, AvgStatus: "good" } } });
    if (type === "funnel") return json({ data: { stages: [{ count: 10, value: ["/cart"] }, { count: 4, value: ["/checkout"], dropPct: 60 }] } });
    return json({ errors: ["unknown metricType"] }, 400);
  }
  if (p === "/v2/api/1/events") return json({ data: { total: 1, events: [{ eventId: "ev1", name: "CLICK", created_at: START_TS }] } });
  if (p === "/v2/api/1/users") return json({ data: { total: 1, users: [{ $user_id: "jane@acme.com", $name: "Jane" }] } });
  if (p === "/v2/api/1/users/jane%40acme.com" || p === "/v2/api/1/users/jane@acme.com") return json({ data: { $user_id: "jane@acme.com", $name: "Jane" } });
  if (/^\/v2\/api\/1\/users\/[^/]+\/activity$/.test(p)) {
    const events = mock.manySessions
      ? Array.from({ length: 200 }, (_, i) => ({ name: "CLICK", created_at: START_TS + i, properties: { label: `Button ${i} ${"z".repeat(300)}` } }))
      : [{ name: "LOCATION", created_at: START_TS }];
    return json({ data: { total: events.length, events } });
  }
  if (p === "/v2/api/1/logs/search") {
    return json({ data: { logs: [{ id: `${START_TS}000000-1-0`, timestamp: START_TS, severityText: "error", serviceName: "checkout", body: "payment failed 42", attributes: { "http.route": "/pay" } }], nextCursor: null } });
  }
  if (p === "/v2/api/1/logs/histogram") return json({ data: { buckets: [], total: 1 } });
  if (p === "/v2/api/1/logs/facets") return json({ data: { values: [{ value: "/pay", count: 1 }] } });
  if (p === "/v2/smart-issues/1") return json({ data: [{ issueId: "is1", issueName: "Checkout button dead", impact: 9, impactedSessions: 3 }], total: 1 });
  if (p === "/v2/smart-issues/1/issue") return json({ data: { issueId: "is1", issueName: "Checkout button dead", issueDescription: "Clicks do nothing" } });
  if (p === "/v2/smart-issues/1/search") return json({ data: [{ sessionId: SESSION, issueTimestamp: START_TS + 5000, startTs: START_TS }] });
  if (p === "/v2/api/1/browser-tests/environments") return json({ items: [{ environmentId: "env1", name: "prod", baseUrl: "https://shop.example" }] });
  if (p === "/v2/api/1/browser-tests/tests") return json({ items: [{ testId: "t1", name: "Checkout", status: "active" }], total: 1 });
  if (p === "/v2/api/1/browser-tests/tests/t1") return json({ testId: "t1", name: "Checkout", status: "active", steps: ["Open /cart"] });
  if (p === "/v2/api/1/browser-tests/tests/t1/runs") return json({ items: [{ runId: "r1", status: "failed" }], total: 1 });
  if (p === "/v2/api/1/browser-tests/tests/t1/trigger" && method === "POST") return json({ status: "dispatched" });
  if (p === "/v2/api/1/browser-tests/runs") return json({ items: [{ runId: "r1", testId: "t1", status: "failed" }], total: 1 });
  if (p === "/v2/api/1/browser-tests/runs/r1") return json({ runId: "r1", testId: "t1", status: "failed", results: { final_result: "Step 2 failed", failed_step_index: 1, failed_step_text: "Pay" } });
  if (p === "/v2/api/1/dashboards") return json({ data: [{ dashboardId: 1, name: "Main" }, { dashboardId: 2, name: "Growth" }], counts: { all: 2 } });
  if (p === "/v2/api/1/cards" && method === "POST") return json({ data: { metricId: 42, name: body?.name, metricType: body?.metricType } });
  if (p === "/v2/api/1/cards/42") return json({ data: { metricId: 42, name: "Checkout funnel", metricType: "funnel", metricOf: "sessionCount" } });
  if (p === "/v2/api/1/empty") return { status: 200, body: "", type: null };
  // The Go API's ResponseOK: 200, no body, no content type.
  if (/^\/v2\/api\/1\/dashboards\/[12]\/cards$/.test(p) && method === "POST") {
    return mock.failDashboardAdd ? json({ errors: ["boom"] }, 500) : { status: 200, body: "", type: null };
  }
  // Self-hosted instances answer unknown paths with the SPA's index.html.
  return { status: 200, body: "<!doctype html><html></html>", type: "text/html" };
}

let tls;

export function initTls() {
  tls ??= makeCert(fs.mkdtempSync(path.join(os.tmpdir(), "orx-mcp-e2e-tls-")));
}

function makeCert(dir) {
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

export async function startMock(options = {}) {
  const mock = { hits: [], requests: [], features: options.features, manySessions: false, url: "" };
  const server = https.createServer(tls, (req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      mock.hits.push(`${req.method} ${req.url}`);
      let body;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      mock.requests.push({ method: req.method, path: new URL(req.url, "https://mock").pathname, body, auth: req.headers.authorization });
      const out = mockRoutes(mock, req.method, req.url, body);
      res.writeHead(out.status, out.type === null ? {} : { "content-type": out.type ?? "application/json" });
      res.end(out.body);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  mock.url = `https://127.0.0.1:${server.address().port}`;
  mock.close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return mock;
}

// ---- server over stdio ---------------------------------------------------------

export async function startServer(mock, { env = {}, loggedIn = true, home } = {}) {
  home ??= fs.mkdtempSync(path.join(os.tmpdir(), "orx-mcp-e2e-"));
  assert.notEqual(path.resolve(home), path.resolve(os.homedir()), "never run against the real HOME");
  const configDir = path.join(home, ".openreplay-mcp");
  if (!fs.existsSync(path.join(configDir, "config.json"))) {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
      clientId: "e2e-client",
      appUrl: mock.url,
      jwt: loggedIn ? "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.sig" : null,
    }));
  }
  const child = spawn(TSX, ["server.ts"], {
    cwd: APP_DIR,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      OPENREPLAY_URL: mock.url,
      OPENREPLAY_DOCS_INDEX_URL: `${mock.url}/llms-full.txt`,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      NODE_NO_WARNINGS: "1",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const pending = new Map();
  const notifications = [];
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else if (msg.method) notifications.push(msg.method);
    }
  });
  let nextId = 1;
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}\n${stderr.slice(-2000)}`)), 30_000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const init = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
    clientInfo: { name: "e2e", version: "0" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const listTools = async () => (await rpc("tools/list")).result.tools;
  const call = async (name, args) => {
    const before = mock.hits.length;
    const res = await rpc("tools/call", { name, arguments: args });
    const result = res.result ?? { isError: true, content: [{ type: "text", text: JSON.stringify(res.error) }] };
    const text = result.content?.find((c) => c.type === "text")?.text ?? "";
    let data;
    try { data = JSON.parse(text); } catch { data = undefined; }
    return { result, text, data, hits: mock.hits.slice(before) };
  };
  const waitFor = async (pred, what) => {
    for (let i = 0; i < 100; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`gave up waiting for ${what}\n${stderr.slice(-2000)}`);
  };
  return {
    home, init: init.result, rpc, listTools, call, notifications, waitFor,
    stderr: () => stderr,
    stop: () => new Promise((r) => { child.once("exit", r); child.stdin.end(); }),
  };
}

