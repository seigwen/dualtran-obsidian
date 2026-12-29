import { describe, expect, it } from "vitest";
import { buildTranslationUnit, parseAiTranslationReply } from "../../src/aiProtocol";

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
