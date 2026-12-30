import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REQUIRED_TOOLS, surfaceProblems } from "../src/compat.ts";

const snapshot = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "../../../docs/stage0", `${name}-surface.json`), "utf8")) as {
    environment: { serverVersion: string };
    tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
  };

test("the recorded T3 surfaces offer every tool and argument Studio uses", () => {
  for (const name of ["linux", "windows"]) {
    const s = snapshot(name);
    assert.deepEqual(surfaceProblems(s.tools), [], `${name} (T3 ${s.environment.serverVersion})`);
  }
});

test("a missing tool or argument is reported", () => {
  const tools = snapshot("linux").tools
    .filter((t) => t.name !== "t3_thread_interrupt")
    .map((t) => {
      if (t.name !== "t3_thread_send") return t;
      const { clientRequestId: _, ...properties } = t.inputSchema.properties ?? {};
      return { ...t, inputSchema: { ...t.inputSchema, properties } };
    });
  assert.deepEqual(surfaceProblems(tools), [
    'MCP tool t3_thread_send no longer takes "clientRequestId"',
    "MCP tool t3_thread_interrupt is gone",
  ]);
});

test("the required list names real tools", () => {
  const names = new Set(snapshot("linux").tools.map((t) => t.name));
  for (const tool of Object.keys(REQUIRED_TOOLS)) assert.ok(names.has(tool), tool);
});
