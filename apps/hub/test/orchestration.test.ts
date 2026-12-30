import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Hub } from "../src/hub.ts";
import { Vault } from "../src/vault.ts";

const ROOT = join(import.meta.dirname, "../../..");

async function setup() {
  const vault = new Vault(join(mkdtempSync(join(tmpdir(), "studio-vault-")), "vault"));
  await vault.init();
  const hub = new Hub(openDb(), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
  return { hub };
}

/** Pretend machines: online, with these projects (id → repository key). */
function machines(hub: Hub, list: Record<string, Record<string, string | null>>) {
  for (const [name, projects] of Object.entries(list)) {
    hub.workers.set(name, { name, url: "http://x", local: name === "local", models: {}, t3: {} as never } as never);
    hub.dispatcher["workers"][name] = {} as never;
    (hub as unknown as { projectCache: Map<string, unknown> }).projectCache.set(name, {
      at: Date.now(),
      projects: Object.entries(projects).map(([id, key]) => ({ id, repositoryIdentity: key ? { canonicalKey: key } : null })),
    });
  }
}

test("a task gets the results of the tasks it depends on, and accepting one lets the next start", async () => {
  const { hub } = await setup();
  const design = hub.tasks.create({ worker: "local", project: "p1", title: "Design the jump", brief: "write it" });
  const build = hub.tasks.create({ worker: "local", project: "p1", title: "Build the jump", brief: "code it", dependsOn: [design.id] });
  assert.equal(build.status, "backlog");
  hub.tasks.setResult(design.id, "Notes: use a coyote-time window of 0.1s");
  assert.match(hub.tasks.dependencyContext(hub.tasks.get(build.id)), /Design the jump[\s\S]*coyote-time/);
  hub.db.prepare("UPDATE tasks SET status = 'needs_you' WHERE id = ?").run(design.id);
  hub.tasks.accept(design.id);
  assert.equal(hub.tasks.get(design.id).status, "done");
  assert.equal(hub.tasks.get(build.id).status, "ready");
});

test("an any-machine task goes to the least busy machine that has the same repository", async () => {
  const { hub } = await setup();
  machines(hub, {
    local: { p1: "github.com/me/game" },
    desktop: { d7: "github.com/me/game", other: "github.com/me/else" },
    laptop: { l1: "github.com/me/else" },
  });
  // local is busy with three agents; desktop has none.
  const job = hub.dispatcher.createJob({ project: "p1", title: "busy", brief: "b" });
  for (let i = 0; i < 3; i++) {
    const a = hub.dispatcher.createAttempt(job, "local");
    hub.db.prepare("UPDATE attempts SET state = 'running' WHERE id = ?").run(a);
  }
  const anyTask = hub.tasks.create({ worker: "local", project: "p1", title: "Polish", brief: "b", placement: "any" });
  assert.deepEqual(await hub.placeTask(anyTask), { worker: "desktop", project: "d7" });
  const fixed = hub.tasks.create({ worker: "local", project: "p1", title: "Here", brief: "b" });
  assert.deepEqual(await hub.placeTask(fixed), { worker: "local", project: "p1" });
});

test("a task that builds on another's git branch stays on that machine", async () => {
  const { hub } = await setup();
  machines(hub, { local: { p1: "github.com/me/game" }, desktop: { d7: "github.com/me/game" } });
  const first = hub.tasks.create({ worker: "desktop", project: "d7", title: "Branch work", brief: "b", placement: "any" });
  const job = hub.dispatcher.createJob({ project: "d7", title: "Branch work", brief: "b" });
  const attempt = hub.dispatcher.createAttempt(job, "desktop");
  hub.tasks.linkRun(first.id, job, attempt);
  const next = hub.tasks.create({ worker: "local", project: "p1", title: "Follow-up", brief: "b", placement: "any", dependsOn: [first.id] });
  assert.deepEqual(await hub.placeTask(next), { worker: "desktop", project: "d7" });
});

test("a job started directly becomes a running task, and sending a result back keeps the same thread", async () => {
  const { hub } = await setup();
  const job = hub.dispatcher.createJob({ project: "p1", title: "Direct", brief: "b" });
  hub.dispatcher["workers"]["local"] = {} as never;
  const attempt = hub.dispatcher.createAttempt(job, "local");
  const t = hub.tasks.adopt({ worker: "local", project: "p1", title: "Direct", brief: "b", role: "worker", staff: null, kits: [], department: "general", background: false, createdBy: "you", jobId: job, attemptId: attempt });
  assert.equal(t.status, "running");
  assert.equal(hub.tasks.forAttempt(attempt)?.id, t.id);
  hub.db.prepare("UPDATE attempts SET state = 'result_available' WHERE id = ?").run(attempt);
  hub.tasks.syncFromAttempts();
  assert.equal(hub.tasks.get(t.id).status, "needs_you");
  hub.acceptTask(t.id);
  assert.equal(hub.tasks.get(t.id).status, "done");
  assert.equal((hub.db.prepare("SELECT milestone FROM jobs WHERE id = ?").get(job) as { milestone: string }).milestone, "accepted");
});

test("proposed tasks wait for approval, and a discarded task frees the ones that depended on it", async () => {
  const { hub } = await setup();
  const a = hub.tasks.create({ worker: "local", project: "p1", title: "A", brief: "b", status: "proposed" });
  const b = hub.tasks.create({ worker: "local", project: "p1", title: "B", brief: "b", dependsOn: [a.id] });
  assert.equal(hub.tasks.get(a.id).status, "proposed");
  assert.equal(b.status, "backlog");
  hub.tasks.discard(a.id);
  assert.equal(hub.tasks.get(b.id).status, "ready");
  assert.deepEqual(hub.tasks.get(b.id).depends_on, []);
  assert.throws(() => hub.tasks.approve(b.id), /not proposed/);
});
