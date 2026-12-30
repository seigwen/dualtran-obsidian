/**
 * Reading-mode bilingual translation.
 *
 * Obsidian's reading view virtualizes: only ~10–20 blocks are in the DOM at a
 * time, and DOM siblings injected by a post-processor are discarded. The only
 * stable render path (verified in plan 131) is a data attribute plus CSS
 * This module is deliberately Obsidian-free so the cache and translator stay
 * unit-testable; the post-processor lives in `readingMode.ts`.
 */
import type { TextTranslation } from "./bridge";
import { applyResults, planNote, type NotePlan } from "./noteTranslation";
import { parseNote, protectInline, restoreInline, type Segment } from "./markdown";

export interface CacheAdapter {
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

/** Stable, short, collision-resistant-enough key (FNV-1a + length). */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length.toString(36)}-${(hash >>> 0).toString(36)}`;
}

/** Namespace table-cell keys; a cell can repeat a paragraph's exact text. */
export function tableCellKey(text: string): string {
  return hashText(`table\n${text}`);
}

/** Collapse whitespace so a rendered block and its source segment share a key. */
export function normalizePlain(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** True when a "translation" is just the source text repeated. */
export function isVerbatimTranslation(source: string, translated: string): boolean {
  return normalizePlain(source) === normalizePlain(translated);
}

/**
 * Bumped whenever cache entry semantics change. Version 1 could store verbatim
 * "translations" produced by a mixed-language Google batch, so every older
 * cache file is discarded wholesale on load.
 */
export const READING_CACHE_VERSION = 2;

/**
 * Rendered reading-view blocks expose textContent, not Markdown source. Strip
 * inline syntax so the whole-note map can be keyed by what the DOM actually
 * contains (wikilinks, code, emphasis, images, footnote markers).
 */
export function plainText(text: string): string {
  return normalizePlain(
    text
      .replace(/!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, target: string, alias?: string) => alias || target)
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, target: string, alias?: string) => alias || target)
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`{1,3}([^`]+)`{1,3}/g, "$1")
      .replace(/[*_~]{1,3}/g, "")
      .replace(/<[^>]+>/g, "")
      .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
      .replace(/\[\^[^\]]+\]/g, "")
  );
}

export class ReadingCache {
  private entries = new Map<string, string>();
  private dirty = false;

  constructor(
    private adapter: CacheAdapter,
    private path: string,
    private maxEntries = 5000
  ) {}

  async load(): Promise<void> {
    try {
      if (!(await this.adapter.exists(this.path))) return;
      const raw = await this.adapter.read(this.path);
      const data = JSON.parse(raw) as { version?: unknown; entries?: Record<string, string> };
      if (!data || data.version !== READING_CACHE_VERSION) {
        // A previous cache version can hold verbatim "translations"; drop it.
        this.entries.clear();
        return;
      }
      if (data.entries && typeof data.entries === "object") {
        for (const [key, value] of Object.entries(data.entries)) {
          if (typeof value === "string") this.entries.set(key, value);
        }
      }
    } catch {
      // A corrupt cache is disposable; translation will repopulate it.
      this.entries.clear();
    }
  }

  get(key: string): string | undefined {
    const value = this.entries.get(key);
    if (value === undefined) return undefined;
    // LRU touch.
    this.entries.delete(key);
    this.entries.set(key, value);
    return value;
  }

  set(key: string, value: string): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.dirty = true;
  }

  delete(key: string): void {
    if (this.entries.delete(key)) this.dirty = true;
  }

  get size(): number {
    return this.entries.size;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    const payload = JSON.stringify({ version: READING_CACHE_VERSION, entries: Object.fromEntries(this.entries) });
    await this.adapter.write(this.path, payload);
    this.dirty = false;
  }
}

export interface ReadingTranslatorDeps {
  translateTexts: (
    texts: string[],
    options?: {
      preservePlaceholders?: boolean;
      signal?: AbortSignal;
      onProgress?: (done: number, total: number) => void;
      onUnitResult?: (index: number, result: TextTranslation) => void;
    }
  ) => Promise<TextTranslation[]>;
  targetLanguage: () => string;
  cache: ReadingCache;
  /**
   * Units per translateTexts call. Defaults to READING_CHUNK_SIZE (20) — the
   * Google batch size. The host lifts the cap for the AI engine (plan 177) so
   * the bridge packs by model budget instead of 20 blocks at a time.
   */
  chunkSize?: () => number;
}

export interface ReadingResult {
  map: Map<string, string>;
  translated: number;
  failed: number;
  cacheHits: number;
  total: number;
  /** Units whose final result failed (one failed unit voids its segment). */
  failedUnits?: number;
  /** First engine error message among the failed units, when one was recorded. */
  firstError?: string;
}

const SKIP_KINDS = new Set<Segment["kind"]>([
  "frontmatter",
  "fence",
  "mathBlock",
  "htmlBlock",
  "table",
  "blank",
  "calloutMarker",
]);

/** Long Google notes are sent in batches so completed batches can render. */
export const READING_CHUNK_SIZE = 20;

export class ReadingTranslator {
  constructor(private deps: ReadingTranslatorDeps) {}

  targetLanguage(): string {
    return this.deps.targetLanguage();
  }

  private cacheKey(original: string): string {
    return hashText(`${this.deps.targetLanguage()}\n${original}`);
  }

  /** Restore one segment only when every item has a successful result. */
  private segmentTranslations(
    plan: NotePlan,
    itemIndexes: number[],
    results: Array<TextTranslation | null>
  ): string[] | null {
    const translations: string[] = [];
    for (const itemIndex of itemIndexes) {
      const result = results[itemIndex];
      if (!result || !result.ok) return null;
      const item = plan.items[itemIndex];
      const restored = restoreInline(result.text, item.placeholders);
      if (!restored.ok) return null;
      translations.push(restored.text);
    }
    return translations;
  }

  /** Add one segment's display entries to a reading map. */
  private appendSegmentMap(
    map: Map<string, string>,
    plan: NotePlan,
    segmentIndex: number,
    translations: string[]
  ): void {
    const segment = plan.parsed.segments[segmentIndex];
    if (segment.kind === "table") {
      segment.texts.forEach((text, textIndex) => {
        const translated = translations[textIndex];
        if (!translated) return;
        const plain = plainText(text);
        if (!plain) return;
        const display = plainText(translated).trim();
        if (!display) return;
        // A verbatim "translation" is not a translation: show nothing.
        if (isVerbatimTranslation(plain, display)) return;
        map.set(tableCellKey(normalizePlain(plain)), display);
      });
      return;
    }
    if (SKIP_KINDS.has(segment.kind) || translations.length === 0) return;
    const display = translations.join("\n").trim();
    if (!display) return;
    const plain = segment.texts.map((text) => plainText(text)).join(" ");
    if (isVerbatimTranslation(plain, plainText(display))) return;
    map.set(hashText(normalizePlain(plain)), display);
  }

  /** Translate a whole note, reusing the persistent cache per source unit. */
  async translate(
    source: string,
    options: {
      signal?: AbortSignal;
      onProgress?: (done: number, total: number) => void;
      /** Called with completed segments while the rest of the note is in flight. */
      onPartial?: (map: Map<string, string>, done: number, total: number) => void;
    } = {}
  ): Promise<ReadingResult> {
    const plan = planNote(source);
    const results: Array<TextTranslation | null> = plan.items.map(() => null);
    const pending: Array<{ index: number; item: (typeof plan.items)[number]; key: string }> = [];
    const itemsBySegment: number[][] = plan.parsed.segments.map(() => []);
    plan.items.forEach((item, index) => itemsBySegment[item.segmentIndex].push(index));
    const partialMap = new Map<string, string>();
    const completedSegments = new Set<number>();
    let cacheHits = 0;
    const total = plan.items.length;

    const refreshSegment = (segmentIndex: number): void => {
      if (completedSegments.has(segmentIndex)) return;
      const translations = this.segmentTranslations(plan, itemsBySegment[segmentIndex], results);
      if (!translations) return;
      this.appendSegmentMap(partialMap, plan, segmentIndex, translations);
      completedSegments.add(segmentIndex);
    };

    const emitPartial = (): void => {
      const done = results.reduce((count, result) => count + (result === null ? 0 : 1), 0);
      options.onProgress?.(done, total);
      options.onPartial?.(partialMap, done, total);
    };

    plan.items.forEach((item, index) => {
      const key = this.cacheKey(item.original);
      const cached = this.deps.cache.get(key);
      if (cached !== undefined && !isVerbatimTranslation(item.protectedText, cached)) {
        results[index] = { ok: true, text: cached };
        cacheHits += 1;
      } else {
        // A cached verbatim "translation" is poison from an older run: retranslate.
        if (cached !== undefined) this.deps.cache.delete(key);
        pending.push({ index, item, key });
      }
    });

    // Cached segments can show immediately, before any request is made.
    itemsBySegment.forEach((_items, segmentIndex) => refreshSegment(segmentIndex));
    emitPartial();

    const storeResult = (
      entry: { item: (typeof plan.items)[number]; key: string },
      result: TextTranslation
    ): void => {
      if (!result.ok || result.passthrough) return;
      if (isVerbatimTranslation(entry.item.protectedText, result.text)) return;
      this.deps.cache.set(entry.key, result.text);
    };

    const chunkSize = Math.max(1, Math.floor(this.deps.chunkSize?.() ?? READING_CHUNK_SIZE));
    for (let offset = 0; offset < pending.length; offset += chunkSize) {
      if (options.signal?.aborted) break;
      const chunk = pending.slice(offset, offset + chunkSize);
      const translated = await this.deps.translateTexts(
        chunk.map((entry) => entry.item.protectedText),
        {
          preservePlaceholders: true,
          signal: options.signal,
          onUnitResult: (index, result) => {
            // After a cancel, late unit results must not reach the cache or
            // the partial map.
            if (options.signal?.aborted) return;
            const entry = chunk[index];
            if (!entry) return;
            results[entry.index] = result;
            storeResult(entry, result);
            refreshSegment(entry.item.segmentIndex);
            emitPartial();
          },
        }
      );
      if (options.signal?.aborted) break;
      chunk.forEach((entry, index) => {
        if (results[entry.index] !== null) return;
        const result = translated[index] ?? {
          ok: false,
          text: entry.item.original,
          error: "missing result",
        };
        results[entry.index] = result;
        storeResult(entry, result);
        refreshSegment(entry.item.segmentIndex);
      });
      emitPartial();
    }

    const complete = results.map((result) =>
      result ?? { ok: false, text: "", error: "missing result" }
    );
    const applied = applyResults(plan, complete);
    const map = new Map<string, string>();
    plan.parsed.segments.forEach((segment, index) => {
      const translations = applied.translations[index];
      if (translations) this.appendSegmentMap(map, plan, index, translations);
    });
    const firstFailure = complete.find((result) => !result.ok);

    return {
      map,
      translated: map.size,
      failed: applied.failedSegments,
      failedUnits: applied.failedTexts,
      firstError: firstFailure?.error,
      cacheHits,
      total,
    };
  }

  /**
   * Fallback for a rendered block whose source text did not match a whole-note
   * segment (lists/quotes often report the whole block). Translate it on demand.
   */
  async translateRaw(raw: string, signal?: AbortSignal): Promise<string | null> {
    const parsed = parseNote(raw);
    const segments = parsed.segments.filter(
      (segment) => segment.texts.length > 0 && !SKIP_KINDS.has(segment.kind)
    );
    if (segments.length === 0) return null;
    const texts = segments.flatMap((segment) => segment.texts);
    const protectedTexts = texts.map((text) => protectInline(text));
    const results = await this.deps.translateTexts(
      protectedTexts.map((entry) => entry.text),
      { preservePlaceholders: true, signal }
    );
    const restored: string[] = [];
    for (let index = 0; index < results.length; index += 1) {
      if (!results[index]?.ok) return null;
      const restoredText = restoreInline(results[index].text, protectedTexts[index].placeholders);
      if (!restoredText.ok) return null;
      restored.push(restoredText.text);
    }
    const display = restored.join("\n").trim();
    if (!display) return null;
    // Never surface a verbatim "translation" on a rendered block.
    if (isVerbatimTranslation(texts.join("\n").trim(), display)) return null;
    return display;
  }
}
