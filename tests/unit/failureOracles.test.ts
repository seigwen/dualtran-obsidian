/**
 * 171 W8 (DUAA-107) — I7–I10 oracle unit tests.
 *
 * Positive and negative controls for the completeness / no-silent-degradation /
 * failure-is-loud / partial-failure-explained invariants. The negative controls
 * pin what the old 5c1836b behaviour looked like so a future regression cannot
 * pass silently.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { createBridge } from "../../src/bridge";
import { coreNamespace } from "../../src/coreAdapter";
import { ReadingCache, ReadingTranslator, hashText, type CacheAdapter } from "../../src/readingCore";
import { ReadingView, type ReadingHost } from "../../src/readingMode";
import { buildGoogleReply } from "../../e2e/mitm-proxy-lib.mjs";
import {
  assertBlankUnitsLocalPassthrough,
  assertCompleteness,
  assertFailureIsLoud,
  assertGoogle200HasNoFailures,
  assertNoBlankRequests,
  assertNoSilentDegradation,
  assertPartialFailureExplained,
  assertSuccessIsQuiet,
  assertTargetLanguagePassthrough,
  classifyOutcome,
} from "../helpers/translationInvariants";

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

beforeAll(() => {
  (globalThis as unknown as { document: unknown }).document = {
    querySelectorAll() {
      return [];
    },
  };
});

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

const SOURCE = "Alpha paragraph.\n\nBeta paragraph.";
const RATE_LIMIT = "Google translation failed: HTTP 429 Too Many Requests";

function makeHost(overrides: {
  source: string;
  notices: string[];
  errors: string[];
}): ReadingHost {
  const view = { file: { path: "failure.md" }, getMode: () => "preview" };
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

function fallbacksBlockedOf(view: ReadingView): boolean {
  return (view as unknown as { fallbacksBlocked: boolean }).fallbacksBlocked;
}

describe("I7 — completeness oracle", () => {
  it("accepts an aligned array with one definitive outcome per unit", () => {
    const inputs = ["A.", "", "B."];
    const results = [
      { ok: true, text: "译:A." },
      { ok: true, text: "", passthrough: true },
      { ok: false, text: "B.", error: RATE_LIMIT },
    ];
    expect(() =>
      assertCompleteness(results, inputs, { failedUnits: 1, label: "positive" })
    ).not.toThrow();
    expect(results.map(classifyOutcome)).toEqual(["translated", "passthrough", "error"]);
  });

  it("catches a truncated batch (silent loss of tail units)", () => {
    const inputs = ["A.", "", "B.", "C."];
    const truncated = [
      { ok: true, text: "译文" },
      { ok: true, text: "" },
      { ok: true, text: "译文" },
    ];
    expect(() => assertCompleteness(truncated, inputs)).toThrow(/expected 4 result/);
  });

  it("catches an ok:true array shorter than the input even when the caller labels it ok", () => {
    const inputs = ["A.", "B."];
    const truncatedOk = [{ ok: true, text: "译:A." }];
    expect(() => assertCompleteness(truncatedOk, inputs, { failedUnits: 0 })).toThrow(/I7 completeness/);
  });

  it("catches a missing slot, a failure without a reason and a failedUnits mismatch", () => {
    const inputs = ["A.", "B."];
    expect(() => assertCompleteness([{ ok: true, text: "译:A." }, undefined], inputs)).toThrow(
      /no definitive outcome/
    );
    expect(() =>
      assertCompleteness([{ ok: true, text: "译:A." }, { ok: false, text: "B.", error: "" }], inputs)
    ).toThrow(/without a reason/);
    expect(() =>
      assertCompleteness(
        [{ ok: true, text: "译:A." }, { ok: false, text: "B.", error: RATE_LIMIT }],
        inputs,
        { failedUnits: 0 }
      )
    ).toThrow(/failedUnits=0 does not match 1/);
  });

  it("checks per-unit callbacks fire once per index and agree with the final outcome", () => {
    const inputs = ["A.", "B."];
    const results = [
      { ok: true, text: "译:A." },
      { ok: true, text: "B.", passthrough: true },
    ];
    expect(() =>
      assertCompleteness(results, inputs, {
        unitOutcomes: [
          { index: 0, result: results[0] },
          { index: 1, result: results[1] },
        ],
      })
    ).not.toThrow();
    expect(() =>
      assertCompleteness(results, inputs, {
        unitOutcomes: [
          { index: 0, result: results[0] },
          { index: 0, result: results[0] },
          { index: 1, result: results[1] },
        ],
      })
    ).toThrow(/more than one outcome/);
    expect(() =>
      assertCompleteness(results, inputs, {
        unitOutcomes: [{ index: 0, result: results[0] }],
      })
    ).toThrow(/never reported an outcome/);
    expect(() =>
      assertCompleteness(results, inputs, {
        unitOutcomes: [
          { index: 0, result: { ok: false, text: "A.", error: RATE_LIMIT } },
          { index: 1, result: results[1] },
        ],
      })
    ).toThrow(/disagrees with final outcome/);
  });
});

describe("I8 — no silent degradation oracle", () => {
  it("accepts local blank passthrough with index alignment and clean requests", () => {
    const inputs = ["A.", "", "   ", "B."];
    const results = [
      { ok: true, text: "译:A." },
      { ok: true, text: "", passthrough: true },
      { ok: true, text: "   ", passthrough: true },
      { ok: true, text: "译:B." },
    ];
    const requests = [["A.", "B."]];
    expect(() =>
      assertNoSilentDegradation(results, inputs, {
        httpStatus: 200,
        requestUnits: requests,
        failedUnits: 0,
      })
    ).not.toThrow();
    expect(assertBlankUnitsLocalPassthrough(results, inputs)).toBe(2);
  });

  it("catches a blank unit inside a Google request payload", () => {
    expect(() => assertNoBlankRequests([["A.", "", "B."]])).toThrow(/blank\/whitespace-only/);
    expect(() => assertNoBlankRequests([["A.", "   "]])).toThrow(/blank\/whitespace-only/);
  });

  it("catches a blank unit that was not marked passthrough", () => {
    const inputs = ["", "A."];
    expect(() =>
      assertBlankUnitsLocalPassthrough([{ ok: true, text: "" }, { ok: true, text: "译:A." }], inputs)
    ).toThrow(/passthrough=true/);
  });

  it("catches a non-blank unit failing after HTTP 200 (the 5-newline truncation symptom)", () => {
    const inputs = ["A.", "", "B.", "C."];
    const degraded = [
      { ok: true, text: "译文" },
      { ok: true, text: "", passthrough: true },
      { ok: false, text: "B.", error: "Google returned fewer translations than requested" },
      { ok: false, text: "C.", error: "Google returned fewer translations than requested" },
    ];
    expect(() => assertGoogle200HasNoFailures(degraded, inputs)).toThrow(/failed after HTTP 200/);
    expect(() => assertCompleteness(degraded, inputs, { failedUnits: 2 })).not.toThrow();
  });

  it("replays a blank unit through the real core and keeps aligned outcomes", async () => {
    const calls: string[][] = [];
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      const parsed = new URL(url);
      const form = new URLSearchParams(init?.body || "");
      const bodyQ = form.getAll("q");
      const q = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") || "";
      const units = q.split("\n\n\n");
      calls.push(units);
      const body = buildGoogleReply(units, parsed.searchParams.get("tl") || "", {
        status: 200,
        sl: parsed.searchParams.get("sl") || "auto",
      });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => body,
        json: async () => JSON.parse(body) as unknown,
      };
    };
    // The batch transport returns one aligned item; the core splits the
    // intra-q separators without the legacy five-newline truncation, so the
    // blank unit stays aligned instead of dropping the rest of the batch.
    const raw = await coreNamespace.translateGoogle({
      sourceArray: ["First unit.", "", "After blank unit."],
      sourceLanguage: "auto",
      targetLanguage: "zh-CN",
      cache: null,
      fetchImpl,
    });
    expect(calls).toEqual([["First unit.", "", "After blank unit."]]);
    expect(raw).toEqual(["译文", "", "译文"]);

    // Current behaviour: the bridge filters the blank unit before the core, so
    // the same 3 inputs come back as 3 aligned results with a passthrough blank.
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => GOOGLE_SETTINGS as never,
    });
    const inputs = ["First unit.", "", "After blank unit."];
    const callsBefore = calls.length;
    const results = await bridge.translateTexts(inputs);
    expect(calls.slice(callsBefore)).toEqual([["First unit.", "After blank unit."]]);
    assertNoSilentDegradation(results, inputs, {
      httpStatus: 200,
      requestUnits: calls.slice(callsBefore),
      failedUnits: 0,
      label: "blank-unit replay",
    });
    expect(results[1]).toEqual({ ok: true, text: "", passthrough: true });
    expect(results.map((result) => result.text)).toEqual(["译文", "", "译文"]);
  });
});

describe("I9 — failure must be loud (ReadingView all-failed run)", () => {
  it("surfaces HTTP 429, suppresses the success notice, keeps map empty, blocks fallbacks", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => texts.map((text) => ({ ok: false, text, error: RATE_LIMIT })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    assertFailureIsLoud(
      {
        errors,
        notices,
        mapSize: view.mapSize,
        fallbacksBlocked: fallbacksBlockedOf(view),
        fallbackRequests: 0,
        cache: { version: 2, entries: {} },
      },
      "HTTP 429",
      "reading all-failed"
    );
    expect(errors[0]).toContain("noticeError");
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(false);
  });

  it("treats a timeout the same way", async () => {
    const timeoutError = "Google translation failed: timeout";
    const translator = new ReadingTranslator({
      translateTexts: async (texts) => texts.map((text) => ({ ok: false, text, error: timeoutError })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    assertFailureIsLoud(
      {
        errors,
        notices,
        mapSize: view.mapSize,
        fallbacksBlocked: fallbacksBlockedOf(view),
      },
      /timeout/i,
      "reading timeout"
    );
  });

  it("negative control: the old 5c1836b observation (no error notice, success notice) is rejected", () => {
    expect(() =>
      assertFailureIsLoud(
        {
          errors: [],
          notices: ['noticeReadingDone:{"COUNT":0}'],
          mapSize: 0,
          fallbacksBlocked: false,
        },
        "HTTP 429",
        "old build"
      )
    ).toThrow(/host.error/);
    expect(() =>
      assertFailureIsLoud(
        {
          errors: ["noticeError: HTTP 429"],
          notices: ['noticeReadingDone:{"COUNT":0}'],
          mapSize: 0,
          fallbacksBlocked: false,
        },
        "HTTP 429",
        "old build"
      )
    ).toThrow(/success notice/);
  });

  it("negative control: a successful run (and target-language passthrough) is quiet", async () => {
    const translator = new ReadingTranslator({
      translateTexts: async (texts) =>
        texts.map((text) => ({ ok: true, text, passthrough: true })),
      targetLanguage: () => "zh-CN",
      cache: new ReadingCache(new MemoryAdapter(), "cache.json"),
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();

    expect(errors).toHaveLength(0);
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(true);
    expect(() => assertSuccessIsQuiet({ errors, notices })).not.toThrow();
    expect(fallbacksBlockedOf(view)).toBe(true); // translated === 0 marks the run as not fully translated
  });

  it("target-language passthrough results are not mistaken for failures", () => {
    const inputs = ["已经是中文的段落。"];
    const results = [{ ok: true, text: inputs[0], passthrough: true }];
    expect(() => assertTargetLanguagePassthrough(results[0], inputs[0])).not.toThrow();
    expect(classifyOutcome(results[0])).toBe("passthrough");
    expect(() => assertCompleteness(results, inputs, { failedUnits: 0 })).not.toThrow();
    expect(() => assertGoogle200HasNoFailures(results, inputs)).not.toThrow();
  });
});

describe("I10 — partial failure must be explainable", () => {
  it("keeps translated work, reports noticePartial with the exact failed count and no verbatim cache", async () => {
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    const translator = new ReadingTranslator({
      translateTexts: async (texts) =>
        texts.map((text, index) =>
          index === 0 ? { ok: true, text: `译:${text}` } : { ok: false, text, error: RATE_LIMIT }
        ),
      targetLanguage: () => "zh-CN",
      cache,
    });
    const notices: string[] = [];
    const errors: string[] = [];
    const view = new ReadingView(makeHost({ source: SOURCE, notices, errors }), translator);

    await view.translateCurrentNote();
    await cache.flush();

    assertPartialFailureExplained({
      errors,
      notices,
      failedCount: 1,
      translated: [
        { source: "Alpha paragraph.", translation: "译:Alpha paragraph." },
      ],
      cache,
      sources: ["Alpha paragraph.", "Beta paragraph."],
      label: "reading partial failure",
    });
    expect(view.mapSize).toBe(1);
    expect(notices.some((text) => text.startsWith("noticeReadingDone"))).toBe(false);
    expect(fallbacksBlockedOf(view)).toBe(true);
  });

  it("rejects a partial failure that hides noticePartial or shows the success notice", () => {
    expect(() =>
      assertPartialFailureExplained({
        errors: ["noticeError"],
        notices: ['noticeReadingDone:{"COUNT":1}'],
        failedCount: 1,
      })
    ).toThrow(/missing noticePartial/);
    expect(() =>
      assertPartialFailureExplained({
        errors: ["noticeError"],
        notices: ["noticePartial:{\"FAILED\":1}", 'noticeReadingDone:{"COUNT":1}'],
        failedCount: 1,
      })
    ).toThrow(/plain success notice/);
  });

  it("rejects a partial failure reporting the wrong failed count, a verbatim translation or poisoned cache", () => {
    expect(() =>
      assertPartialFailureExplained({
        errors: ["noticeError"],
        notices: ['noticePartial:{"FAILED":1}'],
        failedCount: 2,
      })
    ).toThrow(/does not report 2/);
    expect(() =>
      assertPartialFailureExplained({
        errors: ["noticeError"],
        notices: ['noticePartial:{"FAILED":1}'],
        failedCount: 1,
        translated: [{ source: "Alpha paragraph.", translation: "Alpha paragraph." }],
      })
    ).toThrow(/repeats its source/);
    expect(() =>
      assertPartialFailureExplained({
        errors: ["noticeError"],
        notices: ['noticePartial:{"FAILED":1}'],
        failedCount: 1,
        sources: ["Alpha paragraph."],
        cache: {
          version: 2,
          entries: { [hashText("zh-CN\nAlpha paragraph.")]: "Alpha paragraph." },
        },
      })
    ).toThrow(/verbatim/);
  });
});
