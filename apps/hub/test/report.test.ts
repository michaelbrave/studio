import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { EXTERNAL_FLOOR, Hub } from "../src/hub.ts";
import { Vault } from "../src/vault.ts";
import { Watch } from "../src/watch.ts";

const ROOT = join(import.meta.dirname, "../../..");
const ev = (event: string, extra: Record<string, string> = {}) => ({ source: "Claude Code", machine: "box", id: "s1", project: "game", event, ...extra });

test("reported sessions: the first prompt names them, tools show as activity, idle ones leave", () => {
  const w = new Watch(openDb());
  const t0 = Date.now();
  w.report(ev("start"), "local", t0);
  assert.equal(w.list()[0]?.title, "New session");
  w.report(ev("prompt", { title: "Add a   double jump" }), "local", t0 + 1);
  w.report(ev("prompt", { title: "now the tests" }), "local", t0 + 2);
  const s = w.report(ev("tool", { tool: "Bash: npm test" }), "local", t0 + 3)!;
  assert.equal(s.title, "Add a double jump");
  assert.equal(s.status, "running");
  assert.equal(s.doing, "Bash: npm test");
  assert.equal(s.readOnly, true);
  assert.equal(w.report(ev("waiting"), "local", t0 + 4)!.status, "waiting");
  w.report(ev("end"), "local", t0 + 5);
  assert.equal(w.list().length, 0);
  assert.throws(() => w.report(ev("dance"), "local"), /unknown report event/);
  assert.throws(() => w.report({ ...ev("start"), id: "" }, "local"), /needs a id/);
});

test("a reported session lands on its machine's floor, or on the external floor", async () => {
  const vault = new Vault(join(mkdtempSync(join(tmpdir(), "studio-vault-")), "vault"));
  await vault.init();
  const hub = new Hub(openDb(), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits") }, vault);
  hub.workers.set("local", { name: "local", url: "http://x", local: true, models: {} } as never);
  hub.workers.set("desktop-pc", { name: "desktop-pc", url: "http://y", local: false, models: {} } as never);
  assert.equal(hub.report({ ...ev("prompt"), machine: hostname() }).floor, "local");
  assert.equal(hub.report({ ...ev("prompt"), id: "s2", machine: "Desktop-PC" }).floor, "desktop-pc");
  assert.equal(hub.report({ ...ev("prompt"), id: "s3", machine: "phone" }).floor, EXTERNAL_FLOOR);
});

test("the hook turns Claude Code's hook payloads into report events", async () => {
  const { fromClaude } = (await import(join(ROOT, "bin/studio-hook.mjs") as string)) as { fromClaude: (h: object) => Record<string, string> | undefined };
  const base = { session_id: "abc", cwd: "/home/me/Work/game" };
  assert.deepEqual(fromClaude({ ...base, hook_event_name: "UserPromptSubmit", prompt: "fix it" }), { source: "Claude Code", machine: hostname(), id: "abc", project: "game", event: "prompt", title: "fix it" });
  assert.equal(fromClaude({ ...base, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: "/a/b/hub.ts" } })?.tool, "Edit: hub.ts");
  assert.equal(fromClaude({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm   test" } })?.tool, "Bash: npm test");
  assert.equal(fromClaude({ ...base, hook_event_name: "Notification", message: "Claude needs your permission to use Bash" })?.event, "waiting");
  assert.equal(fromClaude({ ...base, hook_event_name: "Notification", message: "Claude is waiting for your input" })?.event, "idle");
  assert.equal(fromClaude({ ...base, hook_event_name: "SessionEnd" })?.event, "end");
  assert.equal(fromClaude({ ...base, hook_event_name: "PostToolUse" }), undefined);
});

test("studio hooks install adds Studio's hooks next to yours, and remove takes only Studio's away", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-cfg-"));
  const home = mkdtempSync(join(tmpdir(), "studio-home-"));
  const mine = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark", hooks: { PreToolUse: [mine] } }));
  const run = (...args: string[]) => execFileSync(process.execPath, [join(ROOT, "bin/studio.ts"), ...args], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir, STUDIO_HOME: home }, encoding: "utf8" });
  run("hooks", "install");
  run("hooks", "install"); // twice is the same as once
  const after = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(after.theme, "dark");
  assert.equal(after.hooks.PreToolUse.length, 2);
  assert.deepEqual(after.hooks.PreToolUse[0], mine);
  assert.match(after.hooks.Stop[0].hooks[0].command, /studio-hook\.mjs" claude # Studio: shows this Claude Code session/);
  assert.match(run("hooks", "status"), /are reported to Studio/);
  run("hooks", "remove");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), { theme: "dark", hooks: { PreToolUse: [mine] } });
});

test("reported sessions expire: idle after 30 minutes, silent ones after 6 hours, quiet runners go stale", () => {
  const w = new Watch(openDb());
  const now = Date.now();
  w.report({ ...ev("idle"), id: "idle-old" }, "local", now - 31 * 60_000);
  w.report({ ...ev("tool"), id: "run-quiet" }, "local", now - 11 * 60_000);
  w.report({ ...ev("waiting"), id: "silent" }, "local", now - 7 * 60 * 60_000);
  w.report({ ...ev("idle"), id: "idle-new" }, "local", now - 60_000);
  const left = Object.fromEntries(w.list().map((s) => [s.threadId, s.stale]));
  assert.deepEqual(left, { "run-quiet": true, "idle-new": false });
});
