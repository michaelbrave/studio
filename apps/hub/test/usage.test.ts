import assert from "node:assert/strict";
import { test } from "node:test";
import { Hub } from "../src/hub.ts";

test("usage reads each T3's last limits without forcing a provider re-check, and shares the result", async () => {
  const calls: string[] = [];
  const hub: Hub = Object.assign(Object.create(Hub.prototype), {
    workers: new Map([["local", { name: "local", t3: { rpc: { call: async (method: string) => {
      calls.push(method);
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
  assert.deepEqual(calls, ["server.getConfig"]);
});

test("one plan signed in on two machines is shown once, with both machines and the newer reading", async () => {
  const machine = (name: string, checkedAt: string, usedPercent: number) => [name, { name, t3: { rpc: { call: async () => ({
    providers: [{ instanceId: "claudeAgent", usageLimits: { checkedAt, credentialFingerprint: "acct", windows: [{ label: "Session", kind: "session", usedPercent }] } }],
  }) } } }] as const;
  const hub: Hub = Object.assign(Object.create(Hub.prototype), {
    workers: new Map([machine("desk", "2026-11-15T00:00:00Z", 10), machine("laptop", "2026-11-15T00:05:00Z", 30)]),
  });
  const usage = await hub.usage();
  assert.equal(usage.length, 1);
  assert.equal(usage[0]!.windows[0]!.usedPercent, 30);
  assert.deepEqual(usage[0]!.workers, ["desk", "laptop"]);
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
