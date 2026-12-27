/**
 * Test-only semantic invariants for DualTran translation results (W2 / DUAA-96).
 *
 * The 0.16.0 escape (DUAA-86) happened because every assertion in the suite
 * checked structure (attributes, counts, timings) and never asked "is this
 * string actually a translation?". These helpers are that missing oracle:
 * they are imported by unit / integration / contract tests only and are never
 * bundled into the plugin (nothing under src/ imports this file).
 *
 * Deliberately no product-side language detection lives here either: I4 is a
 * weak assertion for KNOWN recorded samples (Latin source → CJK target and
 * vice versa), not a general classifier. A handwritten Simplified/Traditional
 * table was tried in product code and broke real conversions (DUAA-87).
 */
import type { TextTranslation } from "../../src/bridge";
import { hashText, normalizePlain } from "../../src/readingCore";

export interface CachePayloadLike {
  version?: unknown;
  entries?: Record<string, string>;
}

export type TranslationDirection = "latin-to-cjk" | "cjk-to-latin";

function fail(label: string, message: string): never {
  throw new Error(`${label}: ${message}`);
}

/**
 * I1 — 非原样: a successful result must not repeat its source verbatim unless
 * the engine explicitly marked it as passthrough. Applies to both Google and
 * AI paths: neither may silently "translate" by echoing the input.
 */
export function assertNonVerbatim(
  results: TextTranslation[],
  sources: string[],
  label = "I1 non-verbatim"
): void {
  if (results.length !== sources.length) {
    fail(label, `expected ${sources.length} results, got ${results.length}`);
  }
  results.forEach((result, index) => {
    if (!result.ok) return; // a failure is reported as a failure, not as text
    if (result.passthrough === true) return;
    const source = sources[index] ?? "";
    if (normalizePlain(result.text ?? "") === normalizePlain(source)) {
      fail(
        label,
        `result[${index}] repeats its source without passthrough=true: ${JSON.stringify(source)}`
      );
    }
  });
}

/**
 * I3 — passthrough 可解释: only units the recorded contract says should be
 * echoed by the engine may carry passthrough=true, and they must carry it.
 */
export function assertPassthroughExplained(
  results: TextTranslation[],
  sources: string[],
  expectedPassthroughIndexes: number[],
  label = "I3 passthrough explained"
): void {
  if (results.length !== sources.length) {
    fail(label, `expected ${sources.length} results, got ${results.length}`);
  }
  const expected = new Set(expectedPassthroughIndexes);
  results.forEach((result, index) => {
    if (expected.has(index)) {
      if (!result.ok) fail(label, `expected passthrough at [${index}] but result failed: ${result.error}`);
      if (result.passthrough !== true) {
        fail(
          label,
          `expected passthrough at [${index}] (${JSON.stringify(sources[index])}), got ${JSON.stringify(result)}`
        );
      }
    } else if (result.passthrough === true) {
      fail(
        label,
        `unexpected passthrough at [${index}] (${JSON.stringify(sources[index])}); only recorded-contract units may pass through`
      );
    }
  });
}

/** Entries in a persisted reading cache whose value repeats one of the sources. */
export function verbatimCacheEntries(
  payload: CachePayloadLike | null | undefined,
  sources: string[]
): Array<{ key: string; value: string; source: string }> {
  if (!payload || !payload.entries) return [];
  const normalizedSources = sources.map((source) => ({ source, normalized: normalizePlain(source) }));
  const hits: Array<{ key: string; value: string; source: string }> = [];
  for (const [key, value] of Object.entries(payload.entries)) {
    if (typeof value !== "string") continue;
    const normalized = normalizePlain(value);
    const match = normalizedSources.find((entry) => entry.normalized === normalized);
    if (match) hits.push({ key, value, source: match.source });
  }
  return hits;
}

/**
 * I2 — 缓存洁净: no persisted reading-cache entry may hold a verbatim copy of
 * a source text. A poisoned cache was what made the DUAA-86 defect sticky.
 */
export function assertCacheClean(
  payload: CachePayloadLike | null | undefined,
  sources: string[],
  label = "I2 cache clean"
): void {
  const hits = verbatimCacheEntries(payload, sources);
  if (hits.length > 0) {
    fail(label, `cache contains verbatim value(s): ${JSON.stringify(hits)}`);
  }
}

/** Reading cache files are always written at the current semantic version. */
export function assertReadingCacheVersion(
  payload: CachePayloadLike | null | undefined,
  version = 2,
  label = "I2 cache version"
): void {
  if (!payload) fail(label, "cache payload missing");
  if (payload.version !== version) {
    fail(label, `expected version ${version}, got ${JSON.stringify(payload.version)}`);
  }
}

/**
 * I4 — 方向弱断言: for KNOWN recorded samples whose source is Latin text and
 * target is Chinese (or the reverse), the translation differs from the source
 * and carries at least one character of the target script. Never use this as
 * a general language detector — it exists only to keep a recorded sample from
 * being accepted verbatim.
 */
export function assertDirectionalTranslation(
  result: TextTranslation,
  source: string,
  direction: TranslationDirection,
  label = "I4 direction"
): void {
  if (!result.ok) fail(label, `expected a translation, got failure: ${result.error}`);
  const translation = result.text ?? "";
  if (normalizePlain(translation) === normalizePlain(source)) {
    fail(label, `translation equals source: ${JSON.stringify(source)}`);
  }
  if (direction === "latin-to-cjk") {
    if (!/[\u4e00-\u9fff]/.test(translation)) {
      fail(label, `expected CJK target text, got ${JSON.stringify(translation)}`);
    }
  } else if (!/[A-Za-z]/.test(translation)) {
    fail(label, `expected Latin target text, got ${JSON.stringify(translation)}`);
  }
}

/**
 * I5 — 反向不变量: text that is already in the target language must come back
 * unchanged and explicitly marked passthrough (no over-translation, no fake
 * "translation" that equals the source without the flag).
 */
export function assertTargetLanguagePassthrough(
  result: TextTranslation,
  source: string,
  label = "I5 target-language passthrough"
): void {
  if (!result.ok) fail(label, `expected passthrough, got failure: ${result.error}`);
  if (result.passthrough !== true) {
    fail(label, `expected passthrough=true for target-language source ${JSON.stringify(source)}, got ${JSON.stringify(result)}`);
  }
  if (normalizePlain(result.text ?? "") !== normalizePlain(source)) {
    fail(label, `passthrough changed the text: ${JSON.stringify(source)} -> ${JSON.stringify(result.text)}`);
  }
}

export interface BilingualLoopbackInput {
  /** Content of a plugin-produced `*.bilingual.md` file. */
  bilingualNote: string;
  /** Reading map returned by translating that note again. */
  map: Map<string, string>;
  /** Persisted reading cache after the loopback run (or null when not persisted). */
  cache: CachePayloadLike | null | undefined;
  /** The English source paragraph inside the bilingual note. */
  englishSource: string;
  /** The Chinese source paragraph inside the bilingual note. */
  chineseSource: string;
  /** Known good translation of the English source (from the recorded contract). */
  translatedEnglish: string;
  label?: string;
}

/**
 * I6 — 回环: translating a plugin-produced bilingual note again must translate
 * its English paragraphs, pass its Chinese paragraphs through, and never write
 * a verbatim Chinese value into the cache.
 */
export function assertBilingualLoopback(input: BilingualLoopbackInput): void {
  const label = input.label ?? "I6 bilingual loopback";
  if (!input.bilingualNote.includes(input.englishSource)) {
    fail(label, "bilingual note does not contain the English source block");
  }
  if (!input.bilingualNote.includes(input.chineseSource)) {
    fail(label, "bilingual note does not contain the Chinese source block");
  }
  const englishKey = hashText(normalizePlain(input.englishSource));
  const englishTranslation = input.map.get(englishKey);
  if (englishTranslation === undefined) {
    fail(label, `English paragraph was not translated on the loopback pass (key ${englishKey})`);
  }
  if (normalizePlain(englishTranslation) === normalizePlain(input.englishSource)) {
    fail(label, "English paragraph came back verbatim on the loopback pass");
  }
  if (normalizePlain(englishTranslation) !== normalizePlain(input.translatedEnglish)) {
    fail(
      label,
      `English paragraph translation drifted: ${JSON.stringify(englishTranslation)} != ${JSON.stringify(input.translatedEnglish)}`
    );
  }
  const chineseKey = hashText(normalizePlain(input.chineseSource));
  if (input.map.has(chineseKey)) {
    fail(label, "Chinese paragraph was inserted into the reading map instead of passing through");
  }
  for (const value of input.map.values()) {
    if (normalizePlain(value) === normalizePlain(input.chineseSource)) {
      fail(label, "Chinese source appeared as a rendered translation entry");
    }
  }
  if (input.cache) {
    assertReadingCacheVersion(input.cache, 2, `${label} cache version`);
    assertCacheClean(input.cache, [input.englishSource, input.chineseSource], `${label} cache clean`);
  }
}

/* --------------------------------------------------------------------------
 * 171 W8 (DUAA-107) — completeness + failure-presentation oracles (I7–I10)
 * ------------------------------------------------------------------------ */

export type UnitOutcome = "translated" | "passthrough" | "error";

/** Classify one engine result into its single definitive outcome. */
export function classifyOutcome(result: TextTranslation | null | undefined): UnitOutcome {
  if (!result || result.ok !== true) return "error";
  return result.passthrough === true ? "passthrough" : "translated";
}

export interface UnitOutcomeRecord {
  index: number;
  result: TextTranslation;
}

export interface CompletenessOptions {
  /** ReadingResult.failedUnits / applied.failedTexts as reported by the caller. */
  failedUnits?: number;
  /** Per-unit callbacks recorded by a test; each index must fire exactly once. */
  unitOutcomes?: UnitOutcomeRecord[];
  label?: string;
}

/**
 * I7 — 完整性: the result array is index-aligned with the input units and every
 * input unit has exactly ONE definitive outcome (translated / passthrough /
 * error). A missing slot (truncated batch, dropped unit, lost tail) is a silent
 * loss and fails the oracle — an "ok" array that is shorter than the input is
 * exactly the 5-newline truncation class of defect.
 */
export function assertCompleteness(
  results: Array<TextTranslation | null | undefined>,
  inputs: string[],
  options: CompletenessOptions = {}
): void {
  const label = options.label ?? "I7 completeness";
  if (!Array.isArray(results)) fail(label, "results is not an array");
  if (results.length !== inputs.length) {
    fail(label, `expected ${inputs.length} result(s) for ${inputs.length} input unit(s), got ${results.length}`);
  }
  let failures = 0;
  results.forEach((result, index) => {
    if (!result || typeof result !== "object" || typeof result.ok !== "boolean") {
      fail(label, `unit[${index}] has no definitive outcome: ${JSON.stringify(result)}`);
    }
    if (result.ok) {
      if (typeof result.text !== "string") {
        fail(label, `unit[${index}] is ok without a string text: ${JSON.stringify(result)}`);
      }
      if (result.passthrough !== undefined && typeof result.passthrough !== "boolean") {
        fail(label, `unit[${index}] has a non-boolean passthrough flag: ${JSON.stringify(result)}`);
      }
    } else {
      failures += 1;
      if (typeof result.error !== "string" || result.error.trim().length === 0) {
        fail(label, `unit[${index}] failed without a reason: ${JSON.stringify(result)}`);
      }
    }
  });
  if (options.failedUnits !== undefined && options.failedUnits !== failures) {
    fail(label, `failedUnits=${options.failedUnits} does not match ${failures} error result(s)`);
  }
  if (options.unitOutcomes) {
    const seen = new Map<number, UnitOutcome>();
    options.unitOutcomes.forEach((entry) => {
      if (seen.has(entry.index)) {
        fail(label, `unit[${entry.index}] reported more than one outcome`);
      }
      seen.set(entry.index, classifyOutcome(entry.result));
    });
    inputs.forEach((_input, index) => {
      if (!seen.has(index)) fail(label, `unit[${index}] never reported an outcome`);
      const finalOutcome = classifyOutcome(results[index]);
      if (seen.get(index) !== finalOutcome) {
        fail(
          label,
          `unit[${index}] callback outcome ${seen.get(index)} disagrees with final outcome ${finalOutcome}`
        );
      }
    });
  }
}

/**
 * I8 (a) — 无静默降级: blank / whitespace-only units are resolved locally as
 * explicit passthrough; they never change text and never fail. Returns the
 * number of blank units observed.
 */
export function assertBlankUnitsLocalPassthrough(
  results: Array<TextTranslation | null | undefined>,
  inputs: string[],
  label = "I8 blank units local passthrough"
): number {
  if (results.length !== inputs.length) {
    fail(label, `expected ${inputs.length} results, got ${results.length}`);
  }
  let blanks = 0;
  inputs.forEach((input, index) => {
    if (input.trim().length > 0) return;
    blanks += 1;
    const result = results[index];
    if (!result || !result.ok) {
      fail(label, `blank unit[${index}] did not resolve ok: ${JSON.stringify(result)}`);
    }
    if (result.passthrough !== true) {
      fail(label, `blank unit[${index}] was not marked passthrough=true: ${JSON.stringify(result)}`);
    }
    if ((result.text ?? "") !== input) {
      fail(
        label,
        `blank unit[${index}] text changed: ${JSON.stringify(input)} -> ${JSON.stringify(result.text)}`
      );
    }
  });
  return blanks;
}

/**
 * I8 (b) — 无静默降级: no engine request payload may carry a blank or
 * whitespace-only unit. `requestUnits` is the array of per-request unit lists
 * captured from the engine (bridge stub / proxy log).
 */
export function assertNoBlankRequests(
  requestUnits: string[][],
  label = "I8 no blank request units"
): void {
  requestUnits.forEach((units, requestIndex) => {
    units.forEach((unit, unitIndex) => {
      if (typeof unit !== "string" || unit.trim().length === 0) {
        fail(
          label,
          `request[${requestIndex}] unit[${unitIndex}] is blank/whitespace-only: ${JSON.stringify(unit)}`
        );
      }
    });
  });
}

/**
 * I8 (c) — 无静默降级: when Google answered HTTP 200, a non-blank unit must not
 * come back ok:false (e.g. "Google returned fewer translations than
 * requested"). Such a failure means the request/response framing lost units.
 */
export function assertGoogle200HasNoFailures(
  results: Array<TextTranslation | null | undefined>,
  inputs: string[],
  label = "I8 Google 200 has no failed non-blank units"
): void {
  if (results.length !== inputs.length) {
    fail(label, `expected ${inputs.length} results, got ${results.length}`);
  }
  results.forEach((result, index) => {
    if (inputs[index].trim().length === 0) return;
    if (!result || result.ok !== true) {
      fail(
        label,
        `non-blank unit[${index}] failed after HTTP 200: ${JSON.stringify({
          input: inputs[index],
          result,
        })}`
      );
    }
  });
}

export interface NoSilentDegradationOptions {
  httpStatus?: number;
  requestUnits?: string[][];
  failedUnits?: number;
  unitOutcomes?: UnitOutcomeRecord[];
  label?: string;
}

/** Convenience wrapper combining the three I8 checks (plus I7 completeness). */
export function assertNoSilentDegradation(
  results: Array<TextTranslation | null | undefined>,
  inputs: string[],
  options: NoSilentDegradationOptions = {}
): void {
  const label = options.label ?? "I8 no silent degradation";
  assertCompleteness(results, inputs, {
    failedUnits: options.failedUnits,
    unitOutcomes: options.unitOutcomes,
    label: `${label} completeness`,
  });
  assertBlankUnitsLocalPassthrough(results, inputs, `${label} blank passthrough`);
  if (options.requestUnits) assertNoBlankRequests(options.requestUnits, `${label} request units`);
  if (options.httpStatus === 200) {
    assertGoogle200HasNoFailures(results, inputs, `${label} HTTP 200`);
  }
}

export interface FailureRunObservation {
  /** host.error() messages (persistent error notices). */
  errors: string[];
  /** host.notice() messages (success / partial / cancel / info notices). */
  notices: string[];
  mapSize: number;
  /**
   * ReadingView.fallbacksBlocked after the failed run settled (DUAA-103). Must
   * be true so ensureRaw/refreshUnmatchedFallbacks cannot fire per-block work.
   */
  fallbacksBlocked: boolean;
  /** Per-block fallback requests observed after the run settled (must be 0). */
  fallbackRequests?: number;
  /** Persisted cache payload after the run (clean start: entries must be empty). */
  cache?: CachePayloadLike | null;
  /** Entries already in the cache before the run (default 0). */
  previousCacheEntries?: number;
  /** True when the caller observed an actual cache file write during the run. */
  cacheWritten?: boolean;
  /** Substring of the localized success notice that must be absent. */
  successNoticeMarker?: string;
  label?: string;
}

/**
 * I9 — 失败必须响亮: a fully failed run (429 / timeout / network) must surface
 * the engine reason via host.error, must NOT show the success notice, must
 * leave the map empty, must persist no cache entry, and must block all
 * per-block fallbacks (DUAA-103).
 */
export function assertFailureIsLoud(
  observation: FailureRunObservation,
  expectedReason: string | RegExp,
  label = "I9 failure is loud"
): void {
  if (!Array.isArray(observation.errors) || observation.errors.length === 0) {
    fail(label, "host.error() was never called for an all-failed run");
  }
  const reasonMatches = observation.errors.some((message) =>
    expectedReason instanceof RegExp ? expectedReason.test(message) : message.includes(expectedReason)
  );
  if (!reasonMatches) {
    fail(
      label,
      `no error notice carries ${String(expectedReason)}: ${JSON.stringify(observation.errors)}`
    );
  }
  const successMarker = observation.successNoticeMarker ?? "noticeReadingDone";
  if (observation.notices.some((text) => text.includes(successMarker))) {
    fail(
      label,
      `success notice (${successMarker}) appeared on an all-failed run: ${JSON.stringify(observation.notices)}`
    );
  }
  if (observation.mapSize !== 0) {
    fail(label, `all-failed run left ${observation.mapSize} map entr(ies)`);
  }
  if (observation.cacheWritten === true) {
    fail(label, "all-failed run wrote the reading cache");
  }
  if (observation.cache) {
    const entries = Object.keys(observation.cache.entries ?? {}).length;
    const previous = observation.previousCacheEntries ?? 0;
    if (entries > previous) {
      fail(label, `all-failed run persisted ${entries - previous} cache entr(ies): ${JSON.stringify(observation.cache)}`);
    }
  }
  if (observation.fallbacksBlocked !== true) {
    fail(
      label,
      `fallbacksBlocked is ${JSON.stringify(observation.fallbacksBlocked)}; a failed run must block per-block fallbacks`
    );
  }
  if (observation.fallbackRequests !== undefined && observation.fallbackRequests !== 0) {
    fail(label, `failed run issued ${observation.fallbackRequests} per-block fallback request(s)`);
  }
}

export interface SuccessQuietObservation {
  errors: string[];
  notices: string[];
  partialNoticeMarker?: string;
  label?: string;
}

/**
 * I9 negative control: a successful run (including one where every unit is
 * legitimate target-language passthrough) must not raise an error notice or a
 * partial-failure notice.
 */
export function assertSuccessIsQuiet(observation: SuccessQuietObservation): void {
  const label = observation.label ?? "I9 success is quiet";
  if (observation.errors.length > 0) {
    fail(label, `successful run raised error notice(s): ${JSON.stringify(observation.errors)}`);
  }
  const partialMarker = observation.partialNoticeMarker ?? "noticePartial";
  if (observation.notices.some((text) => text.includes(partialMarker))) {
    fail(
      label,
      `successful run raised a partial notice (${partialMarker}): ${JSON.stringify(observation.notices)}`
    );
  }
}

export interface PartialFailureObservation {
  errors: string[];
  notices: string[];
  /** Number of failed units/blocks the run must report in noticePartial. */
  failedCount: number;
  /** Translated source -> translation pairs that stayed in the map / DOM. */
  translated?: Array<{ source: string; translation: string }>;
  cache?: CachePayloadLike | null;
  /** Sources checked against the cache (defaults to translated[].source). */
  sources?: string[];
  successNoticeMarker?: string;
  partialNoticeMarker?: string;
  label?: string;
}

/**
 * I10 — 部分失败可解释: a partial failure keeps the successful work, surfaces
 * the engine error, reports the exact failed unit count via noticePartial,
 * never shows the plain success notice, never renders a source as its own
 * translation and never stores a verbatim cache value.
 */
export function assertPartialFailureExplained(observation: PartialFailureObservation): void {
  const label = observation.label ?? "I10 partial failure explained";
  if (observation.errors.length === 0) {
    fail(label, "partial failure did not surface the engine error");
  }
  const partialMarker = observation.partialNoticeMarker ?? "noticePartial";
  const partialNotices = observation.notices.filter((text) => text.includes(partialMarker));
  if (partialNotices.length === 0) {
    fail(label, `missing ${partialMarker} notice: ${JSON.stringify(observation.notices)}`);
  }
  const failedPattern = new RegExp(`(^|[^0-9])${observation.failedCount}([^0-9]|$)`);
  if (!partialNotices.some((text) => failedPattern.test(text))) {
    fail(
      label,
      `${partialMarker} notice does not report ${observation.failedCount} failed unit(s): ${JSON.stringify(partialNotices)}`
    );
  }
  const successMarker = observation.successNoticeMarker ?? "noticeReadingDone";
  if (observation.notices.some((text) => text.includes(successMarker))) {
    fail(
      label,
      `plain success notice (${successMarker}) appeared on a partial failure: ${JSON.stringify(observation.notices)}`
    );
  }
  (observation.translated ?? []).forEach((entry, index) => {
    if (normalizePlain(entry.translation) === normalizePlain(entry.source)) {
      fail(
        label,
        `translated entry[${index}] repeats its source without passthrough=true: ${JSON.stringify(entry)}`
      );
    }
  });
  if (observation.cache) {
    const sources = observation.sources ?? (observation.translated ?? []).map((entry) => entry.source);
    assertCacheClean(observation.cache, sources, `${label} cache clean`);
  }
}
