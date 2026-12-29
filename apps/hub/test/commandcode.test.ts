import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { HARNESSES, Hub, INSTANCE } from "../src/hub.ts";
import { resolveModelForTier } from "../src/tiers.ts";
import { Vault } from "../src/vault.ts";

const ROOT = join(import.meta.dirname, "../../..");

test("commandcode tier resolution prefers DeepSeek V4.1 Flash and avoids Kimi", () => {
  const models = [
    "moonshotai/kimi-k3.1-pro",
    "moonshotai/kimi-k2.7-code",
    "deepseek/deepseek-v4.1-flash",
    "claude-sonnet-5-5",
  ];
  for (const provider of ["commandcode", "commandcode-api"] as const) {
    assert.equal(resolveModelForTier(provider, "fast", models), "deepseek/deepseek-v4.1-flash");
    assert.equal(resolveModelForTier(provider, "standard", models), "deepseek/deepseek-v4.1-flash");
    assert.equal(resolveModelForTier(provider, "deep", models), "deepseek/deepseek-v4.1-flash");
    // Even without DeepSeek in the list, Kimi must be skipped in favor of a non-Kimi model.
    assert.equal(resolveModelForTier(provider, "standard", ["moonshotai/kimi-k3", "qwen/qwen3.8-flash"]), "qwen/qwen3.8-flash");
  }
});

test("HARNESSES exposes both commandcode and commandcode-api with distinct T3 instance IDs", () => {
  assert.equal(INSTANCE.commandcode, "commandcode");
  assert.equal(INSTANCE["commandcode-api"], "commandcode-api");
  assert.equal(HARNESSES.commandcode.instanceId, "commandcode");
  assert.equal(HARNESSES["commandcode-api"].instanceId, "commandcode-api");
  assert.notEqual(HARNESSES.commandcode.color, HARNESSES["commandcode-api"].color);
});

test("role routing persists to settings.json, reloads on restart, and overrides role defaults on startJob", async () => {
  const home = mkdtempSync(join(tmpdir(), "studio-routing-"));
  const vault = new Vault(join(home, "vault"));
  await vault.init();
  const db = openDb(join(home, "hub.db"));
  const hub = new Hub(db, { roles: join(ROOT, "roles"), kits: join(ROOT, "kits"), home }, vault);

  await hub.setRoleRouting({
    engineer: { provider: "commandcode-api", model: "deepseek/deepseek-v4.1-flash", effort: "medium" },
    critic: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", effort: "low" },
  });
  const saved = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  assert.equal(saved.roleRouting.engineer.provider, "commandcode-api");
  assert.equal(saved.roleRouting.engineer.model, "deepseek/deepseek-v4.1-flash");

  // Reload in a fresh Hub instance pointing at the same home dir.
  const hub2 = new Hub(db, { roles: join(ROOT, "roles"), kits: join(ROOT, "kits"), home }, vault);
  assert.deepEqual(hub2.roleRouting.engineer, {
    provider: "commandcode-api",
    model: "deepseek/deepseek-v4.1-flash",
    effort: "medium",
  });

  // Attach a fake local worker with both Command Code instances.
  (hub2 as unknown as { ports: Record<string, unknown> }).ports.local = {
    launch: async () => ({ threadId: "t-1" }),
    findByMarker: async () => [],
    observe: async () => ({ state: "running", seq: 1 }),
    interrupt: async () => {},
  };
  hub2.workers.set("local", {
    name: "local",
    url: "http://127.0.0.1:3773/mcp",
    local: true,
    models: {
      claudeAgent: ["claude-opus-5-5", "claude-sonnet-5-5"],
      "commandcode-api": ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro"],
      commandcode: ["deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4-pro"],
    },
    t3: {
      call: async (tool: string) => {
        if (tool === "t3_project_list") return { projects: [{ id: "proj-1", title: "Demo", workspaceRoot: home }], nextCursor: null };
        throw new Error(`unexpected tool ${tool}`);
      },
    } as never,
  });
  hub2.launchesPaused = true; // keep launches queued so we can inspect resolved setup cleanly

  // 1. Role routing picks commandcode-api + deepseek/deepseek-v4.1-flash + medium effort.
  const routed = await hub2.startJob({ worker: "local", project: "proj-1", title: "Routed task", brief: "Do work", role: "engineer" });
  const routedSetup = JSON.parse(
    (db.prepare("SELECT setup FROM pending_launches WHERE attempt_id = ?").get(routed.attemptId) as { setup: string }).setup,
  );
  assert.equal(routedSetup.provider, "commandcode-api");
  assert.equal(routedSetup.instanceId, "commandcode-api");
  assert.equal(routedSetup.model, "deepseek/deepseek-v4.1-flash");
  assert.equal(routedSetup.effort, "medium");

  // 2. Explicit per-job provider & model override role routing.
  const overridden = await hub2.startJob({
    worker: "local",
    project: "proj-1",
    title: "Explicit task",
    brief: "Do work",
    role: "engineer",
    provider: "commandcode",
    model: "deepseek/deepseek-v4-pro",
  });
  const overriddenSetup = JSON.parse(
    (db.prepare("SELECT setup FROM pending_launches WHERE attempt_id = ?").get(overridden.attemptId) as { setup: string }).setup,
  );
  assert.equal(overriddenSetup.provider, "commandcode");
  assert.equal(overriddenSetup.instanceId, "commandcode");
  assert.equal(overriddenSetup.model, "deepseek/deepseek-v4-pro");

  // 3. Clearing a role route removes it from settings.json.
  await hub2.setRoleRouting({ engineer: null });
  assert.equal(hub2.roleRouting.engineer, undefined);
  await assert.rejects(() => hub2.setRoleRouting({ engineer: { provider: "nope" as never } }), /unknown provider/);

  db.close();
});
