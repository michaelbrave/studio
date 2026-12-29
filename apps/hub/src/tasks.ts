// Executable SQLite Task DAG, deterministic backlog scheduler, and Inbox view.
// Replaces passive markdown board cards for autonomous orchestration while giving humans a
// minimal 3-bucket Inbox: Needs you / Running / Done.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Attempt, Job } from "./db.ts";

export type TaskStatus = "backlog" | "ready" | "running" | "needs_you" | "done" | "blocked";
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
  status?: "backlog" | "ready";
  dependsOn?: string[];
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
    const initialStatus: TaskStatus = deps.length > 0 ? "backlog" : (input.status ?? "ready");
    this.db
      .prepare(
        `INSERT INTO tasks (
          id, department, worker, project, title, brief, role, staff, kits, mcps,
          deliverable_type, autonomy_tier, background, priority, status,
          max_tokens, max_wall_clock_ms, retries, max_retries, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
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
        tasks: tasks.filter((t) => t.status === "needs_you" || t.status === "blocked"),
        jobs: unlinkedJobs.filter(
          (j) =>
            j.attempt_state === "awaiting_input" ||
            j.attempt_state === "failed" ||
            (j.attempt_state === "result_available" && j.kind === "work" && !j.milestone),
        ),
      },
      running: {
        tasks: tasks.filter((t) => t.status === "running" || t.status === "ready"),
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
