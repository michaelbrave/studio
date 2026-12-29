import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileLoadout, loadLoadout, loadRole } from "@studio/kits";
import { openDb } from "../src/db.ts";
import { Hub } from "../src/hub.ts";
import { getSessionGrantByAttempt } from "../src/mcpGateway.ts";
import { Vault } from "../src/vault.ts";

const ROOT = join(import.meta.dirname, "../../..");

test("P3: Hub discovers core + marketing pack roles/kits and compiles them cleanly", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-p3-packs-"));
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits"), packs: join(ROOT, "packs") }, vault);

  const cat = await hub.catalog();
  for (const r of ["worker", "researcher", "growth-marketer", "content-strategist"]) {
    assert.ok(cat.roles.some((x) => x.name === r), `missing role ${r}`);
  }
  for (const k of ["guardrails-read", "campaign-brief", "seo-audit"]) {
    assert.ok(cat.kits.some((x) => x.name === k), `missing kit ${k}`);
  }

  for (const role of ["worker", "researcher", "growth-marketer", "content-strategist"]) {
    const lo = await loadLoadout({ rolesDir: hub.rolesDirs, kitsDir: hub.kitsDirs, role });
    const compiled = compileLoadout({ loadout: lo, provider: "claude", existing: () => undefined });
    assert.equal(compiled.launchable, true, `${role} must compile as launchable`);
  }
  hub.db.close();
});

test("P3: departments isolate rating feedback and inject department default MCPs via gateway", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-p3-dept-"));
  const vault = new Vault(join(dir, "vault"));
  await vault.init();
  const hub = new Hub(openDb(join(dir, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits"), packs: join(ROOT, "packs") }, vault);
  hub.launchesPaused = true;
  hub.gatewayBaseUrl = "http://127.0.0.1:4600";
  hub.mcpRegistry = async () => ({ "analytics-ga4": { type: "stdio", command: "stub" } });
  hub.workers.set("local", {
    name: "local",
    local: true,
    url: "http://localhost:3773/mcp",
    models: { claudeAgent: ["claude-sonnet-5-5"] },
    t3: { call: async () => ({ projects: [{ id: "p1" }], nextCursor: null }) } as never,
  });
  hub.dispatcher["workers"].local = {
    launch: async () => ({ threadId: "t1" }),
    observe: async () => ({ state: "running", seq: 1 }),
    findByMarker: async () => [],
    interrupt: async () => {},
  };

  // Default departments seeded
  const depts = hub.departments.list();
  assert.ok(depts.some((d) => d.id === "game-studio"));
  assert.ok(depts.some((d) => d.id === "marketing"));

  hub.departments.upsert({ id: "marketing", name: "Marketing Agency", pack: "marketing", defaultMcps: ["analytics-ga4"] });
  const { attemptId } = await hub.startJob({
    worker: "local",
    project: "p1",
    department: "marketing",
    role: "growth-marketer",
    title: "Q1 funnel audit",
    brief: "Audit landing page",
    deliverableType: "vault_doc",
    workspace: "worktree",
  });
  const grant = getSessionGrantByAttempt(hub.db, attemptId);
  assert.deepEqual(grant?.mcps, ["analytics-ga4"], "department default MCPs must attach automatically");
  assert.equal(grant?.department, "marketing");

  // Rate the marketing job and verify feedback stays isolated from game-studio
  hub.db.prepare("UPDATE attempts SET state = 'result_available' WHERE id = ?").run(attemptId);
  await hub.workflow.rate(attemptId, [{ category: "marketing", stars: 5, note: "MARKETING_ONLY_NOTE" }]);

  const role = (await loadRole(join(ROOT, "packs/marketing/roles/growth-marketer"))).manifest;
  const mktBrief = await hub.workflow.memoryBrief("local", "p1", role, "marketing");
  const gameBrief = await hub.workflow.memoryBrief("local", "p1", role, "game-studio");
  assert.match(mktBrief, /MARKETING_ONLY_NOTE/);
  assert.doesNotMatch(gameBrief, /MARKETING_ONLY_NOTE/, "marketing feedback must never leak into game-studio");

  // Non-git deliverable skips cross-check cleanly even if auto_review=1
  hub.db.prepare("UPDATE jobs SET auto_review = 1 WHERE id = (SELECT job_id FROM attempts WHERE id = ?)").run(attemptId);
  hub.db.prepare("UPDATE attempts SET handoff_read = 1 WHERE id = ?").run(attemptId);
  await (hub as unknown as { startCrossChecks: () => Promise<void> }).startCrossChecks();
  const updated = hub.dispatcher.get(attemptId);
  assert.match(updated.review_note ?? "", /skipped: non-git deliverable/);
  hub.db.close();
});
