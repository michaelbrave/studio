import assert from "node:assert/strict";
import { test } from "node:test";
import { Hub } from "../src/hub.ts";

function fixture(environmentId: string | undefined = "environment") {
  const calls: Array<{ path: string; body: unknown }> = [];
  const conn = { name: "local", url: "http://localhost:3773/mcp", environmentId: environmentId as string | undefined, t3: {
    call: async () => ({ environmentId: "discovered" }),
    rpc: { post: async (path: string, body: unknown) => {
      calls.push({ path, body });
      return { credential: `one-time-code-${calls.length}` };
    } },
  } };
  const hub: Hub = Object.assign(Object.create(Hub.prototype), { workers: new Map([["local", conn]]) });
  return { hub, conn, calls };
}

test("all thread links use Studio's handoff without minting credentials during polling", () => {
  const { hub, calls } = fixture();
  const url = new URL(hub.threadUrl("local", "thread/with spaces")!, "http://studio");
  assert.equal(url.pathname, "/t3-open.html");
  assert.equal(url.searchParams.get("worker"), "local");
  assert.equal(url.searchParams.get("thread"), "thread/with spaces");
  assert.equal(calls.length, 0);
  assert.equal(hub.threadUrl("unknown", "thread"), null);
  assert.equal(hub.threadUrl("local", null), null);
});

test("browser handoffs mint a fresh bootstrap code on the known worker and preserve the thread", async () => {
  const { hub, calls } = fixture();
  const first = new URL((await hub.browserLink("local", "thread/with spaces")).url);
  assert.equal(first.origin, "http://localhost:3773");
  assert.equal(first.pathname, "/environment/thread%2Fwith%20spaces");
  assert.equal(first.search, "");
  assert.equal(new URLSearchParams(first.hash.slice(1)).get("token"), "one-time-code-1");
  assert.notEqual((await hub.browserLink("local", "thread/with spaces")).url, first.href);
  assert.deepEqual(calls, [1, 2].map(() => ({ path: "/api/auth/pairing-token", body: { label: "Studio browser" } })));
});

test("handoff discovers missing environment IDs and rejects invalid or unpaired targets before minting", async () => {
  const { hub, conn, calls } = fixture();
  conn.environmentId = undefined;
  assert.equal(new URL((await hub.browserLink("local", "thread")).url).pathname, "/discovered/thread");
  await assert.rejects(hub.browserLink("local", ""), /Choose a T3 thread/);
  await assert.rejects(hub.browserLink("local", {} as never), /Choose a T3 thread/);
  await assert.rejects(hub.browserLink("unknown", "thread"), /working Studio pairing/);
  assert.equal(calls.length, 1);
  conn.t3.rpc.post = async () => ({ credential: "" });
  await assert.rejects(hub.browserLink("local", "thread"), /did not return/);
});
