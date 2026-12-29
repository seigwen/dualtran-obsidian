/**
 * 171 W7 / W9 (DUAA-107) — frozen-corpus replay through the real vendored core
 * and the faithful mock reply builder.
 *
 * RED evidence for 5c1836b: the frozen 01-table-callout.md note contains one
 * empty `>` line (blank plan unit). Sending the blank unit reproduces the
 * five-newline truncation in the real core (a 3-unit batch comes back as one
 * translation). On 1321188+ the bridge filters the blank unit locally, every
 * request carries only non-blank units, and all 33 plan units keep an aligned
 * outcome.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createBridge, type FetchLike } from "../../src/bridge";
import { coreNamespace } from "../../src/coreAdapter";
import { applyResults, planNote } from "../../src/noteTranslation";
import { buildGoogleReply } from "../../e2e/mitm-proxy-lib.mjs";
import {
  assertCompleteness,
  assertNoBlankRequests,
  assertNoSilentDegradation,
  assertNonVerbatim,
} from "../helpers/translationInvariants";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = path.resolve(HERE, "../fixtures/user-notes");
const GUIDE_01 = path.join(CORPUS_DIR, "GuideTest", "01-table-callout.md");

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

function mockGoogleFetch(calls: string[][]): FetchLike {
  return async (url: string, init) => {
    const parsed = new URL(url);
    const form = new URLSearchParams(init?.body || "");
    const bodyQ = form.getAll("q");
    const q = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") || "";
    const units = q.split("\n\n\n");
    const tl = parsed.searchParams.get("tl") || "";
    calls.push(units);
    const body = buildGoogleReply(units, tl, { status: 200, verbatim: false, sl: parsed.searchParams.get("sl") || "auto" });
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      text: async () => body,
      json: async () => JSON.parse(body) as unknown,
    };
  };
}

describe("171 W7/W9 — frozen 01-table-callout.md replay through the real core", () => {
  const source = fs.readFileSync(GUIDE_01, "utf8");
  const plan = planNote(source);
  const inputs = plan.items.map((item) => item.protectedText);

  it("the incident note has 33 plan units, 15 table cells and exactly one blank unit", () => {
    expect(inputs).toHaveLength(33);
    expect(plan.parsed.segments.filter((segment) => segment.kind === "table").flatMap((s) => s.texts)).toHaveLength(15);
    const blanks = inputs.filter((input) => input.trim().length === 0);
    expect(blanks).toEqual([""]);
  });

  it("reproduces the 5-newline truncation when a blank unit reaches the core (RED shape)", async () => {
    const calls: string[][] = [];
    const raw = await coreNamespace.translateGoogle({
      sourceArray: ["First unit.", "", "After blank unit."],
      sourceLanguage: "auto",
      targetLanguage: "zh-CN",
      cache: null,
      fetchImpl: mockGoogleFetch(calls),
    });
    expect(calls).toEqual([["First unit.", "", "After blank unit."]]);
    // The batch parser returns aligned items and does not run the legacy
    // five-newline cross-request split, so the blank piece stays aligned.
    expect(raw).toEqual(["译文", "", "译文"]);
  });

  it("bridge sends only non-blank units for the frozen note and returns 33 aligned outcomes", async () => {
    const calls: string[][] = [];
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: mockGoogleFetch(calls),
      getSettings: () => GOOGLE_SETTINGS as never,
    });
    const outcomes: Array<{ index: number; result: { ok: boolean; text: string; passthrough?: boolean } }> = [];
    const results = await bridge.translateTexts(inputs, {
      onUnitResult: (index, result) => outcomes.push({ index, result }),
    });

    assertNoBlankRequests(calls, "frozen guide-01 replay");
    assertNoSilentDegradation(results, inputs, {
      httpStatus: 200,
      requestUnits: calls,
      failedUnits: 0,
      unitOutcomes: outcomes,
      label: "frozen guide-01 replay",
    });
    const blankIndex = inputs.findIndex((input) => input.trim().length === 0);
    expect(results[blankIndex]).toEqual({ ok: true, text: "", passthrough: true });
    expect(results.every((result) => result.ok)).toBe(true);
    // The request payload covers every non-blank unit exactly once in order.
    expect(calls.flat()).toEqual(inputs.filter((input) => input.trim().length > 0));
    // Chunk 1 has 20 non-blank units; chunk 2 has 13 plan units of which one is
    // blank -> 12 non-blank units.
    expect(calls.map((units) => units.length)).toEqual([20, 12]);

    // Semantic oracle on the real note: every non-blank translation differs
    // from its source (the mock's 译文 + token output is not verbatim).
    const nonBlankResults = results.filter((_result, index) => index !== blankIndex);
    const nonBlankInputs = inputs.filter((_input, index) => index !== blankIndex);
    assertNonVerbatim(nonBlankResults, nonBlankInputs, "frozen guide-01 semantic");
    expect(applyResults(plan, results).failedTexts).toBe(0);
    expect(applyResults(plan, results).failedSegments).toBe(0);
  });
});
