import { describe, expect, it } from "vitest";
import { scanConsistency } from "../../src/consistency";

const entries = [
  { source: "neural network", target: "神经网络" },
  { source: "AI", target: "人工智能" },
];

describe("scanConsistency", () => {
  it("flags a source line whose next line misses the target", () => {
    const content = ["A neural network is useful.", "", "神经网络很有用。", "", "AI is here.", "", "这里有 AI。"].join("\n");
    const issues = scanConsistency(content, entries);
    expect(issues.map((issue) => issue.source)).toEqual(["AI"]);
    expect(issues[0].line).toBe(5);
  });

  it("accepts a translation that contains every target", () => {
    const content = ["AI and a neural network.", "", "人工智能与神经网络。", ""].join("\n");
    expect(scanConsistency(content, entries)).toEqual([]);
  });

  it("skips frontmatter, fenced code and table rows", () => {
    const content = [
      "---",
      "AI: keep",
      "---",
      "```md",
      "AI code",
      "```",
      "| AI | x |",
      "| --- | --- |",
      "AI prose.",
      "",
      "人工智能正文。",
    ].join("\n");
    expect(scanConsistency(content, entries)).toEqual([]);
  });
});
