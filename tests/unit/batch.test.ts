import { describe, expect, it } from "vitest";
import {
  createBatchState,
  isGeneratedOutput,
  isValidBatchState,
  listBatchFiles,
  markFile,
  nextPending,
  selectBatchFiles,
  summarizeBatch,
  type BatchOptions,
} from "../../src/batch";

const options: BatchOptions = {
  folder: "papers",
  recursive: false,
  mode: "bilingual",
  targetLanguage: "zh-CN",
  skipExisting: true,
  limit: 20,
};

describe("selectBatchFiles", () => {
  const paths = [
    "papers/a.md",
    "papers/b.md",
    "papers/sub/c.md",
    "papers/a.bilingual.md",
    "other/d.md",
    "papers/e.txt",
    "papers/f (2).md",
  ];

  it("keeps markdown sources in the folder, sorted and capped", () => {
    expect(selectBatchFiles(paths, options)).toEqual(["papers/a.md", "papers/b.md"]);
  });

  it("includes subfolders only when recursive", () => {
    expect(selectBatchFiles(paths, { ...options, recursive: true })).toEqual([
      "papers/a.md",
      "papers/b.md",
      "papers/sub/c.md",
    ]);
  });

  it("respects a smaller limit and never exceeds the hard cap", () => {
    expect(selectBatchFiles(paths, { ...options, limit: 1 })).toEqual(["papers/a.md"]);
    expect(listBatchFiles(paths, { ...options, limit: 1 })).toEqual([
      "papers/a.md",
      "papers/b.md",
    ]);
  });

  it("treats the empty folder as the vault root and skips generated names", () => {
    expect(isGeneratedOutput("a.bilingual.md")).toBe(true);
    expect(isGeneratedOutput("a (2).md")).toBe(true);
    expect(isGeneratedOutput("a.md")).toBe(false);
    expect(selectBatchFiles(paths, { ...options, folder: "" })).toEqual([]);
  });
});

describe("batch state", () => {
  it("creates, marks and summarizes a queue", () => {
    const state = createBatchState(options, ["papers/a.md", "papers/b.md"], 1);
    expect(state.done).toBe(false);
    expect(nextPending(state)?.path).toBe("papers/a.md");
    markFile(state, "papers/a.md", "done", { output: "papers/a.bilingual.md" });
    markFile(state, "papers/b.md", "skipped");
    expect(state.done).toBe(true);
    expect(summarizeBatch(state)).toEqual({ done: 1, skipped: 1, failed: 0, pending: 0 });
    expect(nextPending(state)).toBeUndefined();
  });

  it("rejects malformed persisted state", () => {
    expect(isValidBatchState(null)).toBe(false);
    expect(isValidBatchState({ version: 1, files: [], options: {} })).toBe(true);
    expect(isValidBatchState({ version: 2, files: [], options: {} })).toBe(false);
    expect(isValidBatchState({ version: 1, files: [{ path: "a", status: "weird" }], options: {} })).toBe(false);
  });
});
