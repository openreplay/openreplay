// End-to-end checks of the tool surface: the server runs over stdio against a
// local HTTPS mock of the OpenReplay API (test/harness.mjs), in a throwaway HOME.
//
//   node --test --test-concurrency=1 test/*.test.mjs
//
// - tools/list is read live; a listed tool without a case below fails the run.
// - Every tool is called and must reach the mock and answer without an error.
// - An unknown argument must fail validation with no request to the mock.
// - Toolsets, read-only mode and the account plan decide what is listed, and
//   the server instructions and prompts never name a hidden tool.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { initTls, startMock, startServer, SESSION, START_TS } from "./harness.mjs";

// ---- one case per tool ---------------------------------------------------------

// `args` must be valid; `expect` checks the answer. Order matters only for the
// login tools, which run last. A case can read what earlier cases returned (ctx).
const CASES = {
  list_projects: { args: {}, expect: (r) => assert.equal(r.data.authenticated, true) },
  get_available_filters: { args: { projectName: "Demo" }, expect: (r) => assert.ok(r.data.events.length > 0) },
  search_docs: { args: { query: "install tracker" }, expect: (r) => assert.equal(r.data.type, "docs_search") },
  view_recent_sessions: {
    args: { filters: [{ name: "userId", value: ["jane@acme.com"] }, { name: "LOCATION", properties: [{ name: "urlPath", value: ["/pricing"], operator: "contains" }] }] },
    expect: (r) => assert.equal(r.data.sessions[0].sessionId, SESSION),
  },
  get_session_details: { args: { sessionId: SESSION }, expect: (r) => assert.ok(r.data.timeline.length > 0) },
  view_session_replay: {
    args: { sessionId: SESSION, startAt: "0:05" },
    expect: (r, ctx) => {
      assert.equal(r.data.type, "session_replay");
      assert.ok(!r.text.includes("/mob/1.mobs"), "file URLs stay out of the model's text");
      ctx.mobUrl = r.result._meta.replay.fileUrls[0];
    },
  },
  _refresh_replay_urls: { args: { sessionId: SESSION, siteId: "1" }, expect: (r) => assert.equal(r.data.fileUrls.length, 1) },
  _fetch_mob_file: { args: (ctx) => ({ url: ctx.mobUrl, offset: 0 }), expect: (r) => assert.equal(r.data.totalBytes, 4) },
  // Recorded pages' stylesheets on private addresses are refused before any fetch.
  _fetch_css: { args: { url: "https://127.0.0.1/x.css" }, error: "invalid_url", noBackend: true },
  view_chart: { args: { period: "7d" }, expect: (r) => assert.equal(r.data.type, "chart") },
  view_user_journey: {
    args: { startPoint: "/" },
    expect: (r) => {
      assert.ok(!("nodes" in r.data), "nodes and links go to the widget only");
      assert.equal(r.result._meta.view.nodes.length, 3);
      assert.equal(r.data.topTransitions[0].to, "/pricing");
    },
  },
  _widget_data: {
    args: { tool: "view_user_journey", arguments: { startPoint: "/" } },
    expect: (r) => { assert.equal(r.data.nodes.length, 3); assert.equal(r.data.links.length, 2); },
  },
  view_web_vitals: { args: {}, expect: (r) => assert.equal(r.data.type, "web_vitals") },
  view_funnel: { args: { steps: ["/cart", { type: "CLICK", value: "Pay" }] }, expect: (r) => assert.equal(r.data.type, "funnel") },
  list_events: { args: { filters: [{ name: "$user_id", value: ["jane@acme.com"] }] }, expect: (r) => assert.equal(r.data.events.length, 1) },
  list_users: { args: { query: "jane" }, expect: (r) => assert.equal(r.data.users.length, 1) },
  get_user: { args: { userId: "jane@acme.com" }, expect: (r) => { assert.equal(r.data.user.$name, "Jane"); assert.equal(r.data.activity.total, 1); } },
  view_logs: { args: { severities: ["error"] }, expect: (r) => assert.equal(r.data.type, "logs") },
  get_log_lines: { args: { ids: [`${START_TS}000000-1-0`] }, expect: (r) => assert.equal(r.data.returned, 1) },
  list_smart_issues: { args: {}, expect: (r) => assert.ok(r.text.includes("Checkout button dead")) },
  get_smart_issue: { args: { issueId: "is1" }, expect: (r) => assert.ok(r.text.includes("Clicks do nothing")) },
  list_smart_tests: { args: {}, expect: (r) => assert.ok(r.text.includes("Checkout")) },
  get_smart_test: { args: { testId: "t1" }, expect: (r) => assert.ok(r.text.includes("Checkout")) },
  list_smart_test_runs: { args: { status: ["failed"] }, expect: (r) => assert.ok(r.text.includes("r1")) },
  get_smart_test_run: { args: { runId: "r1" }, expect: (r) => assert.ok(r.text.includes("Step 2 failed")) },
  run_smart_test: { args: { testId: "t1" }, expect: (r) => assert.equal(r.data.status, "dispatched") },
  read_api: { args: { endpoint: "/v2/api/1/dashboards" }, expect: (r) => assert.equal(r.data.data[0].name, "Main") },
  save_card: {
    args: { name: "Checkout funnel", view: "view_funnel", steps: ["/cart", "/checkout"], dashboard: "Main" },
    expect: (r) => { assert.equal(r.data.metricId, 42); assert.equal(r.data.dashboard.added, true); },
  },
  add_card_to_dashboard: { args: { metricId: 42, dashboard: "2" }, expect: (r) => assert.equal(r.data.dashboard.name, "Growth") },
  log_in: { args: {}, expect: (r) => assert.match(r.data.authorizeUrl, /\/mcp\/authorize\?state=/), noBackend: true },
  log_out: { args: {}, expect: (r) => assert.equal(r.data.loggedOut, true), noBackend: true },
};

const ALL_FEATURES = ["agent-issues", "agent-tests"];
// The card tools are opt-in; the checks that cover every tool turn them on.
const WRITES = { OPENREPLAY_ALLOW_WRITES: "true" };
const CARD_TOOLS = ["save_card", "add_card_to_dashboard"];

before(initTls);

test("every listed tool has a case, and every case passes end to end", async () => {
  const mock = await startMock({ features: ALL_FEATURES });
  const srv = await startServer(mock, { env: WRITES });
  try {
    // The plan is read in the background after connect; wait for it.
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
    const listed = (await srv.listTools()).map((t) => t.name).sort();
    assert.deepEqual(listed, Object.keys(CASES).sort(), "tools/list and CASES must match one to one");

    const ctx = {};
    for (const [name, c] of Object.entries(CASES)) {
      const args = typeof c.args === "function" ? c.args(ctx) : c.args;
      const r = await srv.call(name, args);
      if (c.error) {
        assert.ok(r.result.isError, `${name} should fail`);
        assert.equal(r.data?.code, c.error, `${name}: ${r.text}`);
      } else {
        assert.ok(!r.result.isError, `${name} failed: ${r.text}`);
        c.expect(r, ctx);
      }
      if (!c.noBackend) assert.ok(r.hits.length > 0, `${name} never reached the API`);
      assert.ok(r.text.length <= 24_000, `${name} result is ${r.text.length} chars`);
    }
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("unknown arguments fail before any request", async () => {
  const mock = await startMock({ features: ALL_FEATURES });
  const srv = await startServer(mock, { env: WRITES });
  try {
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
    const ctx = { mobUrl: "https://127.0.0.1/x.mobs" };
    for (const tool of await srv.listTools()) {
      const c = CASES[tool.name];
      const args = typeof c.args === "function" ? c.args(ctx) : c.args;
      const r = await srv.call(tool.name, { ...args, notAnArgument: 1 });
      assert.ok(r.result.isError, `${tool.name} accepted an unknown argument`);
      assert.match(r.text, /Unrecognized key/, tool.name);
      assert.deepEqual(r.hits, [], `${tool.name} called the API before rejecting the argument`);
    }
    // Nested objects are strict too.
    const r = await srv.call("view_recent_sessions", { filters: [{ name: "userId", value: ["x"], vaule: ["typo"] }] });
    assert.ok(r.result.isError);
    assert.deepEqual(r.hits, []);
    // A property operator outside the API's list is refused the same way.
    const op = await srv.call("view_recent_sessions", { filters: [{ name: "LOCATION", properties: [{ name: "urlPath", value: ["/"], operator: "like" }] }] });
    assert.ok(op.result.isError);
    assert.deepEqual(op.hits, []);
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("schemas are flat strict objects and annotations are explicit", async () => {
  const mock = await startMock({ features: ALL_FEATURES });
  const srv = await startServer(mock, { env: WRITES });
  try {
    for (const t of await srv.listTools()) {
      const s = t.inputSchema;
      assert.equal(s.type, "object", t.name);
      assert.equal(s.additionalProperties, false, `${t.name} root is not strict`);
      for (const k of ["anyOf", "oneOf", "allOf", "$schema"]) assert.ok(!(k in s), `${t.name} has root ${k}`);
      for (const h of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
        assert.equal(typeof t.annotations?.[h], "boolean", `${t.name} lacks ${h}`);
      }
      if (!t.annotations.readOnlyHint) assert.equal(typeof t.annotations.idempotentHint, "boolean", `${t.name} lacks idempotentHint`);
      assert.ok(t.description.length <= 250, `${t.name} description is ${t.description.length} chars`);
      assert.match(t.name, /^_?[a-z]+(_[a-z]+)+$/, `${t.name} is not verb_noun`);
    }
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("toolsets and read-only narrow the list, the instructions and the prompts", async () => {
  const mock = await startMock({ features: ALL_FEATURES });
  const full = await startServer(mock, { env: WRITES });
  await full.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
  const everything = (await full.listTools()).map((t) => t.name);
  await full.stop();

  const modes = [
    { env: { OPENREPLAY_TOOLSETS: "sessions" }, want: ["list_projects", "log_in", "log_out", "search_docs", "get_available_filters", "view_recent_sessions", "get_session_details", "view_session_replay", "_refresh_replay_urls", "_fetch_mob_file", "_fetch_css"] },
    { env: { OPENREPLAY_TOOLSETS: "logs" }, want: ["list_projects", "log_in", "log_out", "search_docs", "view_logs", "get_log_lines"] },
    { env: { OPENREPLAY_TOOLSETS: "analytics,agents" }, want: ["list_projects", "log_in", "log_out", "search_docs", "get_available_filters", "view_chart", "view_funnel", "view_user_journey", "_widget_data", "view_web_vitals", "list_events", "list_users", "get_user", "list_smart_issues", "get_smart_issue", "list_smart_tests", "get_smart_test", "list_smart_test_runs", "get_smart_test_run", "run_smart_test"] },
    { env: { OPENREPLAY_TOOLSETS: "agents,raw", OPENREPLAY_READ_ONLY: "true" }, want: ["list_projects", "log_in", "log_out", "search_docs", "list_smart_issues", "get_smart_issue", "list_smart_tests", "get_smart_test", "list_smart_test_runs", "get_smart_test_run", "read_api"] },
    { env: { OPENREPLAY_READ_ONLY: "1" }, want: everything.filter((n) => n !== "run_smart_test" && !CARD_TOOLS.includes(n)) },
    // Saving cards is opt-in, and read-only wins over it.
    { env: {}, want: everything.filter((n) => !CARD_TOOLS.includes(n)) },
    { env: { ...WRITES, OPENREPLAY_TOOLSETS: "analytics" }, want: ["list_projects", "log_in", "log_out", "search_docs", "get_available_filters", "view_chart", "view_funnel", "view_user_journey", "_widget_data", "view_web_vitals", "list_events", "list_users", "get_user", ...CARD_TOOLS] },
    { env: { ...WRITES, OPENREPLAY_READ_ONLY: "true" }, want: everything.filter((n) => n !== "run_smart_test" && !CARD_TOOLS.includes(n)) },
  ];
  try {
    for (const mode of modes) {
      // Same HOME as a run that read the plan, so the features are known at start.
      const srv = await startServer(mock, { env: mode.env, home: full.home });
      try {
        // The background plan read would otherwise land inside a call below.
        await srv.waitFor(() => srv.stderr().includes("Plan features"), "the plan read");
        const listed = (await srv.listTools()).map((t) => t.name).sort();
        assert.deepEqual(listed, [...mode.want].sort(), JSON.stringify(mode.env));
        const hidden = everything.filter((n) => !listed.includes(n));
        for (const t of await srv.listTools()) {
          for (const name of hidden) assert.ok(!new RegExp(`\\b${name}\\b`).test(t.description), `${t.name} description names hidden ${name} (${JSON.stringify(mode.env)})`);
        }
        for (const name of hidden) {
          assert.ok(!new RegExp(`\\b${name}\\b`).test(srv.init.instructions), `instructions name hidden ${name} (${JSON.stringify(mode.env)})`);
          const c = CASES[name];
          const r = await srv.call(name, typeof c.args === "function" ? c.args({ mobUrl: "https://x/y" }) : c.args);
          assert.ok(r.result.isError, `hidden ${name} answered`);
          assert.deepEqual(r.hits, [], `hidden ${name} reached the API`);
        }
        // A prompt's own words; skills it embeds as resources are static guides.
        // Results and error next steps name only listed tools too.
        for (const [name, args] of [["get_user", { userId: "jane@acme.com" }], ["list_events", {}], ["read_api", { endpoint: "/v2/api/1/nothing-here" }]]) {
          if (!listed.includes(name)) continue;
          const r = await srv.call(name, args);
          for (const h of hidden) assert.ok(!new RegExp(`\\b${h}\\b`).test(r.text), `${name} result names hidden ${h}: ${r.text.slice(0, 200)}`);
        }
        const prompts = (await srv.rpc("prompts/list")).result?.prompts ?? [];
        for (const p of prompts) {
          const args = Object.fromEntries((p.arguments ?? []).filter((a) => a.required).map((a) => [a.name, a.name === "sessionId" ? SESSION : "x"]));
          const got = await srv.rpc("prompts/get", { name: p.name, arguments: args });
          assert.ok(got.result, `prompt ${p.name}: ${JSON.stringify(got.error)}`);
          const text = got.result.messages.filter((m) => m.content.type === "text").map((m) => m.content.text).join("\n");
          for (const name of hidden) assert.ok(!new RegExp(`\\b${name}\\b`).test(text), `prompt ${p.name} names hidden ${name}`);
          if (["daily_digest", "feature_adoption"].includes(p.name)) {
            assert.equal(/Session tools aren't enabled/.test(text), !listed.includes("view_recent_sessions"), `${p.name} (${JSON.stringify(mode.env)})`);
          }
        }
      } finally {
        await srv.stop();
      }
    }
  } finally {
    await mock.close();
  }
});

test("the account plan decides the agent tools", async () => {
  for (const [features, want] of [
    [[], []],
    [["agent-issues"], ["list_smart_issues", "get_smart_issue"]],
    [ALL_FEATURES, ["list_smart_issues", "get_smart_issue", "list_smart_tests", "get_smart_test", "list_smart_test_runs", "get_smart_test_run", "run_smart_test"]],
  ]) {
    const mock = await startMock({ features });
    const first = await startServer(mock);
    try {
      // Unknown plan on the first start: agent tools are listed but not named.
      assert.ok(!/smart/.test(first.init.instructions), "instructions name agent tools before the plan is known");
      await first.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
      if (want.length < 7) await first.waitFor(() => first.notifications.includes("notifications/tools/list_changed"), "list_changed");
      const agents = (await first.listTools()).map((t) => t.name).filter((n) => /smart/.test(n));
      assert.deepEqual(agents.sort(), [...want].sort(), JSON.stringify(features));
    } finally {
      await first.stop();
    }
    // A restart lists the same tools from the start and names them.
    const again = await startServer(mock, { home: first.home });
    try {
      const agents = (await again.listTools()).map((t) => t.name).filter((n) => /smart/.test(n));
      assert.deepEqual(agents.sort(), [...want].sort());
      assert.equal(/list_smart_issues/.test(again.init.instructions), want.includes("list_smart_issues"));
    } finally {
      await again.stop();
      await mock.close();
    }
  }
});

test("signing out forgets the previous account's plan", async () => {
  const mock = await startMock({ features: [] });
  const srv = await startServer(mock);
  try {
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
    await srv.waitFor(() => srv.notifications.includes("notifications/tools/list_changed"), "list_changed");
    const smart = async () => (await srv.listTools()).map((t) => t.name).filter((n) => /smart/.test(n));
    assert.deepEqual(await smart(), []);
    await srv.call("log_out", {});
    // The next account's plan is unknown until read: its agent tools are listed meanwhile.
    assert.equal((await smart()).length, 7);
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("log_in in two steps, log_out with an instance switch, the env token", async (t) => {
  const mock = await startMock({ features: [] });
  t.after(() => mock.close());
  const srv = await startServer(mock, { loggedIn: false });
  try {
    const status = await srv.call("list_projects", {});
    assert.equal(status.data.authenticated, false);
    assert.deepEqual(status.hits, []);

    const start = await srv.call("log_in", {});
    assert.equal(start.data.type, "auth_pending");
    const done = await srv.call("log_in", { code: "123456", timeoutMs: 2000 });
    assert.equal(done.data.type, "auth_success", done.text);
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the plan read after login");

    const out = await srv.call("log_out", { appUrl: "https://other.example.com" });
    assert.equal(out.data.switched, true);
    const after = await srv.call("list_projects", {});
    assert.equal(after.data.authenticated, false);
    assert.equal(after.data.appUrl, "https://other.example.com");
  } finally {
    await srv.stop();
  }

  const withToken = await startServer(mock, { loggedIn: false, env: { OPENREPLAY_TOKEN: "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.env" } });
  try {
    const r = await withToken.call("list_projects", {});
    assert.equal(r.data.authenticated, true);
    const saved = JSON.parse(fs.readFileSync(path.join(withToken.home, ".openreplay-mcp", "config.json"), "utf-8"));
    assert.ok(!JSON.stringify(saved).includes(".env"), "the env token is never written to disk");
  } finally {
    await withToken.stop();
  }
});

test("results are capped and read_api refuses GETs that change data", async () => {
  const mock = await startMock({ features: [] });
  const srv = await startServer(mock);
  try {
    mock.manySessions = true;
    const list = await srv.call("view_recent_sessions", { limit: 50 });
    assert.ok(list.text.length <= 24_000, `${list.text.length}`);

    const details = await srv.call("get_session_details", { sessionId: SESSION, limit: 300 });
    assert.ok(details.text.length <= 24_000, `${details.text.length}`);
    assert.equal(details.data.nextOffset, details.data.timeline.length, "nextOffset points right after the last line shown");
    const next = await srv.call("get_session_details", { sessionId: SESSION, limit: 300, offset: details.data.nextOffset });
    assert.ok(next.data.timeline.length > 0);

    // A list nested in the result is capped too.
    const user = await srv.call("get_user", { userId: "jane@acme.com", limit: 200 });
    assert.ok(user.text.length <= 24_000, `${user.text.length}`);
    assert.equal(user.data.truncated?.field, "activity.events", user.text.slice(-300));
    assert.equal(user.data.activity.events.length, user.data.truncated.returned);
    assert.match(user.data.truncated.hint, /limit/);

    for (const endpoint of ["/v2/api/1/sessions/1/favorite", "/api/logout", "/api/notifications/5/view", "/api/client/members/3/reset"]) {
      const r = await srv.call("read_api", { endpoint });
      assert.equal(r.data?.code, "not_read_only", endpoint);
      assert.deepEqual(r.hits, [], endpoint);
    }
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("analytics queries are built the way the frontend builds them", async () => {
  const mock = await startMock({ features: [] });
  const srv = await startServer(mock);
  const cardBodies = (from) => mock.requests.slice(from).filter((r) => r.path === "/v2/api/1/cards/try").map((r) => r.body);
  try {
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");

    // Table cards keep the frontend's default eventsOrder, "then".
    let at = mock.requests.length;
    const top = await srv.call("view_chart", { rankBy: "LOCATION", filters: [{ name: "CLICK", value: ["Pay"] }] });
    assert.ok(!top.result.isError, top.text);
    assert.equal(cardBodies(at)[0].series[0].filter.eventsOrder, "then");

    // Top JS errors go through the errors table, most sessions first.
    at = mock.requests.length;
    const errors = await srv.call("view_chart", { rankBy: "jsException" });
    assert.ok(!errors.result.isError, errors.text);
    assert.equal(cardBodies(at)[0].sortBy, "sessions");
    assert.equal(errors.data.title, "Top JS Errors");
    assert.match(errors.data.data.values[0].name, /TypeError: x is undefined/);
    assert.equal(errors.data.data.values[0].total, 5);

    // A funnel's events are its steps: an event filter is refused before the card query.
    at = mock.requests.length;
    for (const filters of [[{ name: "CLICK", value: ["Pay"] }], [{ name: "Checkout visitors" }]]) {
      const r = await srv.call("view_funnel", { steps: ["/cart", "/checkout"], filters });
      assert.equal(r.data?.code, "unsupported_filter", r.text);
    }
    assert.deepEqual(cardBodies(at), []);
    const funnel = await srv.call("view_funnel", { steps: ["/cart", "/checkout"], filters: [{ name: "userCountry", value: ["France"] }] });
    assert.ok(!funnel.result.isError, funnel.text);
    const sent = cardBodies(at)[0].series[0].filter.filters;
    assert.deepEqual(sent.map((f) => [f.name, f.isEvent]), [["LOCATION", true], ["LOCATION", true], ["userCountry", false]]);

    // Web vitals measure one page: one LOCATION at most, no other events.
    at = mock.requests.length;
    for (const filters of [
      [{ name: "CLICK", value: ["Pay"] }],
      [{ name: "LOCATION", value: ["/a"] }, { name: "LOCATION", value: ["/b"] }],
    ]) {
      const r = await srv.call("view_web_vitals", { filters });
      assert.equal(r.data?.code, "unsupported_filter", r.text);
    }
    assert.deepEqual(cardBodies(at), []);
    const vitals = await srv.call("view_web_vitals", { filters: [{ name: "LOCATION", value: ["/pricing"] }, { name: "userCountry", value: ["France"] }] });
    assert.ok(!vitals.result.isError, vitals.text);
    const vitalsEvents = cardBodies(at)[0].series[0].filter.filters.filter((f) => f.isEvent);
    assert.equal(vitalsEvents.length, 1);
    assert.equal(vitalsEvents[0].filters[0].value[0], "/pricing");

    // The events feed has its own catalog scope.
    const sessionsScope = await srv.call("get_available_filters", {});
    const eventsScope = await srv.call("get_available_filters", { scope: "events" });
    const names = (r) => [...r.data.events, ...r.data.attributes].map((e) => e.name);
    assert.ok(names(sessionsScope).includes("userId") && !names(sessionsScope).includes("$user_id"));
    assert.ok(names(eventsScope).includes("$user_id") && !names(eventsScope).includes("userId"));
    at = mock.requests.length;
    const wrongScope = await srv.call("list_events", { filters: [{ name: "userId", value: ["jane@acme.com"] }] });
    assert.equal(wrongScope.data?.code, "unknown_filter", wrongScope.text);
    assert.match(wrongScope.text, /scope \\"events\\"/);
    const wrongScope2 = await srv.call("view_recent_sessions", { filters: [{ name: "$user_id", value: ["jane@acme.com"] }] });
    assert.equal(wrongScope2.data?.code, "unknown_filter", wrongScope2.text);
    assert.ok(!mock.requests.slice(at).some((r) => r.path === "/v2/api/1/events" || r.path === "/v2/api/1/sessions/search"));
    const feed = await srv.call("list_events", { filters: [{ name: "$user_id", value: ["jane@acme.com"] }, { name: "CLICK", value: ["Pay"] }] });
    assert.ok(!feed.result.isError, feed.text);

    // Session search pages like the frontend's.
    mock.sessionTotal = 25;
    at = mock.requests.length;
    const p1 = await srv.call("view_recent_sessions", { limit: 10 });
    assert.equal(p1.data.nextPage, 2);
    const p3 = await srv.call("view_recent_sessions", { limit: 10, page: 3 });
    assert.equal(p3.data.returned, 5);
    assert.equal(p3.data.nextPage, undefined);
    const pages = mock.requests.slice(at).filter((r) => r.path === "/v2/api/1/sessions/search").map((r) => r.body.page);
    assert.deepEqual(pages, [1, 3]);
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("a saved card is the chart its view tool draws", async () => {
  const mock = await startMock({ features: [] });
  const srv = await startServer(mock, { env: WRITES });
  const sent = (from, p, method = "POST") => mock.requests.slice(from).filter((r) => r.path === p && r.method === method).map((r) => r.body);
  try {
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
    const steps = ["/cart", { type: "CLICK", value: "Pay" }];
    const filters = [{ name: "userCountry", value: ["France"] }];

    // The same card object goes to /cards/try (the view) and to /cards (the save).
    let at = mock.requests.length;
    const view = await srv.call("view_funnel", { steps, filters });
    assert.ok(!view.result.isError, view.text);
    const charted = sent(at, "/v2/api/1/cards/try")[0];
    at = mock.requests.length;
    const saved = await srv.call("save_card", { name: "Pay funnel", view: "view_funnel", steps, filters, dashboard: "main" });
    assert.ok(!saved.result.isError, saved.text);
    const stored = sent(at, "/v2/api/1/cards")[0];
    for (const key of ["metricType", "metricOf", "metricFormat", "viewType", "metricValue", "series"]) {
      assert.deepEqual(stored[key], charted[key], key);
    }
    assert.equal(stored.name, "Pay funnel");
    assert.ok(!("startTimestamp" in stored), "a saved card keeps no date range");
    // The dashboard is found by name, case ignored, and the widget gets the frontend's size for a funnel.
    assert.deepEqual(sent(at, "/v2/api/1/dashboards/1/cards")[0], { metric_ids: [42], config: { col: 4, row: 1 } });
    assert.match(saved.data.url, /\/1\/metrics\/42$/);
    assert.match(saved.data.dashboard.url, /\/1\/dashboard\/1$/);

    // A journey's settings are stored in card_info, where /cards reads them.
    at = mock.requests.length;
    const journey = await srv.call("save_card", { name: "From pricing", view: "view_user_journey", startPoint: "/pricing" });
    assert.ok(!journey.result.isError, journey.text);
    const info = sent(at, "/v2/api/1/cards")[0].card_info;
    assert.equal(info.startPoint[0].filters[0].value[0], "/pricing");
    assert.equal(info.stepsAfter, 5);
    assert.deepEqual(sent(at, "/v2/api/1/dashboards", "GET"), [], "no dashboard asked, none read");

    // Wrong arguments, a funnel's event filter or an unknown dashboard save nothing.
    at = mock.requests.length;
    for (const [args, code] of [
      [{ name: "x", view: "view_chart", steps }, "invalid_request"],
      [{ name: "x", view: "view_funnel" }, "invalid_request"],
      [{ name: "x", view: "view_funnel", steps, filters: [{ name: "CLICK", value: ["Pay"] }] }, "unsupported_filter"],
      [{ name: "x", view: "view_web_vitals", filters: [{ name: "CLICK", value: ["Pay"] }] }, "unsupported_filter"],
      [{ name: "x", view: "view_chart", dashboard: "Nope" }, "unknown_dashboard"],
    ]) {
      const r = await srv.call("save_card", args);
      assert.equal(r.data?.code, code, `${JSON.stringify(args)}: ${r.text}`);
    }
    assert.deepEqual(sent(at, "/v2/api/1/cards"), [], "nothing was saved");

    // Saved but not added: the result says so and points at add_card_to_dashboard, not at saving again.
    mock.failDashboardAdd = true;
    const half = await srv.call("save_card", { name: "Top pages", view: "view_chart", rankBy: "LOCATION", dashboard: "Growth" });
    mock.failDashboardAdd = false;
    assert.ok(!half.result.isError, half.text);
    assert.equal(half.data.metricId, 42);
    assert.equal(half.data.dashboard.added, false);
    assert.match(half.data.nextStep, /add_card_to_dashboard/);

    // Only the dashboard add takes an empty answer; elsewhere it still reads as a missing endpoint.
    const empty = await srv.call("read_api", { endpoint: "/v2/api/1/empty" });
    assert.ok(empty.result.isError, empty.text);
    assert.equal(empty.data?.code, "not_available", empty.text);

    // A saved card is added with the size of its own type.
    at = mock.requests.length;
    const added = await srv.call("add_card_to_dashboard", { metricId: 42, dashboard: "Main" });
    assert.ok(!added.result.isError, added.text);
    assert.deepEqual(sent(at, "/v2/api/1/dashboards/1/cards")[0].config, { col: 4, row: 1 });
  } finally {
    await srv.stop();
    await mock.close();
  }
});

test("the env token stays with the launcher's instance and never replaces a saved login on disk", async (t) => {
  const mock = await startMock({ features: [] });
  t.after(() => mock.close());
  const ENV = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjQxMDI0NDQ4MDB9.service";
  const bearer = (r) => (r.auth ?? "").replace(/^Bearer /, "");

  // No OPENREPLAY_URL: the instance comes from disk (here: whatever log_out saved), so the token is not used.
  const noUrl = await startServer(mock, { loggedIn: false, env: { OPENREPLAY_URL: "", OPENREPLAY_TOKEN: ENV } });
  try {
    const r = await noUrl.call("list_projects", {});
    assert.equal(r.data.authenticated, false);
    assert.ok(noUrl.stderr().includes("OPENREPLAY_TOKEN ignored"));
  } finally {
    await noUrl.stop();
  }
  assert.ok(!mock.requests.some((r) => bearer(r) === ENV), "the env token reached an instance from disk");

  // With OPENREPLAY_URL: used, and the browser login saved on disk is written back unchanged.
  const srv = await startServer(mock, { env: { OPENREPLAY_TOKEN: ENV } });
  const config = () => JSON.parse(fs.readFileSync(path.join(srv.home, ".openreplay-mcp", "config.json"), "utf-8"));
  try {
    await srv.waitFor(() => mock.requests.some((r) => r.path === "/v2/api/account"), "the plan read");
    assert.equal(bearer(mock.requests.findLast((r) => r.path === "/v2/api/account")), ENV);
    await srv.call("list_projects", {});
    await srv.call("view_recent_sessions", {});   // remembers the project: a save
    assert.match(config().jwt, /\.sig$/, "the saved browser login was overwritten");

    // A browser login over it wins, also after a restart with the same env token.
    await srv.call("log_in", {});
    const done = await srv.call("log_in", { code: "123456", timeoutMs: 2000 });
    assert.equal(done.data.type, "auth_success", done.text);
  } finally {
    await srv.stop();
  }
  const again = await startServer(mock, { home: srv.home, env: { OPENREPLAY_TOKEN: ENV } });
  try {
    const at = mock.requests.length;
    await again.call("list_projects", {});
    assert.match(bearer(mock.requests.slice(at).find((r) => r.path === "/v2/api/projects")), /\.new$/);
  } finally {
    await again.stop();
  }
});

test("read_api checks the decoded path and refuses credentials; cut pages keep paging honest", async () => {
  const mock = await startMock({ features: [] });
  const srv = await startServer(mock);
  try {
    await srv.waitFor(() => mock.hits.some((h) => h.includes("/v2/api/account")), "the account read");
    for (const [endpoint, code] of [
      ["/v2/api/1/sessions/2/%66avorite", "not_read_only"],
      ["/v2/api/client/members/3/r%2565set", "not_read_only"],
      ["/v2/api/1/browser-tests/environments", "not_allowed"],
      ["/v2/api/1/browser-tests/%65nvironments", "not_allowed"],
      ["/api/integrations/slack", "not_allowed"],
      ["/api/client", "not_allowed"],
      ["/v2/api/1/%E0%A4%A", "invalid_endpoint"],
      // The URL parser drops tabs, newlines and trailing spaces and turns a backslash into "/".
      ["/api/log\tout", "invalid_endpoint"],
      ["/api/log\nout", "invalid_endpoint"],
      ["/api/logout ", "invalid_endpoint"],
      ["/v2/api/1/browser-tests/environments\t", "invalid_endpoint"],
      ["/api\\logout", "invalid_endpoint"],
      ["/api/x/../logout", "not_read_only"],
    ]) {
      const r = await srv.call("read_api", { endpoint });
      assert.equal(r.data?.code, code, `${endpoint}: ${r.text}`);
      assert.deepEqual(r.hits, [], endpoint);
    }

    // A cut page drops nextPage (it would skip rows) and says which limit pages without gaps.
    mock.manySessions = true;
    const cut = await srv.call("view_recent_sessions", { limit: 50 });
    assert.ok(cut.data.truncated, cut.text.slice(0, 200));
    assert.equal(cut.data.nextPage, undefined);
    assert.equal(cut.data.returned, cut.data.sessions.length);
    assert.match(cut.data.truncated.hint, new RegExp(`limit ${cut.data.sessions.length}`));
    mock.manySessions = false;

    // A big catalog sheds values before names: every name still arrives.
    mock.bigCatalog = true;
    const fresh = await startServer(mock);
    try {
      const filters = await fresh.call("get_available_filters", {});
      assert.ok(!filters.data.truncated, filters.text.slice(-300));
      assert.match(filters.data.note, /left out/);
      assert.ok(filters.data.attributes.includes("attr1199"));
      assert.ok(filters.text.length <= 24_000);
    } finally {
      await fresh.stop();
    }
  } finally {
    await srv.stop();
    await mock.close();
  }
});
