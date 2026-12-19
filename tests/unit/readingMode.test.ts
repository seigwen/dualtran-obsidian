import { describe, expect, it } from "vitest";
import { ReadingCache, ReadingTranslator, hashText, normalizePlain, plainText, tableCellKey, type CacheAdapter } from "../../src/readingCore";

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

const SOURCE = ["# Title", "", "Hello [[Note]] and `code`.", "", "```js", "const x = 1;", "```", "", "| A | B |", "| --- | --- |", "| 1 | 2 |", ""].join("\n");

describe("hashText", () => {
  it("is deterministic and distinguishes content", () => {
    const first = hashText("hello");
    expect(hashText("hello")).toBe(first);
    expect(hashText("hello")).not.toBe(hashText("hello!"));
    expect(hashText("你好")).not.toBe(hashText("hello"));
  });
});

describe("plainText", () => {
  it("matches the textContent an Obsidian block exposes", () => {
    expect(plainText("Hello [[Note|Alias]] and `code`.")).toBe("Hello Alias and code.");
    expect(plainText("**Bold** and ![alt](x.png)")).toBe("Bold and alt");
    expect(normalizePlain("a\n\n  b")).toBe("a b");
  });
});

describe("ReadingCache", () => {
  it("persists entries and reloads them", async () => {
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json", 3);
    cache.set("a", "A");
    cache.set("b", "B");
    await cache.flush();
    const loaded = new ReadingCache(adapter, "cache.json", 3);
    await loaded.load();
    expect(loaded.get("a")).toBe("A");
    expect(loaded.get("b")).toBe("B");
  });

  it("evicts the least recently used entry", () => {
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json", 2);
    cache.set("a", "A");
    cache.set("b", "B");
    expect(cache.get("a")).toBe("A"); // touch a, b is now oldest
    cache.set("c", "C");
    expect(cache.get("a")).toBe("A");
    expect(cache.get("c")).toBe("C");
    expect(cache.get("b")).toBeUndefined();
  });
});

describe("ReadingTranslator", () => {
  it("builds a map for translatable segments and table cells, skipping fences", async () => {
    const calls: string[][] = [];
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        calls.push(texts);
        return texts.map((text) => ({ ok: true, text: `译:${text}` }));
      },
      targetLanguage: () => "zh-CN",
      cache,
    });
    const result = await translator.translate(SOURCE);
    expect(calls).toHaveLength(1);
    expect(result.map.get(hashText("Title"))).toBe("译:Title");
    expect(result.map.get(hashText("Hello Note and code."))).toBe("译:Hello [[Note]] and `code`.");
    expect(result.map.has(hashText("```js\nconst x = 1;\n```"))).toBe(false);
    expect(result.map.get(tableCellKey("A"))).toBe("译:A");
    expect(result.map.get(tableCellKey("2"))).toBe("译:2");
    expect(result.translated).toBe(6);
    expect(result.cacheHits).toBe(0);
  });

  it("uses the cache on the second run and sends no requests", async () => {
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    let calls = 0;
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => {
        calls += 1;
        return texts.map((text) => ({ ok: true, text: `译:${text}` }));
      },
      targetLanguage: () => "zh-CN",
      cache,
    });
    await translator.translate(SOURCE);
    expect(calls).toBe(1);
    const second = await translator.translate(SOURCE);
    expect(calls).toBe(1);
    expect(second.cacheHits).toBeGreaterThan(0);
    expect(second.map.get(hashText("Title"))).toBe("译:Title");
  });

  it("falls back to on-demand translation for a block outside the note plan", async () => {
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => texts.map((text) => ({ ok: true, text: `译:${text}` })),
      targetLanguage: () => "zh-CN",
      cache,
    });
    const display = await translator.translateRaw("- one\n- two");
    expect(display).toBe("译:one\n译:two");
  });

  it("returns null for a block with no translatable text", async () => {
    const cache = new ReadingCache(new MemoryAdapter(), "cache.json");
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => texts.map((text) => ({ ok: true, text })),
      targetLanguage: () => "zh-CN",
      cache,
    });
    await expect(translator.translateRaw("```js\nconst x = 1;\n```")).resolves.toBeNull();
  });
});
