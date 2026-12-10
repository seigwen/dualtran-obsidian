import { describe, expect, it } from "vitest";
import {
  parseNote,
  protectInline,
  renderNote,
  renderSegment,
  restoreInline,
  splitTableRow,
  translatableChars,
} from "../../src/markdown";

const FIXTURE = [
  "---",
  'title: "My Note"',
  "description: A note about [[transformers]]",
  "tags: [ai, notes]",
  "date: 2026-01-01",
  "---",
  "",
  "# Heading one",
  "",
  "First paragraph with `code`, $x+1$, [[Link|alias]], [text](https://example.com), #tag and ![[embed.png]].",
  "",
  "- item one",
  "- item two",
  "  - nested item",
  "",
  "> [!note] Callout",
  "> Body of callout.",
  "",
  "| Name | Value |",
  "| --- | --- |",
  "| foo | bar |",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "$$",
  "E = mc^2",
  "$$",
  "",
  "Footnote[^1].",
  "",
  "[^1]: Footnote body.",
].join("\n");

describe("parseNote / renderNote", () => {
  it("round-trips the source byte for byte with no translations", () => {
    const parsed = parseNote(FIXTURE);
    expect(renderNote(parsed, [])).toBe(FIXTURE);
  });

  it("preserves CRLF", () => {
    const crlf = FIXTURE.replace(/\n/g, "\r\n");
    const parsed = parseNote(crlf);
    expect(parsed.newline).toBe("\r\n");
    expect(renderNote(parsed, [])).toBe(crlf);
  });

  it("classifies the structures the translator must respect", () => {
    const parsed = parseNote(FIXTURE);
    const kinds = parsed.segments.map((segment) => segment.kind);
    expect(kinds).toContain("frontmatter");
    expect(kinds).toContain("heading");
    expect(kinds).toContain("listItem");
    expect(kinds).toContain("calloutMarker");
    expect(kinds).toContain("quote");
    expect(kinds).toContain("table");
    expect(kinds).toContain("fence");
    expect(kinds).toContain("mathBlock");
    expect(kinds).toContain("footnote");
    expect(kinds).toContain("paragraph");
  });

  it("only marks title/description as translatable frontmatter", () => {
    const parsed = parseNote(FIXTURE);
    const frontmatter = parsed.segments.find((segment) => segment.kind === "frontmatter");
    expect(frontmatter?.texts).toEqual(["My Note", "A note about [[transformers]]"]);
    expect(frontmatter?.meta?.frontmatter?.entries.map((entry) => entry.key)).toEqual(["title", "description"]);
  });

  it("keeps fences, math and html out of the translatable texts", () => {
    const parsed = parseNote(FIXTURE);
    for (const segment of parsed.segments) {
      if (segment.kind === "fence" || segment.kind === "mathBlock") {
        expect(segment.texts).toEqual([]);
      }
    }
  });

  it("translates frontmatter values while preserving tags/date", () => {
    const parsed = parseNote(FIXTURE);
    const translations = parsed.segments.map((segment) => {
      if (segment.kind === "frontmatter") return ["我的笔记", "关于 [[transformers]] 的笔记"];
      return null;
    });
    const output = renderNote(parsed, translations);
    expect(output).toContain('title: "我的笔记"');
    expect(output).toContain("description: 关于 [[transformers]] 的笔记");
    expect(output).toContain("tags: [ai, notes]");
    expect(output).toContain("date: 2026-01-01");
  });

  it("renders heading/list/quote/footnote translations with their markers", () => {
    const parsed = parseNote(FIXTURE);
    const translations = parsed.segments.map((segment) => {
      if (segment.kind === "heading") return ["一级标题"];
      if (segment.kind === "listItem") return [`条目：${segment.texts[0]}`];
      if (segment.kind === "quote") return ["正文引用"];
      if (segment.kind === "footnote") return ["脚注正文。"];
      return null;
    });
    const output = renderNote(parsed, translations);
    expect(output).toContain("# 一级标题");
    expect(output).toContain("- 条目：item one");
    expect(output).toContain("  - 条目：nested item");
    expect(output).toContain("> 正文引用");
    expect(output).toContain("[^1]: 脚注正文。");
  });

  it("translates table cells but leaves the separator row alone", () => {
    const parsed = parseNote(FIXTURE);
    const table = parsed.segments.find((segment) => segment.kind === "table");
    expect(table?.texts).toEqual(["Name", "Value", "foo", "bar"]);
    const translations = parsed.segments.map((segment) =>
      segment.kind === "table" ? ["名称", "值", "甲", "乙"] : null
    );
    const output = renderNote(parsed, translations);
    expect(output).toContain("| 名称 | 值 |");
    expect(output).toContain("| --- | --- |");
    expect(output).toContain("| 甲 | 乙 |");
  });

  it("counts only translatable characters", () => {
    const parsed = parseNote(FIXTURE);
    expect(translatableChars(parsed)).toBeGreaterThan(0);
    expect(translatableChars(parsed)).toBeLessThan(FIXTURE.length);
  });
});

describe("protectInline / restoreInline", () => {
  it("protects wikilinks, code, math, links, urls, tags, footnotes and embeds", () => {
    const source = "Use `npm` and [[Note|alias]] at https://x.y #tag [^1] $x$ ![[img]]";
    const { text, placeholders } = protectInline(source);
    expect(text).not.toContain("[[Note|alias]]");
    expect(text).not.toContain("`npm`");
    expect(text).not.toContain("https://x.y");
    expect(text).not.toContain("#tag");
    expect(placeholders.map((placeholder) => placeholder.value)).toEqual(
      expect.arrayContaining(["`npm`", "[[Note|alias]]", "https://x.y", "#tag", "[^1]", "$x$", "![[img]]"])
    );
    expect(restoreInline(text, placeholders).text).toBe(source);
  });

  it("rejects a translation that dropped a placeholder", () => {
    const { text, placeholders } = protectInline("Use [[Note]] and `code`.");
    const broken = text.replace(placeholders[0].token, "");
    const result = restoreInline(broken, placeholders);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("occurred 0 times");
  });

  it("rejects a translation that duplicated a placeholder", () => {
    const { text, placeholders } = protectInline("Use [[Note]].");
    const broken = text.replace(placeholders[0].token, placeholders[0].token.repeat(2));
    const result = restoreInline(broken, placeholders);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("occurred 2 times");
  });

  it("rejects an unexpected token", () => {
    const { text, placeholders } = protectInline("Use [[Note]].");
    const result = restoreInline(`${text} ⟦DT:99⟧`, placeholders);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("unexpected placeholder");
  });

  it("allows placeholders to change order (languages reorder phrases)", () => {
    const { text, placeholders } = protectInline("[[A]] and [[B]]");
    const reordered = text.replace(placeholders[0].token, "X").replace(placeholders[1].token, placeholders[0].token).replace("X", placeholders[1].token);
    const result = restoreInline(reordered, placeholders);
    expect(result.ok).toBe(true);
    expect(result.text).toBe("[[B]] and [[A]]");
  });
});

describe("splitTableRow", () => {
  it("keeps escaped pipes inside a cell", () => {
    expect(splitTableRow("| a \\| b | c |")).toEqual({ cells: ["a | b", "c"], leadingPipe: true, trailingPipe: true });
  });

  it("handles rows without outer pipes", () => {
    expect(splitTableRow("a | b")).toEqual({ cells: ["a", "b"], leadingPipe: false, trailingPipe: false });
  });
});

describe("rendering safety", () => {
  it("escapes a restored pipe inside a table cell", () => {
    const source = ["| A |", "| --- |", "| [[N|a]] |", ""].join("\n");
    const parsed = parseNote(source);
    const table = parsed.segments[0];
    const protectedCell = protectInline(table.texts[1]);
    const restored = restoreInline(`译 ${protectedCell.text}`, protectedCell.placeholders);
    const output = renderSegment(table, [table.texts[0], restored.text]);
    expect(output).toContain("[[N|a]]");
  });

  it("keeps frontmatter valid when a translated value contains quotes/newlines", () => {
    const source = ["---", 'title: "X"', "---", "", "Body.", ""].join("\n");
    const parsed = parseNote(source);
    const frontmatter = parsed.segments[0];
    const output = renderSegment(frontmatter, ['He said "hi"\nnext']);
    expect(output).toContain(`title: "He said 'hi' next"`);
  });
});
