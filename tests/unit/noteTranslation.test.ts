import { describe, expect, it } from "vitest";
import { applyResults, planNote } from "../../src/noteTranslation";

const SOURCE = [
  "# Title",
  "",
  "Hello [[Note]] and `code`.",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "| A | B |",
  "| --- | --- |",
  "| 1 | 2 |",
  "",
].join("\n");

describe("planNote", () => {
  it("flattens only translatable units and protects inline structures", () => {
    const plan = planNote(SOURCE);
    expect(plan.items.map((item) => item.original)).toEqual(["Title", "Hello [[Note]] and `code`.", "A", "B", "1", "2"]);
    const paragraph = plan.items[1];
    expect(paragraph.protectedText).not.toContain("[[Note]]");
    expect(paragraph.protectedText).not.toContain("`code`");
    expect(paragraph.placeholders.map((placeholder) => placeholder.value)).toEqual(["[[Note]]", "`code`"]);
  });
});

describe("applyResults", () => {
  it("restores placeholders and maps translations back to segments", () => {
    const plan = planNote(SOURCE);
    const results = plan.items.map((item) => ({ ok: true, text: `译:${item.protectedText}` }));
    const applied = applyResults(plan, results);
    expect(applied.failedTexts).toBe(0);
    expect(applied.failedSegments).toBe(0);
    const headingIndex = plan.parsed.segments.findIndex((segment) => segment.kind === "heading");
    expect(applied.translations[headingIndex]).toEqual(["译:Title"]);
    const paragraphIndex = plan.parsed.segments.findIndex((segment) => segment.kind === "paragraph");
    expect(applied.translations[paragraphIndex]?.[0]).toContain("[[Note]]");
    expect(applied.translations[paragraphIndex]?.[0]).toContain("`code`");
  });

  it("voids a whole segment when one of its units fails", () => {
    const plan = planNote(SOURCE);
    const results: Array<{ ok: boolean; text: string; error?: string }> = plan.items.map((item) => ({
      ok: true,
      text: item.protectedText,
    }));
    // The first table cell fails; the whole table must stay source.
    const tableFirstCell = plan.items.findIndex((item) => item.original === "A");
    results[tableFirstCell] = { ok: false, text: "A", error: "boom" };
    const applied = applyResults(plan, results);
    const tableIndex = plan.parsed.segments.findIndex((segment) => segment.kind === "table");
    expect(applied.translations[tableIndex]).toBeNull();
    expect(applied.failedSegments).toBe(1);
    expect(applied.failedTexts).toBe(1);
  });

  it("voids a segment when the engine dropped a placeholder", () => {
    const plan = planNote(SOURCE);
    const paragraphIndex = plan.items.findIndex((item) => item.original.startsWith("Hello"));
    const results = plan.items.map((item) => ({ ok: true, text: item.protectedText }));
    results[paragraphIndex] = { ok: true, text: "missing token" };
    const applied = applyResults(plan, results);
    const segmentIndex = plan.items[paragraphIndex].segmentIndex;
    expect(applied.translations[segmentIndex]).toBeNull();
    expect(applied.failedSegments).toBe(1);
  });

  it("leaves non-translatable segments null", () => {
    const plan = planNote(SOURCE);
    const results = plan.items.map((item) => ({ ok: true, text: item.protectedText }));
    const applied = applyResults(plan, results);
    const fenceIndex = plan.parsed.segments.findIndex((segment) => segment.kind === "fence");
    expect(applied.translations[fenceIndex]).toBeNull();
  });
});
