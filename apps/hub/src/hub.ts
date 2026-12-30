// The hub: owns Jobs/Attempts, talks to each worker's T3, and keeps Attempts reconciled.
// Studio clients use this, never T3 directly (PLAN.md §8).

import { readFileSync, readdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  PROVIDERS,
  applyOverlay,
  compileLoadout,
  loadKit,
  loadLoadout,
  loadRole,
  removeOverlay,
  scanWorktree,
  type Provider,
} from "@studio/kits";
import { buildScene } from "@studio/sim";
import { STUDIO_HOME, T3Worker, readWorker } from "@studio/t3-bridge";
import { writeSettings, type RoleRoute } from "./access.ts";
import { TERMINAL_STATES, type Attempt, type Job, type JobKind } from "./db.ts";
import { Dispatcher, type LaunchSetup, type WorkerPort } from "./dispatch.ts";
import { BriefLog, briefDue, composeBrief, dayKey, type LogRow } from "./brief.ts";
import { parseHandoff, sameCommit } from "./handoff.ts";
import { Notifier, type AttemptView, type NotifyConfig } from "./notify.ts";
import { deliverKitRemote } from "./remoteKit.ts";
import { Staff, discoverAgents, discoverTools, userTools, type HireInput } from "./staff.ts";
import { sameFolder } from "./desk.ts";
import { Watch } from "./watch.ts";
import { listProjects, readTail, t3WorkerPort, toExecutionState, steer, supportsSteering } from "./t3Worker.ts";
import type { Vault } from "./vault.ts";
import { Workflow } from "./workflow.ts";
import { connectionIssue } from "./connections.ts";
import { loadAttemptTokens, readFullTokens, saveAttemptTokens, tokenBreakdown } from "./tokens.ts";
import { resolveModelForTier } from "./tiers.ts";
import { loadMcpRegistry, upsertMcpServer, type McpRegistry, type RegistryMcpEntry } from "./mcpRegistry.ts";
import { McpPool, createSessionGrant, getSessionGrantByAttempt, updateSessionGrant } from "./mcpGateway.ts";
import { hostname } from "node:os";
import type { ReportEvent } from "./watch.ts";
import { TaskStore, type CreateTaskInput, type DeliverableType, type TaskRow } from "./tasks.ts";
import { DepartmentStore } from "./departments.ts";

/** Studio runtime name → T3 provider instance id. */
export const INSTANCE: Record<Provider, string> = {
  claude: "claudeAgent",
  codex: "codex",
  opencode: "opencode",
  "commandcode-api": "commandcode-api",
  commandcode: "commandcode",
};

/**
 * How each harness appears in the studio: the shirt colour, and the vendor whose logo and model
 * name are printed on it (PLAN.md §10).
 */
export const HARNESSES: Record<Provider, { label: string; vendor: string; color: string; instanceId: string }> = {
  claude: { label: "Claude Code", vendor: "Anthropic", color: "#D97757", instanceId: "claudeAgent" },
  codex: { label: "Codex", vendor: "OpenAI", color: "#10A37F", instanceId: "codex" },
  // OpenCode's own brand is black and white; violet keeps its shirts apart from the other two.
  opencode: { label: "OpenCode", vendor: "OpenCode", color: "#6E56CF", instanceId: "opencode" },
  "commandcode-api": { label: "Command Code API", vendor: "Command Code", color: "#F59E0B", instanceId: "commandcode-api" },
  commandcode: { label: "Command Code", vendor: "Command Code", color: "#0EA5E9", instanceId: "commandcode" },
};

const COMMANDCODE_INSTANCES = new Set(["commandcode", "commandcode-api"]);

/** Order Command Code models with DeepSeek V4.1 Flash first and high-burn Kimi models last. */
function orderModels(instanceId: string, models: string[]): string[] {
  const unique = [...new Set(models.filter(Boolean))];
  if (!COMMANDCODE_INSTANCES.has(instanceId)) return unique;
  const preferred = unique.filter((m) => /^deepseek\/deepseek-v4\.1-flash$/i.test(m));
  const normal = unique.filter((m) => !/^deepseek\/deepseek-v4\.1-flash$/i.test(m) && !/kimi/i.test(m));
  const avoided = unique.filter((m) => /kimi/i.test(m));
  return [...preferred, ...normal, ...avoided];
}

export interface WorkerConn {
  name: string;
  url: string;
  /** Hub and worker share a filesystem, so the Kit overlay can be applied directly. */
  local: boolean;
  t3?: T3Worker;
  error?: string;
  issue?: ReturnType<typeof connectionIssue>;
  models: Record<string, string[]>;
  /** T3's id for this machine; with the worker's address it makes links into T3's own UI. */
  environmentId?: string;
}

/** A plan's usage window as T3 reads it from the provider (session, weekly...). */
export interface UsageWindow {
  label: string;
  kind: string;
  usedPercent: number;
  resetsAt: string | null;
}

/** Attempt states in which the agent is still on the job. */
export const ACTIVE_STATES = ["queued", "preparing", "running", "awaiting_input", "capacity_paused", "status_unknown"] as const;

/** Prompt-cache warmth classification from idle duration since last turn. */
export function cacheStatus(lastTurnAt: number | null | undefined, now = Date.now()): "warm" | "extended" | "cold" {
  if (!lastTurnAt) return "cold";
  const idle = Math.max(0, now - lastTurnAt);
  if (idle < 4.5 * 60_000) return "warm";
  if (idle < 55 * 60_000) return "extended";
  return "cold";
}

export interface SchedulerPolicy {
  maxGlobalConcurrent: number;
  maxPerWorker: number;
  maxPerProject: number;
  /** Soft usage % where new background/autonomous tasks pause and running ones wrap up cleanly. */
  backgroundReservePercent: number;
  /** Hard usage % where all launches pause (including interactive work). */
  hardLimitPercent: number;
  /** Default token cap per autonomous attempt (0 = disabled). */
  maxTaskTokens: number;
  /** Default wall-clock cap per autonomous attempt in ms (0 = disabled). */
  maxTaskWallClockMs: number;
}

export const DEFAULT_POLICY: SchedulerPolicy = {
  maxGlobalConcurrent: 4,
  maxPerWorker: 3,
  maxPerProject: 2,
  backgroundReservePercent: 75,
  hardLimitPercent: 100,
  maxTaskTokens: 250_000,
  maxTaskWallClockMs: 45 * 60_000,
};

function publicAttempt(a: Attempt) {
  const { id, job_id, worker, state, thread_id, last_observed_at, cancel_requested, error,
    role, kits, provider, model, result_commit, verdict, review_note, staff, seen_at,
    created_at, gateway_seen_at, kit_delivery } = a;
  return { id, job_id, worker, state, thread_id, last_observed_at, cancel_requested, error,
    role, kits, provider, model, result_commit, verdict, review_note, staff, seen_at,
    created_at, gateway_seen_at, kit_delivery };
}

type Equipped = Awaited<ReturnType<typeof loadLoadout>>;

function kitServers(loadout: Equipped) {
  return loadout.kits.flatMap(k => k.manifest.gateway ?? []);
}

/** The floor for sessions on machines that aren't workers (and the file feed's sessions). */
export const EXTERNAL_FLOOR = "External sessions";

export class Hub {
  launchesPaused = false;
  /** Concurrency, soft 75% background reserve, and circuit-breaker limits. */
  policy: SchedulerPolicy = { ...DEFAULT_POLICY };
  /** Role → provider instance / model / effort overrides (persisted in STUDIO_HOME/settings.json). */
  roleRouting: Record<string, RoleRoute> = {};
  private draining = false;
  readonly watch: Watch;
  readonly db: DatabaseSync;
  readonly dispatcher: Dispatcher;
  readonly workflow: Workflow;
  readonly tasks: TaskStore;
  readonly departments: DepartmentStore;
  /** Built-in Roles and Kits first, then the ones made in Studio (STUDIO_HOME). */
  readonly rolesDirs: string[];
  readonly kitsDirs: string[];
  /** The Studio chat's folder (desk.ts); its T3 project is hidden from project lists. */
  deskDir: string | null = null;
  /** Base URL for the Hub MCP Gateway (e.g. http://127.0.0.1:4600); set by server.ts. */
  gatewayBaseUrl: string | null = null;
  /** Home directory for Studio config files (mcps.yaml, staff, etc.). */
  readonly homeDir: string | null;
  /** Shared lazy pool for downstream MCP servers behind /mcp/gw/:token. */
  readonly mcpPool = new McpPool();
  /** Hired agents; null when the hub has no home folder to keep them in (tests). */
  readonly staff: Staff | null;
  readonly workers = new Map<string, WorkerConn>();
  /** Latest visible activity per running Attempt, refreshed each tick (for the studio view). */
  private readonly activity: Record<string, { kind: string; title: string | null }> = {};
  /** Desk assignments from the previous scene, so agents keep their desks. */
  private seats: Record<string, number> = {};
  private readonly ports: Record<string, WorkerPort> = {};
  readonly notifier: Notifier;
  private readonly briefs: BriefLog;
  /** Machine liveness for notifications, checked every 30 s (the page checks its own on each poll). */
  private liveness: { at: number; workers: Array<{ name: string; online: boolean }> } = { at: 0, workers: [] };
  /** Plan usage per harness: the last reading from each machine's T3, never awaited by the page. */
  private usageCache: { at: number; data: UsageReport } | null = null;
  private usageReading: Promise<UsageReport> | null = null;
  /** Per machine: when Studio last asked its T3 to re-check usage, and any check in flight. */
  private readonly usageChecks = new Map<string, { at: number; running: Promise<void> | null }>();
  /** Finished Attempts already seen, so each newly finished one triggers one usage check. */
  private finishedSeen: Set<string> | null = null;

  constructor(db: DatabaseSync, dirs: { roles: string; kits: string; packs?: string; home?: string }, vault: Vault, notify: NotifyConfig | null = null) {
    this.db = db;
    this.watch = new Watch(db);
    this.homeDir = dirs.home ?? null;
    this.staff = dirs.home ? new Staff(dirs.home, { roles: dirs.roles, kits: dirs.kits }) : null;
    const packRoles: string[] = [];
    const packKits: string[] = [];
    if (dirs.packs) {
      try {
        for (const entry of readdirSync(dirs.packs, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          packRoles.push(join(dirs.packs, entry.name, "roles"));
          packKits.push(join(dirs.packs, entry.name, "kits"));
        }
      } catch {}
    }
    this.rolesDirs = [dirs.roles, ...packRoles, ...(this.staff ? [this.staff.rolesDir] : [])];
    this.kitsDirs = [dirs.kits, ...packKits, ...(this.staff ? [this.staff.kitsDir] : [])];
    this.dispatcher = new Dispatcher(db, { workers: this.ports });
    this.workflow = new Workflow(this, vault);
    this.tasks = new TaskStore(db);
    this.departments = new DepartmentStore(db);
    this.notifier = new Notifier(db, notify);
    this.briefs = new BriefLog(db);
    if (this.homeDir) {
      try {
        const raw = JSON.parse(readFileSync(join(this.homeDir, "settings.json"), "utf8")) as { roleRouting?: Record<string, RoleRoute> };
        if (raw.roleRouting && typeof raw.roleRouting === "object") this.roleRouting = sanitizeRoleRouting(raw.roleRouting);
      } catch {}
    }
  }

  /** Save per-role provider/model/effort routing overrides (merges patch; empty route clears role). */
  async setRoleRouting(patch: Record<string, RoleRoute | null>): Promise<Record<string, RoleRoute>> {
    const next: Record<string, RoleRoute> = { ...this.roleRouting };
    for (const [role, route] of Object.entries(patch)) {
      const name = role.trim();
      if (!name) continue;
      if (!route) {
        delete next[name];
        continue;
      }
      const clean = sanitizeRoute(route);
      if (clean) next[name] = clean;
      else delete next[name];
    }
    this.roleRouting = next;
    if (this.homeDir) await writeSettings(this.homeDir, { roleRouting: next });
    return this.roleRouting;
  }

  /** Connect every worker the hub has credentials for. A worker that fails stays listed as offline. */
  async loadWorkers(): Promise<void> {
    const files = await readdir(join(STUDIO_HOME, "workers")).catch(() => [] as string[]);
    for (const f of files.filter((f) => f.endsWith(".json"))) await this.connect(f.slice(0, -5));
  }

  async pairWorker(name: string, url: string, code: string): Promise<void> {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("worker name must be kebab-case");
    // Accept the worker's plain address (what `t3 serve` prints) as well as its /mcp URL.
    const mcpUrl = new URL(/^https?:\/\//.test(url.trim()) ? url.trim() : `http://${url.trim()}`);
    if (!mcpUrl.pathname.endsWith("/mcp")) mcpUrl.pathname = `${mcpUrl.pathname.replace(/\/$/, "")}/mcp`;
    await (await T3Worker.pair(name, mcpUrl.href, code)).close();
    await this.connect(name);
  }

  private async connect(name: string): Promise<WorkerConn> {
    const { url } = await readWorker(name);
    const host = new URL(url).hostname;
    const conn: WorkerConn = { name, url, local: host === "127.0.0.1" || host === "localhost", models: {} };
    this.workers.set(name, conn);
    try {
      conn.t3 = await T3Worker.connect(name);
      const caps = await conn.t3.call<{ providers: Array<{ providerInstanceId: string; models: Array<{ id: string } | string> }> }>(
        "orchestrator_capabilities",
      );
      for (const p of caps.providers) {
        conn.models[p.providerInstanceId] = orderModels(
          p.providerInstanceId,
          p.models.map((m) => (typeof m === "string" ? m : m.id)),
        );
      }
      if (conn.t3.rpc) {
        type RpcProvider = {
          instanceId?: string;
          providerInstanceId?: string;
          status?: string;
          models?: Array<{ slug?: string; id?: string } | string>;
        };
        const cfg = (await conn.t3.rpc.call<{ providers?: RpcProvider[] }>("server.getConfig", {})) ?? {};
        for (const p of cfg.providers ?? []) {
          const id = p.instanceId ?? p.providerInstanceId;
          if (!id) continue;
          if (p.status === "disabled") {
            delete conn.models[id];
            continue;
          }
          if (Array.isArray(p.models) && p.models.length > 0) {
            const ids = p.models
              .map((m) => (typeof m === "string" ? m : (m.slug ?? m.id ?? "")))
              .filter(Boolean);
            if (ids.length > 0) conn.models[id] = orderModels(id, ids);
          }
        }
      }
      this.ports[name] = t3WorkerPort(conn.t3);
      conn.environmentId = await conn.t3
        .call<{ environmentId?: string }>("t3_environment_read")
        .then((e) => e.environmentId, () => undefined);
    } catch (e) {
      conn.error = (e as Error).message;
      conn.issue = connectionIssue(e, conn.local);
      delete this.ports[name];
      await conn.t3?.close().catch(() => {});
      conn.t3 = undefined;
    }
    return conn;
  }

  async reconnect(name: string) {
    const previous = this.workers.get(name);
    if (!previous) throw new Error(`unknown worker ${name}`);
    previous.t3?.rpc?.close();
    await previous.t3?.close().catch(() => {});
    const conn = await this.connect(name);
    if (conn.error) throw new Error(conn.issue?.label ?? conn.error);
    this.usageCache = null;
    return { ok: true };
  }

  /** Open through Studio so each browser gets its own one-time T3 sign-in. */
  threadUrl(worker: string, threadId: string | null): string | null {
    const conn = this.workers.get(worker);
    if (!conn || !threadId) return null;
    return `/t3-open.html?${new URLSearchParams({ worker, thread: threadId })}`;
  }

  async browserLink(worker: string, threadId: string) {
    if (typeof threadId !== "string" || !threadId.trim() || threadId.length > 512) throw new Error("Choose a T3 thread to open.");
    const conn = this.workers.get(worker);
    if (!conn?.t3?.rpc) throw new Error("This computer needs a working Studio pairing. Use its repair or pairing control in Studio first.");
    const environmentId = conn.environmentId ?? (await conn.t3.call<{ environmentId: string }>("t3_environment_read")).environmentId;
    if (!environmentId) throw new Error("T3 did not identify its environment. Retry the computer's connection in Studio.");
    const url = new URL(`/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`, new URL(conn.url).origin);
    if (!["http:", "https:"].includes(url.protocol)) throw new Error("This T3 computer needs an HTTP or HTTPS address.");
    const { credential } = await conn.t3.rpc.post<{ credential: string }>("/api/auth/pairing-token", { label: "Studio browser" });
    if (typeof credential !== "string" || !credential.trim()) throw new Error("T3 did not return a browser pairing code. Repair the computer's connection in Studio.");
    // T3 consumes this bootstrap credential and scrubs the fragment; never send the hub's token.
    url.hash = new URLSearchParams({ token: credential }).toString();
    return { url: url.href };
  }

  /** Hired staff with a job on right now. */
  busyStaff(): Set<string> {
    const marks = ACTIVE_STATES.map(() => "?").join(", ");
    const rows = this.db.prepare(`SELECT DISTINCT staff FROM attempts WHERE staff IS NOT NULL AND state IN (${marks})`).all(...ACTIVE_STATES) as Array<{ staff: string }>;
    return new Set(rows.map((r) => r.staff));
  }

  /** A hired staff member in this role with no job on, if there is one: they get the work before anyone new. */
  async freeStaff(role: string, prefer: (m: { runtime: Provider; worker: string }) => boolean = () => true) {
    const busy = this.busyStaff();
    const free = ((await this.staff?.list()) ?? []).filter((m) => m.role === role && !busy.has(m.name));
    return free.find(prefer) ?? free[0] ?? null;
  }

  t3(name: string): T3Worker {
    const conn = this.workers.get(name);
    if (!conn?.t3) throw new Error(`worker ${name} is offline${conn?.error ? `: ${conn.error}` : ""}`);
    return conn.t3;
  }

  /** Each named folder once, from the first of `dirs` that has it; `custom` is true outside the repo. */
  private async folders(dirs: string[]): Promise<Array<{ path: string; custom: boolean }>> {
    const seen = new Set<string>();
    const out: Array<{ path: string; custom: boolean }> = [];
    for (const [i, dir] of dirs.entries()) {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const n of entries.filter((d) => d.isDirectory()).map((d) => d.name).sort()) {
        if (seen.has(n)) continue;
        seen.add(n);
        out.push({ path: join(dir, n), custom: i > 0 });
      }
    }
    return out;
  }

  /** Roles and Kits as the UI shows them: hats, and the widgets that go on desks. */
  async catalog() {
    // A Role or Kit you made that no longer loads is left out rather than breaking the whole page.
    const load = async <T extends object>(dirs: string[], fn: (p: string) => Promise<T>) =>
      (
        await Promise.all(
          (await this.folders(dirs)).map(async (f) => {
            try {
              return { ...(await fn(f.path)), custom: f.custom };
            } catch (e) {
              if (!f.custom) throw e;
              console.error(`skipping ${f.path}: ${(e as Error).message}`);
              return null;
            }
          }),
        )
      ).filter((x) => x !== null);
    const roles = await load(this.rolesDirs, loadRole);
    roles.sort((a, b) => Number(b.manifest.name === "engineer") - Number(a.manifest.name === "engineer"));
    const kits = await load(this.kitsDirs, loadKit);
    return {
      roles: roles.map(({ manifest: r, custom }) => ({
        custom,
        name: r.name,
        title: r.title,
        department: r.department,
        categories: r.ratings,
        description: r.description,
        preferred: r.runtime.preferred,
        runtimes: [...new Set([r.runtime.preferred, ...r.runtime.fallback, ...PROVIDERS])],
        model: r.model.default ?? null,
        kits: r.kits,
      })),
      kits: kits.map(({ manifest: k, mcpServers, custom }) => ({
        custom,
        mcp: [...Object.keys(mcpServers), ...(k.gateway ?? [])],
        name: k.name,
        title: k.title,
        description: k.description,
        widget: k.game.widget,
        skills: k.skills,
      })),
      harnesses: HARNESSES,
    };
  }

  private async scanWorkers() {
    const watched = this.watch.projects();
    const workers = await Promise.all(
      [...this.workers.values()].map(async (w) => {
        if (!w.t3) await this.connect(w.name); // retry workers that were down
        const conn = this.workers.get(w.name)!;
        let projects: Array<{ id: string; title: string; workspaceRoot: string; desk?: boolean }> = [];
        let error = conn.error ?? null;
        let issue = conn.issue ?? null;
        if (conn.t3) {
          // The project list doubles as the liveness check: a worker is online if it answers.
          try {
            projects = await listProjects<(typeof projects)[number]>(conn.t3);
            error = null;
            issue = conn.t3.rpc ? null : { kind: "pairing", label: "Pair again to enable usage and approval controls" };
            const desk = this.deskDir;
            if (conn.local && desk) projects = projects.map((p) => (sameFolder(p.workspaceRoot, desk) ? { ...p, desk: true } : p));
          } catch (e) {
            error = (e as Error).message;
            issue = connectionIssue(e, conn.local);
          }
        }
        const failures: string[] = [];
        await Promise.all(watched.filter(p => p.worker === w.name).map(async ({ project }) => {
          if (!await this.watch.scan(w.name, project, error ? undefined : conn.t3)) failures.push(project);
        }));
        return {
          failures,
          name: conn.name,
          url: conn.url,
          local: conn.local,
          online: conn.t3 !== undefined && error === null,
          error,
          issue,
          providers: Object.entries(conn.models)
            .filter(([id]) => Object.values(INSTANCE).includes(id))
            .map(([id, models]) => ({ id, models })),
          projects,
        };
      }),
    );
    const feedOk = !this.homeDir || await this.watch.readFeed(this.homeDir);
    return { workers, feedOk };
  }

  private snapshot?: { at: number; result: ReturnType<Hub["scanWorkers"]> };

  watchProject(worker: string, project: string, enabled: boolean) {
    if (!this.workers.has(worker)) throw new Error("Unknown worker");
    this.watch.set(worker, project, enabled);
    this.snapshot = undefined;
  }

  private catalogCache?: { at: number; data: ReturnType<Hub["catalog"]> };

  async state() {
    if (!this.snapshot || Date.now() - this.snapshot.at > 1500) {
      const result = this.scanWorkers();
      this.snapshot = { at: Infinity, result };
      const expire = () => { if (this.snapshot?.result === result) this.snapshot.at = Date.now(); };
      result.then(expire, expire);
    }
    const { workers, feedOk } = await this.snapshot.result;
    const observed = this.watch.list().map(s => ({ ...s,
      projectName: workers.find(w => w.name === s.worker)?.projects.find(p => p.id === s.project)?.title ?? s.project,
      t3Url: s.readOnly ? null : this.threadUrl(s.worker, s.threadId),
      state: s.stale ? "status_unknown" : toExecutionState(s.status),
    }));
    const jobs = this.db.prepare("SELECT * FROM jobs ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
    const attempts = this.db.prepare("SELECT * FROM attempts ORDER BY created_at").all() as unknown as Attempt[];
    if (!this.catalogCache || Date.now() - this.catalogCache.at > 30_000)
      this.catalogCache = { at: Date.now(), data: this.catalog() };
    const catalog = await this.catalogCache.data;
    const staff = (await this.staff?.list()) ?? [];
    const grouped = new Map<string, Attempt[]>();
    for (const a of attempts) {
      if (!grouped.has(a.job_id)) grouped.set(a.job_id, []);
      grouped.get(a.job_id)!.push(a);
    }
    const jobsWithAttempts = jobs.map((j) => ({
      ...j,
      attempts: (grouped.get(String(j.id)) ?? []).map((a) => ({ ...publicAttempt(a), t3_url: this.threadUrl(a.worker, a.thread_id) })),
    }));
    const tasks = this.tasks.list();
    const scene = buildScene(
      {
        now: Date.now(),
        workers: [...workers, ...(observed.some(s => s.worker === EXTERNAL_FLOOR) ? [{ name: EXTERNAL_FLOOR, local: false, online: feedOk, error: feedOk ? null : "Feed unavailable" }] : [])],
        observed,
        roles: catalog.roles,
        kits: catalog.kits,
        harnesses: catalog.harnesses,
        jobs: jobsWithAttempts as never,
        tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, role: t.role, project: `${t.worker}/${t.project}` })),
        activity: this.activity,
        staff,
      },
      this.seats,
    );
    this.seats = scene.seats;
    return {
      workers,
      observed,
      watched: this.watch.projects(),
      feedOk,
      ...catalog,
      roleRouting: this.roleRouting,
      departments: this.departments.list(),
      staff,
      jobs: jobsWithAttempts,
      tasks,
      ratings: this.workflow.ratedAttempts(),
      scene,
    };
  }

  async steerAttempt(id: string, message: string) {
    const a = this.dispatcher.get(id);
    if (!a.thread_id || a.state !== "running" || a.cancel_requested) throw new Error("Attempt is not running");
    await steer(this.t3(a.worker), a.thread_id, message);
  }

  async observedDetail(id: string) {
    const detail = await this.watch.detail(id, worker => this.t3(worker));
    const session = this.watch.list().find(s => s.id === id);
    const requests = session && detail.status === "waiting"
      ? await this.openRequests(session.worker, session.threadId, detail.messages) : [];
    return { ...detail, requests };
  }

  async answerObserved(id: string, requestId: string, decision: string) {
    const { requests } = await this.observedDetail(id);
    const session = this.watch.list().find(s => s.id === id);
    if (!session || session.stale || session.readOnly || session.chatId || !requests.some(r => r.id === requestId))
      throw new Error("This request is no longer available");
    if (!["accept", "decline"].includes(decision)) throw new Error("Choose a one-time decision");
    const rpc = this.t3(session.worker).rpc;
    if (!rpc) throw new Error("Open in T3 to respond");
    await rpc.dispatch({ type: "runtime-request.respond", threadId: session.threadId, requestId, decision }, "respond:" + requestId);
  }

  async createProject(worker: string, title: string, workspaceRoot?: string) {
    return this.t3(worker).call("t3_project_create", {
      title,
      ...(workspaceRoot ? { workspaceRoot, createWorkspaceRootIfMissing: true } : {}),
    });
  }

  private async equipGateway(loadout: Equipped, names: string[], token: string) {
    if (!this.gatewayBaseUrl) throw new Error("Studio gateway is not configured");
    await this.checkServers(names);
    for (const name of names) {
      if (Object.hasOwn(loadout.mcpServers, name)) throw new Error("Duplicate direct and gateway MCP: " + name);
    }
    if (loadout.mcpServers["studio-gw"]) throw new Error("studio-gw is reserved for Studio");
    loadout.mcpServers["studio-gw"] = {
      type: "http", url: this.gatewayBaseUrl.replace(/\/$/, "") + "/mcp/gw/" + token,
      headers: { Authorization: "Bearer " + token },
    };
    loadout.permissions.allow.push("mcp__studio-gw");
  }

  private async checkServers(names: string[]) {
    const registry = await this.mcpRegistry();
    for (const name of names) if (!Object.hasOwn(registry, name)) throw new Error("Missing MCP in Studio mcps.yaml: " + name);
  }

  async preview(input: { role?: string; kits?: string[]; provider?: Provider; staff?: string }) {
    const member = input.staff ? await this.getStaff(input.staff) : null;
    const kits = member ? [...new Set([...member.kits, ...(input.kits ?? [])])] : input.kits;
    const loadout = await loadLoadout({
      rolesDir: this.rolesDirs,
      kitsDir: this.kitsDirs,
      role: member?.role ?? input.role ?? "",
      ...(kits ? { kits, ...(member ? { anyKits: true } : {}) } : {}),
    });
    if (kitServers(loadout).length) await this.equipGateway(loadout, kitServers(loadout), "preview");
    const result = compileLoadout({ loadout, provider: input.provider ?? member?.runtime ?? "claude", existing: () => undefined });
    return { launchable: result.launchable, runtimeMode: result.runtimeMode, report: result.report,
      skills: [...loadout.skills.keys()], mcps: [...Object.keys(loadout.mcpServers).filter(n => n !== "studio-gw"), ...kitServers(loadout)] };
  }

  /** Create a Job and its first Attempt, and launch it in the background. */
  async startJob(input: {
    worker: string;
    project: string;
    title: string;
    brief: string;
    role?: string;
    /** Kits to equip; omitted means the role's defaults. */
    kits?: string[];
    /** Task-scoped MCP server names from the Hub MCP Registry (mounted via /mcp/gw/:token). */
    mcps?: string[];
    provider?: Provider;
    /** Optional per-job model override; takes precedence over role routing and defaults. */
    model?: string | null;
    /** Optional per-job effort override (low | medium | high). */
    effort?: string | null;
    /** A hired staff member to do the job: its Role, Kits, harness, model and soul. */
    staff?: string;
    /** Branch or commit the Attempt's worktree starts from; the project's HEAD when omitted. */
    baseRef?: string;
    /** Makes this Job a cross-check of that Attempt. */
    reviewsAttempt?: string;
    /** Whether to cross-check this Job's result automatically (default false — opt-in). */
    autoReview?: boolean;
    kind?: JobKind;
    /** Integration jobs: the work Job being integrated. */
    targetJob?: string;
    /** "root" runs in the project's own checkout, with no Kit files written there. */
    workspace?: "worktree" | "root";
    /** The task this Job runs (the scheduler links it). Work Jobs without one become a task of their own. */
    task?: string;
    /** Who asked for it, for the task ("you", "the Studio Manager"). */
    by?: string;
    /** Autonomous/background job subject to the soft 75% reserve & graceful wrap-up. */
    background?: boolean;
    /** Optional per-attempt circuit breaker caps. */
    maxTokens?: number | null;
    maxWallClockMs?: number | null;
    /** Deliverable type ("git_branch", "vault_doc", "external_artifact"). */
    deliverableType?: DeliverableType;
    /** Department id (e.g. "game-studio", "marketing") for memory/budget isolation. */
    department?: string;
  }) {
    const member = input.staff ? await this.getStaff(input.staff) : null;
    const role = member?.role ?? input.role;
    if (!role) throw new Error("pick an agent or a role for the job");
    const route = this.roleRouting[role];
    const provider: Provider = input.provider ?? member?.runtime ?? route?.provider ?? "claude";
    const kits = member ? [...new Set([...member.kits, ...(input.kits ?? [])])] : input.kits;
    const loadout = await loadLoadout({
      rolesDir: this.rolesDirs,
      kitsDir: this.kitsDirs,
      role,
      ...(kits ? { kits, ...(member ? { anyKits: true } : {}) } : {}),
    });
    const staff = member ? { name: member.displayName, soulOverride: await this.staff!.soulOverride(member) } : undefined;
    const conn = this.workers.get(input.worker);
    if (!conn?.t3) throw new Error(`worker ${input.worker} is offline`);
    const t3 = conn.t3;
    if (!conn.local && !t3.rpc) throw new Error(`worker ${input.worker} was paired without RPC access; pair it again`);
    const projects = await listProjects<{ id: string }>(t3);
    if (!projects.some((p) => p.id === input.project)) throw new Error(`project ${input.project} not found on ${input.worker}`);

    const deptId = input.department ?? "general";
    const dept = deptId !== "general" ? this.departments.get(deptId) : null;
    const effectiveMcps = [...new Set([...kitServers(loadout), ...(dept?.default_mcps ?? []), ...(input.mcps ?? [])])];
    if (input.workspace === "root" && (member || input.kits?.length || effectiveMcps.length || Object.keys(loadout.mcpServers).length)) {
      throw new Error("Staff, explicit kits and MCPs need a dedicated worktree. Root jobs receive no Studio kit files.");
    }
    if (effectiveMcps.length) {
      await this.equipGateway(loadout, effectiveMcps, "preview");
      if (!conn.local && ["localhost","127.0.0.1","[::1]"].includes(new URL(this.gatewayBaseUrl!).hostname))
        throw new Error("Remote workers need a reachable STUDIO_GATEWAY_URL");
    }
    // Check the loadout can be enforced on this runtime before anything is created.
    const dry = compileLoadout({ loadout, provider, existing: () => undefined });
    if (!dry.launchable) {
      const why = dry.report.filter((r) => r.status === "unsupported").map((r) => r.reason);
      throw new Error(`${loadout.role.manifest.title} cannot run on ${provider}: ${why.join("; ")}`);
    }

    const instanceId = INSTANCE[provider];
    // Precedence: explicit job override → staff member's model → role routing rule →
    // role default (if available) → provider-agnostic tier resolution → T3's first model.
    const available = conn.models[instanceId];
    const explicitModel = input.model?.trim() || null;
    const staffModel = member && member.runtime === provider ? member.model : null;
    const routeApplies = Boolean(route && (!route.provider || route.provider === provider));
    const routedModel = routeApplies && route?.model && (!available?.length || available.includes(route.model)) ? route.model : null;
    const roleModel = dry.model && (!available?.length || available.includes(dry.model)) ? dry.model : null;
    const model = explicitModel ?? staffModel ?? routedModel ?? roleModel ?? resolveModelForTier(provider, dry.tier, available) ?? available?.[0] ?? null;
    const effort = input.effort?.trim() || (routeApplies ? route?.effort : undefined) || dry.effort;
    const memoryBrief = input.workspace === "root" ? "" : await this.workflow.memoryBrief(input.worker, input.project, loadout.role.manifest, deptId);
    const jobId = this.dispatcher.createJob({
      project: input.project,
      title: input.title,
      brief: input.brief,
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.reviewsAttempt ? { reviewsAttempt: input.reviewsAttempt } : {}),
      ...(input.targetJob ? { targetJob: input.targetJob } : {}),
      ...(input.autoReview !== undefined ? { autoReview: input.autoReview } : {}),
      department: deptId,
      deliverableType: input.deliverableType ?? "git_branch",
    });
    const attemptId = this.dispatcher.createAttempt(jobId, input.worker, {
      role: loadout.role.manifest.name,
      kits: loadout.kits.map((k) => k.manifest.name),
      provider,
      model,
      snapshot: loadout.snapshot,
      staff: member?.name ?? null,
    });
    if (input.workspace === "root") this.db.prepare("UPDATE attempts SET kit_delivery = ? WHERE id = ?").run("Root checkout · no kit files", attemptId);
    // Freeze the initial memory brief & scheduling metadata on the Attempt.
    this.db
      .prepare("UPDATE attempts SET memory_brief = ?, background = ?, max_tokens = ?, max_wall_clock_ms = ? WHERE id = ?")
      .run(
        memoryBrief,
        input.background ? 1 : 0,
        input.maxTokens ?? (input.background ? this.policy.maxTaskTokens || null : null),
        input.maxWallClockMs ?? (input.background ? this.policy.maxTaskWallClockMs || null : null),
        attemptId,
      );

    // Mint a task-scoped Hub MCP Gateway grant whenever task or department default MCPs are requested.
    if (effectiveMcps.length) {
      const grant = createSessionGrant(this.db, {
        attemptId,
        department: deptId,
        mcps: effectiveMcps,
        preset: loadout.permissions.preset,
      });
      this.db.prepare("UPDATE attempts SET gateway_token = ? WHERE id = ?").run(grant.token, attemptId);
    }

    // Persist plain JSON descriptors instead of Loadout (whose skills are Maps that do not survive
    // JSON round-tripping through SQLite).
    const setup = {
      instanceId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      runtimeMode: dry.runtimeMode,
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      workspace: input.workspace ?? "worktree",
      role: loadout.role.manifest.name,
      kits: loadout.kits.map((k) => k.manifest.name),
      anyKits: Boolean(member),
      provider,
      memoryBrief,
      staff,
    };
    this.db.prepare("INSERT INTO pending_launches (attempt_id, setup) VALUES (?, ?)").run(attemptId, JSON.stringify(setup));
    // Every piece of work is a task, whoever started it, so the Inbox shows everything going on.
    if (!input.task && (input.kind ?? "work") === "work" && !input.reviewsAttempt) {
      this.tasks.adopt({
        worker: input.worker, project: input.project, title: input.title, brief: input.brief,
        role: loadout.role.manifest.name, staff: member?.name ?? null, kits: loadout.kits.map((k) => k.manifest.name),
        department: deptId, background: Boolean(input.background), createdBy: input.by ?? "you", jobId, attemptId,
      });
    }
    void this.launchQueued().catch((e) => console.error("queue check failed:", e));
    return { jobId, attemptId };
  }

  /** Direct one-line dispatch to a project without going through Studio Manager chat. */
  async quickDispatch(input: {
    project: string;
    brief: string;
    title?: string;
    role?: string;
    staff?: string;
    kits?: string[];
    provider?: Provider;
    model?: string | null;
    autoReview?: boolean;
  }) {
    const [worker, ...rest] = input.project.split("/");
    const projectId = rest.join("/");
    if (!worker || !projectId) throw new Error('project must be "<computer>/<projectId>"');
    const brief = input.brief?.trim();
    if (!brief) throw new Error("brief is required");
    const role = input.role ?? "engineer";
    const staff = input.staff ?? (await this.freeStaff(role))?.name;
    const title = input.title?.trim() || brief.replace(/\s+/g, " ").slice(0, 72);
    return this.startJob({
      worker,
      project: projectId,
      title,
      brief,
      ...(staff ? { staff } : { role }),
      ...(input.kits ? { kits: input.kits } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.autoReview !== undefined ? { autoReview: input.autoReview } : {}),
      by: "you",
    });
  }

  /** Central Hub MCP Registry (~/.config/studio/mcps.yaml). */
  async mcpRegistry(): Promise<McpRegistry> {
    if (!this.homeDir) return {};
    return loadMcpRegistry(this.homeDir);
  }

  async registerMcp(name: string, entry: RegistryMcpEntry): Promise<McpRegistry> {
    if (!this.homeDir) throw new Error("this hub has no home folder for mcps.yaml");
    return upsertMcpServer(this.homeDir, name, entry);
  }

  /** Hot-swap the MCP servers granted to a live Attempt's gateway session without restarting its thread. */
  async grantMcps(
    attemptId: string,
    mcps: string[],
    opts: { allowTools?: string[]; denyTools?: string[]; approvalTools?: string[] } = {},
  ) {
    const a = this.dispatcher.get(attemptId);
    const existing = getSessionGrantByAttempt(this.db, a.id);
    await this.checkServers(mcps);
    if (existing) {
      return updateSessionGrant(this.db, existing.token, {
        mcps,
        ...(opts.allowTools ? { allowTools: opts.allowTools } : {}),
        ...(opts.denyTools ? { denyTools: opts.denyTools } : {}),
        ...(opts.approvalTools ? { approvalTools: opts.approvalTools } : {}),
        threadId: a.thread_id,
      });
    }
    throw new Error("This thread has no Studio gateway. Start a fresh job with an MCP kit.");
  }

  /** Aggregated token spend & estimated cost across persisted attempts. */
  tokenSummary() {
    return tokenBreakdown(this.db);
  }

  /** Running jobs block a deferred update; queued jobs can wait safely across the restart. */
  busy() {
    return Boolean(this.db.prepare("SELECT 1 FROM attempts WHERE state NOT IN ('queued', 'stopped', 'failed', 'result_available') LIMIT 1").get());
  }

  async launchQueued() {
    if (this.draining || this.launchesPaused) return;
    this.draining = true;
    try {
      this.db.prepare("DELETE FROM pending_launches WHERE attempt_id IN (SELECT id FROM attempts WHERE thread_id IS NOT NULL OR state IN ('stopped','failed','result_available'))").run();
      const queued = this.db.prepare("SELECT a.*, p.setup, p.capacity_wait FROM pending_launches p JOIN attempts a ON a.id = p.attempt_id WHERE a.state = 'queued' ORDER BY a.created_at").all() as unknown as Array<Attempt & { setup: string; capacity_wait: number }>;
      if (!queued.length) return;
      // A held job starts only on a reading under two minutes old (capacityAvailable), so ask
      // its machine to re-check about once a minute; a later tick sees the answer.
      for (const w of new Set(queued.filter((a) => a.capacity_wait).map((a) => a.worker))) void this.checkUsage(w, 60_000);
      const usage = await this.usage();
      // Track active concurrency across preparing / running / awaiting_input attempts.
      const activeRows = this.db
        .prepare(
          `SELECT a.worker, j.project FROM attempts a JOIN jobs j ON j.id = a.job_id
           WHERE a.state IN ('preparing', 'running', 'awaiting_input')`,
        )
        .all() as Array<{ worker: string; project: string }>;
      let globalActive = activeRows.length;
      const byWorker = new Map<string, number>();
      const byProject = new Map<string, number>();
      for (const r of activeRows) {
        byWorker.set(r.worker, (byWorker.get(r.worker) ?? 0) + 1);
        const pk = `${r.worker}/${r.project}`;
        byProject.set(pk, (byProject.get(pk) ?? 0) + 1);
      }

      for (const a of queued) {
        if (this.launchesPaused) break;
        const conn = this.workers.get(a.worker);
        if (!conn?.t3) continue;
        const jobRow = this.db.prepare("SELECT project FROM jobs WHERE id = ?").get(a.job_id) as { project: string } | undefined;
        const projKey = `${a.worker}/${jobRow?.project ?? ""}`;
        if (
          globalActive >= this.policy.maxGlobalConcurrent ||
          (byWorker.get(a.worker) ?? 0) >= this.policy.maxPerWorker ||
          (byProject.get(projKey) ?? 0) >= this.policy.maxPerProject
        ) {
          continue;
        }
        const report = usage.find((u) => u.harness === a.provider && (u.worker === a.worker || u.workers?.includes(a.worker)));
        const limitPct = a.background ? this.policy.backgroundReservePercent : this.policy.hardLimitPercent;
        const exhausted = report?.windows.some((w) => w.usedPercent >= limitPct);
        if (exhausted && !a.capacity_wait) {
          this.db.prepare("UPDATE pending_launches SET capacity_wait = 1 WHERE attempt_id = ?").run(a.id);
          this.note(
            a,
            a.background
              ? `paused until provider usage drops below the ${limitPct}% background reserve`
              : "queued until the provider confirms usage capacity is available",
          );
        }
        if (exhausted || (a.capacity_wait && !capacityAvailable(report, Date.now(), limitPct))) continue;
        // A cancellation may have arrived while usage was being refreshed.
        if (this.dispatcher.get(a.id).state !== "queued") continue;
        globalActive += 1;
        byWorker.set(a.worker, (byWorker.get(a.worker) ?? 0) + 1);
        byProject.set(projKey, (byProject.get(projKey) ?? 0) + 1);
        const saved = JSON.parse(a.setup) as LaunchSetup & {
          role?: string;
          kits?: string[];
          anyKits?: boolean;
          loadout?: Awaited<ReturnType<typeof loadLoadout>>;
          provider: Provider;
          memoryBrief: string;
          staff?: { name: string; soulOverride?: string };
          gatewayToken?: string;
        };
        const { role: savedRole, kits: savedKits, anyKits, loadout: _legacyLoadout, provider, memoryBrief, staff, gatewayToken: _legacyToken, ...setup } = saved;
        if (setup.workspace !== "root") setup.prepare = async (worktree) => {
          // Record worktree before overlay delivery so partial failures are still tracked for cleanup.
          this.db.prepare("UPDATE attempts SET worktree_path = ? WHERE id = ?").run(worktree, a.id);
          const roleName = savedRole ?? a.role ?? "";
          const kitNames = savedKits ?? (a.kits ? (JSON.parse(a.kits) as string[]) : undefined);
          const loadout = await loadLoadout({
            rolesDir: this.rolesDirs,
            kitsDir: this.kitsDirs,
            role: roleName,
            ...(kitNames ? { kits: kitNames, anyKits: anyKits ?? true } : {}),
          });
          await this.deliverKit(conn, { attemptId: a.id, loadout, provider, memoryBrief, staff, worktree });
        };
        void this.dispatcher.launch(a.id, setup).catch((e) => console.error("queued launch failed:", e));
      }
    } finally { this.draining = false; }
  }

  /** Write the Role and Kits into a worktree, in the harness's own format. */
  private async deliverKit(
    conn: WorkerConn,
    k: {
      attemptId: string;
      loadout: Equipped;
      provider: Provider;
      memoryBrief: string;
      staff: { name: string; soulOverride?: string | undefined } | undefined;
      worktree: string;
    },
  ) {
    const a = this.dispatcher.get(k.attemptId);
    if (a.snapshot && a.snapshot !== k.loadout.snapshot) throw new Error("Role or kit changed since assignment. Start a fresh job to use the new tools.");
    const grant = getSessionGrantByAttempt(this.db, a.id);
    if (grant) await this.equipGateway(k.loadout, grant.mcps, grant.token);
    if (conn.local) {
      // Compile against the real worktree so tracked project files are respected.
      const result = compileLoadout({
        loadout: k.loadout,
        provider: k.provider,
        existing: await scanWorktree(k.worktree),
        userTools: await userTools(k.provider),
        memoryBrief: k.memoryBrief,
        ...(k.staff ? { staff: k.staff } : {}),
      });
      await applyOverlay(k.worktree, result, k.loadout.snapshot);
    } else {
      await deliverKitRemote({
        rpc: conn.t3!.rpc!,
        worktree: k.worktree,
        loadout: k.loadout,
        provider: k.provider,
        memoryBrief: k.memoryBrief,
        ...(k.staff ? { staff: k.staff } : {}),
      });
    }
    const delivery = { skills: [...k.loadout.skills.keys()], direct: Object.keys(k.loadout.mcpServers).filter(n => n !== "studio-gw") };
    this.db.prepare("UPDATE attempts SET kit_delivery = ? WHERE id = ?").run(JSON.stringify(delivery), a.id);
  }

  private async restoreKit(a: Attempt, conn: WorkerConn) {
    if (a.kit_delivery === "Setup failed") throw new Error("This thread never received its brief. Fix the kit and start a new job.");
    const job = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(a.job_id) as unknown as Job;
    if (job.kind !== "integration" && a.role && !a.worktree_path) {
      const { thread } = await conn.t3!.call<{ thread: { worktreePath: string | null } }>("t3_thread_read", { threadId: a.thread_id, limit: 1 });
      if (!thread.worktreePath && (a.gateway_token || a.kit_delivery?.startsWith("{"))) throw new Error("Missing original kit worktree");
      if (thread.worktreePath) {
        const member = a.staff ? await this.staff?.get(a.staff).catch(() => null) : null;
        const loadout = await loadLoadout({
          rolesDir: this.rolesDirs,
          kitsDir: this.kitsDirs,
          role: a.role,
          kits: a.kits ? (JSON.parse(a.kits) as string[]) : [],
          anyKits: true,
        });
        const staff = member ? { name: member.displayName, soulOverride: await this.staff!.soulOverride(member) } : undefined;
        // Reuse the frozen memoryBrief from launch so the system prompt prefix stays cache-warm.
        const memoryBrief = a.memory_brief ?? (await this.workflow.memoryBrief(a.worker, job.project, loadout.role.manifest));
        await this.deliverKit(conn, { attemptId: a.id, loadout, provider: a.provider as Provider, memoryBrief, staff, worktree: thread.worktreePath });
        this.db.prepare("UPDATE attempts SET worktree_path = ? WHERE id = ?").run(thread.worktreePath, a.id);
      }
    }
  }

  /**
   * Put a failed or stopped agent back to work in the same thread and worktree, e.g. after a
   * subscription limit. Its Kit goes back in (it was removed when the job ended), and it is told
   * to carry on where it stopped. The Attempt is watched again from here.
   */
  async restart(attemptId: string, note?: string) {
    if (this.launchesPaused) throw new Error("An update is scheduled; cancel it before restarting work.");
    const a = this.dispatcher.get(attemptId);
    if (!["failed", "stopped", "status_unknown", "capacity_paused"].includes(a.state)) throw new Error(`this agent is ${a.state.replace("_", " ")}, not stopped or failed`);
    if (!a.thread_id) throw new Error("this attempt never started a thread; start the job again instead");
    const conn = this.workers.get(a.worker);
    if (!conn?.t3) throw new Error(`computer ${a.worker} is offline`);
    if (!conn.local && !conn.t3.rpc) throw new Error(`computer ${a.worker} was paired without RPC access; pair it again`);
    await this.restoreKit(a, conn);
    const n = (this.db.prepare("SELECT COUNT(*) AS n FROM attempt_log WHERE attempt_id = ? AND reason LIKE 'restarted%'").get(a.id) as { n: number }).n;
    await conn.t3.call("t3_thread_send", {
      threadId: a.thread_id,
      message: [
        "You stopped before finishing this job (it may have been a usage limit or an error).",
        "Carry on from where you left off: check what is already done in this worktree, finish the brief, and end with the handoff as instructed.",
        note ? `A note from the user: ${note}` : "",
      ]
        .filter(Boolean)
        .join(" "),
      clientRequestId: `${a.id}-restart-${n + 1}`,
    });
    const after = await conn.t3.call<{ thread: { updatedAt: string } }>("t3_thread_read", { threadId: a.thread_id, limit: 1 });
    this.dispatcher.reopen(a.id, `restarted by you${note ? `: ${note}` : ""}`, Date.parse(after.thread.updatedAt));
    return publicAttempt(this.dispatcher.get(a.id));
  }

  /**
   * Send a follow-up or fix into an existing thread (including completed `result_available` runs)
   * while preserving its prompt-cache prefix. Optionally hot-swaps task MCPs via `session_grants`.
   */
  async continueAttempt(attemptId: string, message: string, opts: { mcps?: string[]; allowTools?: string[]; denyTools?: string[] } = {}) {
    if (this.launchesPaused) throw new Error("An update is scheduled; cancel it before continuing work.");
    const trimmed = message?.trim();
    if (!trimmed) throw new Error("follow-up message is required");
    const a = this.dispatcher.get(attemptId);
    if (!["result_available", "failed", "stopped", "status_unknown", "capacity_paused"].includes(a.state)) {
      throw new Error(`this agent is ${a.state.replace("_", " ")}, not idle or finished`);
    }
    if (!a.thread_id) throw new Error("this attempt never started a thread; start a new job instead");
    const conn = this.workers.get(a.worker);
    if (!conn?.t3) throw new Error(`computer ${a.worker} is offline`);
    if (!conn.local && !conn.t3.rpc) throw new Error(`computer ${a.worker} was paired without RPC access; pair it again`);
    if (opts.mcps) await this.grantMcps(a.id, opts.mcps, opts);
    await this.restoreKit(a, conn);
    const n = (this.db.prepare("SELECT COUNT(*) AS n FROM attempt_log WHERE attempt_id = ? AND reason LIKE 'continued%'").get(a.id) as { n: number }).n;
    const mcpHint = opts.mcps?.length ? `\n\n(Task MCP tools updated: ${opts.mcps.join(", ")}. Call kit_tools_list if needed.)` : "";
    await conn.t3.call("t3_thread_send", {
      threadId: a.thread_id,
      message: `${trimmed}${mcpHint}`,
      clientRequestId: `${a.id}-continue-${n + 1}`,
    });
    const task = this.tasks.forAttempt(a.id);
    if (task && task.status !== "running") this.tasks.update(task.id, { status: "running" });
    const after = await conn.t3.call<{ thread: { updatedAt: string } }>("t3_thread_read", { threadId: a.thread_id, limit: 1 });
    this.dispatcher.reopen(a.id, `continued: ${trimmed.slice(0, 80)}`, Date.parse(after.thread.updatedAt));
    return publicAttempt(this.dispatcher.get(a.id));
  }

  /**
   * Start a fresh Attempt seeded from a cold/stale Attempt's handoff report instead of paying full
   * uncached input tokens on a long cold thread history.
   */
  async handoffFresh(attemptId: string, nextBrief: string, opts: { mcps?: string[]; kits?: string[]; title?: string } = {}) {
    const a = this.dispatcher.get(attemptId);
    const job = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(a.job_id) as unknown as Job;
    let prior = "";
    if (a.thread_id && this.workers.get(a.worker)?.t3) {
      const read = await this.readThread(a).catch(() => undefined);
      prior = (read?.items.filter((i) => i.type.includes("assistant") && i.text).at(-1)?.text ?? "").trim().slice(-3_000);
    }
    const brief = [
      `Continuation of "${job.title}" (${a.result_commit ? `last commit ${a.result_commit}` : "no commit recorded"}).`,
      ...(prior ? ["", "Prior handoff summary:", "---", prior, "---"] : []),
      "",
      "Next task:",
      nextBrief.trim(),
    ].join("\n");
    return this.startJob({
      worker: a.worker,
      project: job.project,
      title: opts.title ?? `Continue: ${job.title}`,
      brief,
      ...(a.staff ? { staff: a.staff } : { role: a.role ?? "engineer" }),
      ...(opts.kits ? { kits: opts.kits } : {}),
      ...(opts.mcps ? { mcps: opts.mcps } : {}),
      ...(a.provider ? { provider: a.provider as Provider } : {}),
      ...(a.result_commit ? { baseRef: a.result_commit } : {}),
      by: "you",
    });
  }

  /**
   * How much of each harness's plan is used, as T3 last read it from the providers (session,
   * weekly). Answers from the last reading at once; an older one is re-read in the background.
   * T3 itself only re-checks during turns or when asked, so `checkUsage` asks it (see tick()).
   */
  async usage(): Promise<UsageReport> {
    if (!this.usageCache) return this.readUsage();
    if (Date.now() - this.usageCache.at > 30_000) void this.readUsage().catch(() => {});
    return this.usageCache.data;
  }

  /**
   * Ask T3 to re-check plan usage now (the refresh button), then answer with the new reading.
   * Machines checked in the last minute are skipped; a machine that does not answer keeps its
   * last reading.
   */
  async refreshUsage(): Promise<UsageReport> {
    await Promise.all([...this.workers.keys()].map((name) => this.checkUsage(name, 60_000)));
    return this.readUsage();
  }

  /**
   * Ask one machine's T3 to re-read its providers' usage (T3 `server.refreshProviders`), at most
   * once per `minGapMs`. Waits up to a minute; a slower check finishes in the background.
   */
  private async checkUsage(worker: string, minGapMs: number): Promise<void> {
    const state = this.usageChecks.get(worker) ?? { at: 0, running: null };
    this.usageChecks.set(worker, state);
    if (state.running) return withTimeout(state.running, 60_000).catch(() => {});
    if (Date.now() - state.at < minGapMs) return;
    const rpc = this.workers.get(worker)?.t3?.rpc;
    if (!rpc) return;
    state.at = Date.now();
    state.running = rpc
      .call("server.refreshProviders", {})
      .then(
        () => {},
        (e: Error) => console.error(`usage check on ${worker} failed: ${e.message}`),
      )
      .finally(() => {
        state.running = null;
        void this.readUsage().catch(() => {});
      });
    return withTimeout(state.running, 60_000).catch(() => {});
  }

  /**
   * Keep plan usage roughly current without polling the providers: re-check a machine when its
   * reading is over 10 minutes old, once after a window's reset time passes, and when an agent
   * on it finishes a job.
   */
  private checkUsageIfDue() {
    const TEN_MIN = 10 * 60_000;
    const now = Date.now();
    const due = new Map<string, number>(); // machine → minimum gap since its last check
    for (const u of this.usageCache?.data ?? []) {
      const checked = u.checkedAt ? Date.parse(u.checkedAt) : 0;
      if (now - checked > TEN_MIN) due.set(u.worker, TEN_MIN);
      const last = this.usageChecks.get(u.worker)?.at ?? 0;
      // A reset has passed since the last check: confirm it once.
      if (u.windows.some((w) => w.resetsAt && Date.parse(w.resetsAt) < now && Date.parse(w.resetsAt) > Math.max(last, checked))) due.set(u.worker, 0);
    }
    if (!this.usageCache) void this.readUsage().catch(() => {});
    const finished = this.db
      .prepare(`SELECT id, worker FROM attempts WHERE state IN (${[...TERMINAL_STATES].map(() => "?").join(", ")})`)
      .all(...TERMINAL_STATES) as Array<{ id: string; worker: string }>;
    if (this.finishedSeen) {
      for (const a of finished) if (!this.finishedSeen.has(a.id)) due.set(a.worker, Math.min(due.get(a.worker) ?? 60_000, 60_000));
    }
    this.finishedSeen = new Set(finished.map((a) => a.id));
    for (const [worker, gap] of due) void this.checkUsage(worker, gap);
  }

  /** Read every machine's latest usage from T3 (cheap: T3 answers from its own snapshot). */
  private readUsage(): Promise<UsageReport> {
    this.usageReading ??= this.readUsageNow().finally(() => (this.usageReading = null));
    return this.usageReading;
  }

  private async readUsageNow(): Promise<UsageReport> {
    type Limits = { checkedAt: string; credentialFingerprint?: string; windows: Array<UsageWindow & { resetsAt?: string }>; unavailable?: { reason: string } };
    type Config = { providers?: Array<{ instanceId?: string; providerInstanceId?: string; usageLimits?: Limits }> };
    const conns = [...this.workers.values()].filter((c) => c.t3?.rpc);
    const configs = await Promise.all(conns.map((c) => withTimeout(c.t3!.rpc!.call<Config>("server.getConfig", {}), 15_000).catch(() => null)));
    // A machine that did not answer keeps its last reading rather than vanishing from the meter.
    const previous = this.usageCache?.data ?? [];
    const byPlan = new Map<string, UsageReport[number]>();
    conns.forEach((conn, i) => {
      const config = configs[i];
      if (!config) {
        for (const u of previous.filter((p) => p.worker === conn.name)) byPlan.set(`${u.harness}|${u.plan}`, u);
        return;
      }
      for (const p of config.providers ?? []) {
        const id = p.instanceId ?? p.providerInstanceId;
        const harness = (Object.keys(INSTANCE) as Provider[]).find((k) => INSTANCE[k] === id);
        const limits = p.usageLimits;
        if (!harness || !limits || limits.unavailable || !limits.windows.length) continue;
        // The same account signed in on two machines is one plan: show the newer reading, and
        // remember every machine on it so queued jobs there see its limits.
        const plan = limits.credentialFingerprint ?? conn.name;
        const key = `${harness}|${plan}`;
        const other = byPlan.get(key);
        const workers = [...new Set([...(other?.workers ?? []), conn.name])];
        if (other && Date.parse(other.checkedAt ?? "") >= Date.parse(limits.checkedAt)) {
          other.workers = workers;
          continue;
        }
        byPlan.set(key, {
          harness,
          label: HARNESSES[harness].label,
          color: HARNESSES[harness].color,
          worker: conn.name,
          workers,
          plan,
          windows: limits.windows.map((w) => ({ label: w.label, kind: w.kind, usedPercent: w.usedPercent, resetsAt: w.resetsAt ?? null })),
          checkedAt: limits.checkedAt,
        });
      }
    });
    const data = [...byPlan.values()].sort((a, b) => a.label.localeCompare(b.label));
    this.usageCache = { at: Date.now(), data };
    return data;
  }

  private async getStaff(name: string) {
    if (!this.staff) throw new Error("this hub has no staff");
    return this.staff.get(name);
  }

  /** A kit of your own skills and MCP servers, to equip any role or staff member with. */
  async makeKit(input: { name: string; title?: string; description?: string; mcp?: string[]; skills?: string[] }) {
    if (!this.staff) throw new Error("this hub has no staff folder for kits");
    const builtIn = (await this.catalog()).kits.map((k) => k.name);
    if (builtIn.includes(input.name?.trim().toLowerCase())) throw new Error(`There's already a kit called ${input.name}`);
    const name = await this.staff.makeKit(input);
    this.catalogCache = undefined;
    return { name };
  }

  /** What the hire wizard offers: souls, tools found on this computer, and agents to import. */
  async hireOptions() {
    const [souls, tools, agents, registry] = await Promise.all([this.staff?.souls() ?? [], discoverTools(undefined, this.homeDir), discoverAgents(), this.mcpRegistry()]);
    return {
      souls,
      // Never send MCP env or headers to the browser: they may hold tokens.
      mcp: [
        ...Object.entries(registry).map(([name, entry]) => ({ name: "studio/" + name, source: "Studio gateway", summary: entry.description ?? entry.type })),
        ...tools.mcp.map(({ name, source, config }) => ({ name, source, summary: config.type === "http" ? "HTTP" : "Local process" })),
      ],
      skills: tools.skills.map(({ name, description, source }) => ({ name, description, source })),
      agents,
    };
  }

  async hire(input: HireInput) {
    if (!this.staff) throw new Error("this hub has no staff folder");
    const { roles, kits } = await this.catalog();
    if (input.from === "template" && input.kits === undefined)
      input = { ...input, kits: roles.find(r => r.name === input.role)?.kits.default };
    const member = await this.staff.hire(input, { roles: roles.map((r) => r.name), kits: kits.map((k) => k.name), workers: [...this.workers.keys()] });
    this.catalogCache = undefined;
    return member;
  }

  async fire(name: string) {
    await this.getStaff(name);
    const busy = this.db
      .prepare(`SELECT 1 FROM attempts WHERE staff = ? AND state NOT IN ('stopped', 'failed', 'result_available')`)
      .get(name);
    if (busy) throw new Error("this agent is still on a job; cancel it first");
    await this.staff!.fire(name);
  }

  async cancel(attemptId: string) {
    return publicAttempt(await this.dispatcher.cancel(attemptId));
  }

  /** Attempt detail for the UI: state history, the thread's recent activity, and open requests. */
  async attempt(attemptId: string, opts: { seen?: boolean } = {}) {
    let a = this.dispatcher.get(attemptId);
    // You opened a finished agent's work: it can go back to its desk (packages/sim, "settled").
    if (opts.seen && TERMINAL_STATES.has(a.state) && a.seen_at === null) {
      this.db.prepare("UPDATE attempts SET seen_at = ? WHERE id = ?").run(Date.now(), a.id);
      a = this.dispatcher.get(attemptId);
    }
    let messages: Array<{ type: string; text: string | null; title: string | null; status: string; by: string | null; at: string }> = [];
    let requests: Array<{ id: string; kind: string; summary: string }> = [];
    if (a.thread_id && this.workers.get(a.worker)?.t3) {
      const read = await readTail(this.t3(a.worker), a.thread_id, { view: "activity", last: 60, maxCharsPerItem: 4_000 }).catch(() => ({ items: [] }));
      messages = read.items.map((i) => ({ type: i.type, text: i.text, title: i.title, status: i.status, by: i.createdBy, at: i.updatedAt }));
      if (a.state === "awaiting_input") requests = await this.openRequests(a.worker, a.thread_id, messages);
    }
    const worker = this.workers.get(a.worker)?.t3;
    const liveTokens = worker && a.thread_id ? await readFullTokens(worker, a.thread_id, a.model) : null;
    if (liveTokens) saveAttemptTokens(this.db, a.id, liveTokens);
    const tokens = liveTokens ?? loadAttemptTokens(this.db, a.id);
    const held = this.db.prepare("SELECT capacity_wait FROM pending_launches WHERE attempt_id = ?").get(a.id) as { capacity_wait: number } | undefined;
    const queueReason = a.state !== "queued" ? null : this.launchesPaused ? "Waiting for the scheduled update" : held?.capacity_wait ? "Waiting for fresh provider data confirming usage capacity" : "Waiting for a connection and launch check";
    const idleMs = a.last_turn_at ? Math.max(0, Date.now() - a.last_turn_at) : null;
    const grant = getSessionGrantByAttempt(this.db, a.id);
    return {
      attempt: publicAttempt(a),
      history: this.dispatcher.history(attemptId),
      messages,
      requests,
      tokens,
      idleMs,
      cacheStatus: cacheStatus(a.last_turn_at),
      grantedMcps: grant?.mcps ?? [],
      canSteer: !!worker && a.state === "running" && !a.cancel_requested && await supportsSteering(worker),
      queueReason,
      t3Url: this.threadUrl(a.worker, a.thread_id),
    };
  }

  /** Approvals and questions the agent is blocked on. Read over RPC: MCP does not list approvals. */
  async openRequests(worker: string, threadId: string, items: Array<{ type: string; text: string | null; title: string | null; status: string }>) {
    const rpc = this.t3(worker).rpc;
    if (!rpc) return [];
    const snap = await rpc
      .get<{ projection: { runtimeRequests: RuntimeRequest[]; turnItems: TurnItem[] } }>(
        `/api/orchestration/threads/${encodeURIComponent(threadId)}`,
      )
      .catch(() => undefined);
    // The request itself carries no description. The tool call it gates shares its native id and
    // holds the command, or the file it reads or writes; the timeline's waiting items are a fallback.
    const waiting = items.filter((i) => i.status === "waiting" || i.status === "running");
    const fallback = waiting.map((i) => [i.title, i.text].filter(Boolean).join(": ")).filter(Boolean).join("\n");
    const toolCalls = new Map(
      (snap?.projection.turnItems ?? [])
        .filter((t) => t.id.startsWith("turn-item:provider:") && t.nativeItemRef?.nativeId)
        .map((t) => [t.nativeItemRef!.nativeId, t]),
    );
    return (snap?.projection.runtimeRequests ?? [])
      .filter((r) => r.status === "pending")
      .map((r) => {
        const call = r.nativeRequestRef?.nativeId ? toolCalls.get(r.nativeRequestRef.nativeId) : undefined;
        return { id: r.id, kind: r.kind, summary: (call && describeToolCall(call)) || fallback };
      });
  }

  /** Answer an approval. Idempotent: a repeated answer to the same request is not re-applied. */
  async respond(attemptId: string, requestId: string, decision: string, via = "in Studio") {
    if (!["accept", "acceptForSession", "decline"].includes(decision)) throw new Error(`unknown decision ${decision}`);
    const a = this.dispatcher.get(attemptId);
    const rpc = this.t3(a.worker).rpc;
    if (!rpc || !a.thread_id) throw new Error("this worker was paired without RPC access; pair it again");
    await rpc.dispatch(
      { type: "runtime-request.respond", threadId: a.thread_id, requestId, decision },
      `respond:${requestId}`,
    );
    this.db
      .prepare("INSERT INTO attempt_log (attempt_id, at, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)")
      .run(a.id, Date.now(), a.state, a.state, `you answered a request ${via}: ${decision}`);
    return publicAttempt(await this.dispatcher.reconcile(attemptId));
  }

  /** One reconciliation pass over open Attempts; removes Kit overlays from finished ones. */
  async tick(): Promise<void> {
    await this.dispatcher.reconcileAll();
    await this.launchQueued();
    const finished = this.db
      .prepare("SELECT * FROM attempts WHERE worktree_path IS NOT NULL AND state IN ('stopped', 'failed', 'result_available')")
      .all() as unknown as Attempt[];
    for (const a of finished) {
      const conn = this.workers.get(a.worker);
      if (!TERMINAL_STATES.has(a.state) || !conn) continue;
      let reason: string;
      if (conn.local) {
        const leaked = await removeOverlay(a.worktree_path!).catch((e: Error) => [`(overlay removal failed: ${e.message})`]);
        reason = leaked.length ? `Kit files leaked into git: ${leaked.join(", ")}` : "Kit overlay removed";
      } else {
        reason = "Kit files left in the worktree (T3 has no remote delete); hidden from git by their own .gitignore";
      }
      this.db.prepare("UPDATE attempts SET worktree_path = NULL WHERE id = ?").run(a.id);
      this.note(a, reason);
    }
    await this.readHandoffs();
    await this.recordFinishedTokens();
    await this.startCrossChecks();
    this.tasks.syncFromAttempts();
    await this.scheduleReadyTasks();
    await this.enforceReserveAndBudgets();
    await this.workflow.tick();
    await this.readActivity();
    this.checkUsageIfDue();
    await this.mcpPool.reapIdle().catch(() => {});
    await this.notify();
  }

  /** Deterministically dispatch eligible `ready` SQLite DAG tasks without LLM middlemen. */
  async scheduleReadyTasks(): Promise<number> {
    if (this.launchesPaused) return 0;
    this.tasks.promoteEligible();
    const ready = this.tasks.readyQueue(10);
    let started = 0;
    for (const task of ready) {
      // L2 tasks never start on their own: they wait in the Inbox for your approval.
      if (task.autonomy_tier === "L2") {
        this.db.prepare("UPDATE tasks SET status = 'proposed', autonomy_tier = 'L1', updated_at = ? WHERE id = ?").run(Date.now(), task.id);
        continue;
      }
      const place = await this.placeTask(task);
      if (!place) continue; // no machine for it right now; try again next tick
      try {
        if (place.worker !== task.worker || place.project !== task.project) this.tasks.place(task.id, place.worker, place.project);
        const staff = task.staff ?? (await this.freeStaff(task.role, (m) => m.worker === place.worker))?.name;
        const { jobId, attemptId } = await this.startJob({
          worker: place.worker,
          project: place.project,
          title: task.title,
          brief: (task.brief || task.title) + this.tasks.dependencyContext(task),
          ...(staff ? { staff } : { role: task.role }),
          ...(task.kits.length ? { kits: task.kits } : {}),
          ...(task.mcps.length ? { mcps: task.mcps } : {}),
          background: task.background,
          maxTokens: task.max_tokens,
          maxWallClockMs: task.max_wall_clock_ms,
          department: task.department,
          deliverableType: task.deliverable_type,
          workspace: task.deliverable_type === "git_branch" ? "worktree" : "root",
          task: task.id,
          by: task.created_by,
        });
        this.tasks.linkRun(task.id, jobId, attemptId);
        started += 1;
      } catch (e) {
        console.error(`failed to schedule task ${task.id}: ${(e as Error).message}`);
      }
    }
    return started;
  }

  /**
   * Which machine a ready task runs on. A fixed task runs where it was created. An `any` task
   * stays with a git-branch dependency's machine (that's where its branch is); otherwise it goes
   * to the online machine with the same repository and the fewest agents working.
   */
  async placeTask(task: TaskRow): Promise<{ worker: string; project: string } | undefined> {
    const online = (w: string) => Boolean(this.workers.get(w)?.t3);
    const pinned = this.tasks.pinnedWorker(task);
    if (task.placement === "fixed" || pinned === task.worker) return online(task.worker) ? { worker: task.worker, project: task.project } : undefined;
    const key = await this.repositoryKey(task.worker, task.project);
    const candidates: Array<{ worker: string; project: string }> = online(task.worker) ? [{ worker: task.worker, project: task.project }] : [];
    if (key) {
      for (const [name, conn] of this.workers) {
        if (name === task.worker || !conn.t3) continue;
        const match = (await this.projectsOf(name)).find((p) => p.repositoryIdentity?.canonicalKey === key);
        if (match) candidates.push({ worker: name, project: match.id });
      }
    }
    if (pinned) return candidates.find((c) => c.worker === pinned);
    const busy = (w: string) =>
      (this.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE worker = ? AND state IN ('queued','preparing','running','awaiting_input')").get(w) as { n: number }).n;
    const roomy = candidates.filter((c) => busy(c.worker) < this.policy.maxPerWorker);
    return roomy.sort((a, b) => busy(a.worker) - busy(b.worker))[0];
  }

  private projectCache = new Map<string, { at: number; projects: Array<{ id: string; repositoryIdentity?: { canonicalKey?: string } | null }> }>();
  private async projectsOf(worker: string) {
    const hit = this.projectCache.get(worker);
    if (hit && Date.now() - hit.at < 60_000) return hit.projects;
    const t3 = this.workers.get(worker)?.t3;
    if (!t3) return [];
    const projects = await listProjects<{ id: string; repositoryIdentity?: { canonicalKey?: string } | null }>(t3).catch(() => []);
    this.projectCache.set(worker, { at: Date.now(), projects });
    return projects;
  }
  private async repositoryKey(worker: string, project: string) {
    return (await this.projectsOf(worker)).find((p) => p.id === project)?.repositoryIdentity?.canonicalKey ?? undefined;
  }

  // ---------------------------------------------------------------- task actions (the Inbox)

  createTask(input: CreateTaskInput) {
    const task = this.tasks.create(input);
    void this.scheduleReadyTasks().catch((e) => console.error("scheduling failed:", e));
    return task;
  }

  approveTask(id: string) {
    const task = this.tasks.approve(id);
    void this.scheduleReadyTasks().catch((e) => console.error("scheduling failed:", e));
    return task;
  }

  /** Accept a task's result. Its job's result is accepted too, and dependent tasks can start. */
  acceptTask(id: string) {
    const task = this.tasks.get(id);
    if (!task.attempt_id) throw new Error("the task hasn't run yet: approve or retry it instead");
    if (task.job_id) {
      const a = this.db.prepare("SELECT * FROM attempts WHERE job_id = ? ORDER BY created_at DESC LIMIT 1").get(task.job_id) as Attempt | undefined;
      if (a?.state === "result_available") {
        this.db.prepare("UPDATE jobs SET milestone = 'accepted' WHERE id = ? AND kind = 'work'").run(task.job_id);
        this.note(a, "you accepted the result");
      }
    }
    const done = this.tasks.accept(id);
    void this.scheduleReadyTasks().catch((e) => console.error("scheduling failed:", e));
    return done;
  }

  /** Send a task's result back with what to change. The same agent continues in its own thread. */
  async sendBackTask(id: string, note: string) {
    const task = this.tasks.get(id);
    if (!task.attempt_id) throw new Error("the task hasn't run yet; edit its brief instead");
    await this.continueAttempt(task.attempt_id, note);
    return this.tasks.get(id);
  }

  /** Try a failed or blocked task again from the start, in a new thread. */
  retryTask(id: string) {
    const task = this.tasks.get(id);
    if (!["needs_you", "blocked"].includes(task.status)) throw new Error(`task ${id} is ${task.status}`);
    this.db.prepare("UPDATE tasks SET status = 'ready', job_id = NULL, attempt_id = NULL, updated_at = ? WHERE id = ?").run(Date.now(), id);
    void this.scheduleReadyTasks().catch((e) => console.error("scheduling failed:", e));
    return this.tasks.get(id);
  }

  discardTask(id: string) {
    this.tasks.discard(id);
  }

  inbox() {
    return this.tasks.inbox();
  }

  /**
   * A session event from a hook or wrapper (`POST /api/report`). It sits on its machine's floor
   * when that machine is one of the workers, and on the External sessions floor otherwise.
   */
  report(ev: ReportEvent) {
    const machine = String(ev?.machine ?? "").toLowerCase();
    const floor =
      machine === hostname().toLowerCase() && this.workers.has("local") ? "local"
        : [...this.workers.keys()].find((w) => w.toLowerCase() === machine || w.toLowerCase() === machine.replace(/[^a-z0-9-]+/g, "-")) ?? EXTERNAL_FLOOR;
    const s = this.watch.report(ev, floor);
    return { ok: true, floor, status: s?.status ?? "ended" };
  }

  /**
   * Enforce the soft 75% reserve (graceful wrap-up nudge with wiggle room for active background
   * tasks), circuit-breaker token/wall-clock caps, and automatic resume of `capacity_paused` runs.
   */
  async enforceReserveAndBudgets(now = Date.now()): Promise<void> {
    const usage = this.usageCache?.data ?? (await this.usage().catch(() => [] as UsageReport));

    // 1. Soft 75% reserve: nudge running background tasks once to wrap up cleanly and write a handoff.
    const runningBg = this.db
      .prepare("SELECT * FROM attempts WHERE state = 'running' AND background = 1 AND wrap_up_sent = 0 AND thread_id IS NOT NULL")
      .all() as unknown as Attempt[];
    for (const a of runningBg) {
      const report = usage.find((u) => u.harness === a.provider && (u.worker === a.worker || u.workers?.includes(a.worker)));
      const hitPct = report?.windows.find((w) => w.usedPercent >= this.policy.backgroundReservePercent)?.usedPercent;
      if (hitPct === undefined) continue;
      const t3 = this.workers.get(a.worker)?.t3;
      if (!t3) continue;
      // Record before sending so we never spam repeated wrap-up nudges.
      this.db.prepare("UPDATE attempts SET wrap_up_sent = 1 WHERE id = ?").run(a.id);
      const msg =
        `Plan usage has reached ${Math.round(hitPct)}% (background reserve is ${this.policy.backgroundReservePercent}%). ` +
        `Please wrap up your current logical step cleanly (save/commit work in progress), leave a clear Handoff block summarizing what is done and what remains so you can resume cleanly later, and then stop.`;
      await t3
        .call("t3_thread_send", {
          threadId: a.thread_id!,
          message: msg,
          mode: "steer",
          clientRequestId: `${a.id}-wrap-up`,
        })
        .catch(() => {});
      this.note(a, `sent graceful wrap-up nudge at ${Math.round(hitPct)}% usage (reserve ${this.policy.backgroundReservePercent}%)`);
    }

    // 2. Per-attempt circuit breakers (wall-clock & token budget).
    const active = this.db
      .prepare("SELECT * FROM attempts WHERE state IN ('running', 'awaiting_input') AND (max_wall_clock_ms IS NOT NULL OR max_tokens IS NOT NULL)")
      .all() as unknown as Attempt[];
    for (const a of active) {
      if (a.max_wall_clock_ms && a.launch_sent_at && now - a.launch_sent_at > a.max_wall_clock_ms) {
        this.note(a, `circuit breaker tripped: exceeded wall-clock limit (${Math.round(a.max_wall_clock_ms / 60_000)}m)`);
        await this.cancel(a.id);
        continue;
      }
      if (a.max_tokens && a.thread_id) {
        const t3 = this.workers.get(a.worker)?.t3;
        const live = t3 ? await readFullTokens(t3, a.thread_id, a.model) : loadAttemptTokens(this.db, a.id);
        const total = (live?.totalInput ?? 0) + (live?.totalOutput ?? 0);
        if (live && total > a.max_tokens) {
          saveAttemptTokens(this.db, a.id, live, now);
          this.note(a, `circuit breaker tripped: exceeded token cap (${total} > ${a.max_tokens})`);
          await this.cancel(a.id);
        }
      }
    }

    // 3. Auto-resume `capacity_paused` attempts once fresh capacity returns.
    if (!this.launchesPaused) {
      const paused = this.db
        .prepare("SELECT * FROM attempts WHERE state = 'capacity_paused' AND thread_id IS NOT NULL")
        .all() as unknown as Attempt[];
      for (const a of paused) {
        const report = usage.find((u) => u.harness === a.provider && (u.worker === a.worker || u.workers?.includes(a.worker)));
        const limitPct = a.background ? this.policy.backgroundReservePercent : this.policy.hardLimitPercent;
        if (capacityAvailable(report, now, limitPct)) {
          await this.restart(a.id, "capacity restored; continuing from your handoff").catch((e) =>
            console.error(`auto-resume ${a.id} failed: ${(e as Error).message}`),
          );
        }
      }
    }
  }

  /** Post what changed (needs you, finished, failed, machine down) to the notification webhook. */
  private async notify() {
    if (!this.notifier.enabled) return;
    if (Date.now() - this.liveness.at > 30_000) {
      const workers = await Promise.all(
        [...this.workers.values()].map(async (w) => {
          if (!w.t3) await this.connect(w.name);
          const conn = this.workers.get(w.name)!;
          const online = conn.t3 ? await conn.t3.call("t3_project_list").then(() => true, () => false) : false;
          return { name: w.name, online };
        }),
      );
      this.liveness = { at: Date.now(), workers };
    }
    const { roles } = await this.catalog();
    const titles = new Map(roles.map((r) => [r.name, r.title]));
    // The latest attempt of each job is the one that matters.
    const rows = this.db
      .prepare(
        `SELECT a.*, j.title AS job_title, j.kind AS job_kind FROM attempts a JOIN jobs j ON j.id = a.job_id
         WHERE a.created_at = (SELECT MAX(created_at) FROM attempts b WHERE b.job_id = a.job_id)`,
      )
      .all() as unknown as Array<Attempt & { job_title: string; job_kind: string }>;
    const views: AttemptView[] = rows.map((a) => ({
      id: a.id,
      state: a.state,
      worker: a.worker,
      roleTitle: titles.get(a.role ?? "") ?? a.role ?? "An agent",
      jobTitle: a.job_title,
      jobKind: a.job_kind,
      verdict: a.verdict,
      error: a.error,
    }));
    await this.notifier.check(views, this.liveness.workers, async (v) => {
      const { requests } = await this.attempt(v.id);
      return requests.map((r) => r.summary).filter(Boolean).join("\n") || undefined;
    });
    await this.sendBriefIfDue();
  }

  /** Once a day, at the time set in notify.json, post the brief (brief.ts). */
  private async sendBriefIfDue(now = Date.now()) {
    const day = dayKey(now);
    if (!briefDue(this.notifier.briefSetting, now, this.briefs.sent(day))) return;
    const text = await this.brief(this.briefs.lastAt(now), now, this.liveness.workers);
    if (await this.notifier.post("studio.brief", text)) this.briefs.record(day, now);
  }

  /**
   * The brief's text: what happened between `since` and `now`, and what stands now. Without
   * `since`, it covers the time since the last sent brief (or the last day).
   */
  async brief(since?: number, now = Date.now(), workers?: Array<{ name: string; online: boolean }>): Promise<string> {
    const from = since ?? this.briefs.lastAt(now);
    const { roles } = await this.catalog();
    const titles = new Map(roles.map((r) => [r.name, r.title]));
    const roleTitle = (role: string | null) => titles.get(role ?? "") ?? role ?? "An agent";
    const log = (
      this.db
        .prepare(
          `SELECT l.attempt_id, l.at, l.from_state, l.to_state, l.reason, a.role, a.worker, a.verdict, j.title, j.kind
           FROM attempt_log l JOIN attempts a ON a.id = l.attempt_id JOIN jobs j ON j.id = a.job_id
           WHERE l.at > ? AND l.at <= ? ORDER BY l.at`,
        )
        .all(from, now) as Array<Record<string, string | number | null>>
    ).map(
      (r): LogRow => ({
        attemptId: String(r.attempt_id),
        at: Number(r.at),
        fromState: r.from_state as string | null,
        toState: String(r.to_state),
        reason: String(r.reason),
        roleTitle: roleTitle(r.role as string | null),
        worker: String(r.worker),
        verdict: r.verdict as string | null,
        jobTitle: String(r.title),
        jobKind: String(r.kind),
      }),
    );
    // Where each job stands: its latest attempt.
    const latest = this.db
      .prepare(
        `SELECT a.state, a.role, a.worker, j.title, j.kind, j.milestone, j.reviews_attempt FROM attempts a JOIN jobs j ON j.id = a.job_id
         WHERE a.created_at = (SELECT MAX(created_at) FROM attempts b WHERE b.job_id = a.job_id)`,
      )
      .all() as Array<{ state: string; role: string | null; worker: string; title: string; kind: string; milestone: string | null; reviews_attempt: string | null }>;
    const item = (a: (typeof latest)[number]) => ({ roleTitle: roleTitle(a.role), jobTitle: a.title, worker: a.worker });
    const tasks: Record<string, number> = {};
    for (const t of this.tasks.list()) tasks[t.status] = (tasks[t.status] ?? 0) + 1;
    if (!workers) workers = (await this.state()).workers.map((w) => ({ name: w.name, online: w.online }));
    return composeBrief({
      now,
      since: from,
      log,
      waiting: latest.filter((a) => a.state === "awaiting_input").map(item),
      toReview: latest.filter((a) => a.state === "result_available" && a.kind === "work" && !a.reviews_attempt && !a.milestone).map(item),
      working: latest.filter((a) => a.state === "running" || a.state === "preparing").map(item),
      proposedTasks: tasks.proposed ?? 0,
      tasks,
      workers,
    });
  }

  /** What each running agent is doing right now: its newest tool or reasoning item. */
  private async readActivity() {
    const running = this.db.prepare("SELECT * FROM attempts WHERE state = 'running' AND thread_id IS NOT NULL").all() as unknown as Attempt[];
    const live = new Set(running.map((a) => a.id));
    for (const id of Object.keys(this.activity)) if (!live.has(id)) delete this.activity[id];
    for (const a of running) {
      if (!this.workers.get(a.worker)?.t3) continue;
      const read = await readTail(this.t3(a.worker), a.thread_id!, { view: "activity", last: 3, maxCharsPerItem: 200 }).catch(() => undefined);
      const item = read?.items.filter((i) => i.type !== "user_message").at(-1);
      if (item) this.activity[a.id] = { kind: item.type, title: item.title ?? item.text?.split("\n")[0] ?? null };
    }
  }

  note(a: Attempt, reason: string) {
    this.db
      .prepare("INSERT INTO attempt_log (attempt_id, at, from_state, to_state, reason) VALUES (?, ?, ?, ?, ?)")
      .run(a.id, Date.now(), a.state, a.state, reason);
  }

  /** The thread's branch and worktree, and its newest messages (the agent's final one is last). */
  async readThread(a: Attempt) {
    return readTail<{ branch: string | null; worktreePath: string | null }>(this.t3(a.worker), a.thread_id!, {
      view: "messages",
      last: 20,
      maxCharsPerItem: 20_000,
    });
  }

  /** Record what each finished agent reported: its final commit and, for reviewers, the verdict. */
  private async readHandoffs() {
    const due = this.db
      .prepare("SELECT * FROM attempts WHERE state = 'result_available' AND handoff_read = 0 AND thread_id IS NOT NULL")
      .all() as unknown as Attempt[];
    for (const a of due) {
      if (!this.workers.get(a.worker)?.t3) continue; // try again when the worker is back
      const read = await this.readThread(a).catch(() => undefined);
      if (!read) continue;
      const lastAgent = read.items.filter((i) => i.type.includes("assistant") && i.text).at(-1)?.text ?? "";
      const handoff = parseHandoff(lastAgent);
      this.db
        .prepare("UPDATE attempts SET result_commit = ?, verdict = ?, handoff_read = 1 WHERE id = ?")
        .run(handoff?.commit ?? null, handoff?.verdict ?? null, a.id);
      if (!handoff) this.note(a, "no handoff report found in the agent's final message");
      const job = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(a.job_id) as unknown as Job;
      await this.workflow.onResult({ ...a, result_commit: handoff?.commit ?? null, verdict: handoff?.verdict ?? null }, job, handoff, lastAgent);

      // A review must be of the commit the job produced; say so when it is not.
      const reviewed = this.db
        .prepare("SELECT o.result_commit FROM jobs j JOIN attempts o ON o.id = j.reviews_attempt WHERE j.id = ?")
        .get(a.job_id) as { result_commit: string | null } | undefined;
      if (reviewed?.result_commit && handoff?.commit && !sameCommit(reviewed.result_commit, handoff.commit)) {
        this.note(a, `reviewed ${handoff.commit}, but the job reported ${reviewed.result_commit}`);
      }
    }
  }

  /** Persist token counts for finished Attempts so history survives offline workers or T3 pruning. */
  private async recordFinishedTokens() {
    const due = this.db
      .prepare(
        `SELECT a.* FROM attempts a
         WHERE a.thread_id IS NOT NULL
           AND a.state IN ('stopped', 'failed', 'result_available')
           AND NOT EXISTS (SELECT 1 FROM attempt_tokens t WHERE t.attempt_id = a.id)`,
      )
      .all() as unknown as Attempt[];
    for (const a of due) {
      const t3 = this.workers.get(a.worker)?.t3;
      if (!t3) continue;
      const summary = await readFullTokens(t3, a.thread_id!, a.model);
      if (summary) saveAttemptTokens(this.db, a.id, summary);
      this.db.prepare("UPDATE attempts SET last_turn_at = COALESCE(last_turn_at, last_observed_at, ?) WHERE id = ?").run(Date.now(), a.id);
    }
  }

  /** Start a cross-check for every finished Job that wants one and does not have one yet. */
  private async startCrossChecks() {
    const due = this.db
      .prepare(
        `SELECT a.* FROM attempts a JOIN jobs j ON j.id = a.job_id
         WHERE a.state = 'result_available' AND a.handoff_read = 1 AND a.review_note IS NULL
           AND j.auto_review = 1 AND j.reviews_attempt IS NULL
           AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.reviews_attempt = a.id)`,
      )
      .all() as unknown as Attempt[];
    for (const a of due) {
      if (!this.workers.get(a.worker)?.t3) continue;
      try {
        await this.startCrossCheck(a);
      } catch (e) {
        this.db.prepare("UPDATE attempts SET review_note = ? WHERE id = ?").run(`cross-check not started: ${(e as Error).message}`, a.id);
        this.note(a, `cross-check not started: ${(e as Error).message}`);
      }
    }
  }

  private async startCrossCheck(a: Attempt) {
    const job = this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(a.job_id) as {
      project: string;
      title: string;
      brief: string;
      deliverable_type?: string;
    };
    if (job.deliverable_type && job.deliverable_type !== "git_branch") {
      this.db.prepare("UPDATE attempts SET review_note = ? WHERE id = ?").run(`skipped: non-git deliverable (${job.deliverable_type})`, a.id);
      return;
    }
    const conn = this.workers.get(a.worker)!;
    const t3 = conn.t3!;
    const read = await this.readThread(a);
    const { thread } = read;
    if (!thread.branch || !thread.worktreePath) throw new Error("the job's thread has no branch to review");
    if (!t3.rpc) throw new Error(`worker ${a.worker} was paired without RPC access`);
    const status = await t3.rpc.call<{ branchChanges?: { baseRef?: string }; aheadCount?: number; hasWorkingTreeChanges?: boolean }>(
      "vcs.refreshStatus",
      { cwd: thread.worktreePath },
    );
    if (!status.aheadCount) throw new Error("the job made no commits to review");
    const base = status.branchChanges?.baseRef ?? "HEAD~1";

    // Prefer the other harness for a real second opinion. Codex cannot take a Kit on remote
    // workers yet (AGENTS.override.md would be committable there).
    const order: Provider[] =
      a.provider === "claude"
        ? ["codex", "commandcode-api", "commandcode", "opencode"]
        : ["claude", "codex", "commandcode-api", "commandcode", "opencode"];
    const canRun = (p: Provider) => conn.models[INSTANCE[p]] !== undefined && (conn.local || p !== "codex");
    const criticRoute = this.roleRouting["critic"]?.provider;
    // A hired Code Critic who is free does the review, on another harness when one is hired; only
    // when no critic is free does Studio bring in someone for this one job.
    const critic = await this.freeStaff("critic", (m) => m.runtime !== a.provider && canRun(m.runtime));
    const provider: Provider =
      critic && canRun(critic.runtime)
        ? critic.runtime
        : criticRoute && criticRoute !== a.provider && canRun(criticRoute)
          ? criticRoute
          : (order.find((p) => p !== a.provider && canRun(p)) ?? (a.provider as Provider));

    const lastMsg = (read.items.filter((i) => i.type.includes("assistant") && i.text).at(-1)?.text ?? "").trim();
    const handoffExcerpt = lastMsg ? lastMsg.slice(-2_500) : "";

    const brief = [
      `Cross-check another agent's work from its diff and handoff notes—do not re-explore unrelated parts of the repository.`,
      `Review the changes on branch \`${thread.branch}\` since it left \`${base}\` (\`git log ${base}..HEAD\`, \`git diff ${base}...HEAD\`).`,
      a.result_commit ? `The agent reported its final commit as ${a.result_commit}.` : "The agent did not report a commit.",
      status.hasWorkingTreeChanges
        ? "The agent left uncommitted changes in its own worktree; they are not part of this review. Report that as a finding."
        : "",
      "Run the project's tests and checks if code changed, and report the commands and results.",
      "",
      "The original job brief:",
      "---",
      job.brief,
      "---",
      ...(handoffExcerpt ? ["", "The agent's handoff report:", "---", handoffExcerpt, "---"] : []),
      "",
      "Acceptance criteria & stopping rule:",
      "- Assess each acceptance criterion against the diff",
      "- Separate P0/P1 defects (bugs, broken criteria, security/data loss) from P2 polish suggestions",
      "- Only return Verdict: CHANGES REQUESTED for P0/P1 defects; P2 suggestions alone must still Verdict: APPROVE",
      "- End with Verdict: APPROVE or Verdict: CHANGES REQUESTED",
    ]
      .filter((l, i, all) => l !== "" || all[i - 1] !== "")
      .join("\n");

    const { attemptId } = await this.startJob({
      worker: a.worker,
      project: job.project,
      title: `Cross-check: ${job.title}`,
      brief,
      role: "critic",
      provider,
      ...(critic && critic.runtime === provider ? { staff: critic.name } : {}),
      baseRef: thread.branch,
      reviewsAttempt: a.id,
    });
    this.note(a, `cross-check started on ${HARNESSES[provider].label} (${attemptId})`);
  }
}

export type UsageReport = Array<{
  harness: Provider;
  label: string;
  color: string;
  /** The machine it was read on. */
  worker: string;
  /** Every machine signed in to this plan. */
  workers?: string[];
  /** Which account: T3's opaque credential fingerprint, or the machine when it gives none. */
  plan: string;
  windows: UsageWindow[];
  /** When the provider was last asked (T3 probe or a mid-turn update). */
  checkedAt: string | null;
}>;

export function capacityAvailable(report: UsageReport[number] | undefined, now = Date.now(), maxUsedPercent = 100) {
  return Boolean(report?.checkedAt && now - Date.parse(report.checkedAt) <= 120_000 && Date.parse(report.checkedAt) <= now && report.windows.length &&
    report.windows.every((w) => Number.isFinite(w.usedPercent) && w.usedPercent < maxUsedPercent && (!w.resetsAt || Date.parse(w.resetsAt) > now)));
}

/** Reject when `promise` takes longer than `ms`; the work itself carries on. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer after ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface RuntimeRequest {
  id: string;
  kind: string;
  status: string;
  nativeRequestRef?: { nativeId?: string };
}

interface TurnItem {
  id: string;
  type: string;
  title?: string | null;
  toolName?: string;
  input?: unknown;
  fileName?: string;
  nativeItemRef?: { nativeId?: string };
}

/** What an approval would let the agent do, from the tool call it gates. */
export function describeToolCall(t: TurnItem): string {
  const why = t.title ? `\n(${t.title})` : "";
  if (t.type === "command_execution" && typeof t.input === "string") return `$ ${t.input}${why}`;
  if (t.type === "file_change" && t.fileName) return `Write ${t.fileName}${why}\n(the new content is not shown before approval)`;
  if (t.toolName && t.input !== undefined) {
    const input = t.input as Record<string, unknown>;
    const target = input.file_path ?? input.path ?? input.url ?? input.pattern;
    const line = typeof target === "string" ? `${t.toolName} ${target}` : `${t.toolName} ${JSON.stringify(t.input)}`;
    return line === t.title ? line : `${line}${why}`;
  }
  return "";
}

function sanitizeRoute(raw: RoleRoute): RoleRoute | null {
  const out: RoleRoute = {};
  if (raw.provider) {
    if (!(PROVIDERS as readonly string[]).includes(raw.provider)) {
      throw new Error(`unknown provider "${raw.provider}" (expected one of: ${PROVIDERS.join(", ")})`);
    }
    out.provider = raw.provider;
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (model) out.model = model;
  const effort = typeof raw.effort === "string" ? raw.effort.trim() : "";
  if (effort) out.effort = effort;
  return Object.keys(out).length ? out : null;
}

function sanitizeRoleRouting(raw: Record<string, RoleRoute>): Record<string, RoleRoute> {
  const out: Record<string, RoleRoute> = {};
  for (const [role, route] of Object.entries(raw)) {
    if (!route || typeof route !== "object") continue;
    try {
      const clean = sanitizeRoute(route);
      if (clean) out[role] = clean;
    } catch {}
  }
  return out;
}
