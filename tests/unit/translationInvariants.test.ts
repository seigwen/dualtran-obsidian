/**
 * Negative/positive controls for the semantic oracle helpers (W2 / DUAA-96).
 *
 * The oracle must catch the DUAA-86 failure (verbatim text accepted as a
 * translation) without false-positiving the legitimate passthrough case
 * (target-language source echoed by the engine).
 */
import { describe, expect, it, vi } from "vitest";
import { createBridge } from "../../src/bridge";
import { hashText, normalizePlain } from "../../src/readingCore";
import {
  assertBilingualLoopback,
  assertCacheClean,
  assertDirectionalTranslation,
  assertNonVerbatim,
  assertPassthroughExplained,
  assertReadingCacheVersion,
  assertTargetLanguagePassthrough,
  verbatimCacheEntries,
} from "../helpers/translationInvariants";

const GOOGLE_SETTINGS = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN",
  aiProvider: "",
  aiApiKey: "",
  aiModel: "",
  aiReasoningDepth: "__lowest__",
  aiBaseUrl: "",
  aiEndpointStale: false,
  uiLang: "",
  noteOutputMode: "bilingual",
  translateFileName: true,
  addBacklink: true,
  firstRunDone: true,
  firstRunSkips: 0,
  glossary: [],
};

const AI_SETTINGS = {
  ...GOOGLE_SETTINGS,
  engine: "ai",
  aiProvider: "openai",
  aiApiKey: "test-key",
  aiModel: "gpt-5",
};

function googleBridge(translateGoogle: (args: { sourceArray: string[] }) => Promise<string[]>) {
  return createBridge({
    core: {
      translateGoogle,
      streamChat: vi.fn(),
      buildTranslationMessages: vi.fn(),
      formatAiError: vi.fn(),
    } as never,
    fetchImpl: null,
    getSettings: () => GOOGLE_SETTINGS as never,
  });
}

function aiBridge(answer: (content: string) => string) {
  return createBridge({
    core: {
      translateGoogle: vi.fn(),
      streamChat: async (args: { messages: Array<{ role: string; content: string }>; onChunk?: (text: string) => void }) => {
        // Each unit arrives inside a <译泽> XML block; answer in the same shape.
        const content = args.messages[args.messages.length - 1]?.content ?? "";
        const units = [...content.matchAll(/<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g)];
        args.onChunk?.(
          units
            .map((match) => `<译泽 id="${match[1]}">${answer(match[2])}</译泽>`)
            .join("\n")
        );
        return { totalChunks: 1, streamError: null };
      },
      buildTranslationMessages: ({ content }: { content: string }) => ({ system: "translate", assistant: "ok" }),
      formatAiError: (error: unknown) => ({ message: String(error) }),
    } as never,
    fetchImpl: null,
    getSettings: () => AI_SETTINGS as never,
  });
}

describe("I1 — non-verbatim oracle (Google and AI paths)", () => {
  it("passes a real Google translation", async () => {
    const bridge = googleBridge(async ({ sourceArray }) => sourceArray.map((text) => `译:${text}`));
    const sources = ["Hello world.", "Second sentence."];
    const results = await bridge.translateTexts(sources);
    expect(() => assertNonVerbatim(results, sources)).not.toThrow();
  });

  it("fails on the DUAA-86 shape: a verbatim Google result without passthrough", () => {
    const sources = ["DualTran Test", "敏捷的棕色狐狸跳过了懒狗。"];
    // This is exactly the result shape f46ae53 produced for the mixed batch.
    const results = [
      { ok: true, text: sources[0] },
      { ok: true, text: sources[1] },
    ];
    expect(() => assertNonVerbatim(results, sources)).toThrow(/repeats its source/);
  });

  it("passes a real AI translation and fails an AI echo", async () => {
    const good = await aiBridge((content) => `译文:${content}`).translateTexts(["Hello world."]);
    expect(() => assertNonVerbatim(good, ["Hello world."])).not.toThrow();

    const echo = await aiBridge((content) => content).translateTexts(["Hello world."]);
    expect(echo[0].ok).toBe(true);
    expect(() => assertNonVerbatim(echo, ["Hello world."])).toThrow(/repeats its source/);
  });

  it("does NOT false-positive the legitimate target-language passthrough", async () => {
    const bridge = googleBridge(async ({ sourceArray }) =>
      sourceArray.map((text) => (/\p{Script=Han}/u.test(text) && !/[A-Za-z]/.test(text) ? text : `译:${text}`))
    );
    const sources = ["敏捷的棕色狐狸跳过了懒狗。", "今天的天气很好。"];
    const results = await bridge.translateTexts(sources);
    expect(results.every((result) => result.ok && result.passthrough === true)).toBe(true);
    expect(() => assertNonVerbatim(results, sources)).not.toThrow();
  });

  it("fails on a passthrough result that was not declared in the contract", async () => {
    const results = [
      { ok: true, text: "双传输测试" },
      { ok: true, text: "敏捷的棕色狐狸跳过了那只懒狗。" },
      { ok: true, text: "敏捷的棕色狐狸跳过了懒狗。", passthrough: true },
    ];
    const sources = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"];
    expect(() => assertPassthroughExplained(results, sources, [2])).not.toThrow();
    expect(() => assertPassthroughExplained(results, sources, [])).toThrow(/expected passthrough at \[2\]/);
    expect(() => assertPassthroughExplained(results, sources, [0, 2])).toThrow(/expected passthrough at \[0\]/);
    expect(() =>
      assertPassthroughExplained(
        [results[0], results[1], { ...results[2], passthrough: undefined }],
        sources,
        [2]
      )
    ).toThrow(/expected passthrough at \[2\]/);
    expect(() =>
      assertPassthroughExplained([{ ...results[0], passthrough: true }, results[1], results[2]], sources, [2])
    ).toThrow(/unexpected passthrough at \[0\]/);
  });
});

describe("I4 / I5 — weak direction and target-language passthrough", () => {
  it("checks direction only on known samples", () => {
    expect(() =>
      assertDirectionalTranslation(
        { ok: true, text: "敏捷的棕色狐狸跳过了那只懒狗。" },
        "The quick brown fox jumps over the lazy dog.",
        "latin-to-cjk"
      )
    ).not.toThrow();
    expect(() =>
      assertDirectionalTranslation(
        { ok: true, text: "The weather is very good today." },
        "今天的天气很好。",
        "cjk-to-latin"
      )
    ).not.toThrow();
    expect(() =>
      assertDirectionalTranslation(
        { ok: true, text: "The quick brown fox jumps over the lazy dog." },
        "The quick brown fox jumps over the lazy dog.",
        "latin-to-cjk"
      )
    ).toThrow(/translation equals source/);
    expect(() =>
      assertDirectionalTranslation(
        { ok: true, text: "still english" },
        "The quick brown fox jumps over the lazy dog.",
        "latin-to-cjk"
      )
    ).toThrow(/expected CJK/);
    expect(() =>
      assertDirectionalTranslation(
        { ok: true, text: "还是中文" },
        "今天的天气很好。",
        "cjk-to-latin"
      )
    ).toThrow(/expected Latin/);
  });

  it("I5 requires unchanged text AND passthrough=true", () => {
    const source = "敏捷的棕色狐狸跳过了懒狗。";
    expect(() =>
      assertTargetLanguagePassthrough({ ok: true, text: source, passthrough: true }, source)
    ).not.toThrow();
    expect(() => assertTargetLanguagePassthrough({ ok: true, text: source }, source)).toThrow(
      /expected passthrough=true/
    );
    expect(() =>
      assertTargetLanguagePassthrough({ ok: true, text: "别的译文", passthrough: true }, source)
    ).toThrow(/passthrough changed the text/);
    expect(() =>
      assertTargetLanguagePassthrough({ ok: false, text: source, error: "HTTP 429" }, source)
    ).toThrow(/got failure/);
  });
});

describe("I2 — cache cleanliness", () => {
  it("flags a verbatim cache value and accepts a clean v2 payload", () => {
    const poisoned = {
      version: 1,
      entries: {
        "j-n90f0s": "DualTran Test",
        "1e-1da2w8": "The quick brown fox jumps over the lazy dog.",
        "j-b3uhfv": "敏捷的棕色狐狸跳过了懒狗。",
      },
    };
    const sources = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"];
    expect(verbatimCacheEntries(poisoned, sources)).toHaveLength(3);
    expect(() => assertCacheClean(poisoned, sources)).toThrow(/cache contains verbatim value/);

    const clean = {
      version: 2,
      entries: {
        "j-n90f0s": "双传输测试",
        "1e-1da2w8": "敏捷的棕色狐狸跳过了那只懒狗。",
      },
    };
    expect(verbatimCacheEntries(clean, sources)).toEqual([]);
    expect(() => assertCacheClean(clean, sources)).not.toThrow();
    expect(() => assertReadingCacheVersion(clean, 2)).not.toThrow();
    expect(() => assertReadingCacheVersion(poisoned, 2)).toThrow(/expected version 2/);
  });
});

describe("I6 — bilingual loopback oracle", () => {
  const englishSource = "The quick brown fox jumps over the lazy dog.";
  const chineseSource = "敏捷的棕色狐狸跳过了懒狗。";
  const translatedEnglish = "敏捷的棕色狐狸跳过了那只懒狗。";
  const bilingualNote = [
    englishSource,
    "",
    translatedEnglish,
    "",
    chineseSource,
    "",
    chineseSource,
  ].join("\n");
  const englishKey = hashText(normalizePlain(englishSource));
  const chineseKey = hashText(normalizePlain(chineseSource));

  it("accepts a clean loopback map and cache", () => {
    const map = new Map([[englishKey, translatedEnglish]]);
    const cache = { version: 2, entries: { [englishKey]: translatedEnglish } };
    expect(() =>
      assertBilingualLoopback({
        bilingualNote,
        map,
        cache,
        englishSource,
        chineseSource,
        translatedEnglish,
      })
    ).not.toThrow();
  });

  it("rejects a missing English translation, a Chinese cache entry, or a verbatim cache value", () => {
    expect(() =>
      assertBilingualLoopback({
        bilingualNote,
        map: new Map(),
        cache: null,
        englishSource,
        chineseSource,
        translatedEnglish,
      })
    ).toThrow(/English paragraph was not translated/);
    expect(() =>
      assertBilingualLoopback({
        bilingualNote,
        map: new Map([[englishKey, translatedEnglish], [chineseKey, chineseSource]]),
        cache: null,
        englishSource,
        chineseSource,
        translatedEnglish,
      })
    ).toThrow(/Chinese paragraph was inserted into the reading map/);
    expect(() =>
      assertBilingualLoopback({
        bilingualNote,
        map: new Map([[englishKey, translatedEnglish]]),
        cache: { version: 2, entries: { bad: chineseSource } },
        englishSource,
        chineseSource,
        translatedEnglish,
      })
    ).toThrow(/cache clean: cache contains verbatim value/);
  });
});
