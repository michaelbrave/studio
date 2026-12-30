// What Studio needs from a T3 server, and a check that a running one still offers it. Used to
// move to a new T3 release safely: install it, check it, and go back to the old one if it fails.
// Keep these lists in step with the calls in apps/hub/src and packages/t3-bridge/src.

import type { T3Worker } from "./worker.ts";

/** MCP tools Studio calls, with every argument it passes to them. */
export const REQUIRED_TOOLS: Record<string, string[]> = {
  orchestrator_capabilities: [],
  t3_environment_read: [],
  t3_project_create: ["title", "workspaceRoot", "createWorkspaceRootIfMissing"],
  t3_project_list: ["cursor", "limit"],
  t3_thread_launch: ["projectId", "title", "workspaceStrategy", "modelSelection", "runtimeMode", "message"],
  t3_thread_list: ["projectId", "titleContains", "statuses", "includeSubagents", "cursor", "limit"],
  t3_thread_read: ["threadId", "limit", "maxCharsPerItem"],
  t3_thread_send: ["threadId", "message", "mode", "clientRequestId"],
  t3_thread_interrupt: ["threadId", "reason"],
};

/** Typed RPC methods Studio calls (approvals, Kit files, usage, branch status). */
export const REQUIRED_RPC = [
  "server.getConfig",
  "server.refreshProviders",
  "vcs.refreshStatus",
  "projects.readFile",
  "projects.listEntries",
  "projects.writeFile",
  "orchestration.dispatchCommand",
];

/** Orchestration commands Studio dispatches over RPC. */
export const REQUIRED_COMMANDS = ["runtime-request.respond"];

interface ToolInfo {
  name: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

/** Problems with a worker's MCP tool list: missing tools, or arguments a tool no longer takes. */
export function surfaceProblems(tools: ToolInfo[]): string[] {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const problems: string[] = [];
  for (const [name, args] of Object.entries(REQUIRED_TOOLS)) {
    const tool = byName.get(name);
    if (!tool) {
      problems.push(`MCP tool ${name} is gone`);
      continue;
    }
    const props = tool.inputSchema?.properties ?? {};
    for (const a of args) if (!(a in props)) problems.push(`MCP tool ${name} no longer takes "${a}"`);
  }
  return problems;
}

/**
 * Everything Studio needs from this worker, checked without changing anything on it: the MCP
 * tools and their arguments, and each RPC method (called with an empty payload, which T3
 * refuses as malformed when the method exists and as an unknown tag when it doesn't).
 */
export async function compatProblems(worker: T3Worker): Promise<string[]> {
  const problems = surfaceProblems(await worker.listTools());
  if (!worker.rpc) return [...problems, "no RPC access (pair the worker again)"];
  for (const method of REQUIRED_RPC) {
    // The message is cut short; the full error (with the command list) is in `cause`.
    const error = await worker.rpc.call(method, {}).then(
      () => "",
      (e: Error) => `${e.message} ${JSON.stringify(e.cause) ?? ""}`,
    );
    if (/unknown request tag/i.test(error)) problems.push(`RPC method ${method} is gone`);
    else if (method === "orchestration.dispatchCommand") {
      for (const c of REQUIRED_COMMANDS) if (error && !error.includes(c)) problems.push(`orchestration command ${c} is gone`);
    }
  }
  return problems;
}
