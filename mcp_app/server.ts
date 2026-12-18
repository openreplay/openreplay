import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadPersistedState, abortAllPolls, state } from "./lib/state.js";
import { APP_VERSION } from "./lib/version.js";
import { registerUITools, registerInternalTools, registerAgentTools, uiConnectDomains } from "./lib/tools.js";
import { registerPrompts, type SkillReader } from "./lib/prompts.js";
import { serverInstructions } from "./lib/instructions.js";
import { scopeConfig, listedTools, refreshPlanFeatures } from "./lib/toolsets.js";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";

const __dirname = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = existsSync(path.join(__dirname, "dist", "index.html"))
  ? path.join(__dirname, "dist")
  : path.join(__dirname, "..", "dist");
const SKILLS_DIR = existsSync(path.join(__dirname, "skills"))
  ? path.join(__dirname, "skills")
  : path.join(__dirname, "..", "skills");
const resourceUri = "ui://openreplay/app";

// Skills (SEP-2640) go in as a server extension, so they load before the server
// is built. A broken skill is skipped with a warning; a failed load leaves the
// server without skills rather than stopping it.
async function loadSkillCatalog(): Promise<SkillCatalog | undefined> {
  try {
    const skills = await loadSkills(SKILLS_DIR, {
      prefix: "openreplay",
      onWarning: (warning) => console.error("[SERVER] skill skipped:", JSON.stringify(warning)),
    });
    console.error(`[SERVER] Skills: ${skills.entries.map((s) => s.frontmatter.name).join(", ") || "none"}`);
    return skills;
  } catch (err) {
    console.error("[SERVER] Skills not loaded:", err);
    return undefined;
  }
}

// A prompt carries its skill's text, for hosts that show prompts but don't load skills.
function skillReader(skills: SkillCatalog | undefined): SkillReader {
  const served = new Set(skills?.entries.map((s) => s.frontmatter.name) ?? []);
  return async (name) => {
    if (!served.has(name)) return undefined;
    try {
      const text = await fs.readFile(path.join(SKILLS_DIR, name, "SKILL.md"), "utf-8");
      return { uri: `skill://openreplay/${name}/SKILL.md`, text };
    } catch (err) {
      console.error(`[SERVER] skill ${name} not readable for its prompt:`, err);
      return undefined;
    }
  };
}

function createServer(skills: SkillCatalog | undefined) {
  console.error("[SERVER] Creating MCP server instance...");
  const server = new McpServer(
    {
      name: "openreplay-mcp-app",
      version: APP_VERSION,
    },
    {
      // Built after the persisted state loads: it depends on the toolsets and the cached plan.
      instructions: serverInstructions(skills?.entries.map((s) => s.frontmatter.name) ?? []),
      ...(skills ? { extensions: [skills] } : {}),
    },
  );

  registerUITools(server, resourceUri);
  registerInternalTools(server);
  registerAgentTools(server);
  registerPrompts(server, skillReader(skills));

  registerAppResource(
    server,
    resourceUri,
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async () => {
      console.error("[SERVER] UI resource requested!");
      const html = await fs.readFile(path.join(DIST_DIR, "index.html"), "utf-8");
      console.error("[SERVER] HTML loaded, size:", html.length, "bytes");
      return {
        contents: [{
          uri: resourceUri,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              csp: {
                connectDomains: uiConnectDomains(),
              },
            },
          },
        }],
      };
    }
  );
  return server;
}

// Start the server
async function main() {
  console.error("[SERVER] ==========================================");
  console.error("[SERVER] Starting MCP server...");
  console.error("[SERVER] ==========================================");

  // Load persisted authentication
  await loadPersistedState();
  for (const warning of scopeConfig.warnings) console.error(`[SERVER] OPENREPLAY_TOOLSETS: ${warning}`);

  const server = createServer(await loadSkillCatalog());

  const transport = new StdioServerTransport();
  console.error("[SERVER] Connecting to stdio transport...");
  await server.connect(transport);
  console.error("[SERVER] ==========================================");
  console.error(`[SERVER] OpenReplay MCP Server v${APP_VERSION} READY on stdio`);
  const toolNames = listedTools().sort();
  console.error(`[SERVER] Tools (${toolNames.length}${scopeConfig.readOnly ? ", read-only" : ""}): ${toolNames.join(", ")}`);
  console.error(`[SERVER] Resource: ${resourceUri}`);
  console.error("[SERVER] ==========================================");

  // The plan decides whether the Smart Issues / Smart Tests tools are listed;
  // a change goes out as tools/list_changed. log_in reads it again.
  if (state.jwt) void refreshPlanFeatures(server);
}

// Abort any in-flight polls and exit on shutdown
// Claude Desktop doesn't send SIGINT/SIGTERM — it just closes stdin
function shutdown() {
  console.error("[SERVER] Shutting down, aborting polls...");
  abortAllPolls();
  process.exit(0);
}

process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("exit", () => abortAllPolls());

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
