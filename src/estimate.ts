/**
 * Cheap, honest cost estimates for whole-note translation.
 *
 * The character→token ratio is deliberately conservative (4 chars/token for
 * English, 2 for CJK); the output is labelled "estimate" in the UI and is never
 * used for billing. Missing models.dev pricing returns null instead of a guess.
 */
import type { ModelsDevData } from "./catalog";

export interface Pricing {
  input?: number;
  output?: number;
}

export interface CostEstimate {
  chars: number;
  tokens: number;
  outputTokens: number;
  usd: number | null;
}

/** CJK characters are roughly 1.5–2 chars/token; everything else ~4. */
export function estimateTokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 3));
}

/** Find a model's published price; provider id must already be resolved to models.dev. */
export function findPricing(data: ModelsDevData | null, provider: string, model: string): Pricing | null {
  if (!data || !provider || !model) return null;
  const entry = data[provider];
  const costs = entry?.models?.[model]?.cost;
  if (!costs) return null;
  if (typeof costs.input !== "number" && typeof costs.output !== "number") return null;
  return costs;
}

/** USD for `tokens` in + `outputTokens` out; null when no input price is known. */
export function estimateCost(tokens: number, outputTokens: number, pricing: Pricing | null): number | null {
  if (!pricing || typeof pricing.input !== "number") return null;
  const outputPrice = typeof pricing.output === "number" ? pricing.output : pricing.input;
  return (tokens / 1_000_000) * pricing.input + (outputTokens / 1_000_000) * outputPrice;
}

export function estimateChars(args: {
  chars: number;
  pricing: Pricing | null;
  outputRatio?: number;
}): CostEstimate {
  const chars = Math.max(0, Math.floor(args.chars));
  const tokens = chars > 0 ? estimateTokens(chars) : 0;
  const outputTokens = Math.ceil(tokens * (args.outputRatio ?? 1.2));
  return {
    chars,
    tokens,
    outputTokens,
    usd: estimateCost(tokens, outputTokens, args.pricing),
  };
}

/** `$0.0042`; null → "cost unknown" is the caller's job. */
export function formatUsd(usd: number | null): string {
  if (usd === null) return "";
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}
