// Studio web UI: the office view, the Inbox (tasks), and the job list and detail panel.

import * as officeList from "./office.js";
import { openHire, setupHire } from "./hire.js";
import { openChatWith, openExistingChat, setupChat } from "./chat.js";
import { tokenSummary } from "./tokens.js";

// The 3D office (office3d.js) when WebGL works; a plain list (office.js) otherwise, or with ?flat.
const office = await (async () => {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl || new URLSearchParams(location.search).has("flat")) return officeList;
  try {
    return await import("./office3d.js");
  } catch (e) {
    console.error("3D office failed to load; using the list", e);
    return officeList;
  }
})();
const { mountOffice, setOfficeVisible, updateOffice } = office;
const focusInOffice = office.focusAgent ?? (() => {});


const $ = (sel) => document.querySelector(sel);
let state = null;
let selected = null;
/** The staff member whose panel is open, by name. */
let selectedStaff = null;

/** Build an element. Text is always set as text, never HTML: agent output is untrusted. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

function toast(message, ok = false) {
  const t = $("#toast");
  t.textContent = message;
  t.className = ok ? "ok" : "";
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ok ? 2500 : 8000);
}

const STATE_LABEL = {
  queued: "queued",
  preparing: "preparing",
  running: "working",
  awaiting_input: "needs you",
  capacity_paused: "on a break",
  status_unknown: "unknown",
  stopped: "stopped",
  failed: "failed",
  result_available: "ready for review",
};
// Placeholder glyphs until the pixel-art office: each Kit's widget on the desk.
const WIDGETS = { clipboard: "📋", shield: "🛡️", magnifier: "🔍", notebook: "📓", scales: "⚖️", gamepad: "🎮", cards: "🗂️", toolbox: "🧰" };

/** Hat = role, shirt = harness colour with vendor and model, desk = equipped kits. */
function agentCard({ role, title, name, provider, model, kits }, mini = false) {
  const r = state.roles.find((x) => x.name === role);
  const hat = title ?? r?.title ?? role ?? "?";
  const harness = state.harnesses[provider] ?? { label: provider ?? "?", vendor: "", color: "#555" };
  return h(
    "div",
    { class: `agent${mini ? " mini" : ""}`, title: `${name ? `${name} · ` : ""}${hat} · ${harness.label} · ${model ?? "default model"}` },
    h("div", { class: "hat" }, hat),
    h("div", { class: "head" }),
    name && !mini ? h("div", { class: "name" }, name) : null,
    h(
      "div",
      { class: "shirt", style: `background:${harness.color}` },
      h("span", { class: "vendor" }, harness.vendor),
      mini ? null : (model ?? "default model"),
    ),
    h(
      "div",
      { class: "desk" },
      (kits ?? []).map((name) => {
        const k = state.kits.find((x) => x.name === name);
        return h("span", { class: "widget", title: k ? `${k.title}: ${k.description}` : name }, WIDGETS[k?.widget] ?? WIDGETS.toolbox);
      }),
    ),
  );
}

const badge = (s) => h("span", { class: `badge s-${s}` }, STATE_LABEL[s] ?? s);
/** Office colours per pose, so the Staff list reads like the office. */
const POSE_COLOR = { working: "#22c55e", waiting: "#f59e0b", unknown: "#a855f7", break: "#94a3b8", done: "#3b82f6", failed: "#ef4444", preparing: "#94a3b8", offline: "#64748b", idle: "#38bdf8" };
const cap = (t) => (t ? t.charAt(0).toUpperCase() + t.slice(1) : "");

/** An attempt by id, with its job. */
function findAttempt(id) {
  for (const j of state?.jobs ?? []) for (const a of j.attempts) if (a.id === id) return { j, a };
  return null;
}
const t3UrlOf = (attemptId) => findAttempt(attemptId)?.a.t3_url ?? state.observed?.find(s => s.id === attemptId)?.t3Url ?? null;

/** Send a failed or stopped agent back to work in its own thread (e.g. after a usage limit). */
async function restart(attemptId) {
  try {
    await api("POST", `/api/attempts/${attemptId}/restart`, {});
    toast("Restarted: it carries on where it stopped.", true);
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

/** "Open in T3 ↗": the agent's thread in T3's own UI, where every step it took is shown. */
function t3Link(url, label = "Open in T3 ↗") {
  return url ? h("a", { class: "t3-link", href: url, target: "_blank", rel: "noopener", title: "Opens this thread in T3: every message and tool call" }, label) : null;
}
const ago = (ms) => {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
};

function setOptions(select, options, keep = true) {
  const prev = select.value;
  select.replaceChildren(...options.map(([value, label]) => h("option", { value }, label)));
  if (keep && options.some(([v]) => v === prev)) select.value = prev;
}

function render() {
  const online = state.workers.filter((w) => w.online).length;
  $("#status").textContent = `${online}/${state.workers.length} computers online · ${state.staff.length} staff · ${state.observed.length} observed` + (!state.feedOk ? " · External feed unavailable" : "");

  // The Staff list is the office's roster: each person's state as the office shows it, and the
  // one thing to do about it (review, restart). Click someone to see them in the office.
  const agents = state.scene?.agents ?? [];
  const actionFor = (a) =>
    !a
      ? null
      : a.canRestart
        ? h("button", { class: "mini danger", title: "Send it back to work where it stopped", onclick: (e) => (e.stopPropagation(), restart(a.attemptId)) }, "↻ Restart")
        : a.pose === "waiting" || a.pose === "done"
          ? h("button", { class: "mini", onclick: (e) => (e.stopPropagation(), openDetail(a.attemptId)) }, "Review")
          : null;
  const rosterRow = ({ name, role, color, a, selectedNow, onclick, fallback }) =>
    h(
      "li",
      { class: `staff-item${selectedNow ? " selected" : ""}`, onclick, tabindex: 0, role: "button",
        onkeydown: e => { if (e.target === e.currentTarget && ["Enter", " "].includes(e.key)) { e.preventDefault(); onclick(); } }, title: a ? `${cap(a.status)}${a.doing ? ` · ${a.doing}` : ""}` : "" },
      h(
        "span",
        { class: "staff-line" },
        h("span", { class: "dot", style: `background:${a ? POSE_COLOR[a.pose] ?? "#555" : color}` }),
        h("strong", {}, name),
        " ",
        h("span", { class: "muted" }, role),
        actionFor(a),
      ),
      h("span", { class: "muted staff-status" }, a ? `${cap(a.status)}${a.jobId ? ` · ${a.doing ?? a.jobTitle}` : ""}` : fallback),
    );
  $("#staff").replaceChildren(
    ...state.staff.map((m) => {
      const job = staffJob(m.name);
      const harness = state.harnesses[m.runtime];
      const a = agents.find((x) => x.staff === m.name);
      return rosterRow({
        name: m.displayName,
        role: roleTitle(m.role),
        color: harness?.color ?? "#555",
        a,
        selectedNow: selectedStaff === m.name,
        onclick: () => {
          if (a?.jobId) void openDetail(a.attemptId);
          else openStaff(m.name);
          if (a?.desk != null || a?.visiting) focusInOffice(a.attemptId);
        },
        fallback: job ? `${STATE_LABEL[job.a.state] ?? job.a.state}: ${job.j.title}` : `free · ${harness?.label ?? m.runtime}${m.model ? ` · ${m.model}` : ""}`,
      });
    }),
    ...(state.staff.length ? [] : [h("li", { class: "muted" }, "No one hired yet.")]),
  );
  // Agents brought in for one job (e.g. a Code Critic for a cross-check), while they are here.
  const guests = agents.filter((a) => !a.staff || agents.find(x => x.staff === a.staff) !== a);
  $("#guests").hidden = guests.length === 0;
  $("#guests").replaceChildren(
    h("li", { class: "guests-head muted small" }, "Other sessions"),
    ...guests.map((a) =>
      rosterRow({
        name: a.name || a.roleTitle,
        role: a.name ? a.roleTitle : "",
        a,
        selectedNow: selected === a.attemptId,
        onclick: () => {
          if (a.desk != null || a.visiting) focusInOffice(a.attemptId);
          void openDetail(a.attemptId);
        },
      }),
    ),
  );

  const onlineCount = state.workers.filter((w) => w.online).length;
  $("#workers-summary").textContent = `${onlineCount}/${state.workers.length} online`;
  // Computers stay folded away unless one is down, which is when you need to see them.
  if (onlineCount < state.workers.length && !render.openedForOffline) {
    $("#computers-box").open = true;
    render.openedForOffline = true;
  }
  $("#workers").replaceChildren(
    ...state.workers.map((w) =>
      h(
        "li",
        {},
        h("span", {}, h("span", { class: "dot", style: `background:var(${w.online ? "--ok" : "--bad"})` }), w.name),
        h("span", { class: "muted", title: w.error ?? "" }, w.issue?.label ?? (w.online ? w.providers.map((p) => p.id).join(", ") || "no agents signed in" : w.error ?? "offline")),
        !w.online || w.issue ? h("button", { type: "button", class: "ghost", onclick: (e) => repairWorker(w, e.currentTarget) }, w.local ? "Repair local T3" : w.issue?.kind === "pairing" ? "Pair again" : "Retry connection") : null,
      ),
    ),
    ...(state.workers.length ? [] : [h("li", { class: "muted" }, "No computers yet. Connect one below.")]),
  );

  const projects = state.workers.flatMap((w) => w.projects.filter((p) => !p.desk).map((p) => ({ ...p, worker: w.name })));
  $("#projects-summary").textContent = String(projects.length);
  $("#projects").replaceChildren(
    ...projects.map(p => {
      const watching = state.watched.some(x => x.worker === p.worker && x.project === p.id);
      const stale = state.workers.find(w => w.name === p.worker)?.failures.includes(p.id);
      const sessions = state.observed.filter(s => s.worker === p.worker && s.project === p.id && ["running","preparing","awaiting_input"].includes(s.state));
      return h("li", {}, h("strong", { title: p.workspaceRoot }, p.title),
        h("span", { class: "muted" }, p.worker, watching ? stale ? " · Sync failed" : ` · ${sessions.length} active` : ""),
        h("button", { type: "button", class: "mini ghost", "aria-pressed": String(watching), onclick: async () => {
          try {
            await api("POST", "/api/watch", { worker: p.worker, project: p.id, enabled: !watching });
            await refresh();
          } catch (e) { toast(e.message); }
        } }, watching ? "Stop watching" : "Watch"));
    }),
    ...(projects.length ? [] : [h("li", { class: "muted" }, "No projects yet.")]),
  );

  setOptions($("#project-form [name=worker]"), state.workers.filter((w) => w.online).map((w) => [w.name, w.name]));
  const projectOptions = projects.map((p) => [`${p.worker}/${p.id}`, `${p.title} (${p.worker})`]);
  setOptions($("#job-form [name=project]"), projectOptions);
  setOptions($("#plan-form [name=project]"), projectOptions);
  setOptions($("#task-form [name=project]"), projectOptions);
  setOptions($("#task-form [name=role]"), assignableRoles().map((r) => [r.name, `${r.title} (${r.department})`]));
  const open = state.tasks.filter((t) => t.status !== "done");
  const deps = $("#task-form [name=dependsOn]");
  if (document.activeElement !== deps) {
    const chosen = new Set([...deps.selectedOptions].map((o) => o.value));
    deps.replaceChildren(...open.map((t) => h("option", { value: t.id, selected: chosen.has(t.id) }, `${t.title} (${t.status.replace("_", " ")})`)));
  }
  renderInbox(projects);
  setOptions($("#job-form [name=role]"), state.roles.map((r) => [r.name, r.title]));
  setOptions($("#job-form [name=staff]"), [["", "Someone new, by role"], ...state.staff.map((m) => [m.name, `${m.displayName} (${roleTitle(m.role)})`])]);
  renderRoleChoice();
  renderRouting();
  renderLeaderboard();
  if (selectedStaff) renderStaff();

  // What needs you shows in the office (above Activity). On the other tabs, the Studio tab counts
  // the agents waiting for you, so a request is never missed.
  const waiting = state.jobs.flatMap((j) => j.attempts.filter((a) => a.state === "awaiting_input"));
  waiting.push(...state.observed.filter(s => s.state === "awaiting_input"));
  const studioTab = document.querySelector('.tab[data-view="office"]');
  studioTab.replaceChildren("Studio", ...(waiting.length ? [h("span", { class: "tab-badge", title: `${waiting.length} need${waiting.length === 1 ? "s" : ""} you` }, String(waiting.length))] : []));

  // Cross-checks are shown under the attempt they review, not as jobs of their own.
  const reviewsOf = new Map();
  for (const j of state.jobs) if (j.reviews_attempt) reviewsOf.set(j.reviews_attempt, [...(reviewsOf.get(j.reviews_attempt) ?? []), j]);
  const topLevel = state.jobs.filter((j) => !j.reviews_attempt);
  const attemptRow = (a) =>
    h(
      "div",
      { class: `attempt${selected === a.id ? " selected" : ""}`, onclick: () => openDetail(a.id) },
      badge(a.state),
      agentCard(attemptAgent(a), true),
      a.verdict ? h("span", { class: `verdict ${a.verdict === "APPROVE" ? "approve" : "changes"}` }, a.verdict === "APPROVE" ? "Approved" : "Changes requested") : null,
      h("span", { class: "muted" }, `@ ${a.worker}`),
      h("span", { class: "muted" }, ago(a.created_at)),
    );
  $("#jobs").replaceChildren(
    ...topLevel.map((j) =>
      h(
        "div",
        { class: "job" },
        h("div", { class: "job-title" }, j.title, j.milestone ? h("span", { class: `badge s-${j.milestone === "rejected" ? "failed" : "result_available"}`, style: "margin-left:0.5rem" }, j.milestone) : null),
        h("div", { class: "muted" }, j.brief.length > 160 ? j.brief.slice(0, 160) + "…" : j.brief),
        j.attempts.map((a) => [
          attemptRow(a),
          ...(reviewsOf.get(a.id) ?? []).map((r) =>
            h("div", { class: "review" }, h("span", { class: "label" }, "Cross-check"), r.attempts.map(attemptRow)),
          ),
          a.review_note ? h("div", { class: "review-note" }, a.review_note) : null,
        ]),
      ),
    ),
    ...(topLevel.length ? [] : [h("p", { class: "muted" }, "No jobs yet.")]),
  );
}

const attemptAgent = (a) => ({
  role: a.role,
  name: a.staff ? state.staff.find((m) => m.name === a.staff)?.displayName ?? a.staff : undefined,
  provider: a.provider,
  model: a.model,
  kits: a.kits ? JSON.parse(a.kits) : [],
});
const roleTitle = (name) => state.roles.find((r) => r.name === name)?.title ?? name;
const ACTIVE = new Set(["queued", "preparing", "running", "awaiting_input", "capacity_paused", "status_unknown"]);
/** The job a staff member is on now, if any. */
function staffJob(name) {
  for (const j of state.jobs) for (const a of j.attempts) if (a.staff === name && ACTIVE.has(a.state)) return { j, a };
  return null;
}
const chosenStaff = () => state.staff.find((m) => m.name === $("#job-form [name=staff]").value) ?? null;

const instanceIdOf = (provider) => state.harnesses[provider]?.instanceId ?? provider;

function modelsFor(workerName, provider) {
  const worker = state.workers.find((w) => w.name === workerName) ?? state.workers.find((w) => w.online) ?? state.workers[0];
  return worker?.providers.find((p) => p.id === instanceIdOf(provider))?.models ?? [];
}

let lastRole = null;
let lastProvider = null;
function renderRoleChoice() {
  // A hired staff member brings its own role, harness and kits.
  const member = chosenStaff();
  $("#role-row").hidden = !!member;
  $("#kit-picker").hidden = !!member;
  $("#job-form [name=role]").disabled = !!member;
  $("#job-form [name=provider]").disabled = !!member;
  $("#job-form [name=model]").disabled = !!member;
  if (member) return renderPreview();
  const role = state.roles.find((r) => r.name === $("#job-form [name=role]").value);
  if (!role) return;
  const route = state.roleRouting?.[role.name];
  const providerSel = $("#job-form [name=provider]");
  const roleChanged = lastRole !== role.name;
  setOptions(
    providerSel,
    role.runtimes.map((r) => {
      const label = state.harnesses[r]?.label ?? r;
      const tag = route?.provider === r ? " (routed)" : r === role.preferred ? " (preferred)" : "";
      return [r, `${label}${tag}`];
    }),
  );
  if (roleChanged && route?.provider && role.runtimes.includes(route.provider)) {
    providerSel.value = route.provider;
  }
  const provider = providerSel.value || route?.provider || role.preferred;
  const workerName = $("#job-form [name=project]").value.split("/")[0];
  const models = modelsFor(workerName, provider);
  const modelSel = $("#job-form [name=model]");
  const defaultModel =
    (route && (!route.provider || route.provider === provider) && route.model) ||
    (provider === role.preferred && role.model) ||
    models[0] ||
    "auto";
  setOptions(modelSel, [["", `Default (${defaultModel})`], ...models.map((m) => [m, m])]);
  if (roleChanged || lastProvider !== provider) {
    modelSel.value = "";
    lastProvider = provider;
  }
  // Rebuild the kit checkboxes only when the role changes, so a poll does not undo your ticks.
  if (roleChanged) {
    lastRole = role.name;
    const box = (name, checked, optional) => {
      const k = state.kits.find((x) => x.name === name);
      return h(
        "label",
        { class: optional ? "optional" : "", title: k?.description ?? "" },
        h("input", { type: "checkbox", name: "kits", value: name, checked, onchange: renderPreview }),
        `${WIDGETS[k?.widget] ?? WIDGETS.toolbox} ${k?.title ?? name}`,
      );
    };
    $("#kit-picker").replaceChildren(
      h("legend", {}, "Kits"),
      ...role.kits.default.map((n) => box(n, true, false)),
      ...role.kits.optional.map((n) => box(n, false, true)),
    );
  }
  renderPreview();
}

function chosenKits() {
  return [...document.querySelectorAll("#kit-picker input:checked")].map((i) => i.value);
}

function renderPreview() {
  const member = chosenStaff();
  if (member) {
    $("#agent-preview").replaceChildren(agentCard({ role: member.role, name: member.displayName, provider: member.runtime, model: member.model, kits: member.kits }));
    void renderLoadoutNotes({ staff: member.name });
    return;
  }
  const role = state.roles.find((r) => r.name === $("#job-form [name=role]").value);
  if (!role) return;
  const route = state.roleRouting?.[role.name];
  const provider = $("#job-form [name=provider]").value || route?.provider || role.preferred;
  const workerName = $("#job-form [name=project]").value.split("/")[0];
  const models = modelsFor(workerName, provider);
  const explicitModel = $("#job-form [name=model]").value || null;
  const routeApplies = Boolean(route && (!route.provider || route.provider === provider));
  const model =
    explicitModel ??
    (routeApplies && route?.model ? route.model : null) ??
    (provider === role.preferred && role.model ? role.model : null) ??
    models[0] ??
    null;
  $("#agent-preview").replaceChildren(agentCard({ role: role.name, provider, model, kits: chosenKits() }));
  void renderLoadoutNotes({ role: role.name, provider, kits: chosenKits() });
}

let lastRoutingSig = "";
let leaderboardAt = 0;
/** The leaderboard changes only when you rate, so it is fetched when opened and every minute after. */
async function renderLeaderboard(force = false) {
  const box = $("#leaderboard-box");
  if (!box?.open || (!force && Date.now() - leaderboardAt < 60_000)) return;
  leaderboardAt = Date.now();
  const board = await api("GET", "/api/leaderboard").catch(() => null);
  if (!board) return;
  $("#leaderboard-summary").textContent = board.length ? `${board.length} categor${board.length === 1 ? "y" : "ies"} rated` : "nothing rated yet";
  $("#leaderboard").replaceChildren(
    ...(board.length
      ? board.map((c) =>
          h("div", { class: "stack" },
            h("h3", {}, c.category),
            h("table", { class: "leaderboard" },
              h("tr", {}, h("th", {}, "Setup"), h("th", {}, "Stars"), h("th", {}, "Ratings")),
              ...c.bySetup.slice(0, 8).map((r) => h("tr", {}, h("td", {}, r.setup), h("td", {}, `${"★".repeat(Math.round(r.average))} ${r.average.toFixed(1)}`), h("td", {}, String(r.count)))),
            ),
          ),
        )
      : [h("p", { class: "muted small" }, "Rate finished jobs (the stars on a job card) and the best setups show here.")]),
  );
}
$("#leaderboard-box")?.addEventListener("toggle", () => renderLeaderboard(true));

// Your own skills and MCP servers become a kit: a tool library any role or staff member can equip.
$("#kit-box")?.addEventListener("toggle", async () => {
  if (!$("#kit-box").open) return;
  const o = await api("GET", "/api/hire/options").catch(() => ({ skills: [], mcp: [] }));
  const fill = (sel, items, label) => $(`#kit-form [name=${sel}]`).replaceChildren(...items.map((x) => h("option", { value: x.name, title: label(x) }, `${x.name} (${x.source})`)));
  fill("skills", o.skills, (x) => x.description ?? "");
  fill("mcp", o.mcp, (x) => x.summary ?? "");
});
$("#kit-form")?.addEventListener("submit", (e) => {
  e.preventDefault();
  const f = e.target;
  const picked = (name) => [...f.elements[name].selectedOptions].map((o) => o.value);
  act(async () => {
    const { name } = await api("POST", "/api/kits", { name: f.elements.name.value, description: f.elements.description.value, skills: picked("skills"), mcp: picked("mcp") });
    $("#kit-result").textContent = `Made ${name}. Equip it on a job, a task or a staff member.`;
    f.reset();
  });
});

function renderRouting() {
  const box = $("#routing-box");
  const container = $("#routing-table");
  if (!box || !container) return;
  const routing = state.roleRouting ?? {};
  const count = Object.keys(routing).length;
  $("#routing-summary").textContent = count ? `${count} role override${count === 1 ? "" : "s"}` : "using role defaults";
  if (container.contains(document.activeElement)) return;
  const allModels = Object.fromEntries(
    Object.keys(state.harnesses).map((p) => [
      p,
      [...new Set(state.workers.flatMap((w) => w.providers.find((x) => x.id === instanceIdOf(p))?.models ?? []))],
    ]),
  );
  const sig = JSON.stringify({ routing, roles: state.roles.map((r) => r.name), harnesses: Object.keys(state.harnesses), allModels });
  if (sig === lastRoutingSig) return;
  lastRoutingSig = sig;
  const harnessEntries = Object.entries(state.harnesses);
  const rows = state.roles.map((r) => {
    const cur = routing[r.name] ?? {};
    const provSel = h(
      "select",
      { "aria-label": `${r.title} runtime` },
      h("option", { value: "", selected: !cur.provider }, `Default (${state.harnesses[r.preferred]?.label ?? r.preferred})`),
      ...harnessEntries.map(([id, hz]) => h("option", { value: id, selected: cur.provider === id }, hz.label)),
    );
    const modelSel = h("select", { "aria-label": `${r.title} model` });
    const fillModels = (prov, selectedModel) => {
      const effectiveProv = prov || r.preferred;
      const list = allModels[effectiveProv] ?? [];
      const opts = [["", "Default"], ...list.map((m) => [m, m])];
      if (selectedModel && !list.includes(selectedModel)) opts.push([selectedModel, `${selectedModel} (custom)`]);
      modelSel.replaceChildren(...opts.map(([v, label]) => h("option", { value: v, selected: v === (selectedModel ?? "") }, label)));
    };
    fillModels(cur.provider ?? "", cur.model ?? "");
    provSel.addEventListener("change", () => fillModels(provSel.value, ""));
    const effortSel = h(
      "select",
      { "aria-label": `${r.title} effort` },
      ...[["", "Default"], ["low", "low"], ["medium", "medium"], ["high", "high"]].map(([v, label]) =>
        h("option", { value: v, selected: (cur.effort ?? "") === v }, label),
      ),
    );
    const saveBtn = h(
      "button",
      {
        type: "button",
        class: "mini",
        onclick: async () => {
          saveBtn.disabled = true;
          try {
            await api("POST", "/api/routing", {
              role: r.name,
              provider: provSel.value || undefined,
              model: modelSel.value || undefined,
              effort: effortSel.value || undefined,
            });
            lastRoutingSig = "";
            toast(`Saved routing for ${r.title}`, true);
            await refresh();
          } catch (e) {
            toast(e.message);
          } finally {
            saveBtn.disabled = false;
          }
        },
      },
      "Save",
    );
    const resetBtn =
      cur.provider || cur.model || cur.effort
        ? h(
            "button",
            {
              type: "button",
              class: "mini ghost",
              onclick: async () => {
                await api("POST", "/api/routing", { role: r.name, clear: true });
                lastRoutingSig = "";
                toast(`Cleared routing for ${r.title}`, true);
                await refresh();
              },
            },
            "Reset",
          )
        : null;
    return h(
      "div",
      { class: "routing-row" },
      h("span", { class: "routing-role" }, h("strong", {}, r.title), h("span", { class: "muted small" }, ` ${r.name}`)),
      provSel,
      modelSel,
      effortSel,
      h("span", { class: "routing-actions" }, saveBtn, resetBtn),
    );
  });
  container.replaceChildren(...rows);
}

/** The compiler's caveats for this role, kits and runtime, e.g. what Codex's sandbox does not cover. */
let notesRequest = 0;
let notesKey = "";
async function renderLoadoutNotes(body) {
  const key = JSON.stringify(body);
  if (key === notesKey) return; // unchanged since the last poll
  notesKey = key;
  const mine = ++notesRequest;
  let preview;
  try {
    preview = await api("POST", "/api/preview", body);
  } catch (e) {
    notesKey = ""; // retry on the next poll; a hub restart must not leave Start disabled
    preview = { launchable: false, report: [{ feature: "loadout", status: "unsupported", reason: e.message }] };
  }
  if (mine !== notesRequest) return; // a newer choice has been made meanwhile
  const items = preview.report.filter((r) => r.status !== "supported");
  $("#loadout-notes").replaceChildren(
    preview.skills?.length ? h("li", {}, "Skills · " + preview.skills.join(", ")) : "",
    preview.mcps?.length ? h("li", {}, "MCP · " + preview.mcps.join(", ")) : "",
    ...items.map((r) => h("li", { class: r.status === "unsupported" ? "blocked" : "" }, `${r.status === "unsupported" ? "Blocked" : "Note"} (${r.feature}): ${r.reason}`)),
  );
  $("#job-form button").disabled = !preview.launchable;
}


// ------------------------------------------------------------------ inbox (tasks)

const SUPPORT_ROLES = new Set(["critic", "integrator", "producer"]);
const assignableRoles = () => state.roles.filter((r) => !SUPPORT_ROLES.has(r.name));
const TASK_STATUS = {
  proposed: "proposed: approve?", backlog: "waiting for earlier tasks", ready: "ready to start", running: "running",
  needs_you: "needs you", blocked: "blocked", done: "done",
};

async function act(fn) {
  try {
    await fn();
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

const openTasks = new Set();

function renderInbox(projects) {
  if ($("#inbox").contains(document.activeElement) && document.activeElement.tagName === "SELECT") return;
  const projectTitle = (worker, id) => {
    const p = projects.find((x) => x.worker === worker && x.id === id);
    return p ? `${p.title} @ ${worker}` : `${id} @ ${worker}`;
  };
  const byId = new Map(state.tasks.map((t) => [t.id, t]));
  const post = (t, action, body) => act(() => api("POST", `/api/tasks/${t.id}/${action}`, body));
  const taskEl = (t) => {
    const role = state.roles.find((r) => r.name === t.role);
    const actions = [];
    if (t.status === "proposed") {
      actions.push(h("button", { class: "ok", onclick: () => post(t, "approve") }, "Approve"));
      actions.push(h("button", { class: "secondary", onclick: () => post(t, "discard") }, "Discard"));
    }
    if (t.status === "needs_you" && t.attempt_id) {
      actions.push(h("button", { class: "ok", onclick: () => post(t, "accept") }, "Accept"));
      actions.push(h("button", { onclick: () => {
        const note = prompt("What should change? The same agent continues in its own thread.");
        if (note?.trim()) void post(t, "send-back", { note });
      } }, "Send back"));
    }
    if (["needs_you", "blocked"].includes(t.status)) actions.push(h("button", { class: "secondary", onclick: () => post(t, "retry") }, "Start over"));
    if (["backlog", "ready", "blocked"].includes(t.status)) actions.push(h("button", { class: "secondary", onclick: () => post(t, "discard") }, "Discard"));
    if (t.attempt_id) actions.push(h("button", { class: "secondary", onclick: () => openDetail(t.attempt_id) }, "Open"));
    const waitingFor = t.depends_on.map((d) => byId.get(d)).filter((d) => d && d.status !== "done").map((d) => d.title);
    return h(
      "div",
      { class: `kcard ${t.priority}` },
      h("div", { class: "ttl" }, t.title),
      role ? h("span", { class: "hatchip", title: role.department }, role.title) : null,
      h("div", { class: "meta" }, `${TASK_STATUS[t.status] ?? t.status} · ${projectTitle(t.worker, t.project)}${t.placement === "any" && !t.attempt_id ? " (or any computer with the repo)" : ""}`),
      waitingFor.length ? h("div", { class: "meta" }, `after: ${waitingFor.join(", ")}`) : null,
      t.created_by !== "you" ? h("div", { class: "meta" }, `from ${t.created_by}`) : null,
      t.brief || t.result
        ? h(
            "details",
            { open: openTasks.has(t.id), ontoggle: (e) => (e.target.open ? openTasks.add(t.id) : openTasks.delete(t.id)) },
            h("summary", {}, "details"),
            t.brief ? h("pre", {}, t.brief) : null,
            t.result ? h("pre", { class: "result" }, t.result) : null,
          )
        : null,
      h("div", { class: "actions" }, actions),
    );
  };
  const columns = [
    ["Needs you", ["proposed", "needs_you", "blocked"]],
    ["Running", ["running", "ready", "backlog"]],
    ["Done", ["done"]],
  ];
  const proposed = state.tasks.filter((t) => t.status === "proposed");
  const needsYou = state.tasks.filter((t) => ["proposed", "needs_you", "blocked"].includes(t.status)).length;
  $("#inbox-count").hidden = !needsYou;
  $("#inbox-count").textContent = String(needsYou);
  $("#inbox").replaceChildren(
    ...columns.map(([label, statuses]) => {
      let tasks = state.tasks.filter((t) => statuses.includes(t.status));
      if (label === "Done") tasks = tasks.sort((a, b) => b.updated_at - a.updated_at).slice(0, 30);
      return h(
        "div",
        { class: "column" },
        h("h3", {}, label, h("span", {}, String(tasks.length))),
        label === "Needs you" && proposed.length > 1
          ? h("button", { class: "ok mini", onclick: () => act(async () => { for (const t of proposed) await api("POST", `/api/tasks/${t.id}/approve`); }) }, `Approve all ${proposed.length} proposed`)
          : null,
        tasks.map(taskEl),
        tasks.length ? null : h("p", { class: "muted small" }, label === "Needs you" ? "Nothing waiting for you." : "None."),
      );
    }),
  );
}

// ------------------------------------------------------------------ review milestones and ratings

function renderMilestone(a, job) {
  const el = $("#milestone");
  if (!job || job.kind !== "work") return el.replaceChildren();
  const items = [];
  if (job.milestone) items.push(h("span", { class: `badge s-${job.milestone === "rejected" ? "failed" : "result_available"}` }, job.milestone));
  if (job.integrated_commit) items.push(h("span", { class: "muted" }, `merge ${job.integrated_commit.slice(0, 10)}`));
  if (a.state === "result_available" && !job.milestone) {
    items.push(h("button", { class: "ok", onclick: () => act(() => api("POST", `/api/jobs/${job.id}/accept`)) }, "Accept"));
    items.push(
      h("button", { class: "danger", onclick: () => act(() => api("POST", `/api/jobs/${job.id}/reject`, { note: prompt("Why? (optional)") ?? "" })) }, "Reject"),
    );
  }
  if (job.milestone === "accepted") {
    items.push(
      h(
        "button",
        {
          title: "Merge into the project's main branch, run the tests, and back out if anything fails",
          onclick: () => act(async () => { const { attemptId } = await api("POST", `/api/jobs/${job.id}/integrate`, {}); await openDetail(attemptId); }),
        },
        "Integrate",
      ),
    );
  }
  el.replaceChildren(h("div", { class: "milestone" }, items));
}

function renderRating(a, job) {
  const el = $("#rating");
  if (el.contains(document.activeElement)) return; // do not wipe a note you are typing
  const role = state.roles.find((r) => r.name === a.role);
  if (!job || job.kind !== "work" || !role || !["result_available", "failed", "stopped"].includes(a.state)) return el.replaceChildren();
  const given = Object.fromEntries((state.ratings[a.id] ?? []).map((r) => [r.category, r]));
  const rows = role.categories.map((cat) => {
    const current = given[cat]?.stars ?? 0;
    const note = h("input", { placeholder: "note (optional)", value: given[cat]?.note ?? "" });
    const stars = h(
      "div",
      { class: "stars" },
      [1, 2, 3, 4, 5].map((n) =>
        h("button", { class: n <= current ? "on" : "", title: `${n} star${n > 1 ? "s" : ""}`, onclick: () => act(() => api("POST", `/api/attempts/${a.id}/rate`, { ratings: [{ category: cat, stars: n, note: note.value || undefined }] })) }, "★"),
      ),
    );
    return h("div", { class: "rating-row" }, h("span", {}, cat), stars, note);
  });
  el.replaceChildren(h("h3", {}, "Rate this work"), ...rows, h("p", { class: "muted" }, "Notes go into the role's feedback, which future agents in this role read."));
}

let generation = 0;
let polling = false;
let syncedAt = 0;
function showStale() {
  document.body.classList.add("stale");
  const live = $(".o3-live");
  if (live) live.textContent = syncedAt ? "Last sync " + new Date(syncedAt).toLocaleTimeString() : "Connecting";
  $("#follow-up").hidden = true;
}
async function refresh() {
  const mine = ++generation;
  try {
    const next = await api("GET", "/api/state");
    if (mine !== generation) return;
    state = next;
    syncedAt = Date.now();
    document.body.classList.remove("stale");
    render();
    updateOffice(state.scene);
    if (selected) await renderDetail().catch(e => toast(e.message));
  } catch (e) {
    if (mine !== generation) return;
    showStale();
    $("#status").textContent = `Sync failed · ${e.message}`;
  }
}

const drafts = new Map();
const follow = $("#follow-up");
const editor = follow.querySelector("textarea");
editor.oninput = () => drafts.set(follow.dataset.target, editor.value);
function compose(id, allowed, steering = false) {
  follow.dataset.mode = steering ? "steer" : "reply";
  follow.querySelector("button").textContent = steering ? "Steer current turn" : "Send follow-up";
  follow.hidden = !allowed || document.body.classList.contains("stale");
  if (follow.dataset.target !== id) {
    follow.dataset.target = id;
    editor.value = drafts.get(id) ?? "";
  }
}
follow.onsubmit = async e => {
  e.preventDefault();
  const id = follow.dataset.target;
  if (id !== selected || follow.hidden || !editor.value.trim()) return;
  const button = follow.querySelector("button");
  if (button.disabled) return;
  button.disabled = true;
  const message = editor.value;
  try {
    const watched = id.startsWith("watch-");
    const action = follow.dataset.mode === "steer" ? "steer" : watched ? "send" : "continue";
    await api("POST", `/api/${watched ? "sessions" : "attempts"}/${id}/${action}`, { message });
    if (drafts.get(id) === message) {
      drafts.delete(id);
      if (follow.dataset.target === id) editor.value = "";
    }
    toast("Submitted to the same thread", true);
    await refresh();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};

async function openDetail(id) {
  const chat = state.observed.find(s => s.id === id)?.chatId;
  if (chat) return openExistingChat(chat);
  if (id.startsWith("staff:")) return openStaff(id.slice(6));
  selected = id;
  compose(id, false);
  $("#cancel").hidden = true;
  for (const el of ["detail-actions","requests","rating","milestone","detail-agent","activity","history","delivery","detail-meta"]) $("#" + el).replaceChildren();
  $("#detail-title").textContent = "Opening…";
  selectedStaff = null;
  $("#staff-panel").hidden = true;
  $("#detail").hidden = false;
  await renderDetail().catch(e => toast(e.message));
  render();
}

let detailT3Url = null;
async function renderDetail() {
  const id = selected;
  const observed = id.startsWith("watch-");
  $("#history-heading").hidden = observed;
  if (observed) {
    const s = state.observed.find(x => x.id === id);
    if (!s || s.stale || s.readOnly) compose(id, false);
    if (!s) {
      $("#detail-title").textContent = "Session no longer observed";
      $("#detail-actions").replaceChildren();
      return;
    }
    $("#detail-title").textContent = s.title;
    $("#detail-agent").textContent = [s.source, s.projectName, s.worker, s.model].filter(Boolean).join(" · ");
    $("#detail-actions").replaceChildren(...(s.t3Url ? [t3Link(s.t3Url)] : []));
    $("#delivery").textContent = s.readOnly ? "Read-only feed" : "Observed · no Studio tools or scheduling";
    const stamp = " · Last seen " + new Date(s.observedAt).toLocaleTimeString();
    $("#detail-meta").textContent = (s.stale ? "Stale" : s.status) + stamp;
    if (s.stale || s.readOnly) {
      $("#requests").replaceChildren();
      $("#activity").textContent = s.stale ? "Waiting for a fresh observation." : "This source shares status only.";
      return;
    }
    const detail = await api("GET", "/api/sessions/" + id);
    if (id !== selected || s !== state.observed.find(x => x.id === id)) return;
    $("#detail-meta").textContent = detail.status + stamp;
    compose(id, detail.canReply || detail.canSteer, detail.canSteer);
    showRequests(detail.requests, id);
    showMessages(detail.messages);
    return;
  }
  const { attempt: a, history, messages, requests, tokens, queueReason, t3Url, grantedMcps, canSteer } = await api("GET", `/api/attempts/${id}`);
  if (id !== selected) return;
  compose(id, canSteer || (a.kit_delivery !== "Setup failed" && a.thread_id && ["result_available","failed","stopped","capacity_paused"].includes(a.state)), canSteer);
  const delivery = a.kit_delivery?.startsWith("{") ? JSON.parse(a.kit_delivery) : null;
  $("#delivery").textContent = [
    delivery ? "Kit files delivered" : a.kit_delivery || "Kit delivery unconfirmed",
    delivery?.skills.length && "Skills · " + delivery.skills.join(", "),
    delivery?.direct.length && "Direct MCP · " + delivery.direct.join(", "),
    grantedMcps.length && "Gateway · " + grantedMcps.join(", "),
    grantedMcps.length && (a.gateway_seen_at ? "Last tool request " + new Date(a.gateway_seen_at).toLocaleString() : "No gateway request yet"),
  ].filter(Boolean).join("  /  ");
  detailT3Url = t3Url;
  const job = state.jobs.find((j) => j.id === a.job_id);
  $("#detail-title").replaceChildren(job?.title ?? a.id, " ", badge(a.state));
  $("#detail-agent").replaceChildren(agentCard(attemptAgent(a)));
  $("#detail-meta").textContent =
    `${state.harnesses[a.provider]?.label ?? a.provider} @ ${a.worker}` + (a.thread_id ? ` · thread ${a.thread_id}` : "") + (a.cancel_requested ? " · cancel pending" : "") + (queueReason ? ` · ${queueReason}` : ` · ${tokenSummary(tokens)}`);
  $("#cancel").hidden = ["stopped", "failed", "result_available"].includes(a.state) || a.cancel_requested === 1;
  const restartable = ["failed", "stopped"].includes(a.state) && a.thread_id && a.kit_delivery !== "Setup failed";
  $("#detail-actions").replaceChildren(
    ...[
      restartable
        ? h("button", { class: "ok", title: "Send it back to work in the same thread and worktree, e.g. after a usage limit", onclick: () => restart(a.id) }, "↻ Restart")
        : null,
      t3Link(detailT3Url),
    ].filter(Boolean),
  );
  renderMilestone(a, job);
  renderRating(a, job);
  showRequests(requests, id);
  $("#history").replaceChildren(...history.map((e) => h("li", {}, h("strong", {}, STATE_LABEL[e.to_state] ?? e.to_state), " — ", e.reason)));
  showMessages(messages);
}

function showRequests(requests, id) {
  $("#requests").replaceChildren(
    ...requests.map((r) =>
      h(
        "div",
        { class: "request" },
        h("strong", {}, r.kind === "command" ? "The agent wants to run a command" : `The agent is asking for: ${r.kind}`),
        h("pre", {}, r.summary || "(no details available)"),
        h(
          "div",
          { class: "row" },
          h("button", { class: "ok", onclick: () => respond(id, r.id, "accept") }, "Approve"),
          id.startsWith("watch-") ? null : h("button", { class: "secondary", onclick: () => respond(id, r.id, "acceptForSession"), title: "Approve this kind of action for the rest of the run" }, "Approve for session"),
          h("button", { class: "danger", onclick: () => respond(id, r.id, "decline") }, "Deny"),
        ),
      ),
    ),
  );
}

function showMessages(messages) {
  const items = messages.filter((m) => m.text);
  $("#activity").replaceChildren(
    ...items.map((m) => {
      const who = m.by === "user" || m.by === "agent" ? "user" : m.type.includes("assistant") ? "assistant" : "";
      return h("div", { class: `item ${who}` }, h("span", { class: "kind" }, m.title ? `${m.type} · ${m.title}` : m.type), m.text);
    }),
    ...(items.length ? [] : [h("p", { class: "muted" }, "Nothing yet.")]),
  );
}

// ------------------------------------------------------------------ staff

function openStaff(name) {
  selectedStaff = name;
  selected = null;
  $("#detail").hidden = true;
  $("#staff-panel").hidden = false;
  render();
}

function closeStaff() {
  selectedStaff = null;
  $("#staff-panel").hidden = true;
  render();
}

const SOUL_LABEL = { role: "its role's", none: "none", own: "its own (staff/<name>/soul.md)" };

function renderStaff() {
  const m = state.staff.find((x) => x.name === selectedStaff);
  if (!m) return closeStaff();
  const harness = state.harnesses[m.runtime];
  const now = staffJob(m.name);
  const history = state.jobs
    .flatMap((j) => j.attempts.filter((a) => a.staff === m.name).map((a) => ({ j, a })))
    .sort((x, y) => y.a.created_at - x.a.created_at)
    .slice(0, 8);
  const kits = m.kits.map((k) => state.kits.find((x) => x.name === k)?.title ?? k);
  $("#staff-panel").replaceChildren(
    h("div", { class: "detail-head" }, h("h2", {}, m.displayName), h("button", { class: "ghost", title: "Close", onclick: closeStaff }, "✕")),
    agentCard({ role: m.role, name: m.displayName, provider: m.runtime, model: m.model, kits: m.kits }),
    h(
      "dl",
      { class: "facts" },
      h("dt", {}, "Job"), h("dd", {}, roleTitle(m.role)),
      h("dt", {}, "Works on"), h("dd", {}, m.worker),
      h("dt", {}, "Brain"), h("dd", {}, `${harness?.label ?? m.runtime} · ${m.model ?? "default model"}`),
      h("dt", {}, "Soul"), h("dd", {}, SOUL_LABEL[m.soul] ?? m.soul),
      h("dt", {}, "Kits"), h("dd", {}, kits.join(", ") || "none"),
      h("dt", {}, "Hired"), h("dd", {}, new Date(m.hiredAt).toLocaleDateString()),
    ),
    now
      ? h("div", { class: "attempt", onclick: () => openDetail(now.a.id) }, badge(now.a.state), h("span", {}, now.j.title))
      : h("p", { class: "muted" }, "Free: no job right now."),
    h(
      "div",
      { class: "row" },
      h("button", { onclick: () => giveJob(m.name) }, "Give a job"),
      h(
        "button",
        {
          class: "secondary",
          title: "Remove this agent from the studio. Its past jobs keep their records.",
          onclick: () => {
            if (!confirm(`Let ${m.displayName} go? Past jobs keep their records.`)) return;
            void act(async () => {
              await api("POST", `/api/staff/${m.name}/fire`);
              closeStaff();
            });
          },
        },
        "Let go",
      ),
    ),
    h("h3", {}, "Jobs"),
    ...(history.length
      ? history.map(({ j, a }) => h("div", { class: "attempt", onclick: () => openDetail(a.id) }, badge(a.state), h("span", {}, j.title), h("span", { class: "muted" }, ago(a.created_at))))
      : [h("p", { class: "muted" }, "None yet.")]),
  );
}

/** Jump to the job form with this staff member chosen. */
function giveJob(name) {
  const projects = state.workers.flatMap((w) => w.projects.filter((p) => !p.desk));
  document.querySelector('.tab[data-view="jobs"]').click();
  $("#job-form [name=staff]").value = name;
  renderRoleChoice();
  if (!projects.length) return toast("Make a project first: Projects (left) → New project.");
  $("#job-form [name=title]").focus();
}

async function respond(id, requestId, decision) {
  try {
    await api("POST", id.startsWith("watch-") ? `/api/sessions/${id}/respond` : `/api/attempts/${id}/respond`, { requestId, decision });
    await refresh();
  } catch (e) {
    toast(e.message);
  }
}

function formData(form) {
  return Object.fromEntries(new FormData(form).entries());
}

function onSubmit(form, fn) {
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const button = form.querySelector("button");
    button.disabled = true;
    try {
      await fn(formData(form));
      form.reset();
      await refresh();
    } catch (err) {
      toast(err.message);
    } finally {
      button.disabled = false;
    }
  });
}

onSubmit($("#pair-form"), async (d) => {
  await api("POST", "/api/workers", d);
  toast(`Paired ${d.name}`, true);
});
onSubmit($("#project-form"), (d) => api("POST", "/api/projects", d));
onSubmit($("#job-form"), async (d) => {
  const [worker, project] = d.project.split("/");
  const member = chosenStaff();
  const { attemptId } = await api("POST", "/api/jobs", {
    ...d,
    worker,
    project,
    ...(member
      ? { staff: member.name, role: undefined, provider: undefined, model: undefined }
      : { kits: chosenKits(), staff: undefined, model: d.model || undefined }),
    autoReview: $("#job-form [name=autoReview]").checked,
  });
  await refresh();
  await openDetail(attemptId);
});
$("#job-form [name=role]").addEventListener("change", renderRoleChoice);
$("#job-form [name=staff]").addEventListener("change", renderRoleChoice);
for (const tab of document.querySelectorAll(".tab")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t === tab);
    for (const v of document.querySelectorAll(".view")) v.hidden = v.id !== `view-${tab.dataset.view}`;
    setOfficeVisible(tab.dataset.view === "office");
    if (location.hash !== `#${tab.dataset.view}`) history.replaceState(null, "", tab.dataset.view === "office" ? location.pathname + location.search : `#${tab.dataset.view}`);
  });
}
// A link to a tab (…/#inbox, …/#jobs) opens it.
document.querySelector(`.tab[data-view="${location.hash.slice(1)}"]`)?.click();
setupHire({
  h,
  api,
  toast,
  agentCard,
  getState: () => state,
  onHired: async (member) => {
    await refresh();
    if (member) openStaff(member.name);
  },
});
$("#hire-button").addEventListener("click", () => openHire());
setupChat({ h, api, toast, getState: () => state, onChange: () => void refresh() });
if (office === officeList) {
  mountOffice($("#view-office"), { onSelect: (attemptId) => openDetail(attemptId) });
} else {
  mountOffice($("#view-office"), { onSelect: (attemptId) => openDetail(attemptId), onHire: openHire, onChat: openChatWith, onRestart: restart, t3Url: t3UrlOf });
}
setOfficeVisible(true);
onSubmit($("#plan-form"), async (d) => {
  const [worker, ...rest] = d.project.split("/");
  const { attemptId } = await api("POST", "/api/plan", { worker, project: rest.join("/"), goal: d.goal });
  toast("The Producer is planning; its proposed tasks will appear in the Inbox under Needs you.", true);
  await openDetail(attemptId);
});
onSubmit($("#task-form"), (d) => {
  const [worker, ...rest] = d.project.split("/");
  const dependsOn = [...$("#task-form [name=dependsOn]").selectedOptions].map((o) => o.value);
  return api("POST", "/api/tasks", {
    worker, project: rest.join("/"), title: d.title, brief: d.brief, role: d.role, priority: d.priority,
    placement: d.placement, status: d.status, autonomyTier: d.autonomyTier, dependsOn, background: false,
  });
});
$("#job-form [name=provider]").addEventListener("change", renderRoleChoice);
$("#job-form [name=model]").addEventListener("change", renderPreview);
$("#job-form [name=project]").addEventListener("change", renderRoleChoice);
$("#close-detail").addEventListener("click", () => {
  selected = null;
  $("#detail").hidden = true;
  render();
});
$("#cancel").addEventListener("click", async () => {
  try {
    await api("POST", `/api/attempts/${selected}/cancel`);
    await refresh();
  } catch (e) {
    toast(e.message);
  }
});

// ------------------------------------------------------------------ plan usage (bottom right)

async function repairWorker(worker, button) {
  if (!worker.local && worker.issue?.kind === "pairing") {
    const form = $("#pair-form");
    form.closest("details").open = true;
    form.elements.name.value = worker.name;
    form.elements.url.value = worker.url;
    form.elements.code.value = "";
    form.elements.code.focus();
    return;
  }
  button.disabled = true;
  button.textContent = "Repairing…";
  try { await api("POST", `/api/workers/${encodeURIComponent(worker.name)}/repair`); await refresh(); }
  catch (e) { button.textContent = e.message; button.disabled = false; }
}

let usageOpen = localStorage.getItem("studio.usage.open") !== "0";
let usage = [];
const until = (iso) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60_000));
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.round(m / 1440)}d`;
};

let usageRefreshing = false;
async function loadUsage() {
  try {
    usage = await api("GET", "/api/usage");
  } catch {
    // Keep the last numbers: an old reading, marked with its age, beats an empty meter.
  }
  renderUsage();
}

/** Ask each machine's T3 to re-check its plans now (the hub skips any checked in the last minute). */
async function refreshUsage() {
  if (usageRefreshing) return;
  usageRefreshing = true;
  renderUsage();
  try {
    usage = await api("POST", "/api/usage/refresh");
  } catch (e) {
    toast(`Couldn't re-check plan usage: ${e.message}`);
  } finally {
    usageRefreshing = false;
    renderUsage();
  }
}

/**
 * How much of each plan is left, as T3 last read it: one bar per window (session, weekly...).
 * Readings are approximate between checks (the hub re-checks every 10 minutes, after a reset and
 * when a job finishes), so each plan shows its age, and a window whose reset time has passed is
 * shown as full until the next check confirms it.
 */
function renderUsage() {
  const el = $("#usage");
  el.hidden = usage.length === 0;
  if (!usage.length) return;
  const now = Date.now();
  const rows = usage.map((u) => {
    const windows = u.windows.map((w) => {
      const reset = w.resetsAt && Date.parse(w.resetsAt) <= now;
      return { ...w, reset, usedPercent: reset ? 0 : w.usedPercent };
    });
    // The tightest window is what limits you right now.
    const tight = windows.reduce((x, w) => (w.usedPercent > x.usedPercent ? w : x), windows[0]);
    const left = (w) => Math.max(0, Math.round(100 - w.usedPercent));
    const level = (w) => (left(w) <= 10 ? "low" : left(w) <= 30 ? "mid" : "ok");
    const stale = !u.checkedAt || now - Date.parse(u.checkedAt) > 60 * 60_000;
    const approx = stale || windows.some((w) => w.reset) ? "≈" : "";
    const bar = (w) =>
      h(
        "div",
        {
          class: "usage-win",
          title: w.reset
            ? `${w.label}: reset at ${new Date(w.resetsAt).toLocaleTimeString()}, waiting for the next check to confirm`
            : `${w.label}: ${Math.round(w.usedPercent)}% used${w.resetsAt ? `, resets in ${until(w.resetsAt)}` : ""}`,
        },
        h("span", { class: "usage-wlabel" }, w.label),
        h("span", { class: "usage-bar" }, h("i", { class: level(w), style: `width:${left(w)}%` })),
        h("span", { class: "usage-num" }, `${w.reset ? "≈" : ""}${left(w)}%`),
        h("span", { class: "muted usage-reset" }, w.reset ? "reset" : w.resetsAt ? until(w.resetsAt) : ""),
      );
    return h(
      "div",
      { class: `usage-row${stale ? " stale" : ""}` },
      h(
        "div",
        { class: "usage-head" },
        h("span", { class: "dot", style: `background:${u.color}` }),
        h("strong", {}, u.label),
        h("span", { class: "muted usage-age", title: u.checkedAt ? `Last checked ${new Date(u.checkedAt).toLocaleString()} (on ${u.worker})` : "Never checked" }, u.checkedAt ? ago(Date.parse(u.checkedAt)) : "unchecked"),
        h("span", { class: `usage-left ${level(tight)}` }, `${approx}${left(tight)}% left`),
      ),
      usageOpen ? windows.map(bar) : null,
    );
  });
  el.replaceChildren(
    h(
      "div",
      { class: "usage-tools" },
      h("button", { type: "button", class: "ghost", title: "Check usage now", disabled: usageRefreshing, onclick: refreshUsage }, usageRefreshing ? "…" : "↻"),
      h("button", { type: "button", class: "ghost", title: usageOpen ? "Smaller" : "Show each window", onclick: () => { usageOpen = !usageOpen; localStorage.setItem("studio.usage.open", usageOpen ? "1" : "0"); renderUsage(); } }, usageOpen ? "–" : "+"),
    ),
    h("div", { class: "usage-title muted small" }, "Plan left"),
    ...rows,
  );
}

let updateAvailable = false;
let watchingUpdate = false;
const updateButton = $("#check-update");
const updateStatus = $("#update-status");
const updateIdle = $("#update-idle");
const updateCancel = $("#update-cancel");
async function checkUpdate() {
  updateButton.disabled = true;
  try {
    const result = await api("GET", "/api/update");
    updateAvailable = result.available && !result.blocked && !result.running;
    updateIdle.hidden = !updateAvailable || result.scheduled;
    updateCancel.hidden = !result.scheduled;
    watchingUpdate = result.scheduled || result.running;
    updateButton.textContent = updateAvailable ? "Update available — update now?" : "Check for updates";
    const t3 = result.t3?.installed
      ? ` T3 ${result.t3.installed}${result.t3.available ? `: ${result.t3.latest} is out.` : result.t3.failed ? ` (${result.t3.failed} failed Studio's check, so it stays).` : " is current."}`
      : "";
    const auto = result.autoUpdate ? " Auto-update is on." : " Auto-update is off (studio autoupdate on).";
    updateStatus.textContent = result.running ? "Update running…" : result.scheduled ? "Update scheduled; new jobs will wait. Active chats and approvals must finish first." : (result.blocked ?? (result.available ? "" : "Studio is up to date.")) + t3 + auto;
  } catch (e) { updateStatus.textContent = `Update check failed: ${e.message}`; }
  finally { updateButton.disabled = false; }
}
async function applyUpdate() {
  if (!updateAvailable) return checkUpdate();
  updateButton.disabled = true;
  try {
    const result = await api("POST", "/api/update", { when: "now" });
    updateStatus.textContent = result.message;
    updateButton.textContent = "Show update progress";
    updateAvailable = false;
    watchingUpdate = true;
    updateIdle.hidden = true;
    updateButton.onclick = async () => {
      try { updateStatus.textContent = (await api("GET", "/api/update/log")).text; }
      catch { updateStatus.textContent = "Studio is restarting. Reload this page shortly."; }
    };
  } catch (e) { updateStatus.textContent = e.message; }
  finally { updateButton.disabled = false; }
};
updateButton.onclick = applyUpdate;
updateIdle.onclick = async () => {
  updateIdle.disabled = true;
  try {
    updateStatus.textContent = (await api("POST", "/api/update", { when: "idle" })).message;
    updateIdle.hidden = true;
    updateCancel.hidden = false;
    watchingUpdate = true;
  } catch (e) { updateStatus.textContent = e.message; }
  finally { updateIdle.disabled = false; }
};
updateCancel.onclick = async () => {
  try { await api("POST", "/api/update/cancel"); await checkUpdate(); }
  catch (e) { updateStatus.textContent = e.message; }
};
void checkUpdate();
setInterval(async () => {
  if (!watchingUpdate) return;
  try {
    const status = await api("GET", "/api/update/status");
    updateCancel.hidden = !status.scheduled;
    if (status.scheduled) return;
    updateStatus.textContent = status.running ? "Updating Studio; it may restart…" : (await api("GET", "/api/update/log")).text;
    if (!status.running) {
      watchingUpdate = false;
      updateAvailable = false;
      updateButton.textContent = "Check for updates";
      updateButton.onclick = applyUpdate;
      updateIdle.hidden = true;
    }
  } catch { updateStatus.textContent = "Waiting for Studio to reconnect after the update…"; }
}, 5000);

await refresh();
// A tab you aren't looking at doesn't poll; it catches up the moment you come back.
const poll = async () => {
  if (document.hidden) return;
  if (Date.now() - syncedAt > 10000) showStale();
  if (polling) return;
  polling = true;
  try { await refresh(); } finally { polling = false; }
};
setInterval(poll, 2000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { syncedAt = Date.now(); void poll(); } });
void loadUsage();
// The hub answers from its last reading, so this is cheap; it also moves the countdowns along.
setInterval(loadUsage, 30_000);
