import assert from "node:assert/strict";
import { test } from "node:test";
import { t3WorkerPort } from "../src/t3Worker.ts";

const fake = (supports: boolean) => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const worker = {
    takesArg: async (tool: string, arg: string) => supports && tool === "t3_thread_launch" && arg === "clientRequestId",
    call: async (tool: string, args: Record<string, unknown>) => (calls.push([tool, args]), { threadId: "t1" }),
  };
  return { calls, port: t3WorkerPort(worker as never) };
};
const req = { project: "p", title: "x", message: "go", requestKey: "att-1-1", launchKey: "att-1", workspace: "root" } as never;

test("a launch carries the Attempt id as T3's clientRequestId when T3 supports it", async () => {
  const yes = fake(true);
  await yes.port.launch(req);
  assert.equal(yes.calls[0]![1].clientRequestId, "att-1");
  const no = fake(false);
  await no.port.launch(req);
  assert.equal("clientRequestId" in no.calls[0]![1], false);
});
