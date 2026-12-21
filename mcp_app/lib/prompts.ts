import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isNamed } from "./toolsets.js";

export type SkillReader = (name: string) => Promise<{ uri: string; text: string } | undefined>;

const inProject = (project?: string) => (project ? ` in project "${project}"` : "");

// User-started workflows (slash commands / prompt pickers in hosts that show them).
// Each one leads with its skill as an embedded resource, so the model gets the
// workflow even where the host doesn't load skills.
// A prompt is offered only when every tool it walks through is listed.
export function registerPrompts(server: McpServer, readSkill: SkillReader) {
  const needs = (...tools: string[]) => tools.every(isNamed);
  const issues = isNamed("list_smart_issues");
  // The guides end in sessions to watch; without the session tools that step is left out.
  const sessions = needs("view_recent_sessions", "get_session_details", "view_session_replay");
  const noSessions = " Session tools aren't enabled here: skip the guide's steps that list, read or play sessions.";
  const withSkill = async (skill: string, text: string) => {
    const resource = await readSkill(skill);
    return {
      messages: [
        ...(resource ? [{
          role: "user" as const,
          content: { type: "resource" as const, resource: { uri: resource.uri, mimeType: "text/markdown", text: resource.text } },
        }] : []),
        { role: "user" as const, content: { type: "text" as const, text } },
      ],
    };
  };

  if (needs("get_user", "view_recent_sessions", "get_session_details")) server.registerPrompt(
    "investigate_user",
    {
      title: "Investigate a user",
      description: "What one user did recently: profile, sessions, and anything that went wrong for them.",
      argsSchema: z.object({
        user: z.string().describe("User id or email"),
        project: z.string().optional().describe("Project name"),
        period: z.string().optional().describe("How far back, e.g. 30d"),
      }),
    },
    ({ user, project, period }) => withSkill("investigate-user",
      `Look into the OpenReplay user "${user}"${inProject(project)} over the last ${period || "30d"}. ` +
      `Get their profile and recent activity (get_user), then list their sessions (view_recent_sessions filtered by userId). ` +
      `Pick the sessions with errors or issues, read what happened in them (get_session_details), and tell me in plain words ` +
      `what they were trying to do, where it went wrong, and which session I should watch first.`
    )
  );

  if (needs("get_session_details", "view_session_replay")) server.registerPrompt(
    "explain_session",
    {
      title: "Explain a session",
      description: "A plain-language account of one session and what went wrong in it.",
      argsSchema: z.object({
        sessionId: z.string().describe("Session id"),
        project: z.string().optional().describe("Project name"),
      }),
    },
    ({ sessionId, project }) => withSkill("session-replay",
      `Explain OpenReplay session ${sessionId}${inProject(project)}. Read get_session_details, then tell me who the user was, ` +
      `what they did step by step, and what went wrong (errors, failed requests, rage or dead clicks) with the time of each. ` +
      `Then open the replay at the most important moment.`
    )
  );

  if (needs("view_chart", "view_web_vitals")) server.registerPrompt(
    "daily_digest",
    {
      title: "Daily digest",
      description: "Traffic, top pages, speed and the issues worth attention.",
      argsSchema: z.object({
        project: z.string().optional().describe("Project name"),
        period: z.string().optional().describe("Range, e.g. 24h or 7d"),
      }),
    },
    ({ project, period }) => withSkill("product-digest",
      `Give me an OpenReplay digest${inProject(project)} for the last ${period || "24h"}: the session trend compared with the range before (view_chart), ` +
      `top pages (view_chart with rankBy LOCATION), web vitals (view_web_vitals), errors and failing requests${issues ? ", and the most impactful Smart Issues (list_smart_issues)" : ""}. ` +
      `Finish with the three things that most deserve attention${sessions ? " and a session to watch for each." : "." + noSessions}`
    )
  );

  if (needs("view_chart", "get_session_details", "view_session_replay")) server.registerPrompt(
    "debug_error",
    {
      title: "Debug an error",
      description: "Size a JS error, failing endpoint or rage clicks, find who and where, and open a session at the moment it happens.",
      argsSchema: z.object({
        problem: z.string().describe("Error message, endpoint, or what users report"),
        project: z.string().optional().describe("Project name"),
        period: z.string().optional().describe("How far back, e.g. 7d"),
      }),
    },
    ({ problem, project, period }) => withSkill("debug-errors",
      `Investigate this problem in OpenReplay${inProject(project)} over the last ${period || "7d"}: ${problem}. ` +
      `${issues ? "Check Smart Issues first, then size" : "Size"} it over time (view_chart), find the pages, browsers and users it hits (view_chart with rankBy), ` +
      `read two or three affected sessions (get_session_details), and open the replay at the moment it happens. ` +
      `${isNamed("view_logs") ? "If the project has backend logs, find the matching lines. " : ""}Tell me what breaks, since when, for whom, and what is still unknown.`
    )
  );

  if (needs("view_funnel", "view_user_journey", "view_recent_sessions")) server.registerPrompt(
    "conversion_dropoff",
    {
      title: "Find where users drop off",
      description: "Funnel through a flow, the worst step, where those users go instead, and sessions of people who stopped.",
      argsSchema: z.object({
        flow: z.string().describe("The flow or its steps, e.g. signup, or /cart > /checkout > /confirm"),
        project: z.string().optional().describe("Project name"),
        period: z.string().optional().describe("Range, e.g. 14d"),
      }),
    },
    ({ flow, project, period }) => withSkill("conversion-dropoff",
      `Find where users drop out of this flow in OpenReplay${inProject(project)} over the last ${period || "14d"}: ${flow}. ` +
      `Build the funnel (view_funnel), find the step that loses the most, split it by device and other segments, ` +
      `see where those users go instead (view_user_journey), and watch a few sessions of people who stopped. Tell me why they leave.`
    )
  );

  if (needs("view_chart", "view_funnel")) server.registerPrompt(
    "feature_adoption",
    {
      title: "Feature adoption",
      description: "How many sessions use a feature or button, the trend, who uses it, and whether they finish the task.",
      argsSchema: z.object({
        feature: z.string().describe("Button label, page path or custom event name"),
        project: z.string().optional().describe("Project name"),
        period: z.string().optional().describe("Range, e.g. 30d"),
      }),
    },
    ({ feature, project, period }) => withSkill("feature-adoption",
      `Measure how "${feature}" is used in OpenReplay${inProject(project)} over the last ${period || "30d"}: ` +
      `sessions using it over time and as a share of all sessions (view_chart), who uses it (view_chart with rankBy userId and userCountry), ` +
      `whether they complete the task (view_funnel)` +
      (sessions ? `, and one typical session and one that went wrong to watch.` : `.${noSessions}`)
    )
  );
}
