export function connectionIssue(error: unknown, local: boolean): { kind: string; label: string } {
  let text = "";
  const seen = new Set<unknown>();
  for (let e: any = error; e && !seen.has(e); e = e.cause) {
    seen.add(e);
    text += ` ${e.message ?? e} ${e.code ?? ""} ${e.name ?? ""}`;
  }
  if (/unauthori[sz]ed|\b401\b|\b403\b|paired again|pairing|invalid.token|expired.token/i.test(text))
    return { kind: "pairing", label: "Pairing expired — sign in again" };
  if (/ECONNREFUSED/i.test(text)) return { kind: "stopped", label: "T3 is stopped or its port is closed" };
  if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|timeout/i.test(text))
    return { kind: "offline", label: local ? "Local T3 is not responding" : "Computer unreachable — check power and network" };
  return { kind: "connection", label: "T3 connection failed — retry the connection" };
}
