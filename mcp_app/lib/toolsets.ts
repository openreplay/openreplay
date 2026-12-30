import type { McpServer } from "@modelcontextprotocol/server";
import { state, savePersistedState } from "./state.js";
import { makeApiRequest } from "./api.js";
import { describeError, setToolCheck } from "./errors.js";

// Which tools a caller sees. A tool is listed when its toolset is enabled, it
// isn't a write while the server is read-only, and the account's plan has the
// feature it needs. A hidden tool is disabled in the SDK, so a call to it fails
// too, not just its listing.
//
// OPENREPLAY_TOOLSETS: comma list of sessions, analytics, logs, agents, raw
// (core is always on). Unset or "all" = every toolset.
// OPENREPLAY_READ_ONLY: true hides tools that change something on the instance.
// OPENREPLAY_ALLOW_WRITES: true lists the opt-in writes (saving cards to
// dashboards). Off by default; OPENREPLAY_READ_ONLY wins over it.

export const TOOLSETS = ["core", "sessions", "analytics", "logs", "agents", "raw"] as const;
export type Toolset = (typeof TOOLSETS)[number];
export type PlanFeature = "agent-issues" | "agent-tests";

export type ToolScope = {
  toolset: Toolset | Toolset[];
  // Changes something on the instance (hidden with OPENREPLAY_READ_ONLY).
  // Signing in and out only touch this connector's own state, so they are not.
  write?: boolean;
  // Listed only with OPENREPLAY_ALLOW_WRITES: writes that change what the team
  // sees in OpenReplay (saved cards, dashboards).
  optIn?: boolean;
  // Listed only when the account plan has it; unknown plan = listed.
  feature?: PlanFeature;
};

type Toggle = { enabled: boolean };

// Every tool the server registers, and where it belongs. Instructions are built
// from this table before the tools exist, so the two can't disagree.
const ISSUES: ToolScope = { toolset: "agents", feature: "agent-issues" };
const TESTS: ToolScope = { toolset: "agents", feature: "agent-tests" };
const FILTERED: ToolScope = { toolset: ["sessions", "analytics"] };
const REPLAY: ToolScope = { toolset: "sessions" };
const CARD_WRITE: ToolScope = { toolset: "analytics", write: true, optIn: true };

export const TOOL_SCOPES: Record<string, ToolScope> = {
  list_projects: { toolset: "core" },
  log_in: { toolset: "core" },
  log_out: { toolset: "core" },
  search_docs: { toolset: "core" },
  get_available_filters: FILTERED,
  view_recent_sessions: { toolset: "sessions" },
  get_session_details: { toolset: "sessions" },
  view_session_replay: REPLAY,
  _refresh_replay_urls: REPLAY,
  _fetch_mob_file: REPLAY,
  _fetch_css: REPLAY,
  view_chart: { toolset: "analytics" },
  view_funnel: { toolset: "analytics" },
  view_user_journey: { toolset: "analytics" },
  _widget_data: { toolset: "analytics" },
  view_web_vitals: { toolset: "analytics" },
  list_events: { toolset: "analytics" },
  list_users: { toolset: "analytics" },
  get_user: { toolset: "analytics" },
  save_card: CARD_WRITE,
  add_card_to_dashboard: CARD_WRITE,
  view_logs: { toolset: "logs" },
  get_log_lines: { toolset: "logs" },
  list_smart_issues: ISSUES,
  get_smart_issue: ISSUES,
  list_smart_tests: TESTS,
  get_smart_test: TESTS,
  list_smart_test_runs: TESTS,
  get_smart_test_run: TESTS,
  run_smart_test: { ...TESTS, write: true },
  read_api: { toolset: "raw" },
};

const registry = new Map<string, { tool: Toggle; scope: ToolScope }>();

export type ScopeConfig = { toolsets: Set<Toolset>; readOnly: boolean; allowWrites: boolean; warnings: string[] };

// Launchers pass unset user_config values as "" or as the literal template.
const envValue = (raw: string | undefined) => (raw && !raw.includes("${") ? raw.trim() : "");

export function readScopeConfig(env: NodeJS.ProcessEnv = process.env): ScopeConfig {
  const warnings: string[] = [];
  const raw = envValue(env.OPENREPLAY_TOOLSETS).toLowerCase();
  let toolsets = new Set<Toolset>(TOOLSETS);
  if (raw && raw !== "all") {
    toolsets = new Set<Toolset>(["core"]);
    for (const name of raw.split(/[\s,]+/).filter(Boolean)) {
      if ((TOOLSETS as readonly string[]).includes(name)) toolsets.add(name as Toolset);
      else warnings.push(`OPENREPLAY_TOOLSETS: unknown toolset "${name}" ignored`);
    }
  }
  const on = (raw: string | undefined) => /^(1|true|yes|on)$/i.test(envValue(raw));
  const readOnly = on(env.OPENREPLAY_READ_ONLY);
  const allowWrites = on(env.OPENREPLAY_ALLOW_WRITES);
  if (readOnly && allowWrites) warnings.push("OPENREPLAY_ALLOW_WRITES ignored: OPENREPLAY_READ_ONLY is set");
  return { toolsets, readOnly, allowWrites, warnings };
}

export const scopeConfig = readScopeConfig();

export function isAllowed(scope: ToolScope, features: string[] | null = state.planFeatures): boolean {
  const sets = Array.isArray(scope.toolset) ? scope.toolset : [scope.toolset];
  if (!sets.some((t) => scopeConfig.toolsets.has(t))) return false;
  if (scope.write && scopeConfig.readOnly) return false;
  if (scope.optIn && !scopeConfig.allowWrites) return false;
  if (scope.feature && features && !features.includes(scope.feature)) return false;
  return true;
}

export function scoped<T extends Toggle>(name: string, tool: T): T {
  const scope = TOOL_SCOPES[name];
  if (!scope) throw new Error(`Tool ${name} has no entry in TOOL_SCOPES`);
  registry.set(name, { tool, scope });
  tool.enabled = isAllowed(scope);
  return tool;
}

/**
 * Whether the server instructions may name this tool: listed now, and still
 * listed once the plan is read. A tool that waits on an unknown plan is listed
 * but not named, so the instructions never point at a tool that disappears.
 */
export function isNamed(name: string): boolean {
  const scope = TOOL_SCOPES[name];
  if (!scope || !isAllowed(scope)) return false;
  return !scope.feature || (state.planFeatures?.includes(scope.feature) ?? false);
}

/** Re-applies the scope (after the plan features change); tells the client when the list changed. */
export function applyScope(server: McpServer): boolean {
  let changed = false;
  for (const { tool, scope } of registry.values()) {
    const want = isAllowed(scope);
    if (tool.enabled !== want) {
      tool.enabled = want;
      changed = true;
    }
  }
  if (changed) server.sendToolListChanged();
  return changed;
}

/** Whether this caller's configuration offers a tool at all (plan aside): for descriptions written at registration. */
export function offered(name: string): boolean {
  const scope = TOOL_SCOPES[name];
  return !!scope && isAllowed(scope, null);
}

export function isListed(name: string): boolean {
  return registry.get(name)?.tool.enabled ?? false;
}

// Error next steps name a tool only when this caller has it.
setToolCheck((name) => isListed(name));

export function listedTools(): string[] {
  return [...registry.entries()].filter(([, r]) => r.tool.enabled).map(([name]) => name);
}

// The frontend reads the same field to show or hide the Agents section.
export async function refreshPlanFeatures(server: McpServer): Promise<void> {
  if (!state.jwt) return;
  const epoch = state.authEpoch;
  try {
    const res = await makeApiRequest("/v2/api/account");
    if (epoch !== state.authEpoch) return;
    const account = res?.data ?? res;
    const features = Array.isArray(account?.plan?.features)
      ? account.plan.features.filter((f: unknown): f is string => typeof f === "string")
      : [];
    const before = JSON.stringify(state.planFeatures);
    state.planFeatures = features;
    if (JSON.stringify(features) !== before) await savePersistedState();
    const changed = applyScope(server);
    console.error(`[SERVER] Plan features: ${features.join(", ") || "none"}${changed ? " (tool list changed)" : ""}`);
  } catch (err) {
    // Unknown stays unknown: the tools stay listed and answer for themselves.
    console.error(`[SERVER] Plan features not read: ${describeError(err).code}`);
  }
}
