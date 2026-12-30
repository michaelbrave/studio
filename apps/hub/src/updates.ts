import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, open, readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";

const exec = promisify(execFile);
let updating = false;
export const updateRunning = () => updating;

// ------------------------------------------------------------------ T3 releases

/** The newest stable T3 release, the one `t3 update` installs by default. */
export const T3_LATEST_URL = "https://github.com/pingdotgg/t3code/releases/latest";

/** What Studio last learned about T3 releases on this machine (written by `studio update`). */
export interface T3State {
  /** The newest version that passed Studio's compatibility check here. */
  verified?: string;
  /** A version that failed the check; Studio rolled back and won't try it again on its own. */
  failed?: string;
  problems?: string[];
  at?: number;
}

export interface T3Status {
  installed?: string;
  latest?: string;
  /** A newer stable T3 exists that hasn't already failed the check here. */
  available: boolean;
  failed?: string;
}

export const noT3Update = async (): Promise<T3Status> => ({ available: false });

export function newerVersion(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
}

export async function latestT3(): Promise<string | undefined> {
  try {
    const res = await fetch(T3_LATEST_URL, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    const tag = ((await res.json()) as { tag_name?: string }).tag_name;
    return tag?.match(/^v?(\d+\.\d+\.\d+)$/)?.[1];
  } catch {
    return undefined;
  }
}

export async function installedT3(): Promise<string | undefined> {
  try {
    const { stdout } = await exec("t3", ["--version"], { timeout: 15_000, windowsHide: true, shell: process.platform === "win32" });
    return stdout.match(/\d+\.\d+\.\d+/)?.[0];
  } catch {
    return undefined;
  }
}

export async function readT3State(home: string): Promise<T3State> {
  try { return JSON.parse(await readFile(join(home, "t3.json"), "utf8")) as T3State; }
  catch { return {}; }
}

export async function writeT3State(home: string, state: T3State) {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "t3.json"), JSON.stringify({ ...state, at: Date.now() }, null, 2) + "\n");
}

/** Pure decision: is there a T3 release to move to? */
export function t3Decision(installed: string | undefined, latest: string | undefined, state: T3State): T3Status {
  const available = Boolean(installed && latest && newerVersion(latest, installed) && latest !== state.failed);
  return { installed, latest, available, ...(state.failed ? { failed: state.failed } : {}) };
}

export async function checkT3Update(home: string): Promise<T3Status> {
  const [installed, latest, state] = await Promise.all([installedT3(), latestT3(), readT3State(home)]);
  return t3Decision(installed, latest, state);
}

// ------------------------------------------------------------------ scheduling

export async function updateScheduled(home: string) {
  try { await readFile(join(home, "update-pending.json")); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
}

/** Studio's own update (git) and T3's together. Local edits block only the git part. */
export async function checkAll(root: string, t3: () => Promise<T3Status> = noT3Update) {
  const [studio, t3Status] = await Promise.all([
    checkUpdate(root).catch((e: Error) => ({ branch: "", available: false, blocked: e.message })),
    t3().catch((): T3Status => ({ available: false })),
  ]);
  const studioReady = studio.available && !studio.blocked;
  const available = studioReady || t3Status.available;
  return { ...studio, studioAvailable: studioReady, available, blocked: available ? null : studio.blocked, t3: t3Status };
}

export async function scheduleUpdate(root: string, home: string, t3: () => Promise<T3Status> = noT3Update) {
  if (updating) throw new Error("An update is already running.");
  const status = await checkAll(root, t3);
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

export async function startUpdate(root: string, home: string, t3: () => Promise<T3Status> = noT3Update) {
  if (updating) throw new Error("An update is already running. Check update progress.");
  updating = true;
  try {
    const status = await checkAll(root, t3);
    if (status.blocked) throw new Error(status.blocked);
    if (!status.available) throw new Error("Studio is already up to date.");
    // `studio update` pulls only when the checkout is clean, so a T3-only update leaves local edits alone.
    const args = [join(root, "bin/studio.ts"), "update", ...(status.studioAvailable ? [] : ["--t3-only"])];
    const log = await open(join(home, "update.log"), "w");
    try {
      const child = spawn(process.execPath, args, {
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
