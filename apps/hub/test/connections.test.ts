import assert from "node:assert/strict";
import { test } from "node:test";
import { connectionIssue } from "../src/connections.ts";

test("connection diagnostics distinguish revoked credentials, refused ports and unreachable hosts", () => {
  assert.equal(connectionIssue(new Error("401 Unauthorized"), false).kind, "pairing");
  assert.equal(connectionIssue(new Error("fetch failed", { cause: { code: "ECONNREFUSED" } }), true).kind, "stopped");
  assert.equal(connectionIssue(new Error("fetch failed", { cause: { code: "EHOSTUNREACH" } }), false).kind, "offline");
  assert.equal(connectionIssue(new Error("unexpected response"), false).kind, "connection");
});
