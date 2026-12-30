import { describe, expect, it } from "vitest";
import {
  aiReplyNotTranslationError,
  buildTranslationUnit,
  emptyAiBlockError,
  missingAiBlockError,
  parseAiBlockList,
  parseAiTranslationReply,
  resolveAiBlocks,
} from "../../src/aiProtocol";

describe("buildTranslationUnit", () => {
  it("wraps the source in the <译泽> tag the system prompt asks the model to answer", () => {
    expect(buildTranslationUnit("Hello world", "dt-3")).toBe(
      '<译泽 id="dt-3">Hello world</译泽>'
    );
  });
});

describe("parseAiTranslationReply", () => {
  it("returns the content of the tagged block", () => {
    const reply = '<译泽 id="dt-3">你好，世界</译泽>';
    expect(parseAiTranslationReply(reply, "dt-3")).toEqual({ ok: true, text: "你好，世界" });
  });

  it("discards a chatty preamble before the tag (DeepSeek/GLM behaviour)", () => {
    const reply = '我明白了。请把文本给我。\n\n<译泽 id="dt-3">你好，世界</译泽>';
    expect(parseAiTranslationReply(reply, "dt-3")).toEqual({ ok: true, text: "你好，世界" });
  });

  it("accepts a single block whose id the model rewrote", () => {
    const reply = '<译泽 id="0">你好，世界</译泽>';
    expect(parseAiTranslationReply(reply, "dt-3")).toEqual({ ok: true, text: "你好，世界" });
  });

  it("prefers the block with the requested id when the reply has several", () => {
    const reply = '<译泽 id="other">别的</译泽>\n<译泽 id="dt-3">目标</译泽>';
    expect(parseAiTranslationReply(reply, "dt-3")).toEqual({ ok: true, text: "目标" });
  });

  it("refuses a refusal: no tag at all is a failed unit, not a translation", () => {
    // The 2026-12-29 incident: the model answered "请提供需要翻译的 XML 内容。" and
    // that sentence was written into the note and became its file name.
    const reply = "请提供需要翻译的 XML 内容。";
    const parsed = parseAiTranslationReply(reply, "dt-3");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error).toMatch(/<译泽>/);
      expect(parsed.error).toContain("请提供需要翻译的 XML 内容。");
    }
  });

  it("refuses a truncated opening tag without a closing tag", () => {
    const parsed = parseAiTranslationReply('<译泽 id="dt-3">你好', "dt-3");
    expect(parsed.ok).toBe(false);
  });

  it("refuses an empty tagged block", () => {
    const parsed = parseAiTranslationReply('<译泽 id="dt-3">   </译泽>', "dt-3");
    expect(parsed.ok).toBe(false);
  });
});

describe("parseAiBlockList", () => {
  it("lists every closed block in order and drops an unclosed tail (truncation)", () => {
    const reply =
      '我明白了。\n\n<译泽 id="dt-0">甲</译泽>\n<译泽 id="dt-1">乙</译泽>\n<译泽 id="dt-2">丙';
    expect(parseAiBlockList(reply)).toEqual([
      { id: "dt-0", inner: "甲" },
      { id: "dt-1", inner: "乙" },
    ]);
  });

  it("returns an empty list for a refusal with no tags", () => {
    expect(parseAiBlockList("请提供需要翻译的 XML 内容。")).toEqual([]);
  });
});

describe("resolveAiBlocks", () => {
  it("maps blocks by id even when the model reorders them", () => {
    const reply = '<译泽 id="dt-1">乙</译泽>\n<译泽 id="dt-0">甲</译泽>';
    const resolved = resolveAiBlocks(reply, ["dt-0", "dt-1"]);
    expect([...resolved.texts.entries()]).toEqual([
      ["dt-1", "乙"],
      ["dt-0", "甲"],
    ]);
    expect(resolved.missing).toEqual([]);
    expect(resolved.empty).toEqual([]);
  });

  it("maps by position when no block carries an expected id and the count matches", () => {
    const reply = '<译泽 id="0">甲</译泽>\n<译泽 id="1">乙</译泽>';
    const resolved = resolveAiBlocks(reply, ["dt-7", "dt-8"]);
    expect(resolved.texts.get("dt-7")).toBe("甲");
    expect(resolved.texts.get("dt-8")).toBe("乙");
    expect(resolved.missing).toEqual([]);
  });

  it("does not guess by position when only some ids matched", () => {
    const reply = '<译泽 id="dt-0">甲</译泽>\n<译泽 id="other">乙</译泽>';
    const resolved = resolveAiBlocks(reply, ["dt-0", "dt-1"]);
    expect(resolved.texts.get("dt-0")).toBe("甲");
    expect(resolved.texts.has("dt-1")).toBe(false);
    expect(resolved.missing).toEqual(["dt-1"]);
  });

  it("keeps the first block for a duplicated id and ignores later ones", () => {
    const reply = '<译泽 id="dt-0">甲</译泽>\n<译泽 id="dt-0">重复</译泽>';
    const resolved = resolveAiBlocks(reply, ["dt-0"]);
    expect(resolved.texts.get("dt-0")).toBe("甲");
  });

  it("reports an empty block as empty, not as a translation", () => {
    const reply =
      '<译泽 id="dt-0">甲</译泽>\n<译泽 id="dt-1">  </译泽>\n<译泽 id="dt-2">丙</译泽>';
    const resolved = resolveAiBlocks(reply, ["dt-0", "dt-1", "dt-2"]);
    expect(resolved.texts.has("dt-1")).toBe(false);
    expect(resolved.empty).toEqual(["dt-1"]);
    expect(resolved.missing).toEqual([]);
  });

  it("reports missing ids and ignores stray blocks", () => {
    const resolved = resolveAiBlocks(
      '<译泽 id="dt-0">甲</译泽>\n<译泽 id="zz">多余</译泽>',
      ["dt-0", "dt-1"]
    );
    expect(resolved.texts.get("dt-0")).toBe("甲");
    expect(resolved.missing).toEqual(["dt-1"]);
  });
});

describe("AI failure descriptions", () => {
  it("names the missing / empty unit id", () => {
    expect(missingAiBlockError("dt-3")).toContain("dt-3");
    expect(missingAiBlockError("dt-3")).toContain("<译泽>");
    expect(emptyAiBlockError("dt-3")).toContain("empty");
    expect(emptyAiBlockError("dt-3")).toContain("dt-3");
  });

  it("keeps the refusal wording (never stores a refusal as a translation)", () => {
    expect(aiReplyNotTranslationError("请提供需要翻译的 XML 内容。")).toContain(
      "请提供需要翻译的 XML 内容。"
    );
    expect(aiReplyNotTranslationError('<译泽 id="dt-0">未闭合')).toMatch(/never closed/);
  });
});
