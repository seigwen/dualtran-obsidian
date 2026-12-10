import { describe, expect, it } from "vitest";
import {
  TranslationIndex,
  staleStatus,
  type IndexAdapter,
  type IndexEntry,
} from "../../src/translationIndex";

class MemoryAdapter implements IndexAdapter {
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

const entry: IndexEntry = {
  outputPath: "papers/a.bilingual.md",
  sourceHash: "abc",
  translatedAt: 1,
  targetLanguage: "zh-CN",
  mode: "bilingual",
};

describe("staleStatus", () => {
  it("distinguishes current, changed and missing outputs", () => {
    expect(staleStatus(entry, "abc", true)).toBe("ok");
    expect(staleStatus(entry, "def", true)).toBe("stale");
    expect(staleStatus(entry, "abc", false)).toBe("missing");
  });
});

describe("TranslationIndex", () => {
  it("persists and reloads entries", async () => {
    const adapter = new MemoryAdapter();
    const index = new TranslationIndex(adapter, "DualTran/index.json");
    index.set("papers/a.md", entry);
    await index.flush();
    const reloaded = new TranslationIndex(adapter, "DualTran/index.json");
    await reloaded.load();
    expect(reloaded.get("papers/a.md")).toEqual(entry);
  });

  it("evicts oldest entries when over the cap", async () => {
    const index = new TranslationIndex(new MemoryAdapter(), "index.json", 2);
    index.set("a", { ...entry, outputPath: "a.bilingual.md" });
    index.set("b", { ...entry, outputPath: "b.bilingual.md" });
    index.set("c", { ...entry, outputPath: "c.bilingual.md" });
    expect(index.size).toBe(2);
    expect(index.get("a")).toBeUndefined();
    expect(index.get("c")).toBeDefined();
  });

  it("ignores a corrupt index instead of failing startup", async () => {
    const adapter = new MemoryAdapter();
    adapter.files.set("index.json", "{not json");
    const index = new TranslationIndex(adapter, "index.json");
    await index.load();
    expect(index.size).toBe(0);
  });
});
