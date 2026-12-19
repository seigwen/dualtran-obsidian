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
});
