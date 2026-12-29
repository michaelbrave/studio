// Task-scoped, hot-swappable Hub MCP Gateway (/mcp/gw/:token).
//
// Exposes 3 constant meta-tools (~250 tokens total schema):
//   - kit_tools_list(filter?)
//   - kit_tool_help(tool)
//   - kit_tool_call(tool, arguments)
//
// Swapping which downstream MCP servers an agent can use is a single SQLite UPDATE on
// `session_grants`—zero CLI restart, zero worktree config rewrite, and zero prompt-cache busting.

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { resolveEnvTemplates, type McpRegistry, type RegistryMcpEntry } from "./mcpRegistry.ts";

export interface SessionGrant {
  token: string;
  attempt_id: string | null;
  thread_id: string | null;
  department: string | null;
  mcps: string[];
  allow_tools: string[];
  deny_tools: string[];
  approval_tools: string[];
  preset: "read-only" | "workspace-write" | "full-access";
  updated_at: number;
}

export interface DownstreamTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface DownstreamClient {
  listTools(): Promise<{ tools: DownstreamTool[] }>;
  callTool(req: { name: string; arguments?: Record<string, unknown> }): Promise<{ content?: Array<{ type: string; text?: string }>; isError?: boolean }>;
  close(): Promise<void>;
}

const DEFAULT_IDLE_MS = 5 * 60_000;
const MAX_OUTPUT_CHARS = 16_000;

/** Lazy, pooled downstream MCP client manager with idle reaping. */
export class McpPool {
  private readonly clients = new Map<string, { client: DownstreamClient; lastUsed: number }>();
  private readonly connecting = new Map<string, Promise<DownstreamClient>>();
  private readonly factory: (name: string, entry: RegistryMcpEntry) => Promise<DownstreamClient>;
  private readonly idleMs: number;

  constructor(opts: { factory?: (name: string, entry: RegistryMcpEntry) => Promise<DownstreamClient>; idleMs?: number } = {}) {
    this.factory = opts.factory ?? defaultClientFactory;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  }

  async get(server: string, entry: RegistryMcpEntry, attempt?: string | null): Promise<DownstreamClient> {
    const name = attempt ? attempt + "/" + server : server;
    const existing = this.clients.get(name);
    if (existing) {
      existing.lastUsed = Date.now();
      return existing.client;
    }
    let pending = this.connecting.get(name);
    if (!pending) {
      pending = this.factory(server, entry)
        .then((client) => {
          this.clients.set(name, { client, lastUsed: Date.now() });
          return client;
        })
        .finally(() => this.connecting.delete(name));
      this.connecting.set(name, pending);
    }
    return pending;
  }

  /** Reap downstream MCP processes that have been idle longer than `idleMs`. */
  async reapIdle(now = Date.now()): Promise<string[]> {
    const reaped: string[] = [];
    for (const [name, rec] of this.clients) {
      if (now - rec.lastUsed >= this.idleMs) {
        this.clients.delete(name);
        await rec.client.close().catch(() => {});
        reaped.push(name);
      }
    }
    return reaped;
  }

  async closeAll(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map((r) => r.client.close().catch(() => {})));
  }
}

async function defaultClientFactory(name: string, entry: RegistryMcpEntry): Promise<DownstreamClient> {
  const client = new Client({ name: `studio-gw-${name}`, version: "1.0.0" });
  if (entry.type === "http") {
    if (!entry.url) throw new Error(`MCP server ${name} has no url`);
    const headers = resolveEnvTemplates(entry.headers);
    const transport = new StreamableHTTPClientTransport(new URL(entry.url), headers ? { requestInit: { headers } } : undefined);
    await client.connect(transport);
  } else {
    if (!entry.command) throw new Error(`MCP server ${name} has no command`);
    const env = resolveEnvTemplates(entry.env) ?? {};
    const transport = new StdioClientTransport({ command: entry.command, args: entry.args ?? [], env });
    await client.connect(transport);
  }
  return client as unknown as DownstreamClient;
}

// ------------------------------------------------------------------ SQLite session_grants

function parseGrant(row: Record<string, unknown>): SessionGrant {
  return {
    token: String(row.token),
    attempt_id: (row.attempt_id as string | null) ?? null,
    thread_id: (row.thread_id as string | null) ?? null,
    department: (row.department as string | null) ?? null,
    mcps: JSON.parse(String(row.mcps || "[]")) as string[],
    allow_tools: JSON.parse(String(row.allow_tools || "[]")) as string[],
    deny_tools: JSON.parse(String(row.deny_tools || "[]")) as string[],
    approval_tools: JSON.parse(String(row.approval_tools || "[]")) as string[],
    preset: (row.preset as SessionGrant["preset"]) || "workspace-write",
    updated_at: Number(row.updated_at),
  };
}

export function createSessionGrant(
  db: DatabaseSync,
  input: {
    attemptId?: string | null;
    threadId?: string | null;
    department?: string | null;
    mcps: string[];
    allowTools?: string[];
    denyTools?: string[];
    approvalTools?: string[];
    preset?: SessionGrant["preset"];
  },
): SessionGrant {
  const token = `gw_${randomBytes(18).toString("hex")}`;
  const now = Date.now();
  db.prepare(
    `INSERT INTO session_grants (token, attempt_id, thread_id, department, mcps, allow_tools, deny_tools, approval_tools, preset, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    token,
    input.attemptId ?? null,
    input.threadId ?? null,
    input.department ?? null,
    JSON.stringify([...new Set(input.mcps)]),
    JSON.stringify(input.allowTools ?? []),
    JSON.stringify(input.denyTools ?? []),
    JSON.stringify(input.approvalTools ?? []),
    input.preset ?? "workspace-write",
    now,
  );
  return getSessionGrant(db, token)!;
}

export function getSessionGrant(db: DatabaseSync, token: string): SessionGrant | null {
  const row = db.prepare("SELECT * FROM session_grants WHERE token = ?").get(token) as Record<string, unknown> | undefined;
  return row ? parseGrant(row) : null;
}

export function getSessionGrantByAttempt(db: DatabaseSync, attemptId: string): SessionGrant | null {
  const row = db.prepare("SELECT * FROM session_grants WHERE attempt_id = ?").get(attemptId) as Record<string, unknown> | undefined;
  return row ? parseGrant(row) : null;
}

/** Hot-swap the MCP servers or tool ACLs granted to a live session without restarting its thread. */
export function updateSessionGrant(
  db: DatabaseSync,
  tokenOrAttemptId: string,
  patch: {
    mcps?: string[];
    allowTools?: string[];
    denyTools?: string[];
    approvalTools?: string[];
    preset?: SessionGrant["preset"];
    threadId?: string | null;
  },
): SessionGrant {
  const existing = getSessionGrant(db, tokenOrAttemptId) ?? getSessionGrantByAttempt(db, tokenOrAttemptId);
  if (!existing) throw new Error(`no session grant for ${tokenOrAttemptId}`);
  const next = {
    mcps: patch.mcps ? [...new Set(patch.mcps)] : existing.mcps,
    allow_tools: patch.allowTools ?? existing.allow_tools,
    deny_tools: patch.denyTools ?? existing.deny_tools,
    approval_tools: patch.approvalTools ?? existing.approval_tools,
    preset: patch.preset ?? existing.preset,
    thread_id: patch.threadId !== undefined ? patch.threadId : existing.thread_id,
    updated_at: Date.now(),
  };
  db.prepare(
    `UPDATE session_grants
     SET mcps = ?, allow_tools = ?, deny_tools = ?, approval_tools = ?, preset = ?, thread_id = ?, updated_at = ?
     WHERE token = ?`,
  ).run(
    JSON.stringify(next.mcps),
    JSON.stringify(next.allow_tools),
    JSON.stringify(next.deny_tools),
    JSON.stringify(next.approval_tools),
    next.preset,
    next.thread_id,
    next.updated_at,
    existing.token,
  );
  return getSessionGrant(db, existing.token)!;
}

// ------------------------------------------------------------------ Gateway MCP server

function matchesPattern(name: string, patterns: string[]): boolean {
  return patterns.some((p) => {
    if (p === "*") return true;
    if (p.endsWith("*")) return name.startsWith(p.slice(0, -1));
    return name === p;
  });
}

function splitTool(qualified: string): { server: string; tool: string } {
  const idx = qualified.indexOf("__");
  if (idx <= 0 || idx === qualified.length - 2) throw new Error(`tool must be "<server>__<tool>", got "${qualified}"`);
  return { server: qualified.slice(0, idx), tool: qualified.slice(idx + 2) };
}

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export function createGatewayServer(
  db: DatabaseSync,
  token: string,
  getRegistry: () => Promise<McpRegistry>,
  pool: McpPool,
): McpServer {
  const server = new McpServer({ name: "studio-gw", version: "1.0.0" });

  const loadGrant = () => {
    const g = getSessionGrant(db, token);
    if (!g) throw new Error("session grant expired or revoked");
    if (g.attempt_id) {
      const active = db.prepare("UPDATE attempts SET gateway_seen_at = ? WHERE id = ? AND gateway_token = ? AND state IN ('preparing','running','awaiting_input')").run(Date.now(), g.attempt_id, token);
      if (!active.changes) throw new Error("This task is no longer active");
    }
    return g;
  };

  server.registerTool(
    "kit_tools_list",
    {
      description:
        "List tools from the MCP servers currently granted to this task. Call this when starting a task or after new tools are attached.",
      inputSchema: { filter: z.string().optional().describe("Optional substring filter on server/tool name or description") },
      annotations: { readOnlyHint: true },
    },
    async ({ filter }) => {
      const grant = loadGrant();
      if (!grant.mcps.length) return text("No MCP servers are currently granted to this task.");
      const reg = await getRegistry();
      const needle = filter?.toLowerCase();
      const lines: string[] = [];
      for (const name of grant.mcps) {
        const entry = reg[name];
        if (!entry) {
          lines.push(`[${name}] (missing from Hub MCP registry)`);
          continue;
        }
        try {
          const client = await pool.get(name, entry, grant.attempt_id);
          const { tools } = await client.listTools();
          for (const t of tools) {
            const q = `${name}__${t.name}`;
            if (matchesPattern(q, grant.deny_tools)) continue;
            if (grant.allow_tools.length && !matchesPattern(q, grant.allow_tools)) continue;
            if (grant.preset === "read-only" && t.annotations?.readOnlyHint !== true) continue;
            const desc = (t.description ?? "").replace(/\s+/g, " ").slice(0, 140);
            if (needle && !q.toLowerCase().includes(needle) && !desc.toLowerCase().includes(needle)) continue;
            const tag = entry.risk === "L2" || matchesPattern(q, grant.approval_tools) ? " [L2 approval required]" : "";
            lines.push(`- ${q}${tag}${desc ? `: ${desc}` : ""}`);
          }
        } catch (e) {
          lines.push(`[${name}] unavailable: ${(e as Error).message}`);
        }
      }
      return text(lines.length ? lines.join("\n") : "No matching tools currently available.");
    },
  );

  server.registerTool(
    "kit_tool_help",
    {
      description: "Fetch the full JSON input schema for one tool returned by kit_tools_list before calling it.",
      inputSchema: { tool: z.string().describe('Qualified tool name: "<server>__<tool>"') },
      annotations: { readOnlyHint: true },
    },
    async ({ tool: qualified }) => {
      const grant = loadGrant();
      const { server: serverName, tool: toolName } = splitTool(qualified);
      if (!grant.mcps.includes(serverName)) return text(`MCP server "${serverName}" is not granted to this task.`, true);
      if (matchesPattern(qualified, grant.deny_tools) || (grant.allow_tools.length && !matchesPattern(qualified, grant.allow_tools)))
        return text("Tool is outside this task's policy.", true);
      const entry = (await getRegistry())[serverName];
      if (!entry) return text(`MCP server "${serverName}" is not in the Hub registry.`, true);
      const client = await pool.get(serverName, entry, grant.attempt_id);
      const { tools } = await client.listTools();
      const found = tools.find((t) => t.name === toolName);
      if (!found || (grant.preset === "read-only" && found.annotations?.readOnlyHint !== true)) return text(`Tool "${qualified}" not found.`, true);
      return text(JSON.stringify({ tool: qualified, description: found.description ?? "", inputSchema: found.inputSchema ?? {} }, null, 2));
    },
  );

  server.registerTool(
    "kit_tool_call",
    {
      description: "Invoke a tool from a granted MCP server. Use kit_tools_list and kit_tool_help first to verify name and arguments.",
      inputSchema: {
        tool: z.string().describe('Qualified tool name: "<server>__<tool>"'),
        arguments: z.record(z.string(), z.unknown()).optional(),
      },
      annotations: { readOnlyHint: false },
    },
    async ({ tool: qualified, arguments: args }) => {
      const grant = loadGrant();
      const { server: serverName, tool: toolName } = splitTool(qualified);
      if (!grant.mcps.includes(serverName)) return text(`Blocked: MCP server "${serverName}" is not granted to this task.`, true);
      if (matchesPattern(qualified, grant.deny_tools)) return text(`Blocked by deny policy: "${qualified}".`, true);
      if (grant.allow_tools.length && !matchesPattern(qualified, grant.allow_tools)) {
        return text(`Blocked: "${qualified}" is not in this task's allow_tools list.`, true);
      }
      const entry = (await getRegistry())[serverName];
      if (!entry) return text(`MCP server "${serverName}" is not configured in Hub registry.`, true);
      if (entry.risk === "L2" || matchesPattern(qualified, grant.approval_tools)) {
        return text(`Approval required (L2): "${qualified}" has external or high-risk side effects and cannot run autonomously.`, true);
      }
      const client = await pool.get(serverName, entry, grant.attempt_id);
      if (grant.preset === "read-only") {
        const { tools } = await client.listTools();
        const meta = tools.find((t) => t.name === toolName);
        if (meta?.annotations?.readOnlyHint !== true) {
          return text(`Blocked: "${qualified}" is not read-only and this session has preset "read-only".`, true);
        }
      }
      const current = loadGrant();
      if (JSON.stringify(current) !== JSON.stringify(grant)) return text("Task permissions changed. List tools again.", true);
      const res = await client.callTool({ name: toolName, arguments: args ?? {} });
      const raw = (res.content ?? []).map((c) => c.text ?? JSON.stringify(c)).join("\n");
      const bounded = raw.length > MAX_OUTPUT_CHARS ? `${raw.slice(0, MAX_OUTPUT_CHARS)}\n…[truncated ${raw.length - MAX_OUTPUT_CHARS} chars]` : raw;
      return text(bounded || "(ok)", Boolean(res.isError));
    },
  );

  return server;
}

export async function handleGatewayMcp(
  db: DatabaseSync,
  getRegistry: () => Promise<McpRegistry>,
  pool: McpPool,
  token: string,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
) {
  if (req.headers.origin) {
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "browser origin refused" }));
    return;
  }
  const grant = getSessionGrant(db, token);
  if (!grant) {
    res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "invalid gateway token" }));
    return;
  }
  const server = createGatewayServer(db, token, getRegistry, pool);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
