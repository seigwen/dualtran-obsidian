/**
 * DUAA-102 defect D1: a blank unit (e.g. the empty `>` line inside a callout)
 * must never enter a Google or AI request.
 *
 * Inside a Google batch an empty piece turns the three-newline join into six
 * newlines; the vendored core splits the reply on five newlines and consumes
 * only the first part, so every unit after the blank one is lost. These tests
 * stub the core with that exact truncation and assert blank units are resolved
 * locally as passthrough while the results stay index-aligned.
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

/**
 * Models the real @dualtran/core request/response split: units are joined
 * with three newlines, a blank piece stays blank in Google's reply (so the
 * gap becomes six newlines), cbParseResponse splits on five newlines and only
 * the first part is consumed — everything after the blank unit disappears.
 */
function truncatingGoogle(calls: string[][]) {
  return vi.fn(async ({ sourceArray }: { sourceArray: string[] }) => {
    calls.push([...sourceArray]);
    const joined = sourceArray.join("\n\n\n");
    const firstRequest = joined.split("\n\n\n\n\n")[0];
    return firstRequest.split("\n\n\n").map((text) => `T:${text}`);
  });
}

const CALLOUT_NOTE = [
  "# Callout fixture",
  "",
  "> [!note] Summary",
  "> First callout paragraph.",
  ">",
  "> Second callout paragraph.",
  ">",
  "> - First callout bullet.",
  "> - Second callout bullet.",
  "",
  "Normal paragraph outside.",
  "",
].join("\n");

describe("DUAA-102 D1 — blank units never enter an engine request", () => {
  it("filters blank Google units, keeps results aligned and returns passthrough", async () => {
    const calls: string[][] = [];
    const core = {
      translateGoogle: truncatingGoogle(calls),
      streamChat: vi.fn(),
      buildTranslationMessages: vi.fn(),
      formatAiError: vi.fn(),
    } as any;
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => SETTINGS as any });
    const unitResults: Array<{ index: number; text: string; passthrough?: boolean }> = [];
    const progress: Array<[number, number]> = [];

    const results = await bridge.translateTexts(["A.", "", "   ", "B."], {
      onUnitResult: (index, result) =>
        unitResults.push({ index, text: result.text, passthrough: result.passthrough }),
      onProgress: (done, total) => progress.push([done, total]),
    });

    // The blank units never enter the batch; the non-blank units stay together.
    expect(calls).toEqual([["A.", "B."]]);
    expect(results).toHaveLength(4);
    expect(results[0]).toMatchObject({ ok: true, text: "T:A." });
    expect(results[1]).toEqual({ ok: true, text: "", passthrough: true });
    expect(results[2]).toEqual({ ok: true, text: "   ", passthrough: true });
    expect(results[3]).toMatchObject({ ok: true, text: "T:B." });
    expect(results.every((result) => result.ok)).toBe(true);
    // Every original index reports an outcome exactly once.
    expect(unitResults.map((entry) => entry.index).sort()).toEqual([0, 1, 2, 3]);
    expect(unitResults.find((entry) => entry.index === 1)?.passthrough).toBe(true);
    expect(progress.at(-1)).toEqual([4, 4]);
  });

  it("does not send blank units to the AI engine either", async () => {
    const sent: string[] = [];
    const core = {
      translateGoogle: vi.fn(),
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        // Each unit arrives inside its own <译泽> XML block (packed in one turn).
        const content = messages[messages.length - 1].content as string;
        const units = [...content.matchAll(/<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g)];
        sent.push(...units.map((match) => match[0]));
        onChunk(units.map((match) => `<译泽 id="${match[1]}">译:${match[2]}</译泽>`).join("\n"));
        return { totalChunks: 1, streamError: null };
      }),
      buildTranslationMessages: vi.fn(() => ({ system: "SYS", assistant: "ACK" })),
      codeToLanguageNameInEnglish: vi.fn(() => "Chinese"),
      formatAiError: vi.fn(),
    } as any;
    const aiSettings = { ...SETTINGS, engine: "ai", aiApiKey: "k", aiModel: "gpt-test" };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const seen: number[] = [];

    const results = await bridge.translateTexts(["A.", "", "B."], {
      onUnitResult: (index) => seen.push(index),
    });

    expect(core.streamChat).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['<译泽 id="dt-0">A.</译泽>', '<译泽 id="dt-1">B.</译泽>']);
    expect(results).toEqual([
      { ok: true, text: "译:A." },
      { ok: true, text: "", passthrough: true },
      { ok: true, text: "译:B." },
    ]);
    expect([...seen].sort()).toEqual([0, 1, 2]);
  });

  it("never turns a blank unit into ok after an abort", async () => {
    const controller = new AbortController();
    controller.abort();
    const core = {
      translateGoogle: truncatingGoogle([]),
      streamChat: vi.fn(),
      buildTranslationMessages: vi.fn(),
      formatAiError: vi.fn(),
    } as any;
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => SETTINGS as any });
    const results = await bridge.translateTexts(["A.", "", "B."], { signal: controller.signal });
    expect(results.every((result) => !result.ok && result.error === "Cancelled")).toBe(true);
    expect(core.translateGoogle).not.toHaveBeenCalled();
  });
});

describe("DUAA-102 D1 — reading view keeps every segment after a blank `>` line", () => {
  it("translates all callout paragraphs/list items and the paragraph after them", async () => {
    const calls: string[][] = [];
    const core = {
      translateGoogle: truncatingGoogle(calls),
      streamChat: vi.fn(),
      buildTranslationMessages: vi.fn(),
      formatAiError: vi.fn(),
    } as any;
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => SETTINGS as any });
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => bridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });

    const result = await translator.translate(CALLOUT_NOTE);

    expect(calls).toEqual([
      [
        "Callout fixture",
        "First callout paragraph.",
        "Second callout paragraph.",
        "- First callout bullet.",
        "- Second callout bullet.",
        "Normal paragraph outside.",
      ],
    ]);
    expect(result.failed).toBe(0);
    expect(result.map.get(hashText("Callout fixture"))).toBe("T:Callout fixture");
    expect(result.map.get(hashText("First callout paragraph."))).toBe("T:First callout paragraph.");
    expect(result.map.get(hashText("Second callout paragraph."))).toBe("T:Second callout paragraph.");
    expect(result.map.get(hashText("- First callout bullet."))).toBe("T:- First callout bullet.");
    expect(result.map.get(hashText("- Second callout bullet."))).toBe("T:- Second callout bullet.");
    expect(result.map.get(hashText("Normal paragraph outside."))).toBe("T:Normal paragraph outside.");
    expect(result.map.has(hashText(""))).toBe(false);
  });
});
