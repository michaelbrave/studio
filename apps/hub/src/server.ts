// npm run hub — the hub's HTTP API and the Studio web UI, on one port.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { STUDIO_HOME } from "@studio/t3-bridge";
import { LOCKED_PAGE, accessKey, checkAccess, readSettings } from "./access.ts";
import { openDb } from "./db.ts";
import { Hub } from "./hub.ts";
import { Desk } from "./desk.ts";
import { handleMcp, mcpToken } from "./mcp.ts";
import { handleGatewayMcp } from "./mcpGateway.ts";
import { readNotifyConfig } from "./notify.ts";
import { Vault } from "./vault.ts";
import { checkAll, checkT3Update, startUpdate, updateLog, updateScheduled, scheduleUpdate, cancelScheduledUpdate, updateRunning, recordUpdateError } from "./updates.ts";

const settings = await readSettings(STUDIO_HOME);
const t3Updates = () => checkT3Update(STUDIO_HOME);
const PORT = Number(process.env.STUDIO_PORT ?? 4600);
// "0.0.0.0" (studio lan on) lets other computers in, with the access key (access.ts).
const HOST = process.env.STUDIO_HOST ?? settings.host ?? "127.0.0.1";
const ROOT = join(import.meta.dirname, "../../..");
const WEB = join(ROOT, "apps/web");
const TICK_MS = 3_000;

const vault = new Vault(process.env.STUDIO_VAULT ?? join(STUDIO_HOME, "vault"));
await vault.init();
const notify = await readNotifyConfig(STUDIO_HOME);
const hub = new Hub(openDb(join(STUDIO_HOME, "hub.db")), { roles: join(ROOT, "roles"), kits: join(ROOT, "kits"), packs: join(ROOT, "packs"), home: STUDIO_HOME }, vault, notify);
hub.gatewayBaseUrl = process.env.STUDIO_GATEWAY_URL ?? `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`;
console.log(notify ? `Notifications: ${notify.url}` : "Notifications: off (no notify.json)");
await hub.loadWorkers();
hub.launchesPaused = await updateScheduled(STUDIO_HOME);
await hub.tick().catch((e) => console.error("startup reconcile failed:", e));

const routes: Record<string, (body: any, match: RegExpMatchArray) => Promise<unknown>> = {
  "GET /api/state": () => hub.state(),
  "POST /api/sessions/(watch-[a-f0-9]+)/steer": (b, m) => hub.watch.steer(m[1]!, w => hub.t3(w), b.message),
  "POST /api/attempts/([\\w-]+)/steer": (b, m) => hub.steerAttempt(m[1]!, b.message),
  "POST /api/watch": async b => hub.watchProject(b.worker, b.project, b.enabled),
  "GET /api/sessions/(watch-[a-f0-9]+)": (_, m) => hub.observedDetail(m[1]!),
  "POST /api/sessions/(watch-[a-f0-9]+)/respond": (b, m) => hub.answerObserved(m[1]!, b.requestId, b.decision),
  "POST /api/sessions/(watch-[a-f0-9]+)/send": (b, m) => hub.watch.detail(m[1]!, w => hub.t3(w), b.message ?? ""),
  "GET /api/update": async () => ({ ...await checkAll(ROOT, t3Updates), autoUpdate: (await readSettings(STUDIO_HOME)).autoUpdate !== false, scheduled: await updateScheduled(STUDIO_HOME), running: updateRunning() }),
  "POST /api/update": async (b) => {
    if (b.when === "idle") {
      const result = await scheduleUpdate(ROOT, STUDIO_HOME, t3Updates);
      hub.launchesPaused = true;
      return result;
    }
    if (b.when !== "now") throw new Error("Choose update now or when agents finish.");
    hub.launchesPaused = true;
    try {
      const result = await startUpdate(ROOT, STUDIO_HOME, t3Updates);
      await cancelScheduledUpdate(STUDIO_HOME);
      return result;
    }
    finally { hub.launchesPaused = updateRunning() || await updateScheduled(STUDIO_HOME); }
  },
  "POST /api/update/cancel": async () => {
    if (updateRunning()) throw new Error("The update has already started; it can no longer be cancelled.");
    const result = await cancelScheduledUpdate(STUDIO_HOME);
    hub.launchesPaused = updateRunning();
    return result;
  },
  "GET /api/update/log": () => updateLog(STUDIO_HOME),
  "GET /api/update/status": async () => ({ scheduled: await updateScheduled(STUDIO_HOME), running: updateRunning() }),
  "POST /api/workers": (b) => hub.pairWorker(b.name, b.url, b.code),
  "POST /api/workers/([\\w-]+)/browser-link": (b, m) => hub.browserLink(m[1]!, b.thread),
  "POST /api/workers/([\\w-]+)/repair": async (_, m) => {
    const worker = hub.workers.get(m[1]!);
    if (!worker) throw new Error("Unknown computer");
    if (worker.local) await promisify(execFile)(process.execPath, [join(ROOT, "bin/studio.ts"), "repair-local"], { cwd: ROOT, timeout: 90_000, windowsHide: true });
    return hub.reconnect(worker.name);
  },
  "GET /api/hire/options": () => hub.hireOptions(),
  "POST /api/kits": (b) => hub.makeKit(b),
  "POST /api/staff": (b) => hub.hire(b),
  "POST /api/staff/([\\w-]+)/fire": (_, m) => hub.fire(m[1]!),
  "GET /api/chats": async () => desk.list(),
  "POST /api/chats": (b) => desk.start(b),
  "GET /api/chats/([\\w-]+)": (_, m) => desk.read(m[1]!),
  "POST /api/chats/([\\w-]+)/send": (b, m) => desk.send(m[1]!, b.message),
  "POST /api/chats/([\\w-]+)/respond": (b, m) => desk.respond(m[1]!, b.requestId, b.decision),
  "POST /api/chats/([\\w-]+)/stop": (_, m) => desk.interrupt(m[1]!),
  "POST /api/projects": (b) => hub.createProject(b.worker, b.title, b.workspaceRoot || undefined),
  "POST /api/jobs": (b) => hub.startJob(b),
  "POST /api/dispatch": (b) => hub.quickDispatch(b),
  "GET /api/tokens/summary": async () => hub.tokenSummary(),
  "POST /api/preview": (b) => hub.preview(b),
  // Opening a finished agent's work in Studio counts as having looked at it.
  "GET /api/attempts/([\\w-]+)": (_, m) => hub.attempt(m[1]!, { seen: true }),
  "POST /api/attempts/([\\w-]+)/restart": (b, m) => hub.restart(m[1]!, b.note || undefined),
  "POST /api/attempts/([\\w-]+)/continue": (b, m) => hub.continueAttempt(m[1]!, b.message, { mcps: b.mcps, allowTools: b.allowTools, denyTools: b.denyTools }),
  "POST /api/attempts/([\\w-]+)/handoff-fresh": (b, m) => hub.handoffFresh(m[1]!, b.brief, { mcps: b.mcps, kits: b.kits, title: b.title }),
  "POST /api/attempts/([\\w-]+)/mcps": async (b, m) => ({ mcps: (await hub.grantMcps(m[1]!, b.mcps ?? [], { allowTools: b.allowTools, denyTools: b.denyTools, approvalTools: b.approvalTools })).mcps }),
  "GET /api/mcps": async () => Object.entries(await hub.mcpRegistry()).map(([name, { type, description, risk }]) => ({ name, type, description, risk })),
  "POST /api/mcps": async (b) => { await hub.registerMcp(b.name, b.entry); return { name: b.name }; },
  "GET /api/usage": () => hub.usage(),
  "POST /api/usage/refresh": () => hub.refreshUsage(),
  "POST /api/attempts/([\\w-]+)/cancel": (_, m) => hub.cancel(m[1]!),
  "POST /api/attempts/([\\w-]+)/respond": (b, m) => hub.respond(m[1]!, b.requestId, b.decision),
  "POST /api/attempts/([\\w-]+)/rate": (b, m) => hub.workflow.rate(m[1]!, b.ratings ?? []),
  "POST /api/jobs/([\\w-]+)/accept": async (_, m) => hub.workflow.accept(m[1]!),
  "POST /api/jobs/([\\w-]+)/reject": async (b, m) => hub.workflow.reject(m[1]!, b.note),
  "POST /api/jobs/([\\w-]+)/integrate": (b, m) => hub.workflow.integrate(m[1]!, b),
  "GET /api/brief": async () => ({ text: await hub.brief() }),
  "GET /api/leaderboard": async () => hub.workflow.leaderboard(),
  "POST /api/plan": (b) => hub.workflow.plan(b),
  "POST /api/report": async (b) => hub.report(b),
  "GET /api/inbox": async () => hub.inbox(),
  "GET /api/tasks": async () => hub.tasks.list(),
  "POST /api/tasks": async (b) => hub.createTask(b),
  "POST /api/tasks/([\\w-]+)": async (b, m) => hub.tasks.update(m[1]!, b),
  "POST /api/tasks/([\\w-]+)/approve": async (_, m) => hub.approveTask(m[1]!),
  "POST /api/tasks/([\\w-]+)/accept": async (_, m) => hub.acceptTask(m[1]!),
  "POST /api/tasks/([\\w-]+)/send-back": async (b, m) => hub.sendBackTask(m[1]!, b.note),
  "POST /api/tasks/([\\w-]+)/retry": async (_, m) => hub.retryTask(m[1]!),
  "POST /api/tasks/([\\w-]+)/discard": async (_, m) => (hub.discardTask(m[1]!), { ok: true }),
  "GET /api/policy": async () => hub.policy,
  "POST /api/policy": async (b) => Object.assign(hub.policy, b),
  "GET /api/routing": async () => hub.roleRouting,
  "POST /api/routing": async (b) => {
    if (b && typeof b.role === "string") {
      return hub.setRoleRouting({ [b.role]: b.clear ? null : { provider: b.provider || undefined, model: b.model || undefined, effort: b.effort || undefined } });
    }
    return hub.setRoleRouting(b?.roleRouting ?? b ?? {});
  },
  "GET /api/departments": async () => hub.departments.list(),
  "POST /api/departments": async (b) => hub.departments.upsert(b),
  "DELETE /api/departments/([\\w-]+)": async (_, m) => {
    hub.departments.remove(m[1]!);
    return { ok: true };
  },
};

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };

const tokens = { hermes: await mcpToken(STUDIO_HOME), desk: await mcpToken(STUDIO_HOME, "desk-token") };
const desk = new Desk(hub, STUDIO_HOME, { url: `http://127.0.0.1:${PORT}/mcp`, token: tokens.desk });
const key = await accessKey(STUDIO_HOME);

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://hub");
  const access = checkAccess(req, url, key, settings.allowedHosts);
  if (!access.ok) {
    if (access.status === 303) return void res.writeHead(303, { location: access.location, "set-cookie": access.cookie }).end();
    if (url.pathname.startsWith("/api/")) return json(res, access.status, { error: access.reason });
    return void res.writeHead(access.status, { "content-type": "text/html" }).end(LOCKED_PAGE);
  }
  if (url.pathname === "/mcp") {
    try {
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "null") : undefined;
      return await handleMcp(hub, tokens, req, res, body);
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error).message });
      return;
    }
  }
  const gwMatch = url.pathname.match(/^\/mcp\/gw\/([\w-]+)$/);
  if (gwMatch) {
    try {
      const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "null") : undefined;
      return await handleGatewayMcp(hub.db, () => hub.mcpRegistry(), hub.mcpPool, gwMatch[1]!, req, res, body);
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: (e as Error).message });
      return;
    }
  }
  for (const [key, fn] of Object.entries(routes)) {
    const [method, pattern] = key.split(" ") as [string, string];
    const match = url.pathname.match(new RegExp(`^${pattern}$`));
    if (req.method !== method || !match) continue;
    try {
      const body = method === "POST" ? JSON.parse((await readBody(req)) || "{}") : undefined;
      return json(res, 200, (await fn(body, match)) ?? { ok: true });
    } catch (e) {
      return json(res, 400, { error: (e as Error).message });
    }
  }
  const path = normalize(url.pathname === "/" ? "/index.html" : url.pathname);
  try {
    const content = await readFile(join(WEB, path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(content);
  } catch {
    res.writeHead(404).end("not found");
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

const server = createServer((req, res) => void handle(req, res)).listen(PORT, HOST, () => {
  console.log(`Studio hub on http://${HOST}:${PORT}`);
});

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Studio hub shutting down (${signal})...`);
  server.close();
  void hub.mcpPool.closeAll().finally(() => {
    try {
      hub.db.close();
    } catch {}
    process.exit(0);
  });
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

let ticking = false;
setInterval(() => {
  if (ticking) return;
  ticking = true;
  hub
    .tick()
    .then(async () => {
      const scheduled = await updateScheduled(STUDIO_HOME);
      hub.launchesPaused = scheduled || updateRunning();
      if (!scheduled || updateRunning() || hub.busy() || await desk.busy()) return;
      if (!await updateScheduled(STUDIO_HOME) || hub.busy()) return;
      try {
        await startUpdate(ROOT, STUDIO_HOME, t3Updates);
      } catch (e) { await recordUpdateError(STUDIO_HOME, e); }
      finally {
        await cancelScheduledUpdate(STUDIO_HOME);
        hub.launchesPaused = updateRunning();
      }
    })
    .catch((e) => console.error("reconcile failed:", e))
    .finally(() => (ticking = false));
}, TICK_MS);

// Auto-update: every few hours, look for new Studio commits and T3 releases and, if there are any,
// schedule the update. The tick above runs it once no agent is working, as if you'd picked
// "update when agents finish". Off with `studio autoupdate off`.
const AUTO_UPDATE_MS = 6 * 60 * 60_000;
async function autoUpdate() {
  if ((await readSettings(STUDIO_HOME)).autoUpdate === false) return;
  if (updateRunning() || await updateScheduled(STUDIO_HOME)) return;
  const status = await checkAll(ROOT, t3Updates);
  if (!status.available) return;
  const what = [status.studioAvailable ? "new Studio commits" : "", status.t3.available ? `T3 ${status.t3.latest}` : ""].filter(Boolean).join(" and ");
  await scheduleUpdate(ROOT, STUDIO_HOME, t3Updates);
  hub.launchesPaused = true;
  console.log(`Auto-update: ${what} available; updating once agents are idle.`);
}
const runAutoUpdate = () => void autoUpdate().catch((e) => console.error("auto-update check failed:", (e as Error).message));
setTimeout(runAutoUpdate, 2 * 60_000).unref();
setInterval(runAutoUpdate, AUTO_UPDATE_MS).unref();
