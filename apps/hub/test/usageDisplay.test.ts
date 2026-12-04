import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("expired session and weekly counters stop showing stale percentages until T3 refreshes", () => {
  const source = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
  const render = source.slice(source.indexOf("let usageOpen ="), source.indexOf("let updateAvailable ="));
  let output = "";
  const panel = { hidden: false, replaceChildren: (...children: unknown[]) => { output = JSON.stringify(children); } };
  const context = {
    $: () => panel, localStorage: { getItem: () => "1" },
    h: (tag: string, props: unknown, ...children: unknown[]) => ({ tag, props, children }),
  };
  for (const kind of ["session", "weekly"]) {
    runInNewContext(`${render}\nusage = [{label:'Claude', windows:[{label:'${kind}', usedPercent:98, resetsAt:'2000-01-01T00:00:00Z'}]}]; renderUsage();`, { ...context });
    assert.match(output, /Refreshing/);
    assert.doesNotMatch(output, /"2%"|width:2%/);
  }
  runInNewContext(`${render}\nusage = [{label:'Codex', windows:[{label:'Session', usedPercent:1, resetsAt:'2100-01-01T00:00:00Z'}]}]; renderUsage();`, { ...context });
  assert.match(output, /99% left/);
  assert.doesNotMatch(output, /Refreshing/);
});
