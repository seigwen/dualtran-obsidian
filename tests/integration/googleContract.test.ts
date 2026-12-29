/**
 * Recorded-contract replay for translate_a/t client=dict-chrome-ex (W1 / DUAA-96;
 * batch transport switch 2026-12).
 *
 * Every fixture under tests/fixtures/google-contract/ is one real request's raw
 * response body captured on the home node, plus its request summary. The fake
 * fetch matches on the exact request signature (sl + tl + q): an unrecorded
 * request fails with `contract gap: <signature>` instead of silently falling
 * back to a universal "译文" mock.
 *
 * These tests are the RED→GREEN guard for DUAA-86: on f46ae53 the mixed batch
 * echo is accepted as a successful translation; on 5c1836b it is retried unit
 * by unit and the Chinese unit is reported as passthrough.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createBridge, type FetchLike, type FetchResponseLike } from "../../src/bridge";
import { coreNamespace } from "../../src/coreAdapter";
import { applyResults, planNote } from "../../src/noteTranslation";
import { buildOutput } from "../../src/noteOutput";
import {
  ReadingCache,
  ReadingTranslator,
  type CacheAdapter,
} from "../../src/readingCore";
import {
  assertBilingualLoopback,
  assertCacheClean,
  assertDirectionalTranslation,
  assertNonVerbatim,
  assertPassthroughExplained,
  assertReadingCacheVersion,
  assertTargetLanguagePassthrough,
} from "../helpers/translationInvariants";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = path.resolve(HERE, "../fixtures/google-contract");
const POISONED_CACHE = path.resolve(HERE, "../fixtures/poisoned-v1-cache.json");

interface ContractFixture {
  formatVersion: number;
  id: string;
  category: string;
  description: string;
  request: {
    method: string;
    url: string;
    params: { client: string; sl: string; tl: string; dt?: string };
    units: string[];
    q: string;
    body?: string;
  };
  response: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: string;
  };
  captured: { at: string; node: string; egress?: string; note: string };
}

function loadFixtures(): ContractFixture[] {
  return fs
    .readdirSync(CONTRACT_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, name), "utf8")) as ContractFixture)
    .filter((fixture) => fixture.formatVersion === 2);
}

const FIXTURES = loadFixtures();

function fixture(id: string): ContractFixture {
  const match = FIXTURES.find((item) => item.id === id);
  if (!match) throw new Error(`missing contract fixture: ${id}`);
  return match;
}

/** Raw translated text from a translate_a/t fixture body (no core import needed). */
function translatedTextOf(fixtureItem: ContractFixture): string {
  const parsed = JSON.parse(fixtureItem.response.body) as unknown;
  if (!Array.isArray(parsed)) return "";
  return parsed
    .map((item) => (Array.isArray(item) ? String(item[0] ?? "") : typeof item === "string" ? item : ""))
    .join("\n\n\n");
}

function responseFromFixture(fixtureItem: ContractFixture): FetchResponseLike {
  const { status, statusText, body } = fixtureItem.response;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    text: async () => body,
    json: async () => JSON.parse(body) as unknown,
  };
}

interface ReplayCall {
  signature: string;
  sl: string;
  tl: string;
  q: string;
  units: string[];
}

interface ReplayFetch {
  fetchImpl: FetchLike;
  calls: ReplayCall[];
  gaps: string[];
}

export function requestSignature(sl: string, tl: string, q: string): string {
  const units = q.split("\n\n\n").length;
  return `sl=${sl}&tl=${tl}&units=${units}&q=${encodeURIComponent(q.slice(0, 60))}`;
}

function createReplayFetch(fixtures: ContractFixture[]): ReplayFetch {
  const calls: ReplayCall[] = [];
  const gaps: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    const sl = parsed.searchParams.get("sl") || "";
    const tl = parsed.searchParams.get("tl") || "";
    const form = new URLSearchParams(init?.body || "");
    const bodyQ = form.getAll("q");
    const q = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") || "";
    const signature = requestSignature(sl, tl, q);
    calls.push({ signature, sl, tl, q, units: q.split("\n\n\n") });
    const match = fixtures.find(
      (item) => item.request.params.sl === sl && item.request.params.tl === tl && item.request.q === q
    );
    if (!match) {
      gaps.push(signature);
      throw new Error(`contract gap: ${signature}`);
    }
    return responseFromFixture(match);
  };
  return { fetchImpl, calls, gaps };
}

function googleSettings(targetLanguage: string) {
  return {
    engine: "google" as const,
    sourceLanguage: "auto",
    targetLanguage,
    aiProvider: "",
    aiApiKey: "",
    aiModel: "",
    aiReasoningDepth: "__lowest__",
    aiBaseUrl: "",
    aiEndpointStale: false,
    uiLang: "",
    noteOutputMode: "bilingual" as const,
    translateFileName: true,
    addBacklink: true,
    firstRunDone: true,
    firstRunSkips: 0,
    glossary: [],
  };
}

class MemoryAdapter implements CacheAdapter {
  files = new Map<string, string>();
  async read(file: string): Promise<string> {
    const value = this.files.get(file);
    if (value === undefined) throw new Error("not found");
    return value;
  }
  async write(file: string, data: string): Promise<void> {
    this.files.set(file, data);
  }
  async exists(file: string): Promise<boolean> {
    return this.files.has(file);
  }
}

describe("recorded Google contract — fixture set", () => {
  it("covers the eight W1 behaviour classes with real response bodies and capture metadata", () => {
    const categories = new Set(FIXTURES.map((item) => item.category));
    for (const required of [
      "english-normal",
      "mixed-verbatim-batch",
      "target-language-echo",
      "variant-conversion",
      "direction-symmetry",
      "marker-preservation",
      "http-error",
      "long-single",
    ]) {
      expect(categories.has(required), `missing contract category: ${required}`).toBe(true);
    }
    for (const item of FIXTURES) {
      expect(item.formatVersion).toBe(2);
      expect(item.request.method).toBe("POST");
      expect(item.captured.node.length).toBeGreaterThan(0);
      expect(Number.isNaN(Date.parse(item.captured.at))).toBe(false);
      expect(typeof item.response.body).toBe("string");
      if (item.category !== "http-error") {
        // Every normal fixture is a real translate_a/t batch POST.
        expect(item.request.url.endsWith("/translate_a/t")).toBe(true);
        expect(item.request.params.client).toBe("dict-chrome-ex");
        expect(item.request.params.sl).toBe("auto");
      }
    }
    expect(fixture("http-429-probe").request.url).toBe("https://translate.googleapis.com/translate_a/t");
    expect(fixture("http-503-probe").response.status).toBe(503);
  });
});

describe("Google mixed-language batch contract (DUAA-86)", () => {
  it("retries the verbatim batch unit by unit and translates the English units", async () => {
    const mixed = fixture("mixed-three-units-zh-cn");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });

    const sources = mixed.request.units;
    const results = await bridge.translateTexts(sources);

    expect(replay.gaps).toEqual([]);
    const expectedEn0 = translatedTextOf(fixture("unit-single-dualtran-test-zh-cn"));
    const expectedEn1 = translatedTextOf(fixture("unit-single-en-fox-zh-cn"));
    expect(results.map((result) => result.text)).toEqual([expectedEn0, expectedEn1, sources[2]]);
    expect(results.map((result) => result.passthrough)).toEqual([undefined, undefined, true]);
    // 1 verbatim batch + 3 single-unit retries.
    expect(replay.calls.map((call) => call.units.length)).toEqual([3, 1, 1, 1]);
    expect(replay.calls[0].units).toEqual(sources);
    expect(replay.calls[0].tl).toBe("zh-CN");

    assertNonVerbatim(results, sources, "contract mixed batch");
    assertPassthroughExplained(results, sources, [2], "contract mixed batch");
    assertDirectionalTranslation(results[0], sources[0], "latin-to-cjk", "contract mixed batch");
    assertDirectionalTranslation(results[1], sources[1], "latin-to-cjk", "contract mixed batch");
    assertTargetLanguagePassthrough(results[2], sources[2], "contract mixed batch");
  });

  it("pure target-language batch: passthrough is explicable, never a fake translation", async () => {
    const echo = fixture("zh-cn-two-units-zh-cn");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });

    const sources = echo.request.units;
    const results = await bridge.translateTexts(sources);

    expect(replay.gaps).toEqual([]);
    // The batch of 2 is echoed, then at least one single-unit retry is sent
    // (the core memo may already hold the other unit from an earlier test).
    expect(replay.calls[0].units).toEqual(sources);
    expect(replay.calls[0].tl).toBe("zh-CN");
    expect(replay.calls.length).toBeGreaterThanOrEqual(2);
    expect(replay.calls.slice(1).every((call) => call.units.length === 1)).toBe(true);
    results.forEach((result, index) => {
      assertTargetLanguagePassthrough(result, sources[index], "contract target-language batch");
    });
    // Negative control for I1: passthrough results must NOT trip the non-verbatim oracle.
    assertNonVerbatim(results, sources, "contract target-language batch");
    assertPassthroughExplained(results, sources, [0, 1], "contract target-language batch");
  });
});

describe("Google contract — variant conversion (DUAA-87)", () => {
  it("converts Simplified -> Traditional through the real endpoint request", async () => {
    const variant = fixture("variant-simplified-to-zh-tw");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-TW") as never,
    });

    const sources = variant.request.units;
    const results = await bridge.translateTexts(sources);

    expect(replay.gaps).toEqual([]);
    expect(replay.calls).toHaveLength(1);
    expect(replay.calls[0].tl).toBe("zh-TW");
    expect(replay.calls[0].units).toEqual(["电话", "我的电话坏了。"]);
    expect(results.map((result) => result.text)).toEqual(["電話", "我的電話壞了。"]);
    expect(results.every((result) => result.ok && result.passthrough === undefined)).toBe(true);
    assertNonVerbatim(results, sources, "contract variant zh-TW");
    assertPassthroughExplained(results, sources, [], "contract variant zh-TW");
  });

  it("converts Traditional -> Simplified through the real endpoint request", async () => {
    const variant = fixture("variant-traditional-to-zh-cn");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });

    const sources = variant.request.units;
    const results = await bridge.translateTexts(sources);

    expect(replay.gaps).toEqual([]);
    expect(replay.calls).toHaveLength(1);
    expect(replay.calls[0].tl).toBe("zh-CN");
    expect(results.map((result) => result.text)).toEqual(["电话", "我的电话坏了。"]);
    expect(results.every((result) => result.ok && result.passthrough === undefined)).toBe(true);
    assertNonVerbatim(results, sources, "contract variant zh-CN");
    assertPassthroughExplained(results, sources, [], "contract variant zh-CN");
  });
});

describe("Google contract — direction symmetry, markers, long paragraph", () => {
  it("English -> zh-TW is a real translation (Latin source, CJK target)", async () => {
    const item = fixture("en-two-units-zh-tw");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-TW") as never,
    });
    const results = await bridge.translateTexts(item.request.units);
    expect(replay.gaps).toEqual([]);
    expect(replay.calls).toHaveLength(1);
    results.forEach((result, index) => {
      assertDirectionalTranslation(result, item.request.units[index], "latin-to-cjk", "contract en→zh-TW");
    });
    assertNonVerbatim(results, item.request.units, "contract en→zh-TW");
  });

  it("Chinese -> en is a real translation (CJK source, Latin target)", async () => {
    const item = fixture("zh-two-units-en");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("en") as never,
    });
    const results = await bridge.translateTexts(item.request.units);
    expect(replay.gaps).toEqual([]);
    expect(replay.calls).toHaveLength(1);
    results.forEach((result, index) => {
      assertDirectionalTranslation(result, item.request.units[index], "cjk-to-latin", "contract zh→en");
    });
    assertNonVerbatim(results, item.request.units, "contract zh→en");
  });

  it("preserves ⟦DT:n⟧ / ⟦GT:n⟧ protection tokens verbatim", async () => {
    const item = fixture("markers-single-zh-cn");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const [result] = await bridge.translateTexts(item.request.units);
    expect(replay.gaps).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.text).toContain("⟦DT:1⟧");
    expect(result.text).toContain("⟦GT:1⟧");
    expect(result.passthrough).toBeUndefined();
    assertDirectionalTranslation(result, item.request.units[0], "latin-to-cjk", "contract markers");
  });

  it("translates a single long multi-sentence paragraph", async () => {
    const item = fixture("long-single-zh-cn");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const [result] = await bridge.translateTexts(item.request.units);
    expect(replay.gaps).toEqual([]);
    expect(replay.calls).toHaveLength(1);
    expect(result.ok).toBe(true);
    expect(result.text.length).toBeGreaterThan(20);
    assertDirectionalTranslation(result, item.request.units[0], "latin-to-cjk", "contract long paragraph");
  });
});

describe("Google contract — real HTTP error shapes", () => {
  it("http-429-probe replays as a retryable failure, never a success", async () => {
    const item = fixture("http-429-probe");
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings(item.request.params.tl) as never,
      googleRetry: { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => undefined },
    });
    const results = await bridge.translateTexts(item.request.units);
    expect(replay.gaps).toEqual([]);
    expect(item.response.status).toBe(429);
    expect(item.response.body).toContain("automated queries");
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/HTTP 429/);
    expect(results[0].passthrough).toBeUndefined();
    expect(bridge.lastGoogleStats?.requests).toBe(2);
    expect(bridge.lastGoogleStats?.retryableFailures).toBe(2);
    expect(bridge.lastGoogleStats?.retries).toBe(1);
    expect(bridge.lastGoogleStats?.failedUnits).toBe(1);
  });

  it("http-503-probe (real Google 503 HTML page) drives the retryable failure path", async () => {
    const item = fixture("http-503-probe");
    const fetchImpl: FetchLike = async () => responseFromFixture(item);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
      googleRetry: { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => undefined },
    });
    const results = await bridge.translateTexts(["Google 503 contract probe."]);
    expect(item.response.status).toBe(503);
    expect(item.response.body).toContain("Error 503 (Service Unavailable)");
    expect(results).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/HTTP 503/);
    expect(results[0].passthrough).toBeUndefined();
    expect(bridge.lastGoogleStats?.requests).toBe(2);
    expect(bridge.lastGoogleStats?.retryableFailures).toBe(2);
    expect(bridge.lastGoogleStats?.retries).toBe(1);
    expect(bridge.lastGoogleStats?.failedUnits).toBe(1);
  });
});

describe("contract gap — no silent universal mock", () => {
  it("throws and prints `contract gap: <signature>` for an unrecorded request", async () => {
    const replay = createReplayFetch(FIXTURES);
    const url = "https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=zh-CN";
    const body = new URLSearchParams({ q: "An unrecorded sentence that has no fixture." }).toString();
    await expect(replay.fetchImpl(url, { method: "POST", body })).rejects.toThrow(
      /^contract gap: sl=auto&tl=zh-CN&units=1&q=/
    );
    expect(replay.gaps).toHaveLength(1);
    expect(replay.gaps[0]).toContain("sl=auto");
    expect(replay.gaps[0]).toContain("tl=zh-CN");
  });

  it("surfaces the contract gap through the bridge as a failed unit", async () => {
    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const results = await bridge.translateTexts(["An unrecorded sentence that has no fixture."]);
    expect(replay.gaps).toHaveLength(1);
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toContain("contract gap: sl=auto&tl=zh-CN&units=1&q=");
  });
});

describe("v1 poisoned cache + bilingual loopback (I2 / I6)", () => {
  it("discards a real v1 poisoned cache wholesale, then flushes clean v2", async () => {
    const poisoned = JSON.parse(fs.readFileSync(POISONED_CACHE, "utf8")) as {
      payload: { version: number; entries: Record<string, string> };
    };
    const adapter = new MemoryAdapter();
    adapter.files.set("cache.json", JSON.stringify(poisoned.payload));
    const cache = new ReadingCache(adapter, "cache.json");
    await cache.load();
    expect(cache.size).toBe(0);

    const replay = createReplayFetch(FIXTURES);
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl: replay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => bridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });
    const sources = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"];
    const note = sources.join("\n\n");
    const result = await translator.translate(note);

    expect(replay.gaps).toEqual([]);
    expect(result.cacheHits).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.map.size).toBe(2);
    expect(Array.from(result.map.values())).not.toContain(sources[2]);
    await cache.flush();
    const persisted = JSON.parse(adapter.files.get("cache.json") || "{}") as {
      version?: unknown;
      entries?: Record<string, string>;
    };
    assertReadingCacheVersion(persisted, 2, "poisoned v1 cache flush");
    assertCacheClean(persisted, sources, "poisoned v1 cache flush");
    expect(Object.keys(persisted.entries ?? {})).toHaveLength(2);
  });

  it("re-translating a plugin-produced bilingual note translates English and passes Chinese through", async () => {
    const englishSource = "The quick brown fox jumps over the lazy dog.";
    const chineseSource = "敏捷的棕色狐狸跳过了懒狗。";
    const translatedEnglish = translatedTextOf(fixture("unit-single-en-fox-zh-cn"));

    // First pass: the plugin's own whole-note pipeline produces the bilingual note.
    const firstReplay = createReplayFetch(FIXTURES);
    const firstBridge = createBridge({
      core: coreNamespace,
      fetchImpl: firstReplay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const sourceNote = `${englishSource}\n\n${chineseSource}\n`;
    const plan = planNote(sourceNote);
    const firstResults = await firstBridge.translateTexts(plan.items.map((item) => item.protectedText));
    const applied = applyResults(plan, firstResults);
    const built = buildOutput({
      parsed: plan.parsed,
      translations: applied.translations,
      mode: "bilingual",
      sourcePath: "loopback.md",
      sourceName: "loopback",
      targetLanguage: "zh-CN",
      translatedTitle: "Loopback",
      translateFileName: false,
      addBacklink: false,
    });
    expect(firstReplay.gaps).toEqual([]);
    expect(built.content).toContain(englishSource);
    expect(built.content).toContain(translatedEnglish);
    expect(built.content).toContain(chineseSource);

    // Second pass: translate the plugin's own output again through the reading pipeline.
    const secondReplay = createReplayFetch(FIXTURES);
    const secondBridge = createBridge({
      core: coreNamespace,
      fetchImpl: secondReplay.fetchImpl,
      getSettings: () => googleSettings("zh-CN") as never,
    });
    const adapter = new MemoryAdapter();
    const cache = new ReadingCache(adapter, "cache.json");
    await cache.load();
    const translator = new ReadingTranslator({
      translateTexts: (texts, options) => secondBridge.translateTexts(texts, options),
      targetLanguage: () => "zh-CN",
      cache,
    });
    const loop = await translator.translate(built.content);
    await cache.flush();
    const persisted = JSON.parse(adapter.files.get("cache.json") || "{}") as {
      version?: unknown;
      entries?: Record<string, string>;
    };

    expect(secondReplay.gaps).toEqual([]);
    // Batch of 4 echoes and is retried unit by unit (memo may collapse repeats).
    expect(secondReplay.calls[0].units).toHaveLength(4);
    expect(secondReplay.calls.length).toBeGreaterThanOrEqual(2);
    expect(secondReplay.calls.slice(1).every((call) => call.units.length === 1)).toBe(true);
    expect(loop.cacheHits).toBe(0);
    expect(loop.failed).toBe(0);
    assertBilingualLoopback({
      bilingualNote: built.content,
      map: loop.map,
      cache: persisted,
      englishSource,
      chineseSource,
      translatedEnglish,
      label: "contract bilingual loopback",
    });
  });
});
