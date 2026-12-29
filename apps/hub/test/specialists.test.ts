import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Dispatcher } from "../src/dispatch.ts";
import { Hub } from "../src/hub.ts";
import { Vault } from "../src/vault.ts";
import { Watch } from "../src/watch.ts";
import { t3WorkerPort } from "../src/t3Worker.ts";
import type { T3Worker } from "@studio/t3-bridge";
import { McpPool, getSessionGrantByAttempt } from "../src/mcpGateway.ts";

const root = join(import.meta.dirname, "../../..");

test("two agents on the same harness receive only their own files before first send", async () => {
  const home = mkdtempSync(join(tmpdir(), "studio-specialists-"));
  const db = openDb(join(home, "hub.db"));
  const vault = new Vault(join(home, "vault"));
  await vault.init();
  const hub = new Hub(db, { home, roles: join(root, "roles"), kits: join(root, "kits") }, vault);
  hub.gatewayBaseUrl = "http://localhost:4600";
  await assert.rejects(hub.preview({ role: "blender-artist" }), /Missing MCP/);
  await hub.registerMcp("blender", { type: "stdio", command: "unused", env: { TOKEN: "hidden" } });
  const folder = join(home, "skills", "mesh-check");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "SKILL.md"), "---\nname: mesh-check\n---\nInspect mesh");
  const worktrees = ["model", "general"].map(n => join(home, n));
  for (const folder of worktrees) execFileSync("git", ["init", "-q", folder], { windowsHide: true });
  let sent = 0;
  const worker = { call: async (op: string, args: Record<string, string>) => {
    if (op === "t3_project_list") return { projects: [{ id: "model" }, { id: "general" }] };
    if (op === "t3_thread_launch") {
      assert.equal(args.message, undefined);
      return { threadId: args.projectId };
    }
    if (op === "t3_thread_read") return { thread: { worktreePath: join(home, args.threadId!), updatedAt: new Date().toISOString() }, items: [] };
    if (op === "t3_thread_send") {
      const path = join(home, args.threadId!);
      const specialist = args.threadId === "model";
      assert.equal(existsSync(join(path, ".claude/skills/blender-modeling/SKILL.md")), specialist);
      assert.equal(existsSync(join(path, ".mcp.json")), specialist);
      assert.ok(existsSync(join(path, ".claude/rules/studio-role.md")));
      sent++;
      return {};
    }
    return {};
  }} as unknown as T3Worker;
  hub.workers.set("local", { name: "local", local: true, url: "http://localhost:3773/mcp", models: { claudeAgent: ["m"] }, t3: worker });
  hub.dispatcher["workers"].local = t3WorkerPort(worker);
  hub.usage = async () => [];
  const base = { worker: "local", runtime: "claude", from: "template", soul: { kind: "role" } } as const;
  const member = await hub.hire({ ...base, displayName: "Gio", role: "blender-artist" });
  assert.ok(member.kits.includes("blender"));
  const custom = await hub.hire({ ...base, displayName: "Kai", role: "worker", skills: ["mesh-check"], mcp: ["studio/blender"] });
  const preview = await hub.preview({ staff: custom.name });
  assert.ok(preview.skills.includes("mesh-check"));
  assert.deepEqual(preview.mcps, ["blender"]);
  const input = { worker: "local", project: "model", staff: member.name, title: "asset", brief: "model" };
  await assert.rejects(hub.startJob({ ...input, workspace: "root" }), /worktree/);
  hub.launchesPaused = true;
  const artist = await hub.startJob(input);
  const other = await hub.startJob({ worker: "local", project: "general", role: "worker", title: "work", brief: "general" });
  const pending: Promise<unknown>[] = [];
  const launch = hub.dispatcher.launch.bind(hub.dispatcher);
  hub.dispatcher.launch = (...args) => {
    const task = launch(...args);
    pending.push(task);
    return task;
  };
  hub.launchesPaused = false;
  await hub.launchQueued();
  await Promise.all(pending);
  for (const a of [artist, other]) assert.ok(hub.dispatcher.get(a.attemptId).thread_id, hub.dispatcher.get(a.attemptId).error ?? "no thread");
  assert.equal(sent, 2);
  const grant = getSessionGrantByAttempt(db, artist.attemptId)!;
  assert.deepEqual(grant.mcps, ["blender"]);
  assert.equal(getSessionGrantByAttempt(db, other.attemptId), null);
  const config = readFileSync(join(home, "model/.mcp.json"), "utf8");
  assert.ok(config.includes(grant.token));
  assert.ok(!config.includes("hidden"));
  db.prepare("UPDATE attempts SET memory_brief = 'PRIVATE_BRIEF'").run();
  const responses = JSON.stringify([await hub.state(), await hub.attempt(artist.attemptId)]);
  assert.ok(!responses.includes(grant.token) && !responses.includes("PRIVATE_BRIEF"));
  db.close();
});

test("watch is paginated, opt-in, read-only until reply, and keeps sessions apart", async () => {
  const db = openDb(":memory:");
  const watch = new Watch(db);
  let status = "running";
  const sends: string[] = [];
  const worker = { listTools: async () => [{ name: "t3_thread_send", inputSchema: { properties: { mode: { enum: ["steer"] } } } }], call: async (op: string, args: any) => {
    if (op === "t3_thread_list") return { threads: [{ threadId: "t" + args.cursor, title: "Same", status }], nextCursor: args.cursor ? null : 1 };
    if (op === "t3_thread_read") return { thread: { threadId: args.threadId, status }, items: [] };
    if (op === "t3_thread_send") sends.push(args.threadId + ":" + (args.mode ?? "follow-up"));
    else throw new Error(op);
  }} as unknown as T3Worker;
  watch.set("box","p",true);
  await watch.scan("box","p",worker);
  assert.equal(watch.list().length, 2);
  const id = watch.list()[1]!.id;
  await assert.rejects(watch.detail(id, () => worker, "busy"), /cannot accept/);
  await watch.scan("box","p");
  assert.ok(watch.list().every(s => s.stale));
  await assert.rejects(watch.detail(id, () => worker, "offline"), /unavailable/);
  await watch.scan("box","p",worker);
  assert.deepEqual(sends, []);
  assert.ok((await watch.detail(id, () => worker)).canSteer);
  await watch.steer(id, () => worker, "adjust");
  status = "completed";
  await assert.rejects(watch.steer(id, () => worker, "late"), /no longer running/);
  await watch.scan("box","p",worker);
  await watch.detail(id, () => worker, "continue");
  assert.deepEqual(sends, ["t1:steer", "t1:follow-up"]);
  db.prepare("INSERT INTO chats (id, worker, project, thread_id, title, created_at) VALUES ('chat','box','p','t1','chat',0)").run();
  assert.equal(watch.list().find(s => s.id === id)?.chatId, "chat");
  await assert.rejects(watch.detail(id, () => worker, "duplicate"), /unavailable/);
  watch.set("box","p",false);
  assert.equal(watch.list().length,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs").get()!.n,0);
  db.close();
});

test("external session feeds are read-only and fail stale", async () => {
  const db = openDb(":memory:");
  const watch = new Watch(db);
  const home = mkdtempSync(join(tmpdir(),"studio-feed-"));
  const file = join(home,"sessions.json");
  writeFileSync(file, JSON.stringify([{ source: "Demo", id: "one", project: "p", title: "QA", status: "running", observedAt: Date.now() }]));
  assert.ok(await watch.readFeed(home));
  await assert.rejects(watch.detail(watch.list()[0]!.id, () => { throw new Error("unexpected"); }, "send"), /read-only/);
  writeFileSync(file, "{");
  assert.equal(await watch.readFeed(home),false);
  assert.ok(watch.list()[0]!.stale);
  db.close();
});

test("stateful MCP clients stay scoped to one attempt", async () => {
  const pool = new McpPool({ factory: async () => ({
    listTools: async () => ({ tools: [] }), callTool: async () => ({}), close: async () => {},
  }) });
  const entry = { type: "stdio", command: "unused" } as const;
  const a = await pool.get("blender", entry, "a");
  assert.equal(a, await pool.get("blender", entry, "a"));
  assert.notEqual(a, await pool.get("blender", entry, "b"));
  await pool.closeAll();
});

test("kit delivery errors are terminal and never send the first message", async () => {
  const db = openDb(":memory:");
  const calls: string[] = [];
  const t3 = { call: async (tool: string) => {
    calls.push(tool);
    return tool === "t3_thread_launch" ? { threadId: "idle" } : { thread: { worktreePath: "fixture" } };
  }} as unknown as T3Worker;
  const dispatcher = new Dispatcher(db, { workers: { local: t3WorkerPort(t3) } });
  const job = dispatcher.createJob({ project: "p", title: "blocked", brief: "work" });
  const id = dispatcher.createAttempt(job, "local");
  const result = await dispatcher.launch(id, { prepare: async () => { throw new Error("tracked skill"); } });
  assert.equal(result.state, "failed");
  assert.match(result.error!, /tracked skill/);
  await dispatcher.reconcile(id);
  assert.deepEqual(calls, ["t3_thread_launch", "t3_thread_read"]);
  db.close();
});
