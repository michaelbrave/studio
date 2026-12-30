/**
 * Command Code inside stock T3 (IDEA-028): T3 runs it through its generic local ACP driver, as a
 * provider instance in T3's settings.json. The instance must point at this machine's own Node and
 * Command Code install, so Studio writes it per machine (`studio commandcode setup`) and
 * `studio doctor` checks it, instead of a hand-copied config with another machine's paths.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export const COMMANDCODE_INSTANCE = "commandcode";

export interface AcpInstance {
  displayName?: string;
  driver: string;
  config?: { source?: string; commandPath?: string; commandArgs?: string[]; [k: string]: unknown };
  [k: string]: unknown;
}

/** Where `npm install -g command-code` put its entry point, given `npm root -g`. */
export const commandCodeEntry = (npmRoot: string) => join(npmRoot, "command-code", "dist", "index.mjs");

/** The instance Studio wants: this Node running Command Code's ACP mode, keeping other fields. */
export function commandCodeInstance(node: string, entry: string, existing?: AcpInstance): AcpInstance {
  return {
    displayName: "Command Code",
    ...existing,
    driver: "acpRegistry",
    config: { ...existing?.config, source: "local", commandPath: node, commandArgs: [entry, "--no-auto-update", "acp"] },
  };
}

/** What's wrong with an instance on this machine, or [] when it would start. */
export function commandCodeProblems(instance: AcpInstance | undefined, exists: (p: string) => boolean = existsSync): string[] {
  if (!instance) return ["not set up in T3"];
  if (instance.driver !== "acpRegistry") return [`T3 runs it with the ${instance.driver} driver, not acpRegistry`];
  const { commandPath, commandArgs = [] } = instance.config ?? {};
  const problems: string[] = [];
  if (!commandPath || !exists(commandPath)) problems.push(`${commandPath ?? "its command"} isn't on this machine`);
  const entry = commandArgs.find((a) => /command-code[\\/]dist[\\/]/.test(a));
  if (entry && !exists(entry)) problems.push(`${entry} isn't on this machine`);
  if (!commandArgs.includes("acp")) problems.push("it doesn't start Command Code's acp mode");
  return problems;
}
