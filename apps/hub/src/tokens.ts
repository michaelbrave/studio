import type { DatabaseSync } from "node:sqlite";
import type { T3Worker } from "@studio/t3-bridge";

type TurnUsage = {
  usageScope?: string;
  usageStatus?: string;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
};

type Turn = { id: string; turnTokenUsage?: TurnUsage };

export interface TokenSummary {
  input: number | null;
  output: number | null;
  cached: number | null;
  cacheCreated: number | null;
  partial: boolean;
}

export interface FullTokenSummary extends TokenSummary {
  subagent: {
    input: number | null;
    output: number | null;
    cached: number | null;
    cacheCreated: number | null;
  } | null;
  totalInput: number | null;
  totalOutput: number | null;
  cacheHitRate: number | null;
  estimatedCostUsd: number | null;
}

const cache = new WeakMap<T3Worker, Map<string, { at: number; value: Promise<TokenSummary | null> }>>();
const fullCache = new WeakMap<T3Worker, Map<string, { at: number; value: Promise<FullTokenSummary | null> }>>();

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

function sumField(usages: Array<TurnUsage | undefined>, field: "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationTokens"): number | null {
  const values = usages.map((u) => u?.[field]).filter(valid);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
}

/** Approximate per-million-token USD rates for relative cost visibility across models. */
const RATES_PER_M: Array<{ match: RegExp; input: number; output: number; cacheRead: number; cacheWrite: number }> = [
  { match: /opus/i, input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: /sonnet/i, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: /haiku/i, input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  { match: /gpt-5|o3|codex/i, input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 2.5 },
  { match: /mini|flash|lite/i, input: 0.25, output: 1.0, cacheRead: 0.025, cacheWrite: 0.25 },
];

export function estimateCostUsd(
  model: string | null | undefined,
  u: { input: number | null; output: number | null; cached: number | null; cacheCreated: number | null },
): number | null {
  if (u.input === null && u.output === null && u.cached === null && u.cacheCreated === null) return null;
  const rate = (model ? RATES_PER_M.find((r) => r.match.test(model)) : undefined) ?? { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const uncachedIn = Math.max(0, (u.input ?? 0) - (u.cached ?? 0));
  const usd =
    (uncachedIn * rate.input +
      (u.cached ?? 0) * rate.cacheRead +
      (u.cacheCreated ?? 0) * rate.cacheWrite +
      (u.output ?? 0) * rate.output) /
    1_000_000;
  return Math.round(usd * 10_000) / 10_000;
}

/** Per-turn totals for main_agent turns, never the cumulative context-window snapshots in tokenUsage. */
export function summarizeTokens(turns: Turn[]): TokenSummary | null {
  const unique = [...new Map(turns.map((t) => [t.id, t])).values()];
  const usage = unique.map((t) => t.turnTokenUsage).filter((u) => u?.usageScope === "main_agent");
  const input = sumField(usage, "inputTokens"),
    output = sumField(usage, "outputTokens"),
    cached = sumField(usage, "cachedInputTokens");
  if (input === null && output === null && cached === null) return null;
  return {
    input,
    output,
    cached,
    cacheCreated: sumField(usage, "cacheCreationTokens"),
    partial:
      usage.length !== unique.length ||
      usage.some((u) => u?.usageStatus !== "complete" || !valid(u.inputTokens) || !valid(u.outputTokens) || !valid(u.cachedInputTokens)),
  };
}

/** Full per-turn totals capturing both main_agent and subagent usage, cache hit ratio, and cost estimate. */
export function summarizeFullTokens(turns: Turn[], model?: string | null): FullTokenSummary | null {
  const unique = [...new Map(turns.map((t) => [t.id, t])).values()];
  const mainUsage = unique.map((t) => t.turnTokenUsage).filter((u) => u?.usageScope === "main_agent");
  const subUsage = unique.map((t) => t.turnTokenUsage).filter((u) => u && u.usageScope && u.usageScope !== "main_agent");
  const allUsage = [...mainUsage, ...subUsage];
  if (!allUsage.length) return null;

  const input = sumField(mainUsage, "inputTokens");
  const output = sumField(mainUsage, "outputTokens");
  const cached = sumField(mainUsage, "cachedInputTokens");
  const cacheCreated = sumField(mainUsage, "cacheCreationTokens");

  const subIn = sumField(subUsage, "inputTokens");
  const subOut = sumField(subUsage, "outputTokens");
  const subCached = sumField(subUsage, "cachedInputTokens");
  const subCreated = sumField(subUsage, "cacheCreationTokens");
  const hasSub = subIn !== null || subOut !== null || subCached !== null || subCreated !== null;

  const totalInput = sumField(allUsage, "inputTokens");
  const totalOutput = sumField(allUsage, "outputTokens");
  const totalCached = sumField(allUsage, "cachedInputTokens");
  const totalCreated = sumField(allUsage, "cacheCreationTokens");
  if (totalInput === null && totalOutput === null && totalCached === null) return null;

  const cacheHitRate = totalInput && totalInput > 0 && totalCached !== null ? Math.round((totalCached / totalInput) * 1000) / 1000 : null;
  const estimatedCostUsd = estimateCostUsd(model, { input: totalInput, output: totalOutput, cached: totalCached, cacheCreated: totalCreated });
  const partial =
    allUsage.length !== unique.length ||
    allUsage.some((u) => u?.usageStatus !== "complete" || !valid(u.inputTokens) || !valid(u.outputTokens) || !valid(u.cachedInputTokens));

  return {
    input,
    output,
    cached,
    cacheCreated,
    subagent: hasSub ? { input: subIn, output: subOut, cached: subCached, cacheCreated: subCreated } : null,
    totalInput,
    totalOutput,
    cacheHitRate,
    estimatedCostUsd,
    partial,
  };
}

export async function readTokens(worker: T3Worker, thread: string) {
  if (!worker.rpc) return null;
  let threads = cache.get(worker);
  if (!threads) {
    threads = new Map();
    cache.set(worker, threads);
  }
  const saved = threads.get(thread);
  if (saved && Date.now() - saved.at < 10_000) return saved.value;
  const value = worker.rpc
    .get<{ projection: { providerTurns?: Turn[] } }>(`/api/orchestration/threads/${encodeURIComponent(thread)}`)
    .then((s) => summarizeTokens(s.projection.providerTurns ?? []))
    .catch(() => null);
  threads.set(thread, { at: Date.now(), value });
  return value;
}

export async function readFullTokens(worker: T3Worker, thread: string, model?: string | null) {
  if (!worker.rpc) return null;
  let threads = fullCache.get(worker);
  if (!threads) {
    threads = new Map();
    fullCache.set(worker, threads);
  }
  const key = `${thread}|${model ?? ""}`;
  const saved = threads.get(key);
  if (saved && Date.now() - saved.at < 10_000) return saved.value;
  const value = worker.rpc
    .get<{ projection: { providerTurns?: Turn[] } }>(`/api/orchestration/threads/${encodeURIComponent(thread)}`)
    .then((s) => summarizeFullTokens(s.projection.providerTurns ?? [], model))
    .catch(() => null);
  threads.set(key, { at: Date.now(), value });
  return value;
}

export function saveAttemptTokens(db: DatabaseSync, attemptId: string, t: FullTokenSummary, now = Date.now()) {
  db.prepare(
    `INSERT INTO attempt_tokens (
      attempt_id, input, output, cached, cache_created,
      subagent_input, subagent_output, subagent_cached, subagent_cache_created,
      total_input, total_output, partial, estimated_cost_usd, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(attempt_id) DO UPDATE SET
      input = excluded.input,
      output = excluded.output,
      cached = excluded.cached,
      cache_created = excluded.cache_created,
      subagent_input = excluded.subagent_input,
      subagent_output = excluded.subagent_output,
      subagent_cached = excluded.subagent_cached,
      subagent_cache_created = excluded.subagent_cache_created,
      total_input = excluded.total_input,
      total_output = excluded.total_output,
      partial = excluded.partial,
      estimated_cost_usd = excluded.estimated_cost_usd,
      updated_at = excluded.updated_at`,
  ).run(
    attemptId,
    t.input,
    t.output,
    t.cached,
    t.cacheCreated,
    t.subagent?.input ?? null,
    t.subagent?.output ?? null,
    t.subagent?.cached ?? null,
    t.subagent?.cacheCreated ?? null,
    t.totalInput,
    t.totalOutput,
    t.partial ? 1 : 0,
    t.estimatedCostUsd,
    now,
  );
}

export function loadAttemptTokens(db: DatabaseSync, attemptId: string): FullTokenSummary | null {
  const r = db.prepare("SELECT * FROM attempt_tokens WHERE attempt_id = ?").get(attemptId) as Record<string, number | null> | undefined;
  if (!r) return null;
  const hasSub = r.subagent_input !== null || r.subagent_output !== null || r.subagent_cached !== null || r.subagent_cache_created !== null;
  const totalCached = (r.cached ?? 0) + (r.subagent_cached ?? 0);
  const cacheHitRate = r.total_input && r.total_input > 0 ? Math.round((totalCached / r.total_input) * 1000) / 1000 : null;
  return {
    input: r.input ?? null,
    output: r.output ?? null,
    cached: r.cached ?? null,
    cacheCreated: r.cache_created ?? null,
    subagent: hasSub
      ? {
          input: r.subagent_input ?? null,
          output: r.subagent_output ?? null,
          cached: r.subagent_cached ?? null,
          cacheCreated: r.subagent_cache_created ?? null,
        }
      : null,
    totalInput: r.total_input ?? null,
    totalOutput: r.total_output ?? null,
    cacheHitRate,
    estimatedCostUsd: r.estimated_cost_usd ?? null,
    partial: Boolean(r.partial),
  };
}

/** Aggregate persisted token spend by project, kind (work/review/integration/planning), role, and model. */
export function tokenBreakdown(db: DatabaseSync) {
  const rows = db
    .prepare(
      `SELECT j.project, j.kind, j.department, a.worker, a.role, a.model,
              t.total_input, t.total_output, t.cached, t.subagent_cached, t.estimated_cost_usd,
              (SELECT COUNT(*) FROM attempt_log l WHERE l.attempt_id = a.id AND l.reason LIKE 'restarted%') AS restarts
       FROM attempt_tokens t
       JOIN attempts a ON a.id = t.attempt_id
       JOIN jobs j ON j.id = a.job_id`,
    )
    .all() as Array<{
    project: string;
    kind: string;
    department: string | null;
    worker: string;
    role: string | null;
    model: string | null;
    total_input: number | null;
    total_output: number | null;
    cached: number | null;
    subagent_cached: number | null;
    estimated_cost_usd: number | null;
    restarts: number;
  }>;

  type Bucket = { attempts: number; restarts: number; input: number; output: number; cached: number; estimatedCostUsd: number };
  const empty = (): Bucket => ({ attempts: 0, restarts: 0, input: 0, output: 0, cached: 0, estimatedCostUsd: 0 });
  const add = (b: Bucket, r: (typeof rows)[number]) => {
    b.attempts += 1;
    b.restarts += Number(r.restarts ?? 0);
    b.input += r.total_input ?? 0;
    b.output += r.total_output ?? 0;
    b.cached += (r.cached ?? 0) + (r.subagent_cached ?? 0);
    b.estimatedCostUsd = Math.round((b.estimatedCostUsd + (r.estimated_cost_usd ?? 0)) * 10_000) / 10_000;
  };

  const total = empty();
  const byDepartment: Record<string, Bucket> = {};
  const byProject: Record<string, Bucket & { byKind: Record<string, Bucket> }> = {};
  const byKind: Record<string, Bucket> = {};
  const byRole: Record<string, Bucket> = {};
  const byModel: Record<string, Bucket> = {};

  for (const r of rows) {
    add(total, r);
    const deptKey = r.department || "general";
    byDepartment[deptKey] ??= empty();
    add(byDepartment[deptKey]!, r);
    const projKey = `${r.worker}/${r.project}`;
    byProject[projKey] ??= { ...empty(), byKind: {} };
    add(byProject[projKey]!, r);
    byProject[projKey]!.byKind[r.kind] ??= empty();
    add(byProject[projKey]!.byKind[r.kind]!, r);
    byKind[r.kind] ??= empty();
    add(byKind[r.kind]!, r);
    const roleKey = r.role ?? "unknown";
    byRole[roleKey] ??= empty();
    add(byRole[roleKey]!, r);
    const modelKey = r.model ?? "unknown";
    byModel[modelKey] ??= empty();
    add(byModel[modelKey]!, r);
  }

  return { total, byDepartment, byProject, byKind, byRole, byModel };
}
