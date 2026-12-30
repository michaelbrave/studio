import assert from "node:assert/strict";
import { test } from "node:test";
import { commandCodeEntry, commandCodeInstance, commandCodeProblems } from "../src/commandcode.ts";

test("the Command Code instance uses this machine's paths and keeps other settings", () => {
  const entry = commandCodeEntry("/n/lib/node_modules");
  assert.equal(entry, "/n/lib/node_modules/command-code/dist/index.mjs");
  const old = { displayName: "Mine", driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: "C:\\node.exe", commandArgs: ["C:\\x\\command-code\\dist\\index.mjs", "acp"], environment: [] } };
  const next = commandCodeInstance("/usr/bin/node", entry, old);
  assert.deepEqual(next, { displayName: "Mine", driver: "acpRegistry", enabled: true, config: { source: "local", commandPath: "/usr/bin/node", commandArgs: [entry, "--no-auto-update", "acp"], environment: [] } });
  const here = new Set(["/usr/bin/node", entry]);
  assert.deepEqual(commandCodeProblems(next, (p) => here.has(p)), []);
  // A config copied from a Windows machine is caught.
  assert.equal(commandCodeProblems(old, (p) => here.has(p)).length, 2);
  assert.deepEqual(commandCodeProblems(undefined), ["not set up in T3"]);
});
