/**
 * Re-entrant reading translation: triggering the command while a run is in
 * flight must abort the superseded run (no more batches, no cache writes, no
 * progress updates), let the newest run finish normally, and restore cleanly.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ReadingCache,
  ReadingTranslator,
  hashText,
  normalizePlain,
  type CacheAdapter,
  type ReadingResult,
} from "../../src/readingCore";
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

type FakeElement = { dataset: Record<string, string | undefined> };

const PARAGRAPHS = Array.from(
  { length: 25 },
  (_, index) => `Reentry paragraph ${index} keeps the re-trigger race honest.`
);
const SOURCE = PARAGRAPHS.join("\n\n");

let elements: FakeElement[] = [];

beforeAll(() => {
  // The reading view only needs the attribute query used by apply/clear.
  (globalThis as unknown as { document: unknown }).document = {
    querySelectorAll(selector: string) {
      if (selector === "[data-dualtran-key]") return elements;
      return [];
    },
  };
});

function makeHost(overrides: {
  view: { file: { path: string }; getMode: () => string };
  loading: string[];
  notices: string[];
  state: { hidden: boolean; updatesWhileHidden: number };
  read?: () => Promise<string>;
}): ReadingHost {
  return {
    app: {
      workspace: { getActiveViewOfType: () => overrides.view },
      vault: { read: overrides.read ?? (async () => SOURCE) },
    } as unknown as ReadingHost["app"],
    t: (key, subs) => (subs ? `${key}:${JSON.stringify(subs)}` : key),
    showLoading: (message) => {
      overrides.loading.push(`show:${message}`);
      overrides.state.hidden = false;
    },
    updateLoading: (message) => {
      overrides.loading.push(`update:${message}`);
      if (overrides.state.hidden) overrides.state.updatesWhileHidden += 1;
    },
    hideLoading: () => {
      overrides.loading.push("hide");
      overrides.state.hidden = true;
    },
    notice: (text) => overrides.notices.push(text),
    error: (text) => overrides.notices.push(`ERR:${text}`),
    saveReadingCache: async () => {},
  };
}

describe("ReadingView re-entry", () => {
  it("aborts the superseded run, keeps the new run's map/DOM and restores cleanly", async () => {
    elements = PARAGRAPHS.map((text) => ({
      dataset: { dualtranKey: hashText(normalizePlain(text)) },
    }));
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    let requestCount = 0;
    let oldSignal: AbortSignal | undefined;
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });

    const translator = new ReadingTranslator({
      targetLanguage: () => "zh-CN",
      cache,
      translateTexts: async (texts, options) => {
        requestCount += 1;
        const firstRequest = requestCount === 1;
        if (firstRequest) {
          oldSignal = options?.signal;
          await oldGate;
        }
        const prefix = firstRequest ? "OLD:" : "NEW:";
        const results = texts.map((text) => ({ ok: true, text: `${prefix}${text}` }));
        // Mirror the bridge: unit results arrive before the batch promise resolves.
        results.forEach((result, index) => options?.onUnitResult?.(index, result));
        return results;
      },
    });

    const viewObj = { file: { path: "reentry.md" }, getMode: () => "preview" };
    const loading: string[] = [];
    const notices: string[] = [];
    const state = { hidden: false, updatesWhileHidden: 0 };
    const host = makeHost({ view: viewObj, loading, notices, state });
    const view = new ReadingView(host, translator);

    const firstRun = view.translateCurrentNote();
    for (let tick = 0; tick < 50 && requestCount === 0; tick += 1) await Promise.resolve();
    expect(requestCount).toBe(1);
    expect(oldSignal).toBeDefined();
    expect(oldSignal?.aborted).toBe(false);

    const secondRun = view.translateCurrentNote();
    await secondRun;
    expect(oldSignal?.aborted).toBe(true);
    expect(view.mapSize).toBe(PARAGRAPHS.length);

    releaseOld();
    await firstRun;
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The old run sent only the batch it had already started: one old request
    // plus the new run's two chunks.
    expect(requestCount).toBe(3);
    expect(state.updatesWhileHidden).toBe(0);
    expect(notices).not.toContain("noticeCancelled");
    expect(elements).toHaveLength(PARAGRAPHS.length);
    for (const element of elements) {
      const key = element.dataset.dualtranKey || "";
      const matched = PARAGRAPHS.find((text) => hashText(normalizePlain(text)) === key);
      expect(matched).toBeDefined();
      expect(element.dataset.dualtranTr).toBe(`NEW:${matched}`);
    }
    for (const text of PARAGRAPHS) {
      expect(cache.get(hashText(`zh-CN\n${text}`))).toBe(`NEW:${text}`);
    }

    view.restore();
    expect(view.isActive).toBe(false);
    expect(view.mapSize).toBe(0);
    expect(elements.filter((element) => element.dataset.dualtranTr).length).toBe(0);
    // Let restore's delayed virtual-scroll clear pass run against the stub DOM.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(elements.filter((element) => element.dataset.dualtranTr).length).toBe(0);
  });

  it("never starts a run that was restored while the note was still being read", async () => {
    elements = [];
    let releaseRead!: (text: string) => void;
    const readGate = new Promise<string>((resolve) => {
      releaseRead = resolve;
    });
    let translateCalls = 0;
    const translator = {
      targetLanguage: () => "zh-CN",
      translateRaw: async () => null,
      translate: async (_source: string, options?: { signal?: AbortSignal }): Promise<ReadingResult> => {
        translateCalls += 1;
        return { map: new Map(), translated: 0, failed: 0, cacheHits: 0, total: 0 };
      },
    } as unknown as ReadingTranslator;

    const viewObj = { file: { path: "restored.md" }, getMode: () => "preview" };
    const loading: string[] = [];
    const notices: string[] = [];
    const state = { hidden: false, updatesWhileHidden: 0 };
    const host = makeHost({ view: viewObj, loading, notices, state, read: () => readGate });
    const view = new ReadingView(host, translator);

    const run = view.translateCurrentNote();
    view.restore();
    releaseRead("Alpha\n\nBeta");
    await run;

    expect(translateCalls).toBe(0);
    expect(view.isActive).toBe(false);
    expect(loading.filter((entry) => entry.startsWith("show:"))).toHaveLength(0);
    expect(notices).toContain("noticeReadingRestored");
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
});
