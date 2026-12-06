import type { Models } from "@earendil-works/pi-ai";
import type { CompactionSettings } from "@earendil-works/pi-durable";

export const DEFAULT_BACKGROUND_FRACTION = 0.5;
// Pinned Durable 1.7 defaults. Only backgroundTokens is overridden.
export const RESERVE_TOKENS = 16_384;
export const KEEP_RECENT_TOKENS = 20_000;
export const BACKGROUND_TOKENS = 32_768;

export function validateBackgroundFraction(value: number): number {
  if (!Number.isFinite(value) || value <= 0 || value >= 1) throw new Error("compaction.backgroundFraction must be greater than 0 and less than 1");
  return value;
}

export function backgroundTokens(contextWindow: number, fraction = DEFAULT_BACKGROUND_FRACTION): number {
  validateBackgroundFraction(fraction);
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return BACKGROUND_TOKENS;
  const target = Math.floor(contextWindow * fraction);
  // Leave space above retained context + the largest SDK summary for meaningful progress.
  if (target <= KEEP_RECENT_TOKENS + RESERVE_TOKENS) return BACKGROUND_TOKENS;
  // Never delay the existing background policy, or change the separate blocking reserve.
  return Math.max(BACKGROUND_TOKENS, contextWindow - RESERVE_TOKENS - target);
}

/** Re-read the current catalog on every SDK settings access, including after a model switch/refresh. */
export function compactionSettings(models: Models, refs: readonly string[], fraction: number): CompactionSettings {
  validateBackgroundFraction(fraction);
  // ModelRuntime.getModel may rebuild a large catalog. One catalog read avoids quadratic
  // work for channels whose switchable allowlist contains every built-in model.
  const windows = new Map(models.getModels().map(model => [`${model.provider}/${model.id}`, model.contextWindow]));
  return { modelOverrides: Object.fromEntries(refs.map(ref => [ref, {
    backgroundTokens: backgroundTokens(windows.get(ref) ?? 0, fraction),
  }])) };
}
