import { MarkdownView, type App, type MarkdownPostProcessorContext } from "obsidian";
import { hashText, normalizePlain, type ReadingTranslator } from "./readingCore";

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

  constructor(
    private host: ReadingHost,
    private translator: ReadingTranslator
  ) {}

  get isActive(): boolean {
    return this.active;
  }

  /** True while a whole-note run is in flight. */
  get isTranslating(): boolean {
    return !!this.abort;
  }

  postProcess(el: HTMLElement, ctx: MarkdownPostProcessorContext): void {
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
        this.applyToRendered();
        await this.host.saveReadingCache();
      }
    } catch {
      // A single block failing must not break reading; leave the original.
    } finally {
      this.pendingRaw.delete(key);
    }
  }

  async translateCurrentNote(): Promise<void> {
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
    if (!source.trim()) {
      this.host.notice(this.host.t("noticeNoteEmpty"));
      return;
    }
    this.active = true;
    this.map.clear();
    this.abort = new AbortController();
    this.applyToRendered();
    this.host.showLoading(this.host.t("loadingReading"), this.abort);
    try {
      const result = await this.translator.translate(source, {
        signal: this.abort.signal,
        onProgress: (done, total) => this.host.updateLoading(this.host.t("loadingNoteProgress", { DONE: done, TOTAL: total })),
      });
      if (this.abort.signal.aborted) {
        this.host.notice(this.host.t("noticeCancelled"));
        return;
      }
      this.map = result.map;
      this.applyToRendered();
      await this.host.saveReadingCache();
      this.host.notice(this.host.t("noticeReadingDone", { COUNT: result.translated }));
    } catch (error) {
      this.host.error(
        this.host.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) })
      );
    } finally {
      this.abort = null;
      this.host.hideLoading();
    }
  }

  restore(): void {
    this.active = false;
    this.abort?.abort();
    this.abort = null;
    this.map.clear();
    document.querySelectorAll<HTMLElement>("[data-dualtran-key]").forEach((el) => {
      delete el.dataset.dualtranTr;
    });
    this.host.notice(this.host.t("noticeReadingRestored"));
  }

  private applyToRendered(): void {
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
