// Tasks: the one model of work in Studio. Every piece of work is a task, whether you, the Studio
// Manager or the Producer asked for it, or it was started directly as a job. Tasks form a DAG
// (task_deps); the hub's tick starts ready tasks on a machine with room, hands each task the
// results of the tasks it depends on, and routes finished work to the Inbox:
// Needs you / Running / Done.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Attempt, Job } from "./db.ts";

/** proposed: suggested (by the Producer) and waiting for your approval. backlog: approved, waiting
 *  for its dependencies. ready: can start. needs_you: a result to check, a question, or a failure. */
export type TaskStatus = "proposed" | "backlog" | "ready" | "running" | "needs_you" | "done" | "blocked";
/** fixed: runs on `worker`. any: any online machine with the same repository (by T3's
 *  repositoryIdentity), picked by free capacity when the task starts. */
export type Placement = "fixed" | "any";
export type DeliverableType = "git_branch" | "vault_doc" | "external_artifact";
export type AutonomyTier = "L0" | "L1" | "L2";

export interface TaskRow {
  id: string;
  department: string;
  worker: string;
  project: string;
  title: string;
  brief: string;
  role: string;
  staff: string | null;
  kits: string[];
  mcps: string[];
  deliverable_type: DeliverableType;
  autonomy_tier: AutonomyTier;
  background: boolean;
  priority: "high" | "normal" | "low";
  status: TaskStatus;
  max_tokens: number | null;
  max_wall_clock_ms: number | null;
  retries: number;
  max_retries: number;
  job_id: string | null;
  attempt_id: string | null;
  depends_on: string[];
  placement: Placement;
  /** Who asked for it: "you", "the Studio Manager", "producer (job_…)", "a direct job". */
  created_by: string;
  /** What the task produced, from its handoff: passed on to the tasks that depend on it. */
  result: string | null;
  created_at: number;
  updated_at: number;
}

export interface CreateTaskInput {
  department?: string;
  worker: string;
  project: string;
  title: string;
  brief: string;
  role?: string;
  staff?: string | null;
  kits?: string[];
  mcps?: string[];
  deliverableType?: DeliverableType;
  autonomyTier?: AutonomyTier;
  background?: boolean;
  priority?: "high" | "normal" | "low";
  status?: "proposed" | "backlog" | "ready";
  dependsOn?: string[];
  placement?: Placement;
  createdBy?: string;
  maxTokens?: number | null;
  maxWallClockMs?: number | null;
  maxRetries?: number;
}

const PRIORITY_RANK = "CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END";

export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private hydrate(row: Record<string, unknown>): TaskRow {
    const deps = this.db
      .prepare("SELECT depends_on FROM task_deps WHERE task_id = ? ORDER BY depends_on")
      .all(String(row.id)) as Array<{ depends_on: string }>;
    return {
      id: String(row.id),
      department: String(row.department),
      worker: String(row.worker),
      project: String(row.project),
      title: String(row.title),
      brief: String(row.brief),
      role: String(row.role),
      staff: (row.staff as string | null) ?? null,
      kits: JSON.parse(String(row.kits || "[]")) as string[],
      mcps: JSON.parse(String(row.mcps || "[]")) as string[],
      deliverable_type: (row.deliverable_type as DeliverableType) || "git_branch",
      autonomy_tier: (row.autonomy_tier as AutonomyTier) || "L1",
      background: Boolean(row.background),
      priority: (row.priority as TaskRow["priority"]) || "normal",
      status: (row.status as TaskStatus) || "backlog",
      max_tokens: (row.max_tokens as number | null) ?? null,
      max_wall_clock_ms: (row.max_wall_clock_ms as number | null) ?? null,
      retries: Number(row.retries ?? 0),
      max_retries: Number(row.max_retries ?? 2),
      job_id: (row.job_id as string | null) ?? null,
      attempt_id: (row.attempt_id as string | null) ?? null,
      depends_on: deps.map((d) => d.depends_on),
      placement: (row.placement as Placement) || "fixed",
      created_by: String(row.created_by ?? "you"),
      result: (row.result as string | null) ?? null,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
    };
  }

  get(id: string): TaskRow {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`no task ${id}`);
    return this.hydrate(row);
  }

  list(filter: { department?: string; status?: TaskStatus; project?: string } = {}): TaskRow[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.department) {
      where.push("department = ?");
      args.push(filter.department);
    }
    if (filter.status) {
      where.push("status = ?");
      args.push(filter.status);
    }
    if (filter.project) {
      where.push("(worker || '/' || project) = ?");
      args.push(filter.project);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${PRIORITY_RANK}, created_at`;
    const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  create(input: CreateTaskInput, now = Date.now()): TaskRow {
    if (!input.title?.trim()) throw new Error("task title is required");
    if (!input.worker?.trim() || !input.project?.trim()) throw new Error("task worker and project are required");
    const id = `task_${randomUUID().slice(0, 12)}`;
    const deps = [...new Set(input.dependsOn ?? [])];
    for (const d of deps) {
      if (!this.db.prepare("SELECT 1 FROM tasks WHERE id = ?").get(d)) throw new Error(`unknown dependency task ${d}`);
    }
    const initialStatus: TaskStatus = input.status === "proposed" ? "proposed" : deps.length > 0 ? "backlog" : (input.status ?? "ready");
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, department, worker, project, title, brief, role, staff, kits, mcps,
          deliverable_type, autonomy_tier, background, priority, status,
          max_tokens, max_wall_clock_ms, retries, max_retries, placement, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.department ?? "general",
        input.worker,
        input.project,
        input.title.trim(),
        input.brief ?? "",
        input.role ?? "engineer",
        input.staff ?? null,
        JSON.stringify(input.kits ?? []),
        JSON.stringify(input.mcps ?? []),
        input.deliverableType ?? "git_branch",
        input.autonomyTier ?? "L1",
        input.background === false ? 0 : 1,
        input.priority ?? "normal",
        initialStatus,
        input.maxTokens ?? null,
        input.maxWallClockMs ?? null,
        input.maxRetries ?? 2,
        input.placement ?? "fixed",
        input.createdBy ?? "you",
        now,
        now,
      );
    for (const d of deps) {
      this.db.prepare("INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)").run(id, d);
    }
    return this.get(id);
  }

  update(
    id: string,
    patch: Partial<{ status: TaskStatus; priority: TaskRow["priority"]; brief: string; role: string; staff: string | null; mcps: string[]; kits: string[] }>,
    now = Date.now(),
  ): TaskRow {
    const existing = this.get(id);
    this.db
      .prepare(
        `UPDATE tasks SET status = ?, priority = ?, brief = ?, role = ?, staff = ?, mcps = ?, kits = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.priority ?? existing.priority,
        patch.brief ?? existing.brief,
        patch.role ?? existing.role,
        patch.staff !== undefined ? patch.staff : existing.staff,
        JSON.stringify(patch.mcps ?? existing.mcps),
        JSON.stringify(patch.kits ?? existing.kits),
        now,
        id,
      );
    return this.get(id);
  }

  linkRun(taskId: string, jobId: string, attemptId: string, now = Date.now()) {
    this.db
      .prepare("UPDATE tasks SET status = 'running', job_id = ?, attempt_id = ?, updated_at = ? WHERE id = ?")
      .run(jobId, attemptId, now, taskId);
  }

  /** A job started directly (not from a task) becomes a running task, so all work is in one place. */
  adopt(input: { worker: string; project: string; title: string; brief: string; role: string; staff: string | null; kits: string[]; department: string; background: boolean; createdBy: string; jobId: string; attemptId: string }, now = Date.now()): TaskRow {
    const task = this.create({
      worker: input.worker, project: input.project, title: input.title, brief: input.brief, role: input.role,
      staff: input.staff, kits: input.kits, department: input.department, background: input.background,
      createdBy: input.createdBy, maxRetries: 0, status: "ready",
    }, now);
    this.linkRun(task.id, input.jobId, input.attemptId, now);
    return this.get(task.id);
  }

  /** The task an Attempt runs, if any. */
  forAttempt(attemptId: string): TaskRow | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE attempt_id = ?").get(attemptId) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  forJob(jobId: string): TaskRow | undefined {
    const row = this.db.prepare("SELECT * FROM tasks WHERE job_id = ? ORDER BY updated_at DESC LIMIT 1").get(jobId) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : undefined;
  }

  setResult(id: string, result: string, now = Date.now()) {
    this.db.prepare("UPDATE tasks SET result = ?, updated_at = ? WHERE id = ?").run(result, now, id);
  }

  /** Where a task actually runs (an `any` task is placed when it starts). */
  place(id: string, worker: string, project: string, now = Date.now()) {
    this.db.prepare("UPDATE tasks SET worker = ?, project = ?, updated_at = ? WHERE id = ?").run(worker, project, now, id);
  }

  /** Approve a proposed task: it waits for its dependencies, then starts. */
  approve(id: string, now = Date.now()): TaskRow {
    const t = this.get(id);
    if (t.status !== "proposed") throw new Error(`task ${id} is ${t.status}, not proposed`);
    this.db.prepare("UPDATE tasks SET status = 'backlog', updated_at = ? WHERE id = ?").run(now, id);
    this.promoteEligible(now);
    return this.get(id);
  }

  /** Accept a task's result: it is done, and the tasks that depend on it can start. */
  accept(id: string, now = Date.now()): TaskRow {
    const t = this.get(id);
    if (!["needs_you", "blocked", "running"].includes(t.status)) throw new Error(`task ${id} is ${t.status}; there is nothing to accept`);
    this.db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?").run(now, id);
    this.promoteEligible(now);
    return this.get(id);
  }

  /** Remove a task that hasn't started. Tasks that depend on it lose that dependency. */
  discard(id: string) {
    const t = this.get(id);
    if (t.status === "running") throw new Error("the task is running; cancel its job first");
    this.db.prepare("DELETE FROM task_deps WHERE task_id = ? OR depends_on = ?").run(id, id);
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    this.promoteEligible();
  }

  /** What the tasks this one depends on produced, for its brief. */
  dependencyContext(task: TaskRow): string {
    if (!task.depends_on.length) return "";
    const lines = task.depends_on.map((d) => {
      const dep = this.get(d);
      const where = dep.attempt_id ? ` (ran on ${dep.worker})` : "";
      return `### ${dep.title}${where}\n${dep.result ?? "(no handoff notes were recorded)"}`;
    });
    return `\n\n## Results from the tasks this builds on\n\n${lines.join("\n\n")}`;
  }

  /** The machine a task must run on because a git-branch dependency's work is there. */
  pinnedWorker(task: TaskRow): string | undefined {
    for (const d of task.depends_on) {
      const dep = this.get(d);
      if (dep.deliverable_type === "git_branch" && dep.attempt_id) return dep.worker;
    }
    return undefined;
  }

  /** Deterministically promote backlog tasks whose dependencies are all `done`. */
  promoteEligible(now = Date.now()): TaskRow[] {
    const eligible = this.db
      .prepare(
        `SELECT t.id FROM tasks t
         WHERE t.status = 'backlog'
           AND NOT EXISTS (
             SELECT 1 FROM task_deps d JOIN tasks dep ON dep.id = d.depends_on
             WHERE d.task_id = t.id AND dep.status != 'done'
           )`,
      )
      .all() as Array<{ id: string }>;
    for (const { id } of eligible) {
      this.db.prepare("UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ?").run(now, id);
    }
    return eligible.map((e) => this.get(e.id));
  }

  /** Sync running tasks with their linked Attempt's execution state. */
  syncFromAttempts(now = Date.now()): void {
    const active = this.db
      .prepare("SELECT * FROM tasks WHERE status = 'running' AND attempt_id IS NOT NULL")
      .all() as Array<Record<string, unknown>>;
    for (const raw of active) {
      const task = this.hydrate(raw);
      const a = this.db.prepare("SELECT * FROM attempts WHERE id = ?").get(task.attempt_id!) as Attempt | undefined;
      if (!a) continue;
      if (a.state === "awaiting_input") {
        this.db.prepare("UPDATE tasks SET status = 'needs_you', updated_at = ? WHERE id = ?").run(now, task.id);
      } else if (a.state === "result_available") {
        // L0 (read-only research/diagnostics/drafts) auto-completes; L1/L2 routes to human Inbox.
        const next: TaskStatus = task.autonomy_tier === "L0" ? "done" : "needs_you";
        this.db.prepare("UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?").run(next, now, task.id);
      } else if (a.state === "failed" || a.state === "stopped") {
        if (!a.cancel_requested && task.retries < task.max_retries) {
          this.db
            .prepare("UPDATE tasks SET status = 'ready', retries = retries + 1, job_id = NULL, attempt_id = NULL, updated_at = ? WHERE id = ?")
            .run(now, task.id);
        } else {
          this.db.prepare("UPDATE tasks SET status = 'needs_you', updated_at = ? WHERE id = ?").run(now, task.id);
        }
      }
    }
    this.promoteEligible(now);
  }

  /** Ready tasks ordered by priority, oldest first. */
  readyQueue(limit = 20): TaskRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM tasks WHERE status = 'ready' ORDER BY ${PRIORITY_RANK}, created_at LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  /** Human-facing 3-bucket Inbox: Needs you / Running / Done. */
  inbox() {
    const tasks = this.list();
    const jobs = this.db
      .prepare(
        `SELECT j.*, a.id AS attempt_id, a.state AS attempt_state, a.worker, a.role, a.verdict, a.error, a.last_turn_at
         FROM jobs j
         JOIN attempts a ON a.job_id = j.id
         WHERE a.created_at = (SELECT MAX(created_at) FROM attempts b WHERE b.job_id = j.id)
         ORDER BY j.created_at DESC LIMIT 60`,
      )
      .all() as unknown as Array<Job & { attempt_id: string; attempt_state: string; worker: string; role: string | null; verdict: string | null; error: string | null; last_turn_at: number | null }>;

    const linkedJobIds = new Set(tasks.map((t) => t.job_id).filter(Boolean));
    const unlinkedJobs = jobs.filter((j) => !linkedJobIds.has(j.id));

    return {
      needsYou: {
        tasks: tasks.filter((t) => t.status === "needs_you" || t.status === "blocked" || t.status === "proposed"),
        jobs: unlinkedJobs.filter(
          (j) =>
            j.attempt_state === "awaiting_input" ||
            j.attempt_state === "failed" ||
            (j.attempt_state === "result_available" && j.kind === "work" && !j.milestone),
        ),
      },
      running: {
        tasks: tasks.filter((t) => t.status === "running" || t.status === "ready" || t.status === "backlog"),
        jobs: unlinkedJobs.filter((j) => ["queued", "preparing", "running", "capacity_paused"].includes(j.attempt_state)),
      },
      done: {
        tasks: tasks.filter((t) => t.status === "done"),
        jobs: unlinkedJobs.filter(
          (j) =>
            j.milestone === "accepted" ||
            j.milestone === "integrated" ||
            (j.attempt_state === "result_available" && j.kind !== "work"),
        ),
      },
    };
  }
}
