// Central Hub MCP Registry (~/.config/studio/mcps.yaml).
// Keeps upstream MCP server definitions and secret env references on the Hub instead of copying
// plaintext credentials into per-staff kits or project worktrees.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml, stringify as toYaml } from "yaml";

export type RiskTier = "L0" | "L1" | "L2";

export interface RegistryMcpEntry {
  type: "stdio" | "http";
  description?: string;
  /** stdio transport */
  command?: string;
  args?: string[];
  /** Values may use `${ENV_VAR}` placeholders resolved at runtime inside the Hub only. */
  env?: Record<string, string>;
  /** http transport */
  url?: string;
  headers?: Record<string, string>;
  /** Default risk tier for tools on this server (L2 requires explicit approval). */
  risk?: RiskTier;
  tags?: string[];
}

export type McpRegistry = Record<string, RegistryMcpEntry>;

const REGISTRY_FILE = "mcps.yaml";

export async function loadMcpRegistry(home: string): Promise<McpRegistry> {
  const raw = await readFile(join(home, REGISTRY_FILE), "utf8").catch(() => "");
  if (!raw.trim()) return {};
  const parsed = parseYaml(raw) as { servers?: McpRegistry } | McpRegistry | null;
  if (!parsed || typeof parsed !== "object") return {};
  const map = "servers" in parsed && parsed.servers && typeof parsed.servers === "object" ? parsed.servers : (parsed as McpRegistry);
  const out: McpRegistry = {};
  for (const [name, entry] of Object.entries(map)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "http" && typeof entry.url === "string") {
      out[name] = { ...entry, type: "http" };
    } else if (typeof entry.command === "string") {
      out[name] = { ...entry, type: "stdio" };
    }
  }
  return out;
}

export async function saveMcpRegistry(home: string, registry: McpRegistry): Promise<void> {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, REGISTRY_FILE), toYaml({ servers: registry }), { mode: 0o600 });
}

export async function upsertMcpServer(home: string, name: string, entry: RegistryMcpEntry): Promise<McpRegistry> {
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(name)) throw new Error("MCP server name must be kebab-case");
  const reg = await loadMcpRegistry(home);
  reg[name] = entry;
  await saveMcpRegistry(home, reg);
  return reg;
}

/** Expand `${ENV_VAR}` references at runtime inside the Hub process; never persisted expanded. */
export function resolveEnvTemplates(
  values: Record<string, string> | undefined,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!values) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = v.replace(/\$\{(\w+)\}/g, (_, name: string) => env[name] ?? "");
  }
  return out;
}

/** Replace plaintext secret values with `${KEY}` placeholders before writing to disk. */
export function sanitizeSecrets(values: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!values) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (/^\$\{\w+\}$/.test(v.trim())) {
      out[k] = v;
    } else if (/token|secret|key|pass|auth|bearer/i.test(k) || /^Bearer\s+/i.test(v)) {
      const envName = k.replace(/[^A-Za-z0-9]+/g, "_").toUpperCase();
      out[k] = /^Bearer\s+/i.test(v) ? `Bearer \${${envName}}` : `\${${envName}}`;
    } else {
      out[k] = v;
    }
  }
  return out;
}
