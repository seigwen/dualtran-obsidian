/**
 * AI request packing (plan 177): one chat request carries as many consecutive
 * blocks as the model's output limit safely allows; a note that fits goes in a
 * single request.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  AI_PACK_MAX_CHARS,
  AI_UNIT_TAG_OVERHEAD_CHARS,
  aiPackCharBudget,
  packAiBlocks,
} from "../../src/aiBatch";
import { estimateTokens } from "../../src/estimate";

const LONG_NOTE = path.join(__dirname, "../fixtures/user-notes/GuideTest/04-long-200.md");

describe("aiPackCharBudget", () => {
  it("falls back to 4096 output tokens (6144 chars) when the model limit is unknown", () => {
    expect(aiPackCharBudget(null)).toBe(6144);
    expect(aiPackCharBudget(undefined)).toBe(6144);
    expect(aiPackCharBudget({})).toBe(6144);
    expect(aiPackCharBudget({ output: 0, context: -1 })).toBe(6144);
    expect(aiPackCharBudget({ output: Number.NaN })).toBe(6144);
  });

  it("scales with the model output limit and is capped", () => {
    expect(aiPackCharBudget({ output: 4096 })).toBe(6144);
    expect(aiPackCharBudget({ output: 8192 })).toBe(12288);
    expect(aiPackCharBudget({ output: 16384 })).toBe(AI_PACK_MAX_CHARS);
    expect(aiPackCharBudget({ output: 393216, context: 1048576 })).toBe(AI_PACK_MAX_CHARS);
  });

  it("tightens for a small context window and never returns less than 1 char", () => {
    // 5000 - 4096*0.6 - 500 = 2042.4 → 6127 chars (below the 6144 output-side value).
    expect(aiPackCharBudget({ output: 4096, context: 5000 })).toBe(6127);
    expect(aiPackCharBudget({ output: 100000, context: 1000 })).toBe(1);
  });

  it("uses the same char→token scale as estimateTokens", () => {
    expect(estimateTokens(3)).toBe(1);
  });
});

describe("packAiBlocks", () => {
  it("returns no packs for empty input", () => {
    expect(packAiBlocks([], 100)).toEqual([]);
  });

  it("keeps a note that fits in one pack", () => {
    expect(packAiBlocks(["a", "b", "c"], 6144)).toEqual([[0, 1, 2]]);
  });

  it("splits at the budget boundary without ever splitting a block", () => {
    const block = "a".repeat(10);
    const two = 2 * (10 + AI_UNIT_TAG_OVERHEAD_CHARS);
    const blocks = [block, block, block];
    expect(packAiBlocks(blocks, two)).toEqual([[0, 1], [2]]);
    expect(packAiBlocks(blocks, two + 1)).toEqual([[0, 1], [2]]);
    expect(packAiBlocks(blocks, two - 1)).toEqual([[0], [1], [2]]);
  });

  it("puts an oversized block in a pack of its own", () => {
    const blocks = ["small", "x".repeat(200), "small"];
    expect(packAiBlocks(blocks, 80)).toEqual([[0], [1], [2]]);
  });

  it("covers every index once in input order", () => {
    const blocks = Array.from({ length: 25 }, (_, index) => "p".repeat(80 + index));
    const packs = packAiBlocks(blocks, 400);
    expect(packs.flat()).toEqual(blocks.map((_, index) => index));
    expect(packs.every((pack) => pack.length > 0)).toBe(true);
    expect(packs.length).toBeGreaterThan(1);
  });

  it("packs the frozen 04-long-200 note into 16 fallback-budget requests and 5 at the cap", () => {
    const source = readFileSync(LONG_NOTE, "utf8");
    const blocks = source.split(/\n\s*\n/).filter((block) => block.trim().length > 0);
    expect(blocks).toHaveLength(221);
    expect(packAiBlocks(blocks, aiPackCharBudget(null))).toHaveLength(16);
    expect(
      packAiBlocks(blocks, aiPackCharBudget({ output: 393216, context: 1048576 }))
    ).toHaveLength(5);
  });
});
