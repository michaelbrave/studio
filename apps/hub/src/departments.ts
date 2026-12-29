// First-class Departments (e.g. Game Studio, Marketing Agency, Operations).
// Isolates packs, memory namespaces, default MCPs, autonomy policies, and daily token budgets.

import type { DatabaseSync } from "node:sqlite";
import type { AutonomyTier } from "./tasks.ts";

export interface Department {
  id: string;
  name: string;
  pack: string;
  description: string;
  color: string;
  daily_token_budget: number | null;
  autonomy_level: AutonomyTier;
  default_mcps: string[];
  created_at: number;
}

export interface UpsertDepartmentInput {
  id: string;
  name: string;
  pack?: string;
  description?: string;
  color?: string;
  dailyTokenBudget?: number | null;
  autonomyLevel?: AutonomyTier;
  defaultMcps?: string[];
}

const DEFAULTS: UpsertDepartmentInput[] = [
  {
    id: "game-studio",
    name: "Game Studio",
    pack: "game-studio",
    description: "Game design, engineering, playtesting, and production.",
    color: "#4a8fe7",
    autonomyLevel: "L1",
    defaultMcps: [],
  },
  {
    id: "marketing",
    name: "Marketing Agency",
    pack: "marketing",
    description: "Market research, positioning, SEO, campaigns, and content.",
    color: "#e67e22",
    autonomyLevel: "L1",
    defaultMcps: [],
  },
];

export class DepartmentStore {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.ensureDefaults();
  }

  private hydrate(row: Record<string, unknown>): Department {
    return {
      id: String(row.id),
      name: String(row.name),
      pack: String(row.pack),
      description: String(row.description ?? ""),
      color: String(row.color ?? "#4a8fe7"),
      daily_token_budget: (row.daily_token_budget as number | null) ?? null,
      autonomy_level: (row.autonomy_level as AutonomyTier) || "L1",
      default_mcps: JSON.parse(String(row.default_mcps || "[]")) as string[],
      created_at: Number(row.created_at),
    };
  }

  ensureDefaults(): void {
    const count = (this.db.prepare("SELECT COUNT(*) AS n FROM departments").get() as { n: number }).n;
    if (count > 0) return;
    for (const d of DEFAULTS) this.upsert(d);
  }

  list(): Department[] {
    const rows = this.db.prepare("SELECT * FROM departments ORDER BY created_at, id").all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrate(r));
  }

  get(id: string): Department | null {
    const row = this.db.prepare("SELECT * FROM departments WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.hydrate(row) : null;
  }

  upsert(input: UpsertDepartmentInput, now = Date.now()): Department {
    const id = input.id?.trim().toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error("department id must be kebab-case");
    if (!input.name?.trim()) throw new Error("department name is required");
    const existing = this.get(id);
    this.db
      .prepare(
        `INSERT INTO departments (id, name, pack, description, color, daily_token_budget, autonomy_level, default_mcps, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           pack = excluded.pack,
           description = excluded.description,
           color = excluded.color,
           daily_token_budget = excluded.daily_token_budget,
           autonomy_level = excluded.autonomy_level,
           default_mcps = excluded.default_mcps`,
      )
      .run(
        id,
        input.name.trim(),
        input.pack ?? existing?.pack ?? "core",
        input.description ?? existing?.description ?? "",
        input.color ?? existing?.color ?? "#4a8fe7",
        input.dailyTokenBudget !== undefined ? input.dailyTokenBudget : (existing?.daily_token_budget ?? null),
        input.autonomyLevel ?? existing?.autonomy_level ?? "L1",
        JSON.stringify(input.defaultMcps ?? existing?.default_mcps ?? []),
        existing?.created_at ?? now,
      );
    return this.get(id)!;
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM departments WHERE id = ?").run(id);
  }
}
