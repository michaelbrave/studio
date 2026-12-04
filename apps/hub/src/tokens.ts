import type { T3Worker } from "@studio/t3-bridge";

type Turn = { id: string; turnTokenUsage?: { usageScope?: string; usageStatus?: string; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cacheCreationTokens?: number } };
const cache = new WeakMap<T3Worker, Map<string, { at: number; value: Promise<ReturnType<typeof summarizeTokens>> }>>();

/** Per-turn totals, never the cumulative context-window snapshots in tokenUsage. */
export function summarizeTokens(turns: Turn[]) {
  const unique = [...new Map(turns.map((t) => [t.id, t])).values()];
  const usage = unique.map((t) => t.turnTokenUsage).filter((u) => u?.usageScope === "main_agent");
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  const sum = (field: "inputTokens" | "outputTokens" | "cachedInputTokens" | "cacheCreationTokens") => {
    const values = usage.map((u) => u?.[field]).filter(valid);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  const input = sum("inputTokens"), output = sum("outputTokens"), cached = sum("cachedInputTokens");
  if (input === null && output === null && cached === null) return null;
  return { input, output, cached, cacheCreated: sum("cacheCreationTokens"), partial: usage.length !== unique.length || usage.some((u) => u?.usageStatus !== "complete" || !valid(u.inputTokens) || !valid(u.outputTokens) || !valid(u.cachedInputTokens)) };
}

export async function readTokens(worker: T3Worker, thread: string) {
  if (!worker.rpc) return null;
  let threads = cache.get(worker);
  if (!threads) { threads = new Map(); cache.set(worker, threads); }
  const saved = threads.get(thread);
  if (saved && Date.now() - saved.at < 10_000) return saved.value;
  const value = worker.rpc.get<{ projection: { providerTurns?: Turn[] } }>(`/api/orchestration/threads/${encodeURIComponent(thread)}`)
    .then((s) => summarizeTokens(s.projection.providerTurns ?? [])).catch(() => null);
  threads.set(thread, { at: Date.now(), value });
  return value;
}
