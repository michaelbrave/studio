import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { open, readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";

const exec = promisify(execFile);
let updating = false;
export const updateRunning = () => updating;

export async function updateScheduled(home: string) {
  try { await readFile(join(home, "update-pending.json")); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}

export async function scheduleUpdate(root: string, home: string) {
  if (updating) throw new Error("An update is already running.");
  const status = await checkUpdate(root);
  if (status.blocked) throw new Error(status.blocked);
  if (!status.available) throw new Error("Studio is already up to date.");
  await writeFile(join(home, "update-pending.json"), JSON.stringify({ at: Date.now() }));
  return { message: "Update scheduled. New jobs will wait; the update starts after active jobs and chats finish." };
}

export async function cancelScheduledUpdate(home: string) {
  await unlink(join(home, "update-pending.json")).catch((e) => { if (e.code !== "ENOENT") throw e; });
  return { message: "Scheduled update cancelled." };
}

export async function recordUpdateError(home: string, error: unknown) {
  await writeFile(join(home, "update.log"), `Update failed: ${(error as Error).message}\n`);
}

export async function checkUpdate(root: string) {
  const git = async (...args: string[]) => (await exec("git", args, { cwd: root, timeout: 30_000, windowsHide: true })).stdout.trim();
  await git("fetch", "origin");
  const branch = await git("rev-parse", "--abbrev-ref", "HEAD");
  const upstream = await git("rev-parse", "--abbrev-ref", "@{upstream}");
  if (!upstream.startsWith("origin/")) throw new Error("Updates require a branch tracking origin.");
  const [ahead, behind] = (await git("rev-list", "--left-right", "--count", "HEAD...@{upstream}")).split(/\s+/).map(Number);
  const dirty = Boolean(await git("status", "--porcelain"));
  return { branch, available: behind! > 0, blocked: dirty ? "Save or commit local changes before updating." : ahead! > 0 ? "This checkout has local commits; update it manually." : null };
}

export async function startUpdate(root: string, home: string) {
  if (updating) throw new Error("An update is already running. Check update progress.");
  updating = true;
  try {
    const status = await checkUpdate(root);
    if (status.blocked) throw new Error(status.blocked);
    if (!status.available) throw new Error("Studio is already up to date.");
    const log = await open(join(home, "update.log"), "w");
    try {
      const child = spawn(process.execPath, [join(root, "bin/studio.ts"), "update"], {
        cwd: root, detached: true, windowsHide: true, stdio: ["ignore", log.fd, log.fd],
      });
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
      child.once("exit", () => { updating = false; });
      child.unref();
    } finally { await log.close(); }
    return { message: "Updating Studio. It may restart; reload this page when it finishes." };
  } catch (e) { updating = false; throw e; }
}

export async function updateLog(home: string) {
  return { text: await readFile(join(home, "update.log"), "utf8").catch(() => "No update has run yet.") };
}
