import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Hub, capacityAvailable, type UsageReport } from "../src/hub.ts";
import { Vault } from "../src/vault.ts";
import type { LaunchRequest } from "../src/dispatch.ts";

const ROOT = join(import.meta.dirname, "../../..");
const report = (usedPercent: number, checkedAt = new Date().toISOString()): UsageReport => [{
  harness: "claude", worker: "local", plan: "local", label: "Claude", color: "orange", checkedAt,
  windows: [{ label: "Session", kind: "session", usedPercent, resetsAt: new Date(Date.now() + 18_000_000).toISOString() }],
}];

test("capacity release requires fresh complete windows, including weekly limits", () => {
  assert.equal(capacityAvailable(report(1)[0]), true);
  assert.equal(capacityAvailable(undefined), false);
  assert.equal(capacityAvailable(report(100)[0]), false);
  assert.equal(capacityAvailable(report(1, "2000-01-01T00:00:00Z")[0]), false);
  const r = report(1)[0]!;
  r.windows.push({ label: "Weekly", kind: "weekly", usedPercent: 100, resetsAt: null });
  assert.equal(capacityAvailable(r), false);
  r.windows[1]!.usedPercent = 1;
  r.windows[1]!.resetsAt = "2000-01-01T00:00:00Z";
  assert.equal(capacityAvailable(r), false);
});

test("held jobs survive restart with their setup, cancel safely, and launch once capacity returns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-queue-test-"));
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const launched: LaunchRequest[] = [];
  let usage = report(100);
  const makeHub = () => {
    const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
    hub.workers.set("local", { name: "local", local: true, url: "http://localhost:3773/mcp", models: { claudeAgent: ["test-model"] }, t3: {
      call: async () => ({ projects: [{ id: "project" }], nextCursor: null }),
    } as never });
    hub.dispatcher["workers"].local = {
      launch: async (req) => { launched.push(req); return { threadId: `thread-${launched.length}` }; },
      observe: async () => ({ state: "running", seq: 1 }), findByMarker: async () => [], interrupt: async () => {},
    };
    hub.usage = async () => usage;
    return hub;
  };
  let hub = makeHub();
  const job = await hub.startJob({ worker: "local", project: "project", role: "critic", provider: "claude", title: "Review", brief: "Review it", baseRef: "review-branch" });
  // startJob schedules its background drain; let its capacity check settle.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hub.dispatcher.get(job.attemptId).state, "queued");
  assert.equal(launched.length, 0);
  assert.equal(hub.db.prepare("SELECT capacity_wait FROM pending_launches").get()!.capacity_wait, 1);
  hub.db.close();
  hub = makeHub();
  usage = [];
  await hub.launchQueued();
  assert.equal(launched.length, 0, "missing usage must not release a held job");
  usage = report(1, "2000-01-01T00:00:00Z");
  await hub.launchQueued();
  assert.equal(launched.length, 0, "stale data must not release a held job");
  usage = report(1);
  hub.launchesPaused = true;
  await hub.launchQueued();
  assert.equal(launched.length, 0, "deferred updates pause launches");
  hub.launchesPaused = false;
  await hub.launchQueued();
  await new Promise((resolve) => setImmediate(resolve));
  await hub.launchQueued();
  assert.equal(launched.length, 1);
  assert.equal(launched[0]!.model, "test-model");
  assert.equal(launched[0]!.baseRef, "review-branch");
  assert.equal(typeof launched[0]!.prepare, "function", "restored jobs still prepare their Kits");
  assert.equal(hub.dispatcher.get(job.attemptId).state, "running");
  assert.equal(hub.busy(), true);
  usage = report(100);
  const cancelled = await hub.startJob({ worker: "local", project: "project", role: "critic", title: "Cancel me", brief: "Do nothing", workspace: "root" });
  await new Promise((resolve) => setImmediate(resolve));
  await hub.cancel(cancelled.attemptId);
  usage = report(0);
  await hub.launchQueued();
  assert.equal(launched.length, 1);
  assert.equal(hub.dispatcher.get(cancelled.attemptId).state, "stopped");
  hub.db.close();
});
