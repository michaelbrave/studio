import assert from "node:assert/strict";
import { test } from "node:test";

const { readOfficeView, writeOfficeView } = await import(new URL("../../web/office-state.js", import.meta.url).href);
const { recordActivity, activityItems } = await import(new URL("../../web/activity.js", import.meta.url).href);

test("office view remembers camera, zoom and floor, and ignores corrupt or blocked storage", () => {
  let saved = "";
  const storage = { getItem: () => saved, setItem: (_: string, s: string) => { saved = s; } };
  const view = { floor: "local", position: [18, 18, 18], target: [0, 1, 0], zoom: 1.5, manual: true };
  writeOfficeView(storage, view);
  assert.deepEqual(readOfficeView(storage), view);
  saved = "bad JSON";
  assert.equal(readOfficeView(storage), null);
  saved = JSON.stringify({ ...view, zoom: 1000 });
  assert.equal(readOfficeView(storage), null);
  saved = JSON.stringify({ ...view, position: [0, null, 0] });
  assert.equal(readOfficeView(storage), null);
  assert.doesNotThrow(() => writeOfficeView({ setItem: () => { throw new Error("blocked"); } }, view));
});

test("activity groups repeated events and keeps active approvals and results above routine chatter", () => {
  const log: any[] = [];
  recordActivity(log, { id: "waiting", pose: "waiting", who: "A", what: "Needs approval", at: 1 });
  recordActivity(log, { id: "done", pose: "done", who: "B", what: "Done", at: 2 });
  recordActivity(log, { id: "tool", pose: "working", who: "C", what: "Read file", at: 3 });
  recordActivity(log, { id: "tool", pose: "working", who: "C", what: "Read file", at: 4 });
  assert.equal(log.length, 3);
  assert.equal(log[0].count, 2);
  const agents = [{ attemptId: "waiting", pose: "waiting" }, { attemptId: "done", pose: "done" }, { attemptId: "tool", pose: "working" }];
  assert.deepEqual(activityItems(log, agents).map((e: any) => e.id), ["waiting", "done", "tool"]);
  agents[0]!.pose = "working";
  assert.equal(activityItems(log, agents)[0].id, "done", "resolved approvals no longer take priority");
});
