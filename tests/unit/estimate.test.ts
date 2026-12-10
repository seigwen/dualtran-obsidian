import { describe, expect, it } from "vitest";
import { estimateChars, estimateCost, estimateTokens, findPricing, formatUsd } from "../../src/estimate";

const data = {
  deepseek: {
    models: {
      "deepseek-v4-flash": { cost: { input: 0.28, output: 0.42 } },
      free: {},
    },
  },
};

describe("estimateTokens", () => {
  it("is conservative and never returns zero for non-empty text", () => {
    expect(estimateTokens(1)).toBe(1);
    expect(estimateTokens(300)).toBe(100);
  });
});

describe("findPricing", () => {
  it("returns the model cost when published", () => {
    expect(findPricing(data as any, "deepseek", "deepseek-v4-flash")).toEqual({ input: 0.28, output: 0.42 });
  });

  it("returns null for missing provider/model/cost", () => {
    expect(findPricing(null, "deepseek", "x")).toBeNull();
    expect(findPricing(data as any, "nope", "x")).toBeNull();
    expect(findPricing(data as any, "deepseek", "free")).toBeNull();
  });
});

describe("estimateCost", () => {
  it("uses input and output prices per million tokens", () => {
    expect(estimateCost(1_000_000, 1_000_000, { input: 1, output: 2 })).toBeCloseTo(3);
  });

  it("falls back to the input price when output is missing", () => {
    expect(estimateCost(1_000_000, 0, { input: 1 })).toBeCloseTo(1);
  });

  it("returns null without an input price", () => {
    expect(estimateCost(100, 100, null)).toBeNull();
    expect(estimateCost(100, 100, { output: 1 })).toBeNull();
  });
});

describe("estimateChars", () => {
  it("returns tokens and a null cost when pricing is unknown", () => {
    expect(estimateChars({ chars: 300, pricing: null })).toEqual({
      chars: 300,
      tokens: 100,
      outputTokens: 120,
      usd: null,
    });
  });

  it("returns zero for empty input", () => {
    expect(estimateChars({ chars: 0, pricing: { input: 1 } })).toEqual({
      chars: 0,
      tokens: 0,
      outputTokens: 0,
      usd: 0,
    });
  });
});

describe("formatUsd", () => {
  it("formats small and large amounts", () => {
    expect(formatUsd(null)).toBe("");
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(1.234)).toBe("$1.23");
  });
});
