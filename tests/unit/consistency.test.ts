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

  it("does not rescan a translation that kept the source term before the next heading", () => {
    const identity = [{ source: "Obsidian", target: "Obsidian" }];
    const content = ["# Minimal Pair", "", "Obsidian keeps its name.", "", "译文 Obsidian", "", "## Next section"].join(
      "\n"
    );
    expect(scanConsistency(content, identity)).toEqual([]);
  });

  it("does not rescan a multi-term translation line before the next heading", () => {
    const glossary = [
      { source: "Obsidian", target: "Obsidian" },
      { source: "vault", target: "仓库" },
    ];
    const content = ["Obsidian keeps the vault open.", "", "译文 Obsidian 仓库", "", "## Next section"].join("\n");
    expect(scanConsistency(content, glossary)).toEqual([]);
  });

  it("reports only the later pair when an earlier translation kept the source term", () => {
    const identity = [{ source: "Obsidian", target: "Obsidian" }];
    const content = [
      "Obsidian keeps its name.",
      "",
      "译文 Obsidian",
      "",
      "## Next section",
      "",
      "Obsidian appears again.",
      "",
      "译文 完全不同",
    ].join("\n");
    const issues = scanConsistency(content, identity);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      line: 7,
      source: "Obsidian",
      target: "Obsidian",
      snippet: "译文 完全不同",
    });
  });

  it("still flags the minimal fixture when the translation really misses the term", () => {
    const identity = [{ source: "Obsidian", target: "Obsidian" }];
    const content = ["# Real Issue", "", "Obsidian keeps its name.", "", "译文 完全不同"].join("\n");
    const issues = scanConsistency(content, identity);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      line: 3,
      source: "Obsidian",
      target: "Obsidian",
      snippet: "译文 完全不同",
    });
  });
});
