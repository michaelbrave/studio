import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Hub } from "../src/hub.ts";
import { t3WorkerPort } from "../src/t3Worker.ts";
import { loadAttemptTokens, saveAttemptTokens, summarizeFullTokens, tokenBreakdown } from "../src/tokens.ts";
import { Vault } from "../src/vault.ts";
import type { LaunchRequest } from "../src/dispatch.ts";

const ROOT = join(import.meta.dirname, "../../..");

test("P0: pending_launches round-trip preserves kit skills (fixes Map JSON serialization bug) and forwards effort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-p0-queue-"));
  const repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const launched: LaunchRequest[] = [];
  const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
  hub.workers.set("local", {
    name: "local",
    local: true,
    url: "http://localhost:3773/mcp",
    models: { claudeAgent: ["claude-sonnet-5-5"] },
    t3: { call: async () => ({ projects: [{ id: "p1" }], nextCursor: null }) } as never,
  });
  let resolveLaunch!: () => void;
  const launchDone = new Promise<void>((r) => (resolveLaunch = r));
  hub.dispatcher["workers"].local = {
    launch: async (req) => {
      launched.push(req);
      if (req.prepare) await req.prepare(repo);
      resolveLaunch();
      return { threadId: "t-1" };
    },
    observe: async () => ({ state: "running", seq: 1 }),
    findByMarker: async () => [],
    interrupt: async () => {},
  };
  hub.usage = async () => [];

  const { jobId } = await hub.startJob({
    worker: "local",
    project: "p1",
    role: "critic",
    provider: "claude",
    title: "Review diff",
    brief: "Check it",
  });
  await launchDone;
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.effort, "low", "critic effort should be forwarded from role.yaml");
  assert.ok(existsSync(join(repo, ".claude/skills/handoff-report/SKILL.md")), "skill file must be written after SQLite round-trip");
  assert.ok(existsSync(join(repo, ".claude/skills/review-checklist/SKILL.md")));
  const job = hub.db.prepare("SELECT auto_review FROM jobs WHERE id = ?").get(jobId) as { auto_review: number };
  assert.equal(job.auto_review, 0, "auto_review defaults to off");

  // Opt-in autoReview: true still sets auto_review = 1.
  hub.launchesPaused = true;
  const optIn = await hub.startJob({
    worker: "local",
    project: "p1",
    role: "engineer",
    provider: "claude",
    title: "Code change",
    brief: "Implement",
    autoReview: true,
    workspace: "root",
  });
  const optJob = hub.db.prepare("SELECT auto_review FROM jobs WHERE id = ?").get(optIn.jobId) as { auto_review: number };
  assert.equal(optJob.auto_review, 1);
  hub.db.close();
});

test("P0: t3WorkerPort forwards effort inside modelSelection.options", async () => {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const fakeWorker = {
    call: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return { threadId: "th-1" };
    },
  } as never;
  const port = t3WorkerPort(fakeWorker);
  await port.launch({
    project: "p1",
    title: "t",
    message: "m",
    requestKey: "k",
    instanceId: "claudeAgent",
    model: "claude-sonnet-5-5",
    effort: "low",
    workspace: "root",
  });
  assert.deepEqual(calls[0]!.args.modelSelection, {
    instanceId: "claudeAgent",
    model: "claude-sonnet-5-5",
    options: { effort: "low" },
  });
});

test("P0: summarizeFullTokens captures subagent tokens and persists per-project breakdown in SQLite", () => {
  const full = summarizeFullTokens(
    [
      { id: "t1", turnTokenUsage: { usageScope: "main_agent", usageStatus: "complete", inputTokens: 1000, outputTokens: 200, cachedInputTokens: 800, cacheCreationTokens: 100 } },
      { id: "t2", turnTokenUsage: { usageScope: "subagent", usageStatus: "complete", inputTokens: 500, outputTokens: 100, cachedInputTokens: 200, cacheCreationTokens: 0 } },
    ],
    "claude-sonnet-5-5",
  );
  assert.ok(full);
  assert.equal(full.input, 1000);
  assert.equal(full.subagent?.input, 500);
  assert.equal(full.totalInput, 1500);
  assert.equal(full.totalOutput, 300);
  assert.equal(full.cacheHitRate, Math.round((1000 / 1500) * 1000) / 1000);
  assert.ok((full.estimatedCostUsd ?? 0) > 0);

  const db = openDb();
  const jobId = "job_1";
  const attId = "att_1";
  db.prepare("INSERT INTO jobs (id, project, title, brief, kind, created_at) VALUES (?, 'p1', 'Work', 'b', 'work', 1)").run(jobId);
  db.prepare("INSERT INTO attempts (id, job_id, worker, state, marker, role, model, created_at) VALUES (?, ?, 'local', 'result_available', '[m]', 'engineer', 'claude-sonnet-5-5', 1)").run(attId, jobId);
  saveAttemptTokens(db, attId, full, 1000);

  const loaded = loadAttemptTokens(db, attId);
  assert.equal(loaded?.totalInput, 1500);
  assert.equal(loaded?.subagent?.output, 100);

  const summary = tokenBreakdown(db);
  assert.equal(summary.total.input, 1500);
  assert.equal(summary.byProject["local/p1"]?.byKind.work?.output, 300);
  assert.equal(summary.byRole.engineer?.attempts, 1);
  db.close();
});

test("P0: studio-manager defaults to Sonnet with medium effort and slimmed rules", () => {
  const yaml = readFileSync(join(ROOT, "roles/studio-manager/role.yaml"), "utf8");
  assert.match(yaml, /claude-sonnet-5-5/);
  assert.match(yaml, /effort:\s*medium/);
  const rules = readFileSync(join(ROOT, "roles/studio-manager/rules.md"), "utf8");
  assert.ok(rules.length < 1200, "studio-manager rules should stay concise");
});
