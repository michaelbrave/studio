export function tokenSummary(tokens) {
  if (!tokens) return "Token/cache counts unavailable from T3";
  const count = (n) => n === null ? "unavailable" : n.toLocaleString();
  return `Main agent tokens${tokens.partial ? " (partial)" : ""}: input ${count(tokens.input)} · output ${count(tokens.output)} · cache read ${count(tokens.cached)}` +
    (tokens.cacheCreated === null ? "" : ` · cache write ${count(tokens.cacheCreated)}`);
}
