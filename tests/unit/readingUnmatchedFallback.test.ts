/**
 * DUAA-102 / user guide note: after a successful whole-note run some rendered
 * blocks still lack a translation because their rendered text does not match a
 * map key (inline math renders as glyphs, callout list items lose the `- `
 * prefix, footnotes add a back-reference glyph). A successful run must retry
 * those rendered blocks on demand instead of leaving them in the source
 * language; a failed run must not start a second request storm.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ReadingCache,
  ReadingTranslator,
  hashText,
  normalizePlain,
  type CacheAdapter,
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

type FakeElement = {
  dataset: Record<string, string | undefined>;
  textContent: string;
  matches: (selector: string) => boolean;
  closest: (selector: string) => null;
};

let elements: FakeElement[] = [];
let calloutElements: FakeElement[] = [];

beforeAll(() => {
  (globalThis as unknown as { document: unknown }).document = {
    querySelectorAll(selector: string) {
      if (selector.includes(".callout-content")) return calloutElements;
      if (selector === "[data-dualtran-key]") return elements;
      if (selector.includes(":not([data-dualtran-tr])")) {
        return elements.filter((element) => !element.dataset.dualtranTr);
      }
      return [];
    },
  };
});

const SOURCE = "Alpha paragraph.\n\nBeta paragraph.";
const CALLOUT_SOURCE = [
  "> [!note] Summary",
  "> First callout paragraph.",
  "> - Bullet inside callout is here.",
].join("\n");

function makeElement(text: string, key: string): FakeElement {
  return {
    dataset: { dualtranKey: key },
    textContent: text,
    matches: () => false,
    closest: () => null,
  };
}

function makeHost(overrides: {
  source: string;
  notices: string[];
  errors: string[];
}): ReadingHost {
  const view = { file: { path: "guide.md" }, getMode: () => "preview" };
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

describe("DUAA-102 — unmatched rendered blocks are retried after a successful run", () => {
  it("translates a rendered block whose text differs from every map key", async () => {
    const renderedFormula = "The inline formula 𝐸 =𝑚𝑐2 lives inside a sentence.";
    elements = [
      makeElement("Alpha paragraph.", hashText(normalizePlain("Alpha paragraph."))),
      makeElement("Beta paragraph.", hashText(normalizePlain("Beta paragraph."))),
      makeElement(renderedFormula, hashText(normalizePlain(renderedFormula))),
    ];
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts, options) => {
        requested.push([...texts]);
        const results = texts.map((text) => ({ ok: true, text: `译:${text}` }));
        results.forEach((result, index) => options?.onUnitResult?.(index, result));
        return results;
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(requested).toEqual([
      ["Alpha paragraph.", "Beta paragraph."],
      [renderedFormula],
    ]);
    expect(view.mapSize).toBe(3);
    expect(elements[2].dataset.dualtranTr).toBe(`译:${renderedFormula}`);
    expect(errors).toHaveLength(0);
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(true);
  });

  it("retries a block that scrolls in after the run", async () => {
    elements = [makeElement("Alpha paragraph.", hashText(normalizePlain("Alpha paragraph.")))];
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts, options) => {
        requested.push([...texts]);
        const results = texts.map((text) => ({ ok: true, text: `译:${text}` }));
        results.forEach((result, index) => options?.onUnitResult?.(index, result));
        return results;
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const renderedLate = "A formula block rendered after the run: 𝐸 =𝑚𝑐2.";
    const late = makeElement(renderedLate, hashText(normalizePlain(renderedLate)));
    elements.push(late);
    view.handleReadingScroll();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(requested.at(-1)).toEqual([renderedLate]);
    expect(late.dataset.dualtranTr).toBe(`译:${renderedLate}`);
    expect(view.mapSize).toBe(3);
  });

  it("does not start fallback requests when the run failed", async () => {
    const renderedFormula = "The inline formula 𝐸 =𝑚𝑐2 lives inside a sentence.";
    elements = [makeElement(renderedFormula, hashText(normalizePlain(renderedFormula)))];
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        requested.push([...texts]);
        return texts.map((text) => ({
          ok: false,
          text,
          error: "Google translation failed: HTTP 429 Too Many Requests",
        }));
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(requested).toHaveLength(1);
    expect(elements[0].dataset.dualtranTr).toBeUndefined();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("HTTP 429");
  });

  it("does not start per-block callout fallback requests when the run failed", async () => {
    const calloutBlocks = [
      makeElement("First callout paragraph.", hashText(normalizePlain("First callout paragraph."))),
      makeElement("Bullet inside callout is here.", hashText(normalizePlain("Bullet inside callout is here."))),
    ];
    elements = calloutBlocks;
    calloutElements = calloutBlocks;
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        requested.push([...texts]);
        return texts.map((text) => ({
          ok: false,
          text,
          error: "Google translation failed: HTTP 429 Too Many Requests",
        }));
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: CALLOUT_SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(requested).toEqual([["First callout paragraph.", "- Bullet inside callout is here."]]);
    expect(requested).toHaveLength(1);
    expect(calloutBlocks.every((block) => block.dataset.dualtranTr === undefined)).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("HTTP 429");
  });

  it("does not start unmatched fallback requests when a partially failed run scrolls", async () => {
    elements = [
      makeElement("Alpha paragraph.", hashText(normalizePlain("Alpha paragraph."))),
      makeElement("Beta paragraph.", hashText(normalizePlain("Beta paragraph."))),
    ];
    calloutElements = [];
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        requested.push([...texts]);
        return texts.map((text, index) =>
          index === 0
            ? { ok: true, text: `译:${text}` }
            : { ok: false, text, error: "Google translation failed: HTTP 429 Too Many Requests" }
        );
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 50));
    view.handleReadingScroll();
    await new Promise((resolve) => setTimeout(resolve, 200));

    expect(requested).toHaveLength(1);
    expect(elements[0].dataset.dualtranTr).toBe("译:Alpha paragraph.");
    expect(elements[1].dataset.dualtranTr).toBeUndefined();
  });

  it("does not start fallback requests when nothing was translated (all verbatim)", async () => {
    const calloutBlocks = [
      makeElement("First callout paragraph.", hashText(normalizePlain("First callout paragraph."))),
      makeElement("Bullet inside callout is here.", hashText(normalizePlain("Bullet inside callout is here."))),
    ];
    elements = calloutBlocks;
    calloutElements = calloutBlocks;
    const requested: string[][] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        requested.push([...texts]);
        return texts.map((text) => ({ ok: true, text }));
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: CALLOUT_SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(requested).toHaveLength(1);
    expect(view.mapSize).toBe(0);
    expect(calloutBlocks.every((block) => block.dataset.dualtranTr === undefined)).toBe(true);
  });
});
