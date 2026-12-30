import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Hub, type UsageReport } from "../src/hub.ts";
import { toExecutionState } from "../src/t3Worker.ts";
import { Vault } from "../src/vault.ts";
import type { LaunchRequest } from "../src/dispatch.ts";

const ROOT = join(import.meta.dirname, "../../..");

const makeUsage = (usedPercent: number): UsageReport => [
  {
    harness: "claude",
    worker: "local",
    plan: "local",
    label: "Claude Code",
    color: "#D97757",
    checkedAt: new Date().toISOString(),
    windows: [{ label: "Session", kind: "session", usedPercent, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
  },
];

async function makeHub(initialUsage: UsageReport) {
  const dir = mkdtempSync(join(tmpdir(), "studio-p2-"));
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const launched: LaunchRequest[] = [];
  const sent: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const interrupted: string[] = [];
  let usage = initialUsage;
  const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
  hub.workers.set("local", {
    name: "local",
    local: true,
    url: "http://localhost:3773/mcp",
    models: { claudeAgent: ["claude-sonnet-5-5"] },
    t3: {
      call: async (tool: string, args: Record<string, unknown>) => {
        sent.push({ tool, args });
        if (tool === "t3_project_list") return { projects: [{ id: "p1" }], nextCursor: null };
        if (tool === "t3_thread_read") return { thread: { status: "running", updatedAt: new Date().toISOString() }, items: [] };
        return { ok: true };
      },
    } as never,
  });
  hub.dispatcher["workers"].local = {
    launch: async (req) => {
      launched.push(req);
      return { threadId: `th-${launched.length}` };
    },
    observe: async () => ({ state: "running", seq: 1 }),
    findByMarker: async () => [],
    interrupt: async (tid) => {
      interrupted.push(tid);
    },
  };
  hub.usage = async () => usage;
  return { hub, launched, sent, interrupted, setUsage: (u: UsageReport) => (usage = u) };
}

test("P2: soft 75% reserve pauses new background jobs, allows interactive jobs, and nudges running background tasks once to wrap up", async () => {
  const { hub, launched, sent, setUsage } = await makeHub(makeUsage(78));
  hub.policy.backgroundReservePercent = 75;

  // At 78% usage: background job is held at reserve, interactive job still launches!
  const bg = await hub.startJob({ worker: "local", project: "p1", role: "engineer", title: "BG task", brief: "Research", background: true, workspace: "root" });
  const fg = await hub.startJob({ worker: "local", project: "p1", role: "engineer", title: "FG task", brief: "Interactive", background: false, workspace: "root" });
  await new Promise((r) => setTimeout(r, 25));
  await hub.launchQueued();
  assert.equal(hub.dispatcher.get(bg.attemptId).state, "queued", "background job pauses at >=75%");
  assert.equal(hub.dispatcher.get(fg.attemptId).state, "running", "interactive job runs under 100%");

  // Seed an already-running background attempt and verify graceful wrap-up steer fires ONCE (not hard-killed)
  const runJob = hub.dispatcher.createJob({ project: "p1", title: "Active BG", brief: "Work" });
  const runAtt = hub.dispatcher.createAttempt(runJob, "local", { role: "engineer", kits: [], provider: "claude", model: "claude-sonnet-5-5", snapshot: "s" });
  hub.db.prepare("UPDATE attempts SET state = 'running', thread_id = 'th-bg-active', background = 1 WHERE id = ?").run(runAtt);

  await hub.enforceReserveAndBudgets();
  await hub.enforceReserveAndBudgets(); // second pass must NOT re-send
  const nudges = sent.filter((s) => s.tool === "t3_thread_send" && s.args.threadId === "th-bg-active");
  assert.equal(nudges.length, 1, "wrap-up nudge must fire exactly once");
  assert.equal(nudges[0]!.args.mode, "steer");
  assert.match(String(nudges[0]!.args.message), /75%/);
  assert.match(String(nudges[0]!.args.message), /Handoff/i);
  assert.equal(hub.dispatcher.get(runAtt).state, "running", "agent gets wiggle room to wrap up cleanly instead of hard kill");

  // Simulate the nudged background job wrapping up cleanly, then usage drops below 75% -> held background job releases
  hub.db.prepare("UPDATE attempts SET state = 'result_available' WHERE id = ?").run(runAtt);
  setUsage(makeUsage(40));
  await hub.launchQueued();
  assert.equal(hub.dispatcher.get(bg.attemptId).state, "running");
  assert.equal(launched.length, 2);
  hub.db.close();
});

test("P2: concurrency caps and wall-clock circuit breaker prevent runaway execution", async () => {
  const { hub, launched, interrupted } = await makeHub(makeUsage(10));
  hub.policy.maxGlobalConcurrent = 1;
  const a1 = await hub.startJob({ worker: "local", project: "p1", role: "engineer", title: "One", brief: "1", workspace: "root" });
  const a2 = await hub.startJob({ worker: "local", project: "p1", role: "engineer", title: "Two", brief: "2", workspace: "root" });
  await new Promise((r) => setTimeout(r, 25));
  await hub.launchQueued();
  assert.equal(launched.length, 1, "maxGlobalConcurrent=1 must hold the second job");
  assert.equal(hub.dispatcher.get(a1.attemptId).state, "running");
  assert.equal(hub.dispatcher.get(a2.attemptId).state, "queued");

  // Trip wall-clock circuit breaker on a1
  hub.db.prepare("UPDATE attempts SET launch_sent_at = ?, max_wall_clock_ms = 1000 WHERE id = ?").run(Date.now() - 5000, a1.attemptId);
  await hub.enforceReserveAndBudgets();
  assert.equal(interrupted.length, 1, "circuit breaker must interrupt overdue thread");
  assert.equal(hub.dispatcher.get(a1.attemptId).cancel_requested, 1);
  hub.db.close();
});

test("P2: SQLite Task DAG promotes dependencies, gates L2 to Inbox, and auto-completes L0", async () => {
  const { hub } = await makeHub(makeUsage(10));
  const t1 = hub.tasks.create({ worker: "local", project: "p1", title: "Research market", brief: "Audit competitors", autonomyTier: "L0", deliverableType: "vault_doc" });
  const t2 = hub.tasks.create({ worker: "local", project: "p1", title: "Draft campaign", brief: "Write copy", dependsOn: [t1.id], autonomyTier: "L1", deliverableType: "vault_doc" });
  const t3 = hub.tasks.create({ worker: "local", project: "p1", title: "Publish ads", brief: "Launch spend", autonomyTier: "L2" });

  assert.equal(t1.status, "ready");
  assert.equal(t2.status, "backlog");
  assert.equal(t3.status, "ready");

  await hub.scheduleReadyTasks();
  // t1 started, t3 waits for approval (L2 never auto-launches), t2 still waiting on t1
  assert.equal(hub.tasks.get(t1.id).status, "running");
  assert.equal(hub.tasks.get(t2.id).status, "backlog");
  assert.equal(hub.tasks.get(t3.id).status, "proposed");
  // Once approved it can start like any other task.
  assert.equal(hub.tasks.approve(t3.id).status, "ready");

  // Complete t1's attempt -> L0 auto-marks done -> t2 promotes to ready!
  const t1Att = hub.tasks.get(t1.id).attempt_id!;
  hub.db.prepare("UPDATE attempts SET state = 'result_available' WHERE id = ?").run(t1Att);
  hub.tasks.syncFromAttempts();
  assert.equal(hub.tasks.get(t1.id).status, "done");
  assert.equal(hub.tasks.get(t2.id).status, "ready");

  const inbox = hub.tasks.inbox();
  assert.ok(inbox.done.tasks.some((x) => x.id === t1.id));
  hub.db.close();
});

test("P2: rate-limit errors map to capacity_paused and auto-resume once capacity returns", async () => {
  assert.equal(toExecutionState("failed", "Anthropic rate limit exceeded (429)"), "capacity_paused");
  assert.equal(toExecutionState("failed", "SyntaxError in file.ts"), "failed");

  const { hub, sent } = await makeHub(makeUsage(20));
  const j = hub.dispatcher.createJob({ project: "p1", title: "Paused job", brief: "Work" });
  const a = hub.dispatcher.createAttempt(j, "local", { role: "engineer", kits: [], provider: "claude", model: "claude-sonnet-5-5", snapshot: "s" });
  hub.db.prepare("UPDATE attempts SET state = 'capacity_paused', thread_id = 'th-paused', background = 1 WHERE id = ?").run(a);

  await hub.enforceReserveAndBudgets();
  assert.equal(hub.dispatcher.get(a).state, "running", "capacity_paused attempt should auto-resume under 75%");
  assert.ok(sent.some((s) => s.tool === "t3_thread_send" && s.args.threadId === "th-paused"));
  hub.db.close();
});
