import { describe, expect, it } from "vitest";
import {
  applyGlossary,
  containsTerm,
  parseGlossary,
  protectGlossary,
  restoreGlossary,
  sanitizeGlossary,
  selectGlossaryForText,
  serializeGlossary,
} from "../../src/glossary";

describe("parseGlossary", () => {
  it("parses source=target, ignores comments/blanks and keeps the first =", () => {
    const entries = parseGlossary("# comment\nneural network=神经网络\n\nfoo=a=b\n");
    expect(entries).toEqual([
      { source: "neural network", target: "神经网络" },
      { source: "foo", target: "a=b" },
    ]);
  });

  it("deduplicates case-insensitively with the later entry winning", () => {
    expect(parseGlossary("AI=人工智能\nai=AI\n")).toEqual([{ source: "ai", target: "AI" }]);
  });

  it("round-trips through serializeGlossary", () => {
    const entries = parseGlossary("neural network=神经网络\nAI=人工智能\n");
    expect(parseGlossary(serializeGlossary(entries))).toEqual(entries);
  });

  it("sanitizes persisted data and caps malformed rows", () => {
    expect(
      sanitizeGlossary([
        { source: " a ", target: " A " },
        { source: "", target: "x" },
        { source: "b", target: "" },
        "bad",
        { source: "a", target: "B" },
      ])
    ).toEqual([{ source: "a", target: "B" }]);
  });
});

describe("protectGlossary / restoreGlossary", () => {
  const entries = [
    { source: "neural network", target: "神经网络" },
    { source: "network", target: "网络" },
    { source: "AI", target: "人工智能" },
  ];

  it("protects the longest term first and restores the target", () => {
    const protectedText = protectGlossary("A neural network and an AI.", entries);
    expect(protectedText.text).not.toContain("neural network");
    expect(protectedText.placeholders.map((p) => p.target)).toEqual(["神经网络", "人工智能"]);
    expect(restoreGlossary(protectedText.text, protectedText.placeholders)).toEqual({
      ok: true,
      text: "A 神经网络 and an 人工智能.",
    });
  });

  it("leaves ⟦DT:n⟧ tokens and word boundaries alone", () => {
    const protectedText = protectGlossary("AI ⟦DT:0⟧ AIs", entries);
    expect(protectedText.text).toContain("⟦DT:0⟧");
    expect(protectedText.text).toContain("AIs");
    expect(restoreGlossary(protectedText.text, protectedText.placeholders).text).toBe(
      "人工智能 ⟦DT:0⟧ AIs"
    );
    expect(protectGlossary("AIs", entries).placeholders).toEqual([]);
  });

  it("flags missing tokens instead of silently producing a broken sentence", () => {
    const protectedText = protectGlossary("AI", entries);
    expect(restoreGlossary("dropped it", protectedText.placeholders)).toEqual({
      ok: false,
      text: "dropped it",
    });
  });

  it("applies terms directly for post-processing", () => {
    expect(applyGlossary("AI and network", entries)).toBe("人工智能 and 网络");
  });
});

describe("selectGlossaryForText / containsTerm", () => {
  const entries = [
    { source: "neural network", target: "神经网络" },
    { source: "AI", target: "人工智能" },
    { source: "unused", target: "x" },
  ];

  it("only sends terms present in the block, longest first", () => {
    expect(selectGlossaryForText("AI and a neural network", entries).map((e) => e.source)).toEqual([
      "neural network",
      "AI",
    ]);
  });

  it("matches whole words case-insensitively but not substrings", () => {
    expect(containsTerm("An AI model", "ai")).toBe(true);
    expect(containsTerm("AIs model", "ai")).toBe(false);
    expect(containsTerm("神经网络", "神经")).toBe(true);
  });
});
