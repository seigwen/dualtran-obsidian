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
import { applyResults, planNote } from "./noteTranslation";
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
      const data = JSON.parse(raw) as { entries?: Record<string, string> };
      if (data && data.entries && typeof data.entries === "object") {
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

  get size(): number {
    return this.entries.size;
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    const payload = JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) });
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
    }
  ) => Promise<TextTranslation[]>;
  targetLanguage: () => string;
  cache: ReadingCache;
}

export interface ReadingResult {
  map: Map<string, string>;
  translated: number;
  failed: number;
  cacheHits: number;
  total: number;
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

export class ReadingTranslator {
  constructor(private deps: ReadingTranslatorDeps) {}

  targetLanguage(): string {
    return this.deps.targetLanguage();
  }

  private cacheKey(original: string): string {
    return hashText(`${this.deps.targetLanguage()}\n${original}`);
  }

  /** Translate a whole note, reusing the persistent cache per source unit. */
  async translate(source: string, options: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void } = {}): Promise<ReadingResult> {
    const plan = planNote(source);
    const results: Array<TextTranslation | null> = plan.items.map(() => null);
    const pending: Array<{ index: number; item: (typeof plan.items)[number]; key: string }> = [];
    let cacheHits = 0;

    plan.items.forEach((item, index) => {
      const key = this.cacheKey(item.original);
      const cached = this.deps.cache.get(key);
      if (cached !== undefined) {
        results[index] = { ok: true, text: cached };
        cacheHits += 1;
      } else {
        pending.push({ index, item, key });
      }
    });

    if (pending.length > 0) {
      const translated = await this.deps.translateTexts(
        pending.map((entry) => entry.item.protectedText),
        {
          preservePlaceholders: true,
          signal: options.signal,
          onProgress: (done) => {
            options.onProgress?.(cacheHits + done, plan.items.length);
          },
        }
      );
      pending.forEach((entry, index) => {
        const result = translated[index];
        results[entry.index] = result ?? { ok: false, text: entry.item.original, error: "missing result" };
        if (result?.ok) this.deps.cache.set(entry.key, result.text);
      });
    }

    const complete = results.map((result) => result ?? { ok: false, text: "", error: "missing result" });
    const applied = applyResults(plan, complete);
    const map = new Map<string, string>();
    plan.parsed.segments.forEach((segment, index) => {
      // A table segment carries one translated string per cell. Key each cell
      // by the textContent Obsidian exposes, so the reading-view post-processor
      // can find it without relying on the whole table's section text.
      if (segment.kind === "table") {
        const translation = applied.translations[index];
        if (!translation) return;
        segment.texts.forEach((text, textIndex) => {
          const translated = translation[textIndex];
          if (!translated) return;
          const plain = plainText(text);
          if (!plain) return;
          const display = plainText(translated).trim();
          if (display) map.set(tableCellKey(normalizePlain(plain)), display);
        });
        return;
      }
      if (SKIP_KINDS.has(segment.kind) || segment.texts.length === 0) return;
      const translation = applied.translations[index];
      if (!translation || translation.length === 0) return;
      const display = translation.join("\n").trim();
      if (!display) return;
      const plain = segment.texts.map((text) => plainText(text)).join(" ");
      map.set(hashText(normalizePlain(plain)), display);
    });

    return {
      map,
      translated: map.size,
      failed: applied.failedSegments,
      cacheHits,
      total: plan.items.length,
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
    return restored.join("\n").trim() || null;
  }
}

