import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkUpdate, startUpdate, scheduleUpdate, updateScheduled, cancelScheduledUpdate } from "../src/updates.ts";

test("update check detects new commits and protects local edits and commits", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-update-test-"));
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git(root, "init", "--initial-branch=main", origin);
  git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial");
  git(root, "clone", origin, checkout);
  assert.equal((await checkUpdate(checkout)).available, false);
  git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "update");
  assert.deepEqual(await checkUpdate(checkout), { branch: "main", available: true, blocked: null });
  await scheduleUpdate(checkout, root);
  assert.equal(await updateScheduled(root), true);
  await cancelScheduledUpdate(root);
  assert.equal(await updateScheduled(root), false);
  await cancelScheduledUpdate(root);
  writeFileSync(join(checkout, "local-work.txt"), "keep me");
  assert.match((await checkUpdate(checkout)).blocked!, /local changes/);
  await assert.rejects(startUpdate(checkout, root), /local changes/);
  git(checkout, "add", "local-work.txt");
  git(checkout, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "local");
  assert.match((await checkUpdate(checkout)).blocked!, /local commits/);
  await assert.rejects(startUpdate(checkout, root), /local commits/);
});

test("T3 releases: newer ones are offered, unless one already failed the check here", async () => {
  const { t3Decision, newerVersion } = await import("../src/updates.ts");
  assert.equal(newerVersion("0.1.18", "0.1.3"), true);
  assert.equal(newerVersion("0.1.3", "0.1.18"), false);
  assert.equal(newerVersion("0.1.18", "0.1.18"), false);
  assert.equal(t3Decision("0.1.3", "0.1.18", {}).available, true);
  assert.equal(t3Decision("0.1.18", "0.1.18", {}).available, false);
  assert.equal(t3Decision("0.1.18", "0.1.19", { failed: "0.1.19" }).available, false);
  assert.equal(t3Decision("0.1.18", "0.1.20", { failed: "0.1.19" }).available, true);
  assert.equal(t3Decision(undefined, "0.1.18", {}).available, false);
  assert.equal(t3Decision("0.1.18", undefined, {}).available, false);
});

test("local edits block a Studio pull but not a T3 update", async () => {
  const { checkAll } = await import("../src/updates.ts");
  const root = mkdtempSync(join(tmpdir(), "studio-update-t3-"));
  const origin = join(root, "origin");
  const checkout = join(root, "checkout");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git(root, "init", "--initial-branch=main", origin);
  git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "initial");
  git(root, "clone", origin, checkout);
  git(origin, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "update");
  writeFileSync(join(checkout, "tinkering.txt"), "work in progress");
  const t3 = async () => ({ installed: "0.1.18", latest: "0.1.19", available: true });
  const both = await checkAll(checkout, t3);
  assert.equal(both.available, true);
  assert.equal(both.studioAvailable, false);
  assert.equal(both.blocked, null);
  const none = await checkAll(checkout, async () => ({ available: false }));
  assert.equal(none.available, false);
  assert.match(none.blocked!, /local changes/);
  const scheduled = await scheduleUpdate(checkout, root, t3);
  assert.match(scheduled.message, /scheduled/);
  await cancelScheduledUpdate(root);
});
