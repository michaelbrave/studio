// The office as a plain list, for browsers without WebGL (or with ?flat): each computer, and who
// is at work on it. Same contract as office3d.js: mountOffice, setOfficeVisible, updateOffice.

let root = null;
let onSelect = () => {};
let current = null;
let visible = true;
let shown = "";

const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const c of children.flat()) if (c != null) node.append(c instanceof Node ? c : String(c));
  return node;
};

export function mountOffice(container, opts) {
  onSelect = opts.onSelect ?? onSelect;
  root = el("div", { className: "office-list" });
  container.prepend(root);
  render();
}

export function setOfficeVisible(v) {
  visible = v;
  render();
}

export function updateOffice(scene) {
  current = scene;
  render();
}

export function focusAgent() {}

function render() {
  if (!root || !visible || !current) return;
  const key = JSON.stringify(current);
  if (key === shown) return;
  shown = key;
  root.replaceChildren(
    ...current.floors.map((f) => {
      const agents = current.agents.filter((a) => a.floor === f.worker && !a.visiting);
      return el("section", { className: "floor" },
        el("h3", {}, f.worker, " ", el("span", { className: "muted small" }, f.online ? `${agents.length} here` : f.error ?? "offline")),
        agents.length
          ? el("ul", {}, ...agents.map((a) =>
              el("li", { className: `pose-${a.pose}`, onclick: () => onSelect(a.attemptId), title: a.jobTitle },
                el("span", { className: "dot", style: `background:${a.harness?.color ?? "#777"}` }),
                el("strong", {}, a.name), " ",
                el("span", { className: "muted" }, a.roleTitle), " · ",
                el("span", {}, a.status),
                a.doing ? el("span", { className: "muted" }, ` · ${a.doing}`) : null,
              )))
          : el("p", { className: "muted small" }, "No one here."),
      );
    }),
  );
}
