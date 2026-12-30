import { describe, expect, it } from "vitest";
import {
  READING_CHUNK_SIZE,
  ReadingCache,
  ReadingTranslator,
  hashText,
  tableCellKey,
  type CacheAdapter,
} from "../../src/readingCore";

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

const THREE_PARAGRAPHS = ["# Title", "", "One.", "", "Two."].join("\n");

function translatorFor(
  translateTexts: (
    texts: string[],
    options?: {
      preservePlaceholders?: boolean;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number) => void;
      onUnitResult?: (index: number, result: { ok: boolean; text: string }) => void;
    }
  ) => Promise<Array<{ ok: boolean; text: string }>>
): ReadingTranslator {
  return new ReadingTranslator({
    translateTexts,
    targetLanguage: () => "zh-CN",
    cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
  });
}

describe("ReadingTranslator incremental", () => {
  it("emits a partial map as soon as one complete paragraph arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const partials: Array<Map<string, string>> = [];
    const translator = translatorFor(async (texts, options) => {
      const results = texts.map((text) => ({ ok: true, text: `译:${text}` }));
      options?.onUnitResult?.(0, results[0]);
      await gate;
      options?.onUnitResult?.(1, results[1]);
      return results;
    });
    const run = translator.translate(THREE_PARAGRAPHS, {
      onPartial: (map) => partials.push(new Map(map)),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(partials.at(-1)!.get(hashText("Title"))).toBe("译:Title");
    expect(partials.at(-1)!.size).toBe(1);
    release();
    const result = await run;
    expect(result.map.get(hashText("One."))).toBe("译:One.");
    expect(result.translated).toBe(3);
  });

  it("does not expose a half-translated table until every cell is complete", async () => {
    const source = ["| A | B |", "| --- | --- |", "| 1 | 2 |"].join("\n");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const partials: Array<Map<string, string>> = [];
    const translator = translatorFor(async (texts, options) => {
      const results = texts.map((text) => ({ ok: true, text: `译:${text}` }));
      options?.onUnitResult?.(0, results[0]);
      await gate;
      for (let index = 1; index < results.length; index += 1) {
        options?.onUnitResult?.(index, results[index]);
      }
      return results;
    });
    const run = translator.translate(source, {
      onPartial: (map) => partials.push(new Map(map)),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(partials.every((map) => map.size === 0)).toBe(true);
    release();
    const result = await run;
    expect(result.map.get(tableCellKey("A"))).toBe("译:A");
    expect(result.map.get(tableCellKey("2"))).toBe("译:2");
  });

  it(`uses ${READING_CHUNK_SIZE}-unit Google-compatible chunks`, async () => {
    const paragraphs = Array.from({ length: 45 }, (_, index) => `Paragraph ${index}.`);
    const chunks: number[] = [];
    const translator = translatorFor(async (texts) => {
      chunks.push(texts.length);
      return texts.map((text) => ({ ok: true, text: `译:${text}` }));
    });
    const result = await translator.translate(paragraphs.join("\n\n"));
    expect(chunks).toEqual([READING_CHUNK_SIZE, READING_CHUNK_SIZE, 5]);
    expect(result.translated).toBe(45);
  });

  it("lets the host lift the chunk cap for the AI engine (chunkSize injection)", async () => {
    const paragraphs = Array.from({ length: 45 }, (_, index) => `Paragraph ${index}.`);
    const chunks: number[] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        chunks.push(texts.length);
        return texts.map((text) => ({ ok: true, text: `译:${text}` }));
      },
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
      chunkSize: () => Number.MAX_SAFE_INTEGER,
    });
    const result = await translator.translate(paragraphs.join("\n\n"));
    expect(chunks).toEqual([45]);
    expect(result.translated).toBe(45);
  });

  it("keeps translating later chunks when one chunk fails", async () => {
    const paragraphs = Array.from({ length: 45 }, (_, index) => `Paragraph ${index}.`);
    const chunks: number[] = [];
    const translator = translatorFor(async (texts) => {
      chunks.push(texts.length);
      if (chunks.length === 1) {
        return texts.map((text) => ({ ok: false, text, error: "Google translation failed: HTTP 429" }));
      }
      return texts.map((text) => ({ ok: true, text: `译:${text}` }));
    });
    const result = await translator.translate(paragraphs.join("\n\n"));
    expect(chunks).toEqual([READING_CHUNK_SIZE, READING_CHUNK_SIZE, 5]);
    expect(result.translated).toBe(25);
    expect(result.failed).toBe(20);
    expect(result.map.has(hashText("Paragraph 0."))).toBe(false);
    expect(result.map.has(hashText("Paragraph 19."))).toBe(false);
    expect(result.map.get(hashText("Paragraph 20."))).toBe("译:Paragraph 20.");
    expect(result.map.get(hashText("Paragraph 44."))).toBe("译:Paragraph 44.");
  });

  it("stops issuing chunks and ignores late results after abort (no cache write, no partial)", async () => {
    const paragraphs = Array.from({ length: 45 }, (_, index) => `Paragraph ${index}.`);
    const controller = new AbortController();
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    const chunks: number[] = [];
    const partialDones: number[] = [];
    const translator = new ReadingTranslator({
      translateTexts: async (texts, options) => {
        chunks.push(texts.length);
        options?.onUnitResult?.(0, { ok: true, text: `译:${texts[0]}` });
        controller.abort();
        // A result arriving after the abort must not reach the cache or the DOM.
        options?.onUnitResult?.(1, { ok: true, text: `译:${texts[1]}` });
        return texts.map((text) => ({ ok: true, text: `译:${text}` }));
      },
      targetLanguage: () => "zh-CN",
      cache,
    });
    const result = await translator.translate(paragraphs.join("\n\n"), {
      signal: controller.signal,
      onPartial: (_map, done) => partialDones.push(done),
    });
    expect(chunks).toEqual([READING_CHUNK_SIZE]);
    expect(partialDones).toEqual([0, 1]);
    expect(cache.get(hashText("zh-CN\nParagraph 0."))).toBe("译:Paragraph 0.");
    expect(cache.get(hashText("zh-CN\nParagraph 1."))).toBeUndefined();
    expect(result.map.has(hashText("Paragraph 0."))).toBe(true);
    expect(result.map.has(hashText("Paragraph 1."))).toBe(false);
    expect(result.map.has(hashText("Paragraph 20."))).toBe(false);
  });
});
