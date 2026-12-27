/**
 * 171 W7 (DUAA-107) — structure corpus + degenerate-value generator.
 *
 * For every generated note we run planNote, feed the protected units through
 * the real bridge with a recording core stub, and assert:
 *   • no blank / whitespace-only unit ever enters an engine request;
 *   • blank units resolve locally as index-aligned passthrough;
 *   • every non-blank unit has one definite outcome (ok / passthrough / error);
 *   • the semantic oracle must not false-positive a pure target-language note.
 */
import { describe, expect, it, vi } from "vitest";
import { createBridge } from "../../src/bridge";
import { applyResults, planNote } from "../../src/noteTranslation";
import {
  assertCompleteness,
  assertNoBlankRequests,
  assertNoSilentDegradation,
  assertNonVerbatim,
  assertPassthroughExplained,
  classifyOutcome,
  type UnitOutcomeRecord,
} from "../helpers/translationInvariants";
import {
  BLANK_UNIT_BLOCK_KINDS,
  STRUCTURE_BLOCK_KINDS,
  blankQuoteNote,
  calloutBlankNote,
  generateStructureCorpus,
  inlineMathNote,
} from "../helpers/noteGenerator";

const GOOGLE_SETTINGS = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN",
  aiProvider: "",
  aiApiKey: "",
  aiModel: "",
  aiReasoningDepth: "__lowest__",
  aiBaseUrl: "",
  aiEndpointStale: false,
  uiLang: "",
  noteOutputMode: "bilingual",
  translateFileName: true,
  addBacklink: true,
  firstRunDone: true,
  firstRunSkips: 0,
  glossary: [],
} as const;

function recordingGoogle(calls: string[][], answer: (text: string) => string) {
  return vi.fn(async ({ sourceArray }: { sourceArray: string[] }) => {
    calls.push([...sourceArray]);
    return sourceArray.map((text) => answer(text));
  });
}

function makeBridge(translateGoogle: ReturnType<typeof recordingGoogle>) {
  return createBridge({
    core: {
      translateGoogle,
      streamChat: vi.fn(),
      buildTranslationMessages: vi.fn(),
      formatAiError: vi.fn(),
    } as never,
    fetchImpl: null,
    getSettings: () => GOOGLE_SETTINGS as never,
  });
}

describe("171 W7 — structure generator covers every required syntax block", () => {
  it("generates 200 deterministic notes covering all structure kinds", () => {
    const first = generateStructureCorpus(107, 200);
    const second = generateStructureCorpus(107, 200);
    expect(first).toHaveLength(200);
    expect(first.map((note) => note.source)).toEqual(second.map((note) => note.source));
    expect(new Set(first.map((note) => note.id)).size).toBe(200);

    const kinds = new Set(first.flatMap((note) => note.kinds));
    for (const kind of STRUCTURE_BLOCK_KINDS) {
      expect(kinds.has(kind), `structure kind missing from 200-note corpus: ${kind}`).toBe(true);
    }
    for (const kind of BLANK_UNIT_BLOCK_KINDS) {
      expect(kinds.has(kind), `blank-unit kind missing: ${kind}`).toBe(true);
    }
  });

  it("named structure fixtures carry the expected blank/whitespace units and math", () => {
    const callout = planNote(calloutBlankNote());
    const calloutBlanks = callout.items.filter((item) => item.original.trim().length === 0);
    expect(calloutBlanks).toHaveLength(2);
    expect(calloutBlanks[0].original).toBe("");
    expect(calloutBlanks[1].original.length).toBeGreaterThan(0);
    expect(calloutBlanks[1].original.trim()).toBe("");
    expect(callout.items.filter((item) => item.original.trim().length > 0)).toHaveLength(6);

    const quote = planNote(blankQuoteNote());
    expect(quote.items.filter((item) => item.original.trim().length === 0)).toHaveLength(1);

    const math = planNote(inlineMathNote());
    expect(math.items.some((item) => item.original.trim().length === 0)).toBe(false);
    expect(math.parsed.segments.some((segment) => segment.kind === "mathBlock")).toBe(true);
    expect(math.items.some((item) => item.original.includes("$E = mc^2$"))).toBe(true);
  });
});

describe("171 W7 — 200-note structure regression set through planNote + bridge", () => {
  it("never sends blank units, keeps index alignment and gives every unit one outcome", async () => {
    const corpus = generateStructureCorpus(107, 200);
    let notesWithBlankUnits = 0;
    let blankUnits = 0;
    let notesWithWhitespaceOnlyUnit = 0;

    for (const note of corpus) {
      const plan = planNote(note.source);
      const inputs = plan.items.map((item) => item.protectedText);
      const blankIndexes = inputs
        .map((input, index) => (input.trim().length === 0 ? index : -1))
        .filter((index) => index >= 0);
      if (blankIndexes.length > 0) notesWithBlankUnits += 1;
      blankUnits += blankIndexes.length;
      if (blankIndexes.some((index) => inputs[index].length > 0)) notesWithWhitespaceOnlyUnit += 1;

      const calls: string[][] = [];
      const outcomes: UnitOutcomeRecord[] = [];
      const bridge = makeBridge(recordingGoogle(calls, (text) => `T:${text}`));
      const results = await bridge.translateTexts(inputs, {
        onUnitResult: (index, result) => outcomes.push({ index, result }),
      });

      assertNoSilentDegradation(results, inputs, {
        httpStatus: 200,
        requestUnits: calls,
        failedUnits: 0,
        unitOutcomes: outcomes,
        label: `structure note ${note.id}`,
      });
      // The request payload equals the non-blank inputs in order (index alignment).
      expect(calls.flat(), `request payload for ${note.id}`).toEqual(
        inputs.filter((input) => input.trim().length > 0)
      );
      inputs.forEach((input, index) => {
        if (input.trim().length === 0) {
          expect(results[index], `blank unit ${index} of ${note.id}`).toEqual({
            ok: true,
            text: input,
            passthrough: true,
          });
          expect(classifyOutcome(results[index])).toBe("passthrough");
        } else {
          expect(results[index].ok).toBe(true);
          expect(results[index].text).toBe(`T:${input}`);
          expect(classifyOutcome(results[index])).toBe("translated");
        }
      });

      // Literal ⟦DT:n⟧ / ⟦GT:n⟧ marker notes are for bridge preservation only:
      // planNote does not register literal markers as inline placeholders.
      if (note.kinds.includes("protection-markers")) {
        expect(inputs.some((input) => input.includes("⟦DT:1⟧") && input.includes("⟦GT:2⟧"))).toBe(true);
        continue;
      }
      // The full-note restore path accepts the blank passthrough unit without
      // voiding the surrounding segment (placeholders stay balanced).
      const applied = applyResults(plan, results);
      expect(applied.failedTexts, `applyResults failedTexts for ${note.id}`).toBe(0);
      expect(applied.failedSegments, `applyResults failedSegments for ${note.id}`).toBe(0);
    }

    expect(notesWithBlankUnits).toBeGreaterThanOrEqual(20);
    expect(blankUnits).toBeGreaterThanOrEqual(notesWithBlankUnits);
    expect(notesWithWhitespaceOnlyUnit).toBeGreaterThanOrEqual(20);
  });

  it("negative control: pure zh-CN -> zh-CN passthrough is not flagged by the semantic oracle", async () => {
    const note = [
      "# 纯目标语言笔记",
      "",
      "第一段已经是目标语言的文字，不需要翻译。",
      "",
      "第二段同样已经是目标语言的文字。",
      "",
    ].join("\n");
    const plan = planNote(note);
    const inputs = plan.items.map((item) => item.protectedText);
    expect(inputs.length).toBeGreaterThan(0);
    const calls: string[][] = [];
    // Real Google echoes an all-target-language batch verbatim; the bridge
    // turns each unchanged reply into an explicit passthrough.
    const bridge = makeBridge(recordingGoogle(calls, (text) => text));
    const results = await bridge.translateTexts(inputs);

    assertCompleteness(results, inputs, { failedUnits: 0, label: "zh-CN negative control" });
    assertBlankUnitsLocalPassthroughThroughBridge(results, inputs);
    results.forEach((result, index) => {
      expect(result.ok, `unit ${index}`).toBe(true);
      expect(result.passthrough, `unit ${index}`).toBe(true);
      expect(result.text).toBe(inputs[index]);
    });
    // Negative control for the semantic oracle: legit passthrough must pass.
    expect(() => assertNonVerbatim(results, inputs, "zh-CN negative control")).not.toThrow();
    expect(() =>
      assertPassthroughExplained(
        results,
        inputs,
        inputs.map((_input, index) => index),
        "zh-CN negative control"
      )
    ).not.toThrow();
    assertNoBlankRequests(calls, "zh-CN negative control requests");
  });
});

function assertBlankUnitsLocalPassthroughThroughBridge(
  results: Array<{ ok: boolean; text?: string; passthrough?: boolean }>,
  inputs: string[]
): void {
  expect(results).toHaveLength(inputs.length);
  expect(inputs.some((input) => input.trim().length === 0)).toBe(false);
}
