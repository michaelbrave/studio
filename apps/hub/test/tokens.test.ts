import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeTokens, readTokens } from "../src/tokens.ts";

test("token totals deduplicate turns, skip context snapshots, and distinguish missing cache counts from zero", () => {
  const usage = { usageScope: "main_agent", usageStatus: "complete", inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 };
  assert.deepEqual(summarizeTokens([{ id: "a", turnTokenUsage: usage }, { id: "a", turnTokenUsage: usage }, { id: "b", turnTokenUsage: { ...usage, cachedInputTokens: 0 } }]), {
    input: 200, output: 40, cached: 80, cacheCreated: null, partial: false,
  });
  assert.equal(summarizeTokens([{ id: "only-context-snapshot", tokenUsage: { inputTokens: 100 } } as never]), null);
  const partial = summarizeTokens([{ id: "a", turnTokenUsage: { ...usage, cachedInputTokens: undefined } }, { id: "b" }]);
  assert.equal(partial!.cached, null);
  assert.equal(partial!.partial, true);
  assert.equal(summarizeTokens([{ id: "a", turnTokenUsage: { ...usage, inputTokens: NaN, cachedInputTokens: -1 } }])!.input, null);
});

test("token reads share a short cache and tolerate unavailable snapshots", async () => {
  let calls = 0;
  const worker = { rpc: { get: async () => { calls++; return { projection: { providerTurns: [] } }; } } } as never;
  await Promise.all([readTokens(worker, "t"), readTokens(worker, "t")]);
  assert.equal(calls, 1);
  assert.equal(await readTokens({} as never, "t"), null);
  assert.equal(await readTokens({ rpc: { get: async () => { throw new Error("offline"); } } } as never, "t"), null);
});
