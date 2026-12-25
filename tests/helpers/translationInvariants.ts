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
