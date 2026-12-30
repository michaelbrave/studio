import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { T3Worker } from "@studio/t3-bridge";
import { readTail, steer, supportsSteering } from "./t3Worker.ts";

interface Summary {
  threadId: string;
  projectId?: string;
  parentThreadId?: string | null;
  archived?: boolean;
  title: string;
  status: string;
  updatedAt: string;
  pendingRequestCount?: number;
  providerInstanceId?: string;
  model?: string;
}

export interface Observed {
  id: string;
  worker: string;
  project: string;
  source: string;
  title: string;
  threadId: string;
  status: string;
  provider: string;
  model: string;
  observedAt: number;
  stale: boolean;
  readOnly: boolean;
  chatId?: string;
  /** What a reported session is doing right now (its current tool), if the source says. */
  doing?: string | null;
}

/**
 * One event from an agent session Studio doesn't run, reported by a hook or wrapper on any
 * machine (`bin/studio-hook.mjs`, `studio report`). Events, not snapshots: a terminal session can
 * sit idle for hours and still be there.
 */
export interface ReportEvent {
  source: string;
  /** Hostname of the machine the session runs on. */
  machine: string;
  /** Session id, unique within the source. */
  id: string;
  /** Project (the session's folder name). */
  project: string;
  /** start | prompt | tool | waiting | idle | end, or a status from the session vocabulary. */
  event: string;
  /** The session's first prompt names it; later prompts don't rename it. */
  title?: string;
  tool?: string;
  model?: string;
}

const REPORT_STATUS: Record<string, string> = { start: "idle", prompt: "running", tool: "running", waiting: "waiting", idle: "idle" };
/** Reported sessions leave the office when they end, after a long idle, or when they go silent. */
const IDLE_TTL = 30 * 60_000;
const SILENT_TTL = 6 * 60 * 60_000;
/** A session said to be working that has sent nothing for this long may have crashed. */
const RUNNING_STALE = 10 * 60_000;

function key(...parts: string[]) {
  return "watch-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

const active = ["preparing", "queued", "starting", "running", "waiting"];
const finished = ["idle", "completed", "failed", "interrupted", "cancelled", "rolled_back"];

async function discover(worker: T3Worker, projectId: string) {
  const threads: Summary[] = [];
  let cursor = 0;
  for (;;) {
    const page: { threads: Summary[]; nextCursor?: number | null } = await worker.call("t3_thread_list", {
      projectId, cursor, limit: 100, statuses: active, includeSubagents: true,
    });
    for (const t of page.threads) {
      if (!t.threadId || (t.projectId && t.projectId !== projectId)) continue;
      if (active.includes(t.status) || t.pendingRequestCount) threads.push(t);
    }
    if (page.nextCursor == null) return threads;
    if (!Number.isSafeInteger(page.nextCursor) || page.nextCursor <= cursor || page.nextCursor > 10000)
      throw new Error("Incomplete T3 thread list");
    cursor = page.nextCursor;
  }
}

// Observations never enter the scheduler, job history, grants or worktree lifecycle.
export class Watch {
  private readonly db: DatabaseSync;
  private readonly sessions = new Map<string, Observed>();
  private readonly reported = new Map<string, Observed>();
  private readonly sending = new Set<string>();
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec("CREATE INDEX IF NOT EXISTS attempt_thread ON attempts(worker, thread_id)");
    db.exec("CREATE INDEX IF NOT EXISTS chat_thread ON chats(worker, thread_id)");
    db.exec("CREATE TABLE IF NOT EXISTS watched_projects(worker TEXT, project TEXT, PRIMARY KEY(worker, project))");
  }

  set(worker: string, project: string, enabled: boolean) {
    if (!worker || !project || typeof enabled !== "boolean") throw new Error("Choose a computer and project");
    this.db.prepare(enabled ? "INSERT OR IGNORE INTO watched_projects VALUES (?, ?)" :
      "DELETE FROM watched_projects WHERE worker = ? AND project = ?").run(worker, project);
    if (!enabled) for (const [id, s] of this.sessions) if (s.worker === worker && s.project === project) this.sessions.delete(id);
  }

  projects() {
    return this.db.prepare("SELECT worker, project FROM watched_projects").all() as Array<{ worker: string; project: string }>;
  }

  async scan(worker: string, project: string, t3?: T3Worker) {
    const previous = [...this.sessions.values()].filter(s => s.worker === worker && s.project === project);
    try {
      if (!t3) throw new Error("Offline");
      const threads = await discover(t3, project);
      if (!this.projects().some(p => p.worker === worker && p.project === project)) return;
      const seen = new Set<string>();
      for (const t of threads) {
        const id = key("t3", worker, t.threadId);
        seen.add(id);
        this.sessions.set(id, { id, worker, project, source: "T3", title: String(t.title || "Untitled thread"),
          threadId: t.threadId, status: t.pendingRequestCount ? "waiting" : t.status,
          provider: String(t.providerInstanceId ?? "T3"), model: String(t.model ?? ""),
          observedAt: Date.now(), stale: false, readOnly: false });
      }
      // Verify the final status once, then keep the conversation available for ten minutes.
      for (const s of previous) if (!seen.has(s.id)) {
        if (Date.now() - s.observedAt > 600_000) { this.sessions.delete(s.id); continue; }
        if (!s.stale && finished.includes(s.status)) continue;
        s.stale = true;
        try {
          const { thread } = await t3.call<{ thread: Summary }>("t3_thread_read", { threadId: s.threadId, limit: 1, maxCharsPerItem: 1 });
          if (thread.threadId !== s.threadId || !finished.includes(thread.status)) continue;
          s.status = thread.pendingRequestCount ? "waiting" : thread.status;
          s.stale = false;
          s.observedAt = Date.now();
        } catch { /* leave previous observation stale */ }
      }
      return true;
    } catch {
      for (const s of previous) s.stale = true;
      return false;
    }
  }

  async readFeed(home: string) {
    const before = [...this.sessions.values()].filter(s => s.readOnly);
    try {
      const raw = await readFile(join(home, "sessions.json"), "utf8");
      if (raw.length > 1_000_000) throw new Error("Session feed is too large");
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.length > 1000) throw new Error("Invalid session feed");
      const next: Observed[] = [];
      for (const row of rows) {
        const { source, id: threadId, project, title, status, observedAt } = row;
        if (![source, threadId, project, title].every(v => typeof v === "string" && v.length && v.length <= 256)
          || ![...active, ...finished].includes(status) || !Number.isSafeInteger(observedAt) || observedAt > Date.now() + 5000)
          throw new Error("Invalid session metadata");
        next.push({ id: key("feed", source, threadId), worker: "External sessions", source, threadId, project,
          title, provider: source, model: "", status, observedAt, stale: Date.now() - observedAt > 60_000, readOnly: true });
      }
      for (const s of before) this.sessions.delete(s.id);
      for (const s of next) this.sessions.set(s.id, s);
      return true;
    } catch (e) {
      for (const s of before) s.stale = true;
      return !before.length && (e as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  /** Record one reported event. `floor` is the worker floor the machine maps to. */
  report(ev: ReportEvent, floor: string, now = Date.now()): Observed | undefined {
    for (const k of ["source", "machine", "id", "project", "event"] as const) {
      if (typeof ev[k] !== "string" || !ev[k].length || ev[k].length > 256) throw new Error(`report needs a ${k}`);
    }
    const id = key("report", ev.source, ev.machine, ev.id);
    if (ev.event === "end") {
      this.reported.delete(id);
      return undefined;
    }
    const status = REPORT_STATUS[ev.event] ?? ([...active, ...finished].includes(ev.event) ? ev.event : undefined);
    if (!status) throw new Error(`unknown report event ${ev.event}`);
    const prev = this.reported.get(id);
    const title = prev && prev.title !== "New session" ? prev.title : (ev.title?.replace(/\s+/g, " ").trim().slice(0, 80) || prev?.title || "New session");
    const next: Observed = {
      id, worker: floor, project: ev.project, source: ev.source, title, threadId: ev.id, status,
      provider: ev.source, model: ev.model ?? prev?.model ?? "", observedAt: now, stale: false, readOnly: true,
      doing: status === "running" && ev.tool ? ev.tool : status === "running" ? (prev?.doing ?? null) : null,
    };
    this.reported.set(id, next);
    return next;
  }

  private expireReported(now = Date.now()) {
    for (const [id, s] of this.reported) {
      const age = now - s.observedAt;
      if (age > SILENT_TTL || (finished.includes(s.status) && age > IDLE_TTL)) this.reported.delete(id);
      else s.stale = s.status === "running" && age > RUNNING_STALE;
    }
  }

  list() {
    this.expireReported();
    const sessions = [...this.sessions.values(), ...this.reported.values()];
    if (!sessions.length) return [];
    const attempts = this.db.prepare("SELECT 1 FROM attempts WHERE worker = ? AND thread_id = ?");
    const chats = this.db.prepare("SELECT id FROM chats WHERE worker = ? AND thread_id = ?");
    return sessions.filter(s => {
      if (s.readOnly) return true;
      if (attempts.get(s.worker, s.threadId)) return false;
      s.chatId = chats.get(s.worker, s.threadId)?.id as string | undefined;
      return true;
    });
  }

  async steer(id: string, get: (worker: string) => T3Worker, message: string) {
    const s = this.list().find(x => x.id === id);
    if (!s || s.stale || s.readOnly || s.chatId || s.status !== "running") throw new Error("Session unavailable for steering");
    await steer(get(s.worker), s.threadId, message);
  }

  async detail(id: string, get: (worker: string) => T3Worker, message?: string) {
    const s = this.list().find(x => x.id === id);
    if (!s || s.stale || s.readOnly || s.chatId) throw new Error("Session unavailable or read-only");
    const worker = get(s.worker);
    const { thread, items } = await readTail<Summary>(worker, s.threadId, { view: "activity", last: 40, maxCharsPerItem: 4000 });
    const latest = this.sessions.get(id);
    if (thread.threadId !== s.threadId || (thread.projectId && thread.projectId !== s.project) ||
        !latest || latest.project !== s.project || latest.stale || latest.chatId)
      throw new Error("Session changed. Refresh and try again.");
    const canReply = !thread.archived && !thread.parentThreadId && !thread.pendingRequestCount && finished.includes(thread.status);
    const canSteer = thread.status === "running" && !thread.pendingRequestCount && await supportsSteering(worker);
    if (message !== undefined) {
      if (typeof message !== "string" || !message.trim() || message.length > 32000 || !canReply || this.sending.has(id))
        throw new Error("This thread cannot accept a follow-up right now");
      this.sending.add(id);
      try {
        await worker.call("t3_thread_send", { threadId: s.threadId, message: message.trim(), clientRequestId: randomUUID() });
      } finally { this.sending.delete(id); }
    }
    return { status: thread.pendingRequestCount ? "waiting" : thread.status, canReply, canSteer,
      messages: items.map(i => ({ type: i.type, text: i.text, title: i.title, status: i.status, by: i.createdBy })) };
  }
}
