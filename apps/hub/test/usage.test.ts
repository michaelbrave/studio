import assert from "node:assert/strict";
import { test } from "node:test";
import { Hub } from "../src/hub.ts";

test("usage refreshes T3 before reading Claude and Codex limits, and shares the cached result", async () => {
  const calls: string[] = [];
  let refreshed = false;
  const hub: Hub = Object.assign(Object.create(Hub.prototype), {
    workers: new Map([["local", { name: "local", t3: { rpc: { call: async (method: string) => {
      calls.push(method);
      if (method === "server.refreshProviders") { refreshed = true; return {}; }
      assert.equal(refreshed, true);
      return { providers: ["claudeAgent", "codex"].map((instanceId) => ({
        instanceId, usageLimits: { checkedAt: new Date().toISOString(), windows: [
          { label: "Session", kind: "session", usedPercent: 2, resetsAt: new Date(Date.now() + 18_000_000).toISOString() },
        ] },
      })) };
    } } } }]]),
  });
  const [first, second] = await Promise.all([hub.usage(), hub.usage()]);
  assert.equal(first, second);
  assert.deepEqual(first.map((p) => p.windows[0]!.usedPercent), [2, 2]);
  assert.equal(await hub.usage(), first);
  assert.deepEqual(calls, ["server.refreshProviders", "server.getConfig"]);
});

test("usage still reads streamed limits if a provider refresh fails", async () => {
  const hub: Hub = Object.assign(Object.create(Hub.prototype), {
    workers: new Map([["local", { name: "local", t3: { rpc: { call: async (method: string) => {
      if (method === "server.refreshProviders") throw new Error("probe failed");
      return { providers: [{ instanceId: "codex", usageLimits: { checkedAt: "2026-11-15T00:00:00Z", windows: [
        { label: "Weekly", kind: "weekly", usedPercent: 40 },
      ] } }] };
    } } } }]]),
  });
  assert.equal((await hub.usage())[0]!.windows[0]!.usedPercent, 40);
});
