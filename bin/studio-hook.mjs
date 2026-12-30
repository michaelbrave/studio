#!/usr/bin/env node
// Report an agent session to Studio, so work you run anywhere (a terminal, another machine)
// shows up in the office. Claude Code runs this as a hook (`studio hooks install` sets it up):
//
//   node studio-hook.mjs claude          reads the hook's JSON on stdin
//
// Where to report: STUDIO_URL (+ STUDIO_KEY) if set; otherwise the main Studio this machine
// joined (`studio join`), or the Studio on this machine. It never blocks or fails the agent:
// whatever happens, it exits 0 within about a second and prints nothing.
//
// No imports from the rest of Studio, so it starts fast and can be copied to a machine without
// Studio (set STUDIO_URL and STUDIO_KEY there).

import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";

const TIMEOUT_MS = 1000;

function target() {
  if (process.env.STUDIO_URL) return { url: process.env.STUDIO_URL.replace(/\/$/, ""), key: process.env.STUDIO_KEY };
  const home = process.env.STUDIO_HOME ?? join(homedir(), ".config", "studio");
  let settings = {};
  try {
    settings = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  } catch {}
  if (settings.main) return { url: settings.main.replace(/\/$/, ""), key: settings.mainKey };
  return { url: `http://127.0.0.1:${process.env.STUDIO_PORT ?? 4600}` };
}

/** What a tool call is doing, in a few words: "Bash: npm test", "Edit: hub.ts". */
function toolLine(name, input = {}) {
  const detail = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? "";
  const short = typeof detail === "string" ? (detail.includes("/") && !detail.includes(" ") ? basename(detail) : detail) : "";
  return short ? `${name}: ${short.replace(/\s+/g, " ").slice(0, 50)}` : name;
}

/** A Claude Code hook payload → a Studio report event. */
export function fromClaude(h) {
  const base = { source: "Claude Code", machine: hostname(), id: h.session_id, project: basename(h.cwd || "") || "home", ...(h.model ? { model: typeof h.model === "string" ? h.model : h.model.display_name ?? h.model.id } : {}) };
  switch (h.hook_event_name) {
    case "SessionStart":
      return { ...base, event: "start" };
    case "UserPromptSubmit":
      return { ...base, event: "prompt", title: h.prompt ?? "" };
    case "PreToolUse":
      return { ...base, event: "tool", tool: toolLine(h.tool_name ?? "tool", h.tool_input) };
    case "Notification":
      // Permission requests need you; "waiting for your input" after a pause is just idle.
      return { ...base, event: /permission/i.test(h.message ?? "") ? "waiting" : "idle" };
    case "Stop":
      return { ...base, event: "idle" };
    case "SessionEnd":
      return { ...base, event: "end" };
    default:
      return undefined;
  }
}

async function readStdin() {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  const kind = process.argv[2];
  if (kind !== "claude") return;
  const event = fromClaude(JSON.parse(await readStdin()));
  if (!event?.id) return;
  const { url, key } = target();
  await fetch(`${url}/api/report`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(event),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("studio-hook.mjs")) {
  const timer = setTimeout(() => process.exit(0), TIMEOUT_MS + 500);
  main()
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      process.exit(0);
    });
}
