import { describe, expect, it } from "vitest";
import { buildOutput, backlinkLine, outputPath, sanitizeFileName, uniquePath } from "../../src/noteOutput";
import { parseNote } from "../../src/markdown";

const SOURCE = ["# Title", "", "Hello world.", "", "```js", "const x = 1;", "```", ""].join("\n");

function parsed() {
  return parseNote(SOURCE);
}

const baseArgs = {
  parsed: parsed(),
  mode: "bilingual" as const,
  sourcePath: "notes/hello.md",
  sourceName: "hello",
  targetLanguage: "zh-CN",
  translateFileName: false,
  addBacklink: true,
};

describe("sanitizeFileName", () => {
  it("replaces path/illegal characters and trims", () => {
    expect(sanitizeFileName('a/b:c*?"<>|#^[]')).toBe("a-b-c");
    expect(sanitizeFileName("  ..hello..  ")).toBe("hello");
    expect(sanitizeFileName("")).toBe("");
  });

  it("caps length", () => {
    expect(sanitizeFileName("x".repeat(200)).length).toBe(80);
  });
});

describe("outputPath", () => {
  it("uses the language suffix for translation/split and .bilingual for bilingual", () => {
    expect(outputPath({ ...baseArgs, mode: "translation" })).toBe("notes/hello.zh-CN.md");
    expect(outputPath({ ...baseArgs, mode: "split" })).toBe("notes/hello.zh-CN.md");
    expect(outputPath({ ...baseArgs, mode: "bilingual" })).toBe("notes/hello.bilingual.md");
  });

  it("uses a sanitized translated title when enabled", () => {
    expect(
      outputPath({ ...baseArgs, mode: "translation", translateFileName: true, translatedTitle: "你好/世界" })
    ).toBe("notes/你好-世界.zh-CN.md");
  });

  it("falls back to the source name when the translated title is empty", () => {
    expect(
      outputPath({ ...baseArgs, mode: "translation", translateFileName: true, translatedTitle: "///" })
    ).toBe("notes/hello.zh-CN.md");
  });

  it("puts the output under the configured subfolder next to the source", () => {
    expect(outputPath({ ...baseArgs, mode: "bilingual", outputDir: "译文" })).toBe(
      "notes/译文/hello.bilingual.md"
    );
    expect(outputPath({ ...baseArgs, mode: "translation", outputDir: "/译文/" })).toBe(
      "notes/译文/hello.zh-CN.md"
    );
  });
});

describe("uniquePath", () => {
  it("returns the original when free", () => {
    expect(uniquePath("notes/a.md", () => false)).toBe("notes/a.md");
  });

  it("appends (2), (3) before the extension", () => {
    const taken = new Set(["notes/a.md", "notes/a (2).md"]);
    expect(uniquePath("notes/a.md", (path) => taken.has(path))).toBe("notes/a (3).md");
  });

  it("handles paths without .md", () => {
    expect(uniquePath("notes/a", (path) => path === "notes/a")).toBe("notes/a (2)");
  });
});

describe("backlinkLine", () => {
  it("escapes pipes and brackets in the note name", () => {
    expect(backlinkLine("a|b]c")).toBe("> 原文：[[a\\|b\\]c|a\\|b\\]c]]");
  });
});

describe("buildOutput", () => {
  it("translation mode replaces translatable text and keeps code verbatim", () => {
    const output = buildOutput({
      ...baseArgs,
      mode: "translation",
      translations: [["标题"], null, ["你好，世界。"], null, null, null],
    });
    expect(output.path).toBe("notes/hello.zh-CN.md");
    expect(output.content).toContain("> 原文：[[hello|hello]]");
    expect(output.content).toContain("# 标题");
    expect(output.content).toContain("你好，世界。");
    expect(output.content).toContain("```js\nconst x = 1;\n```");
    expect(output.content).not.toContain("Hello world.");
  });

  it("bilingual mode keeps the original and adds the translation", () => {
    const output = buildOutput({
      ...baseArgs,
      translations: [["标题"], null, ["你好，世界。"], null, null, null],
    });
    expect(output.path).toBe("notes/hello.bilingual.md");
    expect(output.content).toContain("# Title");
    expect(output.content).toContain("标题");
    expect(output.content).toContain("Hello world.");
    expect(output.content).toContain("你好，世界。");
    expect(output.content).toContain("const x = 1;");
  });

  it("skips the backlink when disabled", () => {
    const output = buildOutput({
      ...baseArgs,
      addBacklink: false,
      translations: [null, null, ["你好，世界。"], null, null, null],
    });
    expect(output.content.startsWith("> 原文：")).toBe(false);
  });

  it("keeps a failed segment as source text", () => {
    const output = buildOutput({
      ...baseArgs,
      mode: "translation",
      translations: [null, null, null, null, null, null],
    });
    expect(output.content).toContain("Hello world.");
  });

  it("inserts the backlink after frontmatter, never before it", () => {
    const source = ["---", "title: X", "---", "", "Hello.", ""].join("\n");
    const output = buildOutput({
      ...baseArgs,
      parsed: parseNote(source),
      mode: "translation",
      translations: [null, ["你好。"], null],
    });
    expect(output.content.startsWith("---\ntitle: X\n---\n")).toBe(true);
    expect(output.content).toContain("> 原文：[[hello|hello]]");
  });

  it("translates frontmatter once in bilingual mode (no duplicate block)", () => {
    const source = ["---", "title: X", "tags: [t]", "---", "", "Hello.", ""].join("\n");
    const parsed = parseNote(source);
    const output = buildOutput({
      ...baseArgs,
      parsed,
      mode: "bilingual",
      translations: [["标题"], null, ["你好。"], null],
    });
    expect(output.content).toContain("title: 标题");
    expect(output.content.match(/title:/g)?.length).toBe(1);
    expect(output.content).toContain("tags: [t]");
  });
});
