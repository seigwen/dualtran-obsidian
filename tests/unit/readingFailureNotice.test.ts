/**
 * DUAA-102 defect D2: a failed reading run must surface the engine error
 * instead of reporting a successful "translated 0 paragraphs" notice.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { ReadingCache, ReadingTranslator, type CacheAdapter } from "../../src/readingCore";
import { ReadingView, type ReadingHost } from "../../src/readingMode";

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

beforeAll(() => {
  (globalThis as unknown as { document: unknown }).document = {
    querySelectorAll() {
      return [];
    },
  };
});

const SOURCE = "Alpha paragraph.\n\nBeta paragraph.";
const RATE_LIMIT = "Google translation failed: HTTP 429 Too Many Requests";

function makeHost(overrides: {
  source: string;
  notices: string[];
  errors: string[];
}): ReadingHost {
  const view = { file: { path: "failure.md" }, getMode: () => "preview" };
  return {
    app: {
      workspace: { getActiveViewOfType: () => view },
      vault: { read: async () => overrides.source },
    } as unknown as ReadingHost["app"],
    t: (key, subs) => (subs ? `${key}:${JSON.stringify(subs)}` : key),
    showLoading: () => {},
    updateLoading: () => {},
    hideLoading: () => {},
    notice: (text) => overrides.notices.push(text),
    error: (text) => overrides.errors.push(text),
    saveReadingCache: async () => {},
  };
}

describe("DUAA-102 D2 — failed reading runs surface the engine error", () => {
  it("shows the first error and no success notice when every unit fails", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) =>
        texts.map((text) => ({ ok: false, text, error: RATE_LIMIT })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("HTTP 429");
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(false);
    expect(view.mapSize).toBe(0);
  });

  it("keeps the error visible for a partial failure and never reports plain success", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) =>
        texts.map((text, index) =>
          index === 0 ? { ok: true, text: `译:${text}` } : { ok: false, text, error: RATE_LIMIT }
        ),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    expect(view.mapSize).toBe(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("HTTP 429");
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(false);
    expect(notices.some((text) => text.startsWith("noticePartial"))).toBe(true);
  });

  it("keeps the success notice when every unit translates", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => texts.map((text) => ({ ok: true, text: `译:${text}` })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    expect(errors).toHaveLength(0);
    expect(notices).toContain('noticeReadingDone:{"COUNT":2}');
  });

  it("ReadingTranslator reports the first error and failed unit count", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) =>
        texts.map((text) => ({ ok: false, text, error: RATE_LIMIT })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });

    const result = await translator.translate(SOURCE);

    expect(result.translated).toBe(0);
    expect(result.failed).toBe(2);
    expect(result.failedUnits).toBe(2);
    expect(result.firstError).toBe(RATE_LIMIT);
  });
});
