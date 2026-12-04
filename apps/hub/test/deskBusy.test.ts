import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { Desk } from "../src/desk.ts";

test("deferred updates wait for active, blocked, unknown and unreachable chats", async () => {
  const db = openDb();
  let status = "idle";
  let offline = false;
  const desk: Desk = Object.assign(Object.create(Desk.prototype), { hub: {
    db, t3: () => ({ call: async () => {
      if (offline) throw new Error("offline");
      return { thread: { status } };
    } }),
  } });
  assert.equal(await desk.busy(), false);
  db.prepare("INSERT INTO chats (id, worker, project, thread_id, title, created_at) VALUES ('c','w','p','t','chat',0)").run();
  for (status of ["preparing", "running", "waiting", "unknown"]) assert.equal(await desk.busy(), true, status);
  for (status of ["idle", "completed", "failed", "interrupted", "cancelled", "rolled_back"]) assert.equal(await desk.busy(), false, status);
  offline = true;
  assert.equal(await desk.busy(), true);
  db.close();
});
