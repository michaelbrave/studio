export function readOfficeView(storage) {
  try {
    const v = JSON.parse(storage.getItem("studio.office.view"));
    const vector = (x) => Array.isArray(x) && x.length === 3 && x.every((n) => Number.isFinite(n) && Math.abs(n) < 100_000);
    return v && typeof v.floor === "string" && v.floor.length > 0 && vector(v.position) && vector(v.target) && v.position.some((n, i) => n !== v.target[i]) && Number.isFinite(v.zoom) && v.zoom >= 0.55 && v.zoom <= 3.5 && typeof v.manual === "boolean" ? v : null;
  } catch { return null; }
}

export function writeOfficeView(storage, view) {
  try { storage.setItem("studio.office.view", JSON.stringify(view)); } catch { /* Browsing can continue when storage is disabled. */ }
}
