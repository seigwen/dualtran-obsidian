/**
 * Regression for the mixed-language Google batch bug (DUAA-86).
 *
 * Google's free endpoint auto-detects ONE language for the whole joined q.
 * When that detection equals the target language the endpoint echoes the
 * whole batch verbatim (HTTP 200). The plugin used to accept that as a
 * translation and persist it in cache.json, so the reading view rendered the
 * English source as its own "translation".
 */
import { describe, expect, it, vi } from "vitest";
import { createBridge } from "../../src/bridge";
import { ReadingCache, ReadingTranslator, hashText, type CacheAdapter } from "../../src/readingCore";

class MemoryAdapter implements CacheAdapter {
  files = new Map<string, string>();
  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (value === undefined) throw new Error("not found");
    return value;
  }
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
}

const SETTINGS = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN",
  aiProvider: "openai",
  aiApiKey: "",
  aiModel: "",
  aiBaseUrl: "",
  glossary: [],
} as const;

const NOTE = [
  "DualTran Test",
  "",
  "The quick brown fox jumps over the lazy dog.",
  "",
  "敏捷的棕色狐狸跳过了懒狗。",
].join("\n");

/** Mock endpoint whose multi-unit reply is the whole batch verbatim. */
function verbatimBatchGoogle() {
  const calls: string[][] = [];
  const translateGoogle = vi.fn(async ({ sourceArray }: { sourceArray: string[] }) => {
    calls.push([...sourceArray]);
    if (sourceArray.length > 1) return [...sourceArray];
    // Single-unit auto-detection is correct: target-language Chinese text is
    // echoed, other languages translate.
    return sourceArray.map((text) => (/[\u4e00-\u9fff]/.test(text) ? text : `译:${text}`));
  });
  return { calls, translateGoogle };
}

describe("Google mixed-language batch regression (DUAA-86)", () => {
  it("translates the other languages and never caches the verbatim reply", async () => {
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    const google = verbatimBatchGoogle();
    const bridge = createBridge({
      core: {
        translateGoogle: google.translateGoogle,
        streamChat: vi.fn(),
        buildTranslationMessages: vi.fn(),
        formatAiError: vi.fn(),
      } as any,
      fetchImpl: null,
      getSettings: () => SETTINGS as any,
    });
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => bridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });

    const result = await translator.translate(NOTE);

    // Every unit is in the batch; the whole-batch echo is retried unit by
    // unit, so the target-language paragraph never becomes a map/cache
    // "translation" while the other languages still get translated.
    expect(google.calls[0]).toEqual([
      "DualTran Test",
      "The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了懒狗。",
    ]);
    expect(google.calls.slice(1).map((call) => call.length)).toEqual([1, 1, 1]);
    expect(result.map.get(hashText("DualTran Test"))).toBe("译:DualTran Test");
    expect(result.map.get(hashText("The quick brown fox jumps over the lazy dog."))).toBe(
      "译:The quick brown fox jumps over the lazy dog."
    );
    expect(result.map.has(hashText("敏捷的棕色狐狸跳过了懒狗。"))).toBe(false);
    expect(cache.get(hashText("zh-CN\nDualTran Test"))).toBe("译:DualTran Test");
    expect(cache.get(hashText("zh-CN\nThe quick brown fox jumps over the lazy dog."))).toBe(
      "译:The quick brown fox jumps over the lazy dog."
    );
    expect(cache.get(hashText("zh-CN\n敏捷的棕色狐狸跳过了懒狗。"))).toBeUndefined();
    // No cache entry holds a verbatim "translation".
    for (const source of ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"]) {
      expect(cache.get(hashText(`zh-CN\n${source}`))).not.toBe(source);
    }
  });

  it("a poisoned cache.json from the previous cache version no longer hits", async () => {
    const adapter = new MemoryAdapter();
    const poisonedKey = hashText("zh-CN\nThe quick brown fox jumps over the lazy dog.");
    adapter.files.set(
      "cache.json",
      JSON.stringify({
        version: 1,
        entries: {
          [poisonedKey]: "The quick brown fox jumps over the lazy dog.",
          [hashText("zh-CN\nDualTran Test")]: "DualTran Test",
        },
      })
    );
    const cache = new ReadingCache(adapter, "cache.json");
    await cache.load();
    expect(cache.size).toBe(0);

    const google = verbatimBatchGoogle();
    const bridge = createBridge({
      core: {
        translateGoogle: google.translateGoogle,
        streamChat: vi.fn(),
        buildTranslationMessages: vi.fn(),
        formatAiError: vi.fn(),
      } as any,
      fetchImpl: null,
      getSettings: () => SETTINGS as any,
    });
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => bridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });

    const result = await translator.translate(NOTE);
    expect(result.cacheHits).toBe(0);
    expect(result.map.get(hashText("The quick brown fox jumps over the lazy dog."))).toBe(
      "译:The quick brown fox jumps over the lazy dog."
    );
    await cache.flush();
    const persisted = JSON.parse(adapter.files.get("cache.json") || "{}") as {
      version?: number;
      entries?: Record<string, string>;
    };
    expect(persisted.version).toBe(2);
    expect(Object.values(persisted.entries || {})).not.toContain("The quick brown fox jumps over the lazy dog.");
  });

  it("a note already in the target language still requests but never caches the echo", async () => {
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    const calls: string[][] = [];
    const translateGoogle = vi.fn(async ({ sourceArray }: { sourceArray: string[] }) => {
      calls.push([...sourceArray]);
      return [...sourceArray];
    });
    const bridge = createBridge({
      core: {
        translateGoogle,
        streamChat: vi.fn(),
        buildTranslationMessages: vi.fn(),
        formatAiError: vi.fn(),
      } as any,
      fetchImpl: null,
      getSettings: () => SETTINGS as any,
    });
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => bridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });

    const result = await translator.translate("这是中文段落。\n\n另一个中文段落。");
    expect(calls[0]).toEqual(["这是中文段落。", "另一个中文段落。"]);
    expect(calls.length).toBeGreaterThan(0);
    expect(result.map.size).toBe(0);
    expect(result.translated).toBe(0);
    await cache.flush();
    expect(cache.size).toBe(0);
    expect(adapter.files.has("cache.json")).toBe(false);
  });
});
