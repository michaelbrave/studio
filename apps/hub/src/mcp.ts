// Studio as an MCP server, for Hermes (or any MCP client) on this machine: read what is going on,
// and answer an agent's pending request. Served by the hub at /mcp (Streamable HTTP, stateless).
//
// Access: a bearer token, and no requests from web pages (an Origin header is refused), so a site
// open in your browser can't approve anything. There are two tokens:
//  - mcp-token (Hermes/Discord): read what is going on and answer requests. No starting jobs,
//    accepting or integrating from Discord, on purpose.
//  - desk-token (the Studio Manager you chat with in Studio, desk.ts): the same, plus setting
//    Studio up: hire and let go of staff, create projects, connect computers, start jobs, plan.

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { PROVIDERS } from "@studio/kits";
import { INSTANCE, type Hub } from "./hub.ts";

const LABEL: Record<string, string> = {
  queued: "queued",
  preparing: "getting ready",
  running: "working",
  awaiting_input: "NEEDS YOU",
  capacity_paused: "on a break (usage limit)",
  status_unknown: "status unknown",
  stopped: "stopped",
  failed: "failed",
  result_available: "done, waiting for review",
};

export type McpScope = "hermes" | "desk";

/** A token, created once with owner-only permissions: `mcp-token` (Hermes) or `desk-token`. */
export async function mcpToken(home: string, file = "mcp-token"): Promise<string> {
  const path = join(home, file);
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    const token = randomBytes(24).toString("base64url");
    await writeFile(path, `${token}\n`, { mode: 0o600 });
    await chmod(path, 0o600);
    return token;
  }
}

/** Which scope the request's token grants, or null. */
function scopeOf(req: IncomingMessage, tokens: Record<McpScope, string>): McpScope | null {
  if (req.headers.origin) return null;
  const got = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
  for (const [scope, token] of Object.entries(tokens) as Array<[McpScope, string]>) {
    const want = Buffer.from(token);
    if (got.length === want.length && timingSafeEqual(got, want)) return scope;
  }
  return null;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

export function studioMcpServer(hub: Hub, scope: McpScope = "hermes"): McpServer {
  const server = new McpServer({ name: "studio", version: "1.0.0" });
  const via = scope === "desk" ? "from the Studio chat" : "from Discord (Hermes)";

  server.registerTool(
    "studio_status",
    {
      description:
        "What is happening in Studio now: each machine (online or not) and every agent in the office with its role, job, state and latest activity. Use this to answer 'what's going on?'.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const s = await hub.state();
      const lines: string[] = [];
      for (const w of s.workers) lines.push(`Machine ${w.name}: ${w.online ? "online" : `OFFLINE (${w.error ?? "unreachable"})`}`);
      if (!s.workers.length) lines.push("No machines paired.");
      const agents = s.scene.agents;
      if (!agents.length) lines.push("No agents at work right now.");
      for (const a of agents) {
        if (a.attemptId.startsWith("watch-")) {
          lines.push("- Observed in " + a.roleTitle + " · " + a.status + " (open in Studio)");
          continue;
        }
        const doing = a.doing ? `, latest: ${a.doing}` : "";
        lines.push(`- ${a.roleTitle} on "${a.jobTitle}" @ ${a.floor}: ${a.status}${doing} [attempt ${a.attemptId}]`);
      }
      const proposed = s.tasks.filter((t) => t.status === "proposed").length;
      const needsYou = s.tasks.filter((t) => t.status === "needs_you" || t.status === "blocked").length;
      if (proposed) lines.push(`${proposed} proposed task(s) wait for approval in the Inbox.`);
      if (needsYou) lines.push(`${needsYou} task(s) need the user (results to check, questions or failures): see studio_tasks.`);
      return text(lines.join("\n"));
    },
  );

  server.registerTool(
    "studio_waiting",
    {
      description:
        "Agents blocked on you, with each pending request (usually a command or file change they want approval for). Returns attemptId and requestId to pass to studio_respond.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const s = await hub.state();
      const out: string[] = [];
      for (const job of s.jobs as unknown as Array<{ title: string; attempts: Array<{ id: string; state: string; role: string | null; worker: string }> }>) {
        const a = job.attempts.at(-1);
        if (a?.state !== "awaiting_input") continue;
        const { requests } = await hub.attempt(a.id);
        const role = s.roles.find((r) => r.name === a.role)?.title ?? a.role ?? "Agent";
        if (!requests.length) out.push(`- ${role} on "${job.title}" @ ${a.worker} [attempt ${a.id}]: waiting, but the request could not be read; open Studio.`);
        for (const r of requests)
          out.push(`- ${role} on "${job.title}" @ ${a.worker} [attempt ${a.id}, request ${r.id}] wants (${r.kind}):\n  ${(r.summary || "(no details)").replace(/\n/g, "\n  ")}`);
      }
      return text(out.length ? out.join("\n") : "Nothing is waiting for you.");
    },
  );

  server.registerTool(
    "studio_brief",
    {
      description:
        "The Studio brief: what finished, failed, was accepted or merged since the last daily brief, and what stands now (waiting for you, ready to review, working, machines offline). Use for 'catch me up' or 'give me the brief'.",
      annotations: { readOnlyHint: true },
    },
    async () => text(await hub.brief()),
  );

  server.registerTool(
    "studio_job",
    {
      description: "Details of one agent's attempt: state, recent state history, and its latest activity. Use before approving if the request is unclear.",
      inputSchema: { attemptId: z.string().describe("The attempt id from studio_status or studio_waiting") },
      annotations: { readOnlyHint: true },
    },
    async ({ attemptId }) => {
      const { attempt: a, history, messages } = await hub.attempt(attemptId);
      const lines = [`State: ${LABEL[a.state] ?? a.state} @ ${a.worker} (${a.provider ?? "?"} ${a.model ?? ""})`.trim()];
      if (a.error) lines.push(`Error: ${a.error}`);
      const past = history as unknown as Array<{ to_state: string; reason: string }>;
      lines.push("History:", ...past.slice(-8).map((h) => `  ${LABEL[h.to_state] ?? h.to_state}: ${h.reason}`));
      lines.push("Latest activity:");
      for (const m of messages.filter((m) => m.text || m.title).slice(-6)) lines.push(`  [${m.type}] ${(m.title ?? "") + (m.text ? ` ${m.text}` : "")}`.slice(0, 600));
      return text(lines.join("\n"));
    },
  );

  server.registerTool(
    "studio_respond",
    {
      description:
        "Answer an agent's pending request. 'accept' approves this one action, 'acceptForSession' approves this kind of action for the rest of the run, 'decline' refuses it. Only do this when the user clearly said so for this specific request; if more than one request is waiting and it is unclear which, ask.",
      inputSchema: {
        attemptId: z.string(),
        requestId: z.string(),
        decision: z.enum(["accept", "acceptForSession", "decline"]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ attemptId, requestId, decision }) => {
      await hub.respond(attemptId, requestId, decision, via);
      return text(`Done: ${decision} sent for request ${requestId}.`);
    },
  );

  if (scope === "desk") registerDeskTools(server, hub);
  return server;
}

const json = (v: unknown) => text(JSON.stringify(v, null, 2));
const NOT_ASSIGNABLE = new Set(["critic", "integrator", "producer", "studio-manager"]);

/** Setting Studio up from chat: what the Studio Manager (roles/studio-manager) may do. */
function registerDeskTools(server: McpServer, hub: Hub) {
  server.registerTool(
    "studio_catalog",
    {
      description:
        "What Studio can offer, as JSON: computers, projects, staff, roles, kits, souls, and local tools. Pass `sections` (e.g. ['projects','staff']) and/or `department` to keep responses small and save tokens.",
      inputSchema: {
        sections: z.array(z.enum(["computers", "projects", "staff", "roles", "kits", "souls", "tools"])).optional(),
        department: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ sections, department }) => {
      const want = new Set(sections?.length ? sections : ["computers", "projects", "staff", "roles", "kits", "souls", "tools"]);
      const s = await hub.state();
      const options = want.has("souls") || want.has("tools") ? await hub.hireOptions() : null;
      const busy = want.has("staff") ? hub.busyStaff() : null;
      const deptMatch = (d?: string | null) => !department || (d ?? "").toLowerCase() === department.toLowerCase();
      const out: Record<string, unknown> = {};
      if (want.has("computers")) {
        out.computers = s.workers.map((w) => ({
          name: w.name,
          online: w.online,
          thisComputer: w.local,
          harnesses: w.providers.map((p) => ({ harness: Object.entries(INSTANCE).find(([, id]) => id === p.id)?.[0] ?? p.id, models: p.models })),
        }));
      }
      if (want.has("projects")) {
        out.projects = s.workers.flatMap((w) => w.projects.filter((p) => !p.desk).map((p) => ({ id: `${w.name}/${p.id}`, title: p.title, folder: p.workspaceRoot })));
      }
      if (want.has("staff")) {
        out.staff = s.staff.map((m) => ({ ...m, busy: busy!.has(m.name) }));
      }
      if (want.has("roles")) {
        out.roles = s.roles
          .filter((r) => !NOT_ASSIGNABLE.has(r.name) && deptMatch(r.department))
          .map((r) => ({ name: r.name, title: r.title, department: r.department, description: r.description, harness: r.preferred, model: r.model, kits: r.kits }));
      }
      if (want.has("kits")) {
        out.kits = s.kits.map((k) => ({ name: k.name, title: k.title, description: k.description, skills: k.skills, mcp: k.mcp }));
      }
      if (want.has("souls")) {
        out.souls = options!.souls.map((x) => ({ id: x.id, label: x.label, preview: x.text.slice(0, 200) }));
      }
      if (want.has("tools")) {
        out.onThisComputer = { mcpServers: options!.mcp, skills: options!.skills };
      }
      return json(out);
    },
  );

  server.registerTool(
    "studio_hire",
    {
      description:
        "Hire a staff member. from=template hires into an existing role; from=scratch makes a new role from title/description/duties. soul: \"role\" (the role's), \"none\", or text for its own personality (to reuse a soul from studio_catalog, pass its text). kits are kit names; mcp and skills are names from onThisComputer. Confirm the setup with the user first. Studio refuses to hire into a role someone already holds (give that person the work instead) unless evenIfRedundant=true, for when the user wants two working in parallel.",
      inputSchema: {
        name: z.string().describe("What to call it, e.g. Ada"),
        computer: z.string().describe("The computer whose floor it sits on"),
        from: z.enum(["template", "scratch"]),
        role: z.string().optional().describe("from=template: the role name"),
        title: z.string().optional().describe("from=scratch: job title"),
        description: z.string().optional(),
        duties: z.string().optional().describe("from=scratch: duties and hard rules"),
        harness: z.enum(PROVIDERS),
        model: z.string().optional().describe("A model the computer reports for that harness; omit for the default"),
        soul: z.string().describe('"role", "none", or the personality text'),
        kits: z.array(z.string()).optional(),
        mcp: z.array(z.string()).optional(),
        skills: z.array(z.string()).optional(),
        evenIfRedundant: z.boolean().optional().describe("Hire even though someone already holds this role (only when the user asked for a second one)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (i) => {
      if (i.from === "template" && i.role && !i.evenIfRedundant) {
        const same = ((await hub.staff?.list()) ?? []).filter((m) => m.role === i.role);
        if (same.length) {
          const busy = hub.busyStaff();
          const who = same.map((m) => `${m.displayName} (staff id ${m.name}, ${busy.has(m.name) ? "busy" : "free"})`).join(", ");
          return text(
            `Not hired: ${who} already ${same.length === 1 ? "holds" : "hold"} the ${i.role} role. Give the work to them with studio_start_job staff=<id> ` +
              `(or studio_add_task with their staff id). Only if the user wants another one working in parallel, call studio_hire again with evenIfRedundant=true.`,
          );
        }
      }
      const m = await hub.hire({
        displayName: i.name,
        worker: i.computer,
        from: i.from,
        ...(i.role ? { role: i.role } : {}),
        ...(i.title ? { title: i.title } : {}),
        ...(i.description ? { description: i.description } : {}),
        ...(i.duties ? { duties: i.duties } : {}),
        runtime: i.harness,
        model: i.model ?? null,
        soul: i.soul === "role" ? { kind: "role" } : i.soul === "none" ? { kind: "none" } : { kind: "text", text: i.soul },
        kits: i.kits,
        mcp: i.mcp ?? [],
        skills: i.skills ?? [],
      });
      return text(`Hired ${m.displayName} (staff id ${m.name}) as ${m.role}. They are at a desk on ${m.worker}'s floor.`);
    },
  );

  server.registerTool(
    "studio_fire",
    {
      description: "Let a staff member go (their past jobs keep their records). Only when the user explicitly asked to remove this one.",
      inputSchema: { staff: z.string().describe("Staff id from studio_catalog") },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ staff }) => {
      await hub.fire(staff);
      return text(`${staff} has left the studio.`);
    },
  );

  server.registerTool(
    "studio_create_project",
    {
      description: "Create a project on a computer. Without a folder, T3 makes a new git repository for it; with one, it uses (or creates) that folder.",
      inputSchema: { computer: z.string(), title: z.string(), folder: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ computer, title, folder }) => json(await hub.createProject(computer, title, folder)),
  );

  server.registerTool(
    "studio_connect_computer",
    {
      description: "Connect another computer's T3 as a worker: its address (e.g. 192.168.1.50:3773) and the pairing code `t3 serve` printed there.",
      inputSchema: { name: z.string().describe("kebab-case, e.g. desktop"), address: z.string(), pairingCode: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name, address, pairingCode }) => {
      await hub.pairWorker(name, address, pairingCode);
      return text(`Connected ${name}. Its floor is in the office now.`);
    },
  );

  server.registerTool(
    "studio_start_job",
    {
      description:
        "Give someone a job. project is \"<computer>/<projectId>\" from studio_catalog. Either staff (preferred) or role (+ optional harness). Optional kits and mcps (from the Hub MCP registry) attach per-task without installing into the harness. Cross-checks are off by default; pass review=true only for code changes needing a second opinion.",
      inputSchema: {
        project: z.string(),
        title: z.string(),
        brief: z.string(),
        staff: z.string().optional(),
        role: z.string().optional(),
        kits: z.array(z.string()).optional(),
        mcps: z.array(z.string()).optional().describe("Task-scoped MCP server names from Hub mcps.yaml"),
        harness: z.enum(PROVIDERS).optional(),
        model: z.string().optional().describe("Optional model override for this job"),
        review: z.boolean().optional(),
        oneOff: z.boolean().optional().describe("Bring in a one-off agent for the role even if a staff member is free"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (i) => {
      const [worker, ...rest] = i.project.split("/");
      // Free staff first: hiring or bringing in someone new is for when everyone in the role is busy.
      const staff = i.staff ?? (i.role && !i.oneOff && !i.harness ? (await hub.freeStaff(i.role))?.name : undefined);
      const { attemptId } = await hub.startJob({
        worker: worker!,
        project: rest.join("/"),
        title: i.title,
        brief: i.brief,
        ...(staff ? { staff } : {}),
        ...(i.role ? { role: i.role } : {}),
        ...(i.kits ? { kits: i.kits } : {}),
        ...(i.mcps ? { mcps: i.mcps } : {}),
        ...(i.harness ? { provider: i.harness } : {}),
        ...(i.model ? { model: i.model } : {}),
        ...(i.review !== undefined ? { autoReview: i.review } : {}),
        by: "the Studio Manager",
      });
      const name = staff ? ((await hub.staff?.get(staff).catch(() => null))?.displayName ?? staff) : null;
      return text(
        `Started "${i.title}" (attempt ${attemptId}). ${name ? `${name} is on it` : "A one-off agent is on it"}; it shows in the office, in the Inbox and in the Jobs tab.`,
      );
    },
  );

  server.registerTool(
    "studio_tasks",
    {
      description:
        "Every task as JSON: id, title, status (proposed, backlog, ready, running, needs_you, done, blocked), computer/project, placement (fixed or any machine with the repo), role, priority, depends_on and its latest attempt. Optionally one project (\"<computer>/<projectId>\") or one status. Use it to answer 'what is left?' and before adding tasks, so you don't add one that's already there.",
      inputSchema: { project: z.string().optional(), status: z.enum(["proposed", "backlog", "ready", "running", "needs_you", "done", "blocked"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ project, status }) => {
      const tasks = hub.tasks.list(status ? { status } : {}).filter((t) => !project || `${t.worker}/${t.project}` === project);
      return json(tasks.map((t) => ({
        id: t.id, title: t.title, status: t.status, project: `${t.worker}/${t.project}`, placement: t.placement,
        role: t.role, staff: t.staff, priority: t.priority, depends_on: t.depends_on, attemptId: t.attempt_id,
        createdBy: t.created_by, brief: t.brief.slice(0, 300), result: t.result?.slice(0, 300) ?? null,
      })));
    },
  );

  server.registerTool(
    "studio_add_task",
    {
      description:
        "Add a task. It starts by itself as soon as its dependencies are done and a machine has room (status ready), or waits for the user's approval (propose=true). project is \"<computer>/<projectId>\"; anyMachine=true lets it run on any online computer that has the same repository. dependsOn lists task ids; the task gets their results in its brief. role is from studio_catalog. Use it for work the user wants done, including work for later or in a chain.",
      inputSchema: {
        project: z.string(),
        title: z.string(),
        brief: z.string().describe("What to do, and the acceptance criteria"),
        role: z.string().optional(),
        staff: z.string().optional(),
        kits: z.array(z.string()).optional(),
        dependsOn: z.array(z.string()).optional(),
        priority: z.enum(["high", "normal", "low"]).optional(),
        anyMachine: z.boolean().optional(),
        propose: z.boolean().optional().describe("Wait for the user's approval before it can start"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (i) => {
      const [worker, ...rest] = i.project.split("/");
      const t = hub.createTask({
        worker: worker!, project: rest.join("/"), title: i.title, brief: i.brief, role: i.role ?? "worker",
        ...(i.staff ? { staff: i.staff } : {}), ...(i.kits ? { kits: i.kits } : {}), ...(i.dependsOn ? { dependsOn: i.dependsOn } : {}),
        ...(i.priority ? { priority: i.priority } : {}), placement: i.anyMachine ? "any" : "fixed",
        status: i.propose ? "proposed" : "ready", createdBy: "the Studio Manager", background: false,
      });
      return text(`Added task ${t.id} "${t.title}" (${t.status}).`);
    },
  );

  server.registerTool(
    "studio_make_kit",
    {
      description:
        "Make a kit (a swappable tool library) from skills and MCP servers on the user's computer, or Studio gateway MCPs (\"studio/<name>\"). studio_hire's options list what's available. Equip it on a task or job with kits: [name], or on a staff member. Secrets in MCP configs become ${ENV_VAR} placeholders. Only when the user asked.",
      inputSchema: {
        name: z.string().describe("Short name, e.g. web-research"),
        title: z.string().optional(),
        description: z.string().optional().describe("When to use this kit"),
        skills: z.array(z.string()).optional(),
        mcp: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (i) => text(`Made kit ${(await hub.makeKit(i)).name}.`),
  );

  server.registerTool(
    "studio_task",
    {
      description:
        "Act on a task: approve (a proposed one), accept (its result is good: it's done and tasks that depend on it can start), send_back (with note: the same agent continues in its thread), retry (start a failed or blocked one over), discard (remove one that hasn't started). Only act when the user asked.",
      inputSchema: { task: z.string(), action: z.enum(["approve", "accept", "send_back", "retry", "discard"]), note: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ task, action, note }) => {
      if (action === "approve") hub.approveTask(task);
      else if (action === "accept") hub.acceptTask(task);
      else if (action === "send_back") {
        if (!note?.trim()) throw new Error("send_back needs a note saying what to change");
        await hub.sendBackTask(task, note);
      } else if (action === "retry") hub.retryTask(task);
      else {
        hub.discardTask(task);
        return text(`Discarded task ${task}.`);
      }
      const t = hub.tasks.get(task);
      return text(`Task ${t.id} "${t.title}" is ${t.status.replace("_", " ")}.`);
    },
  );

  server.registerTool(
    "studio_restart",
    {
      description:
        "Send a failed or stopped agent back to work in the same thread and worktree, e.g. after it hit a subscription limit. It carries on from where it stopped. Check studio_status and studio_usage first; only restart what the user asked to restart, and not while that plan's limit is still used up.",
      inputSchema: { attemptId: z.string(), note: z.string().optional().describe("Anything the agent should know, e.g. what to do differently") },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ attemptId, note }) => {
      await hub.restart(attemptId, note);
      return text(`Restarted attempt ${attemptId}; it is back at work.`);
    },
  );

  server.registerTool(
    "studio_continue",
    {
      description:
        "Send a follow-up or fix into an existing thread (including completed attempts) to reuse its warm prompt cache. Optionally hot-swap task MCP servers without restarting the thread.",
      inputSchema: {
        attemptId: z.string(),
        message: z.string(),
        mcps: z.array(z.string()).optional().describe("Optional updated MCP server names to grant via the Hub MCP Gateway"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ attemptId, message, mcps }) => {
      await hub.continueAttempt(attemptId, message, mcps ? { mcps } : {});
      return text(`Continued attempt ${attemptId} in its existing thread${mcps ? ` with MCPs [${mcps.join(", ")}]` : ""}.`);
    },
  );

  server.registerTool(
    "studio_grant_mcps",
    {
      description:
        "Hot-swap which Hub MCP Registry servers a running or idle Attempt can access via the Hub MCP Gateway, without restarting its thread or busting prompt cache.",
      inputSchema: {
        attemptId: z.string(),
        mcps: z.array(z.string()),
        denyTools: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ attemptId, mcps, denyTools }) => {
      const grant = await hub.grantMcps(attemptId, mcps, denyTools ? { denyTools } : {});
      return text(`Updated MCP grants for ${attemptId}: [${grant.mcps.join(", ")}].`);
    },
  );

  server.registerTool(
    "studio_usage",
    {
      description: "How much of each harness's subscription plan is used (session and weekly windows) and when each resets, as T3 reads it. Use before starting big jobs or restarting agents that hit a limit.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      const report = await hub.usage();
      if (!report.length) return text("No plan usage available (T3 reports none for the signed-in harnesses).");
      return text(
        report
          .map((u) => `${u.label}: ` + u.windows.map((w) => `${w.label} ${Math.round(w.usedPercent)}% used${w.resetsAt ? `, resets ${w.resetsAt}` : ""}`).join("; "))
          .join("\n"),
      );
    },
  );

  server.registerTool(
    "studio_plan",
    {
      description: "Ask the Producer to plan a goal into tasks for a project (\"<computer>/<projectId>\"), with dependencies so independent ones run in parallel. The tasks arrive proposed, for the user to approve in the Inbox.",
      inputSchema: { project: z.string(), goal: z.string() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ project, goal }) => {
      const [worker, ...rest] = project.split("/");
      const { attemptId } = await hub.workflow.plan({ worker: worker!, project: rest.join("/"), goal });
      return text(`The Producer is planning (attempt ${attemptId}); proposed tasks will appear in the Inbox.`);
    },
  );
}

/** Handle one HTTP request to /mcp. Stateless: a fresh server and transport per request. */
export async function handleMcp(hub: Hub, tokens: Record<McpScope, string>, req: IncomingMessage, res: ServerResponse, body: unknown) {
  const scope = scopeOf(req, tokens);
  if (!scope) {
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  const server = studioMcpServer(hub, scope);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
