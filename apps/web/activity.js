export function recordActivity(log, event) {
  const same = log.findIndex((x) => x.id === event.id && x.who === event.who && x.what === event.what && event.at - x.at < 300_000);
  const count = same >= 0 ? log.splice(same, 1)[0].count + 1 : 1;
  log.unshift({ ...event, count });
  log.length = Math.min(log.length, 40);
}

export function activityItems(log, agents) {
  const current = new Map(agents.map((a) => [a.attemptId, a.pose]));
  const rank = (e) => current.get(e.id) === e.pose ? ["waiting", "failed", "unknown"].includes(e.pose) ? 2 : e.pose === "done" ? 1 : 0 : 0;
  return [...log].sort((a, b) => rank(b) - rank(a) || b.at - a.at).slice(0, 6);
}
