/**
 * AI request packing (plan 177).
 *
 * The AI engine used to send one chat request per block, so a 220-paragraph
 * note cost 220 requests. Packing groups consecutive blocks into one request
 * under a character budget derived from the model's output limit: a note that
 * fits goes out in a single request, a long note is split into as few packs as
 * the budget allows. Pure module (no obsidian / core imports) so it stays
 * unit-testable.
 */

/** Same char→token scale as `estimateTokens` (ceil(chars / 3)). */
export const AI_CHARS_PER_TOKEN = 3;
/** Translation output grows relative to the source (matches `estimateChars`). */
export const AI_OUTPUT_RATIO = 1.2;
/** Only spend this share of the model's output limit on one reply. */
export const AI_PACK_SAFETY_RATIO = 0.6;
/** Output limit assumed when the catalogue / custom model gives none. */
export const AI_FALLBACK_OUTPUT_TOKENS = 4096;
/** System prompt, acknowledgement, glossary rows and XML wrappers. */
export const AI_REQUEST_OVERHEAD_TOKENS = 500;
/** Hard cap: bounds a single request's latency and failure blast radius. */
export const AI_PACK_MAX_CHARS = 20000;
/** `<译泽 id="dt-123"></译泽>` plus its newline. */
export const AI_UNIT_TAG_OVERHEAD_CHARS = 48;

/** The `limit` block models.dev publishes for every model. */
export interface ModelLimit {
  context?: number;
  output?: number;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Source characters allowed in one AI request.
 *
 * Output side: `output limit × 0.6` output tokens → source chars via
 * `outputRatio` and `AI_CHARS_PER_TOKEN` (4096 → 6144, 8192 → 12288). Context
 * side (when known): input + reserved output + overhead must fit the window.
 * Capped at `AI_PACK_MAX_CHARS`; unknown limits use the 4096 fallback.
 */
export function aiPackCharBudget(limits?: ModelLimit | null): number {
  const outputTokens = positiveNumber(limits?.output) ?? AI_FALLBACK_OUTPUT_TOKENS;
  const outputBudget = outputTokens * AI_PACK_SAFETY_RATIO;
  let chars = Math.floor((outputBudget / AI_OUTPUT_RATIO) * AI_CHARS_PER_TOKEN);
  const contextTokens = positiveNumber(limits?.context);
  if (contextTokens !== null) {
    const inputBudget = contextTokens - outputBudget - AI_REQUEST_OVERHEAD_TOKENS;
    chars = Math.min(chars, Math.max(1, Math.floor(inputBudget * AI_CHARS_PER_TOKEN)));
  }
  return Math.max(1, Math.min(AI_PACK_MAX_CHARS, chars));
}

/**
 * Group consecutive block indexes into packs that fit `budgetChars`.
 *
 * A block is never split; a single block larger than the budget sits in a pack
 * of its own. The result covers every index exactly once, in input order.
 */
export function packAiBlocks(blocks: string[], budgetChars: number): number[][] {
  const budget = Math.max(1, Math.floor(budgetChars));
  const packs: number[][] = [];
  let current: number[] = [];
  let used = 0;
  for (let index = 0; index < blocks.length; index += 1) {
    const cost = blocks[index].length + AI_UNIT_TAG_OVERHEAD_CHARS;
    if (current.length > 0 && used + cost > budget) {
      packs.push(current);
      current = [];
      used = 0;
    }
    current.push(index);
    used += cost;
  }
  if (current.length > 0) packs.push(current);
  return packs;
}
