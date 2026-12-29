// Provider-agnostic model tier routing: fast | standard | deep.
// Prevents roles without a vendor-specific default (or running on a fallback harness) from
// silently defaulting to T3's first (usually flagship/most expensive) model.

import type { ModelTier, Provider } from "@studio/kits";

/** Workhorse patterns shared by Command Code instances: prefer DeepSeek V4.1 Flash, avoid Kimi. */
const COMMANDCODE_TIERS: Record<ModelTier, RegExp[]> = {
  fast: [/^deepseek\/deepseek-v4\.1-flash$/i, /deepseek-v4\.1-flash/i, /deepseek-v4-flash/i, /flash/i, /haiku/i, /mini/i],
  standard: [/^deepseek\/deepseek-v4\.1-flash$/i, /deepseek-v4\.1-flash/i, /deepseek-v4/i, /sonnet/i, /qwen/i],
  deep: [/^deepseek\/deepseek-v4\.1-flash$/i, /deepseek-v4-pro/i, /opus/i, /fable/i, /sonnet/i],
};

/** Models to skip during automatic tier selection on Command Code (high token burn vs benefit). */
const AVOID_PATTERNS: Partial<Record<Provider, RegExp[]>> = {
  commandcode: [/kimi/i],
  "commandcode-api": [/kimi/i],
};

const TIER_PATTERNS: Record<Provider, Record<ModelTier, RegExp[]>> = {
  claude: {
    fast: [/haiku/i, /mini/i, /fast/i],
    standard: [/sonnet/i],
    deep: [/opus/i, /sonnet/i],
  },
  codex: {
    fast: [/mini/i, /nano/i, /spark/i, /flash/i],
    standard: [/codex/i, /gpt-5(\.\d+)?$/i, /gpt-4o/i],
    deep: [/pro/i, /max/i, /o3/i, /codex/i],
  },
  opencode: {
    fast: [/free/i, /mini/i, /flash/i, /haiku/i, /lite/i],
    standard: [/sonnet/i, /deepseek/i, /qwen/i, /gpt/i],
    deep: [/opus/i, /r1/i, /pro/i, /o3/i],
  },
  commandcode: COMMANDCODE_TIERS,
  "commandcode-api": COMMANDCODE_TIERS,
};

/** Pick the best available model matching `tier` for `provider`, falling back safely. */
export function resolveModelForTier(provider: Provider, tier: ModelTier | undefined, available: string[] | undefined): string | null {
  if (!available?.length) return null;
  const avoid = AVOID_PATTERNS[provider] ?? [];
  const candidates = avoid.length ? available.filter((m) => !avoid.some((re) => re.test(m))) : available;
  const pool = candidates.length ? candidates : available;
  const effective: ModelTier = tier ?? "standard";
  const patterns = TIER_PATTERNS[provider][effective];
  for (const re of patterns) {
    const match = pool.find((m) => re.test(m));
    if (match) return match;
  }
  // If no explicit tier match exists, avoid picking an obvious flagship when fast/standard was asked.
  if (effective !== "deep") {
    const nonFlagship = pool.find((m) => !/opus|max|pro/i.test(m));
    if (nonFlagship) return nonFlagship;
  }
  return pool[0] ?? null;
}
