import { MarkdownView, type App, type MarkdownPostProcessorContext } from "obsidian";
import { hashText, normalizePlain, tableCellKey, type ReadingTranslator } from "./readingCore";
import { PartialCoalescer, type CoalescerStats } from "./readingPerformance";

export { hashText, normalizePlain, plainText, ReadingCache, ReadingTranslator } from "./readingCore";
export type { CacheAdapter, ReadingResult, ReadingTranslatorDeps } from "./readingCore";

export interface ReadingHost {
  app: App;
  t: (key: string, subs?: Record<string, string | number>) => string;
  showLoading: (message: string, abort?: AbortController) => void;
  updateLoading: (message: string) => void;
  hideLoading: () => void;
  notice: (text: string) => void;
  error: (text: string) => void;
  saveReadingCache: () => Promise<void>;
}

/** Owns the active translation map and the Markdown post-processor. */
export class ReadingView {
  private active = false;
  private map = new Map<string, string>();
  private abort: AbortController | null = null;
  private pendingRaw = new Set<string>();
  private generation = 0;
  private partials: PartialCoalescer<{
    run: number;
    progress?: { done: number; total: number };
  }>;
  private domScans = 0;
  private partialEvents = 0;
  private partialFlushes = 0;
  private unmatchedRunning = false;

  constructor(
    private host: ReadingHost,
    private translator: ReadingTranslator
  ) {
    // Coalesce partial updates to one DOM apply per animation frame. A burst
    // of 20 unit results from one Google batch must not run 20 full scans.
    this.partials = new PartialCoalescer((update) => {
      if (!this.active || update.run !== this.generation) return;
      if (this.abort?.signal.aborted) return;
      this.applyToRendered();
      // Blocks recycled in by scrolling may not match a map key; retry them
      // once the run is no longer in flight.
      if (!this.abort) this.refreshUnmatchedFallbacks();
      this.partialFlushes += 1;
      if (update.progress) {
        this.host.updateLoading(
          this.host.t("loadingNoteProgress", {
            DONE: update.progress.done,
            TOTAL: update.progress.total,
          })
        );
      }
    });
  }

  get isActive(): boolean {
    return this.active;
  }

  /** True while a whole-note run is in flight. */
  get isTranslating(): boolean {
    return !!this.abort;
  }

  /** Size of the active translation map (final or partial). */
  get mapSize(): number {
    return this.map.size;
  }

  /**
   * Re-apply the active map when the reading view scrolls recycled blocks in.
   * Obsidian caches blocks rendered before activation with only `data-dualtran-key`
   * and does not run the post-processor again when they re-enter the live DOM.
   * Goes through the coalescer so a fast scroll costs at most one scan per frame.
   */
  handleReadingScroll(): void {
    if (!this.active || this.map.size === 0) return;
    this.partials.push({ run: this.generation });
  }

  /** Per-run counters for the performance baseline / e2e assertions. */
  get renderStats(): {
    domScans: number;
    partialEvents: number;
    partialFlushes: number;
    coalescer: CoalescerStats;
  } {
    return {
      domScans: this.domScans,
      partialEvents: this.partialEvents,
      partialFlushes: this.partialFlushes,
      coalescer: this.partials.stats,
    };
  }

  postProcess(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
    // Obsidian wraps a callout in an .el-div and does not post-process its
    // plain <p> children separately. Mark the callout content blocks here so
    // the title/icon/callout container stay untouched.
    if (el.matches(".callout") || el.querySelector(".callout")) {
      this.postProcessCallout(el);
      return;
    }
    // A table is handled cell by cell; its textContent is the whole table and
    // cannot be keyed as one translation unit. The post-processor may also
    // visit a cell directly, so both entry points are supported.
    if (el.matches("table, .el-table")) {
      this.markTable(el);
      return;
    }
    if (el.matches("th, td")) {
      this.markTableCell(el);
      return;
    }
    if (this.shouldSkip(el)) return;
    const info = ctx.getSectionInfo(el);
    if (!info) return;
    // getSectionInfo reports the whole section, not each .el-p block; key by the
    // rendered text so 30 paragraphs do not collapse onto the same attribute.
    const raw = normalizePlain(el.textContent || "");
    if (!raw || raw.length > 5000) return;
    const key = hashText(raw);
    // Tag every rendered block even before activation: reading view virtualizes,
    // so an already-mounted block never gets a second post-processor pass.
    el.dataset.dualtranKey = key;
    if (!this.active) return;
    const translation = this.map.get(key);
    if (translation) el.dataset.dualtranTr = translation;
    else {
      delete el.dataset.dualtranTr;
      // Do not race the whole-note run; its final applyToRendered covers this.
      if (!this.abort) void this.ensureRaw(raw, key);
    }
  }

  /** Mark every cell once; translation activation updates them in place. */
  private markTable(table: HTMLElement): void {
    table.querySelectorAll<HTMLElement>("th, td").forEach((cell) => this.markTableCell(cell));
  }

  private markTableCell(cell: HTMLElement): void {
    const raw = normalizePlain(cell.textContent || "");
    if (!raw || raw.length > 5000) return;
    const key = tableCellKey(raw);
    cell.dataset.dualtranKey = key;
    if (!this.active) {
      delete cell.dataset.dualtranTr;
      return;
    }
    const translation = this.map.get(key);
    if (translation) cell.dataset.dualtranTr = translation;
    else delete cell.dataset.dualtranTr;
  }

  /** Mark callout content blocks, never the title or the callout container. */
  private postProcessCallout(root: HTMLElement): void {
    root.querySelectorAll<HTMLElement>(".callout-content").forEach((content) => {
      content.querySelectorAll<HTMLElement>("table, .el-table").forEach((table) => this.markTable(table));
      content.querySelectorAll<HTMLElement>("p, li, h1, h2, h3, h4, h5, h6").forEach((block) => {
        if (block.closest("table")) return;
        if (block.closest(".callout-title")) return;
        this.markCalloutBlock(block);
      });
    });
  }

  private markCalloutBlock(el: HTMLElement): void {
    const raw = normalizePlain(el.textContent || "");
    if (!raw || raw.length > 5000) return;
    const target = this.translator.targetLanguage();
    if (target.toLowerCase().startsWith("zh")) {
      const cjk = (raw.match(/[\u4e00-\u9fff]/g) || []).length;
      if (cjk / raw.length > 0.3) return;
    }
    const key = hashText(raw);
    el.dataset.dualtranKey = key;
    if (!this.active) return;
    const translation = this.map.get(key);
    if (translation) el.dataset.dualtranTr = translation;
    else {
      delete el.dataset.dualtranTr;
      // The whole-note map may key callout prose as a quote segment; fall back
      // to on-demand translation when the rendered text differs. pendingRaw
      // prevents duplicate requests while the note run is in flight.
      if (!this.abort) void this.ensureRaw(raw, key);
    }
  }

  /** After the whole-note map settles, try callout blocks whose render key
   * differs from the Markdown quote segment (notably list items). Scope to the
   * active leaf: stale leaves keep old callout nodes and must not add fallback
   * entries to this note's map. */
  private refreshCalloutFallbacks(): void {
    if (!this.active) return;
    document
      .querySelectorAll<HTMLElement>(
        ".workspace-leaf.mod-active .callout-content p, .workspace-leaf.mod-active .callout-content li, .workspace-leaf.mod-active .callout-content h1, .workspace-leaf.mod-active .callout-content h2, .workspace-leaf.mod-active .callout-content h3, .workspace-leaf.mod-active .callout-content h4, .workspace-leaf.mod-active .callout-content h5, .workspace-leaf.mod-active .callout-content h6"
      )
      .forEach((block) => {
        if (!block.dataset.dualtranTr) this.markCalloutBlock(block);
      });
  }

  /** After a fully successful run, retry every rendered block that is still
   * untranslated because its rendered text did not match a map key (inline
   * math renders as glyphs, callout list items lose the `- ` prefix, footnotes
   * add a back-reference glyph). Without this the reading view silently leaves
   * visible source blocks behind even though the provider returned every unit.
   * Not run after a failed run: that would turn one error into a request storm. */
  private refreshUnmatchedFallbacks(): void {
    if (!this.active || this.abort || this.unmatchedRunning) return;
    const blocks = Array.from(
      document.querySelectorAll<HTMLElement>(
        ".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]:not([data-dualtran-tr])"
      )
    );
    if (blocks.length === 0) return;
    this.unmatchedRunning = true;
    void (async () => {
      try {
        // One request at a time: a burst of unmatched blocks must not become a
        // burst of parallel Google requests (the free endpoint 429s on bursts).
        for (const block of blocks) {
          if (!this.active || this.abort) return;
          if (block.matches("th, td") || block.closest("table")) continue;
          if (block.closest(".callout-title")) continue;
          const key = block.dataset.dualtranKey;
          const raw = normalizePlain(block.textContent || "");
          if (!key || !raw || raw.length > 5000) continue;
          await this.ensureRaw(raw, key);
        }
      } finally {
        this.unmatchedRunning = false;
      }
    })();
  }

  private shouldSkip(el: HTMLElement): boolean {
    if (el.matches("pre, .el-pre, table, .el-table, .math, .callout")) return true;
    if (el.closest(".metadata-container, .frontmatter")) return true;
    const text = (el.textContent || "").trim();
    if (text.length < 2) return true;
    // Already in the target language: a cheap CJK ratio check for zh targets.
    const target = this.translator.targetLanguage();
    if (target.toLowerCase().startsWith("zh")) {
      const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
      if (cjk / text.length > 0.3) return true;
    }
    return false;
  }

  private async ensureRaw(raw: string, key: string): Promise<void> {
    if (!this.active || this.map.has(key) || this.pendingRaw.has(key)) return;
    this.pendingRaw.add(key);
    try {
      const translation = await this.translator.translateRaw(raw, this.abort?.signal);
      if (this.active && translation) {
        this.map.set(key, translation);
        this.partials.push({ run: this.generation });
        await this.host.saveReadingCache();
      }
    } catch {
      // A single block failing must not break reading; leave the original.
    } finally {
      this.pendingRaw.delete(key);
    }
  }

  async translateCurrentNote(): Promise<void> {
    const run = ++this.generation;
    const view = this.getReadingView();
    if (!view) {
      this.host.notice(this.host.t("noticeReadingMode"));
      return;
    }
    const file = view.file;
    if (!file) {
      this.host.notice(this.host.t("noticeNoActiveNote"));
      return;
    }
    const source = await this.host.app.vault.read(file);
    // A new translate command or restore may have superseded this run while
    // the note was still loading; it must not activate or touch the new run.
    if (run !== this.generation) return;
    if (!source.trim()) {
      this.host.notice(this.host.t("noticeNoteEmpty"));
      return;
    }
    this.active = true;
    this.map.clear();
    // A new run supersedes any run still in flight: abort it before taking
    // over so the old run stops issuing batches, writes no cache entries and
    // cannot overwrite this run's loading state.
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    const signal = abort.signal;
    this.partials.cancel();
    this.partials.resetStats();
    this.domScans = 0;
    this.partialEvents = 0;
    this.partialFlushes = 0;
    // A cancel must drop any pending coalesced DOM apply immediately.
    signal.addEventListener("abort", () => this.partials.cancel(), { once: true });
    this.applyToRendered();
    this.host.showLoading(this.host.t("loadingReading"), abort);
    let fullyTranslated = false;
    try {
      const result = await this.translator.translate(source, {
        signal,
        onProgress: (done, total) => {
          // A superseded run must not overwrite the newer run's loading text.
          if (run !== this.generation || abort.signal.aborted) return;
          this.host.updateLoading(this.host.t("loadingNoteProgress", { DONE: done, TOTAL: total }));
        },
        onPartial: (partial, done, total) => {
          if (run !== this.generation || !this.active || abort.signal.aborted) return;
          // Assign the map reference immediately (cheap); the DOM scan and
          // loading text are coalesced to at most one apply per frame.
          this.map = partial;
          this.partialEvents += 1;
          this.partials.push({ run, progress: { done, total } });
        },
      });
      if (run !== this.generation) return;
      if (abort.signal.aborted) {
        this.partials.cancel();
        this.host.notice(this.host.t("noticeCancelled"));
        return;
      }
      this.partials.cancel();
      this.map = result.map;
      this.applyToRendered();
      await this.host.saveReadingCache();
      const failedUnits = result.failedUnits ?? result.failed;
      if (failedUnits > 0) {
        // Never let the success notice hide failures (DUAA-102): show the
        // engine's own reason so the user can act (e.g. Google 429 → wait or
        // switch engine), and keep a partial run's kept-source count visible.
        this.host.error(
          this.host.t("noticeError", {
            ERROR: result.firstError || "Translation failed",
          })
        );
        if (result.translated > 0) {
          this.host.notice(this.host.t("noticePartial", { FAILED: result.failed }));
        }
      } else {
        fullyTranslated = true;
        this.host.notice(this.host.t("noticeReadingDone", { COUNT: result.translated }));
      }
    } catch (error) {
      if (run === this.generation) {
        this.partials.cancel();
        this.host.error(
          this.host.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) })
        );
      }
    } finally {
      // A superseded run (restore or a new translate command) must not touch
      // the newer run's loading notice, coalesced partials, or fallbacks.
      if (run === this.generation) {
        this.partials.cancel();
        if (this.abort === abort) {
          this.abort = null;
          this.host.hideLoading();
        }
        // A cancelled run must not start fallback requests after its abort.
        if (!signal.aborted && this.active) {
          if (fullyTranslated) this.refreshUnmatchedFallbacks();
          else this.refreshCalloutFallbacks();
        }
      }
    }
  }

  restore(): void {
    this.active = false;
    this.generation += 1;
    this.partials.cancel();
    this.abort?.abort();
    this.abort = null;
    this.map.clear();
    this.host.hideLoading();
    this.clearTranslations();
    // Obsidian can recycle a cached reading-view block after the command
    // returns; clear again once the virtual scroller has settled.
    window.setTimeout(() => {
      if (!this.active) this.clearTranslations();
    }, 100);
    this.host.notice(this.host.t("noticeReadingRestored"));
  }

  private clearTranslations(): void {
    this.domScans += 1;
    document.querySelectorAll<HTMLElement>("[data-dualtran-key]").forEach((el) => {
      delete el.dataset.dualtranTr;
    });
  }

  private applyToRendered(): void {
    // A restore can race an in-flight run's final apply; never resurrect
    // translations after the user asked for the original reading view.
    if (!this.active) return;
    this.domScans += 1;
    document.querySelectorAll<HTMLElement>("[data-dualtran-key]").forEach((el) => {
      const key = el.dataset.dualtranKey;
      if (!key) return;
      const translation = this.map.get(key);
      if (translation) el.dataset.dualtranTr = translation;
      else delete el.dataset.dualtranTr;
    });
  }

  private getReadingView(): MarkdownView | null {
    const view = this.host.app.workspace.getActiveViewOfType(MarkdownView);
    return view && view.getMode() === "preview" ? view : null;
  }
}
