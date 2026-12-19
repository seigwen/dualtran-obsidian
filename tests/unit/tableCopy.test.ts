import { describe, expect, it } from "vitest";
import { tableRowsToMarkdown, type TableCopyCell } from "../../src/readingCopy";

describe("tableRowsToMarkdown", () => {
  const rows: TableCopyCell[][] = [
    [
      { text: "Term", translation: "术语" },
      { text: "Meaning", translation: "含义" },
    ],
    [
      { text: "attention", translation: "注意力" },
      { text: "focus", translation: "焦点" },
    ],
  ];

  it("writes a translated Markdown table with a separator row", () => {
    expect(tableRowsToMarkdown(rows)).toBe(
      ["| 术语 | 含义 |", "| --- | --- |", "| 注意力 | 焦点 |"].join("\n")
    );
  });

  it("falls back to the source text when a translation is missing", () => {
    expect(
      tableRowsToMarkdown([[{ text: "source" }, { text: "kept", translation: "" }]])
    ).toBe(["| source | kept |", "| --- | --- |"].join("\n"));
  });

  it("escapes pipes and converts line breaks to <br>", () => {
    expect(
      tableRowsToMarkdown([[{ text: "a|b", translation: "第一行\n第二行" }, { text: "c", translation: "d" }]])
    ).toBe(["| 第一行<br>第二行 | d |", "| --- | --- |"].join("\n"));
  });

  it("pads ragged rows to the widest row and handles no rows", () => {
    expect(tableRowsToMarkdown([[{ text: "a" }], [{ text: "b" }, { text: "c" }]])).toBe(
      ["| a |  |", "| --- | --- |", "| b | c |"].join("\n")
    );
    expect(tableRowsToMarkdown([])).toBe("");
  });
});
