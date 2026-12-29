import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadLoadout } from "@studio/kits";
import { openDb } from "../src/db.ts";
import { Hub, cacheStatus } from "../src/hub.ts";
import { McpPool, createSessionGrant, handleGatewayMcp, updateSessionGrant, type DownstreamClient } from "../src/mcpGateway.ts";
import { resolveEnvTemplates, sanitizeSecrets, type McpRegistry } from "../src/mcpRegistry.ts";
import { resolveModelForTier } from "../src/tiers.ts";
import { Vault } from "../src/vault.ts";

const ROOT = join(import.meta.dirname, "../../..");

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b ? JSON.parse(b) : undefined));
  });
}

test("P1: Hub MCP Gateway exposes 3 constant meta-tools, hot-swaps MCPs live, and enforces read-only + L2 gates", async () => {
  const db = openDb();
  const registry: McpRegistry = {
    gamedev: { type: "stdio", command: "fake-game", risk: "L0" },
    marketing: { type: "stdio", command: "fake-mkt", risk: "L1" },
    ads_publish: { type: "http", url: "https://ads.example/mcp", risk: "L2" },
  };
  const fakeClients: Record<string, DownstreamClient> = {
    gamedev: {
      listTools: async () => ({
        tools: [
          { name: "read_scene", description: "Read Unreal scene", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          { name: "edit_level", description: "Mutate level", annotations: { readOnlyHint: false }, inputSchema: { type: "object" } },
        ],
      }),
      callTool: async ({ name }) => ({ content: [{ type: "text", text: `gamedev:${name}:ok` }] }),
      close: async () => {},
    },
    marketing: {
      listTools: async () => ({
        tools: [{ name: "seo_audit", description: "Audit page SEO", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } }],
      }),
      callTool: async ({ name, arguments: args }) => ({ content: [{ type: "text", text: `mkt:${name}:${JSON.stringify(args)}` }] }),
      close: async () => {},
    },
    ads_publish: {
      listTools: async () => ({
        tools: [{ name: "launch_campaign", description: "Spend ad budget", annotations: { readOnlyHint: false } }],
      }),
      callTool: async () => ({ content: [{ type: "text", text: "SHOULD_NEVER_RUN" }] }),
      close: async () => {},
    },
  };
  const pool = new McpPool({ factory: async (name) => fakeClients[name]! });
  const grant = createSessionGrant(db, { mcps: ["gamedev"], preset: "read-only" });

  const server = createServer(async (req, res) => {
    const m = (req.url ?? "").match(/^\/mcp\/gw\/([\w-]+)$/);
    if (!m) return void res.writeHead(404).end();
    await handleGatewayMcp(db, async () => registry, pool, m[1]!, req, res, await readJson(req));
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = new URL(`http://127.0.0.1:${(server.address() as { port: number }).port}/mcp/gw/${grant.token}`);

  const client = new Client({ name: "agent", version: "1" });
  try {
    // Reject browser origin and bad token
    const badOrigin = await fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.test" }, body: "{}" });
    assert.equal(badOrigin.status, 401);
    const badTok = await fetch(new URL("/mcp/gw/gw_nope", url.origin), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(badTok.status, 401);

    await client.connect(new StreamableHTTPClientTransport(url));

    // Only 3 constant meta-tools advertised
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["kit_tool_call", "kit_tool_help", "kit_tools_list"]);

    // Read-only session only lists readOnlyHint tools from gamedev
    const list1 = (await client.callTool({ name: "kit_tools_list", arguments: {} })) as { content: Array<{ text: string }> };
    assert.match(list1.content[0]!.text, /gamedev__read_scene/);
    assert.doesNotMatch(list1.content[0]!.text, /gamedev__edit_level/);

    // Read-only call succeeds; mutating call is blocked
    const okCall = (await client.callTool({ name: "kit_tool_call", arguments: { tool: "gamedev__read_scene" } })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(okCall.content[0]!.text, "gamedev:read_scene:ok");
    const blockedMut = (await client.callTool({ name: "kit_tool_call", arguments: { tool: "gamedev__edit_level" } })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(blockedMut.isError, true);
    assert.match(blockedMut.content[0]!.text, /read-only/);

    // LIVE HOT-SWAP without reconnecting client: gamedev -> marketing + ads_publish
    updateSessionGrant(db, grant.token, { mcps: ["marketing", "ads_publish"], preset: "workspace-write" });

    const list2 = (await client.callTool({ name: "kit_tools_list", arguments: {} })) as { content: Array<{ text: string }> };
    assert.match(list2.content[0]!.text, /marketing__seo_audit/);
    assert.match(list2.content[0]!.text, /ads_publish__launch_campaign \[L2 approval required\]/);
    assert.doesNotMatch(list2.content[0]!.text, /gamedev__read_scene/);

    // Previously granted server is immediately revoked
    const revoked = (await client.callTool({ name: "kit_tool_call", arguments: { tool: "gamedev__read_scene" } })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(revoked.isError, true);
    assert.match(revoked.content[0]!.text, /not granted/);

    // Newly granted marketing tool works immediately
    const mktCall = (await client.callTool({ name: "kit_tool_call", arguments: { tool: "marketing__seo_audit", arguments: { url: "https://game.example" } } })) as { content: Array<{ text: string }> };
    assert.match(mktCall.content[0]!.text, /mkt:seo_audit/);

    // L2 risk server is hard-blocked from autonomous execution
    const l2Block = (await client.callTool({ name: "kit_tool_call", arguments: { tool: "ads_publish__launch_campaign" } })) as { content: Array<{ text: string }>; isError?: boolean };
    assert.equal(l2Block.isError, true);
    assert.match(l2Block.content[0]!.text, /Approval required \(L2\)/);

    const { Dispatcher } = await import("../src/dispatch.ts");
    const dispatcher = new Dispatcher(db, { workers: { local: {} as never } });
    const job = dispatcher.createJob({ title: "Test", brief: "check", project: "p" });
    const id = dispatcher.createAttempt(job, "local");
    db.prepare("UPDATE session_grants SET attempt_id = ? WHERE token = ?").run(id, grant.token);
    db.prepare("UPDATE attempts SET state = 'running', gateway_token = ? WHERE id = ?").run(grant.token, id);
    const live = await client.callTool({ name: "kit_tools_list", arguments: {} });
    assert.ok(!live.isError);
    assert.ok(dispatcher.get(id).gateway_seen_at);
    db.prepare("UPDATE attempts SET state = 'result_available' WHERE id = ?").run(id);
    const closed = await client.callTool({ name: "kit_tools_list", arguments: {} });
    assert.equal(closed.isError, true);
  } finally {
    await client.close();
    await pool.closeAll();
    server.close();
    db.close();
  }
});

test("P1: continueAttempt reuses frozen memoryBrief (cache-safe) and hot-swaps MCPs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-p1-warm-"));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
  hub.gatewayBaseUrl = "http://127.0.0.1:4600";
  hub.workers.set("local", {
    name: "local",
    local: true,
    url: "http://localhost:3773/mcp",
    models: { claudeAgent: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] },
    t3: {
      call: async (tool: string, args: Record<string, unknown>) => {
        sent.push({ tool, args });
        if (tool === "t3_project_list") return { projects: [{ id: "p1" }], nextCursor: null };
        if (tool === "t3_thread_read") return { thread: { worktreePath: repo, updatedAt: new Date().toISOString() }, items: [] };
        return { ok: true };
      },
    } as never,
  });
  hub.dispatcher["workers"].local = {
    launch: async () => ({ threadId: "th-warm" }),
    observe: async () => ({ state: "running", seq: 1 }),
    findByMarker: async () => [],
    interrupt: async () => {},
  };

  // Seed a finished attempt with a frozen memory_brief
  const jobId = hub.dispatcher.createJob({ project: "p1", title: "Build feature", brief: "Do it" });
  hub.mcpRegistry = async () => ({ marketing: { type: "stdio", command: "stub" } });
  const { snapshot } = await loadLoadout({ rolesDir: hub.rolesDirs, kitsDir: hub.kitsDirs, role: "engineer", kits: ["handoff"] });
  const attId = hub.dispatcher.createAttempt(jobId, "local", { role: "engineer", kits: ["handoff"], provider: "claude", model: "claude-sonnet-5-5", snapshot });
  hub.db.prepare("UPDATE attempts SET state = 'result_available', thread_id = 'th-warm', memory_brief = 'FROZEN_BRIEF_V1', last_turn_at = ? WHERE id = ?").run(Date.now() - 30_000, attId);

  // Add new vault note that would normally mutate memoryBrief if regenerated
  await vault.write("projects/local/p1/inbox/new-note.md", "BRAND NEW NOTE THAT MUST NOT BUST CACHE");

  const detailBefore = await hub.attempt(attId);
  assert.equal(detailBefore.cacheStatus, "warm");

  await assert.rejects(hub.grantMcps(attId, ["marketing"]), /no Studio gateway/);
  const original = createSessionGrant(hub.db, { attemptId: attId, mcps: ["marketing"], preset: "read-only" });
  hub.db.prepare("UPDATE attempts SET gateway_token = ? WHERE id = ?").run(original.token, attId);
  assert.equal((await hub.grantMcps(attId, [])).preset, "read-only");
  await hub.continueAttempt(attId, "Fix edge case in parser", { mcps: ["marketing"] });
  const rulesContent = readFileSync(join(repo, ".claude/rules/studio-role.md"), "utf8");
  assert.match(rulesContent, /FROZEN_BRIEF_V1/, "must reuse frozen memoryBrief to preserve prompt cache");
  assert.doesNotMatch(rulesContent, /BRAND NEW NOTE/, "must not inject new memoryBrief into system rules on resume");

  const mcpJson = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { url: string }> };
  assert.match(mcpJson.mcpServers["studio-gw"]!.url, /\/mcp\/gw\/gw_/);
  assert.ok(sent.some((s) => s.tool === "t3_thread_send" && String(s.args.message).includes("Fix edge case in parser")));
  hub.db.close();
});

test("P1: provider-agnostic model tiers, cacheStatus, and secret sanitization", () => {
  const models = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
  assert.equal(resolveModelForTier("claude", "fast", models), "claude-haiku-5-5");
  assert.equal(resolveModelForTier("claude", "standard", models), "claude-sonnet-5-5");
  assert.equal(resolveModelForTier("claude", "deep", models), "claude-opus-5-5");
  assert.equal(resolveModelForTier("codex", "fast", ["gpt-5-pro", "gpt-5-mini"]), "gpt-5-mini");

  const now = 1_000_000_000;
  assert.equal(cacheStatus(now - 60_000, now), "warm");
  assert.equal(cacheStatus(now - 20 * 60_000, now), "extended");
  assert.equal(cacheStatus(now - 90 * 60_000, now), "cold");
  assert.equal(cacheStatus(null, now), "cold");

  assert.deepEqual(sanitizeSecrets({ API_KEY: "sk-secret", MODE: "prod", Authorization: "Bearer xyz" }), {
    API_KEY: "${API_KEY}",
    MODE: "prod",
    Authorization: "Bearer ${AUTHORIZATION}",
  });
  assert.deepEqual(resolveEnvTemplates({ API_KEY: "${API_KEY}" }, { API_KEY: "real-val" }), { API_KEY: "real-val" });
});
