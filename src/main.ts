import {
  App,
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  getLanguage,
  requestUrl,
  setIcon,
} from "obsidian";
import type { Editor } from "obsidian";
import { createBridge, createRequestUrlFetch, createResponseFetch } from "./bridge";
import { coreNamespace } from "./coreAdapter";
import {
  CATALOG_CHECK_INTERVAL_MS,
  CUSTOM_MODEL_VALUE,
  catalogRefreshDue,
  effectiveBaseUrl,
  endpointState,
  languageOptions,
  modelPickerState,
  modelReasoningOptions,
  modelsForProvider,
  pickModelForProvider,
  providerIsUnconfigured,
  providerPlaceholderOption,
  providerPickerOptions,
  reasoningDepthChoices,
  resolveEndpointOnProviderChange,
  resolveReasoningDepth,
  type CatalogCore,
  type ModelOption,
  type ModelsDevData,
  type ModelsDevStore,
  type ProviderDef,
} from "./catalog";
import { insertBelowSelection, replaceSelectionWith } from "./editorOps";
import {
  DEFAULT_SETTINGS,
  DualTranSettings,
  LOWEST_REASONING,
  READING_STYLES,
  sanitizeSettings,
  type NoteOutputMode,
  type ReadingStyle,
} from "./settings";
import { feedbackEntries, openFeedback } from "./feedback";
import { createObsidianStorage } from "./storage";
import { LOCALE_CODES, LOCALE_NAMES, createHostTranslator, createTranslator, languageTableKey, obsidianLocale, type Translator } from "./i18n";
import { planNote, applyResults } from "./noteTranslation";
import { translatableChars } from "./markdown";
import { buildOutput, outputPath, uniquePath } from "./noteOutput";
import { estimateChars, findPricing } from "./estimate";
import {
  createBatchState,
  isValidBatchState,
  listBatchFiles,
  markFile,
  nextPending,
  summarizeBatch,
  type BatchOptions,
  type BatchState,
} from "./batch";
import { parseGlossary, serializeGlossary } from "./glossary";
import { scanConsistency } from "./consistency";
import { BatchTranslateModal, type BatchPreview } from "./ui/batchModal";
import { SelectionBubble } from "./ui/selectionBubble";
import { ReadingCopyButton } from "./ui/readingCopy";
import { ReviewPromptModal } from "./ui/reviewModal";
import { shouldShowReviewPrompt } from "./review";
import { TranslationIndex, staleStatus } from "./translationIndex";
import { READING_CHUNK_SIZE, hashText } from "./readingCore";
import { TranslateNoteModal, type NoteModalOptions } from "./ui/noteModal";
import { FirstRunModal } from "./ui/firstRunModal";
import { SelectionModal } from "./ui/selectionModal";
import { ReadingCache, ReadingTranslator, ReadingView } from "./readingMode";

/** Cache key for the models.dev payload (device-local, see src/storage.ts). */
const MODELSDEV_CACHE_KEY = "dualtran:modelsdev:v1";

/**
 * A failed translation must stay readable: the default 5 s Notice disappears
 * before a user can act on it (and before a black-box screenshot can capture it).
 */
function noticeError(text: string): void {
  new Notice(text, 0);
}

/** Obsidian exposes `app.commands` at runtime but not in the public typings. */
function executeCommand(app: App, id: string): void {
  const host = app as unknown as { commands?: { executeCommandById: (commandId: string) => unknown } };
  host.commands?.executeCommandById(id);
}

export default class DualTranPlugin extends Plugin {
  settings: DualTranSettings = DEFAULT_SETTINGS;
  /** models.dev payload (null until loaded / when offline). */
  catalog: ModelsDevData | null = null;
  catalogLoaded = false;
  /** Last time the daily catalogue check ran (in-memory, per session). */
  private catalogCheckedAt = 0;
  /** Single in-flight `ensureCatalog` so concurrent callers share one read. */
  private catalogTask: Promise<boolean> | null = null;
  private settingsTab?: DualTranSettingTab;
  private bridge!: ReturnType<typeof createBridge>;
  private store!: ModelsDevStore;
  private core!: CatalogCore;
  /** Resolved catalogue code ("de", "zh_CN", …) and its translator. */
  locale = "en";
  t: Translator["t"] = (key) => key;
  /** Reading-view translation; owns the map + post-processor. */
  readingView!: ReadingView;
  private readingCache!: ReadingCache;
  private readingFab: HTMLElement | null = null;
  /** Persisted batch queue; null when no resumable job exists. */
  private batchState: BatchState | null = null;
  private batchRunning = false;
  private translationIndex!: TranslationIndex;
  private selectionBubble!: SelectionBubble;
  private readingCopy!: ReadingCopyButton;
  private staleNotified = new Set<string>();
  private hashCache = new Map<string, string>();
  private reviewPromptShowing = false;

  async onload(): Promise<void> {
    this.settings = sanitizeSettings(await this.loadData());
    this.applyLanguage();
    this.core = coreNamespace as unknown as CatalogCore;

    // requestUrl bypasses CORS on desktop and mobile alike — the core gets it
    // through the fetchImpl injection point. The same adapter fetches models.dev,
    // so the plugin never opens a second network path.
    const requestUrlImpl = (req: {
      url: string;
      method?: string;
      headers?: unknown;
      contentType?: string;
      body?: unknown;
      throw?: boolean;
    }) =>
      requestUrl({
        url: req.url,
        method: req.method,
        headers: req.headers as Record<string, string> | undefined,
        ...(req.contentType ? { contentType: req.contentType } : {}),
        body: typeof req.body === "string" ? req.body : undefined,
        throw: false,
      });

    const fetchImpl = createRequestUrlFetch(requestUrlImpl);
    // The AI SDK reads a real Response; going through requestUrl keeps providers
    // that answer no CORS headers (Anthropic et al.) reachable from app://obsidian.md.
    const aiFetch = createResponseFetch(requestUrlImpl);

    this.store = this.core.createModelsDevStore({
      storage: createObsidianStorage(this.app),
      fetch: fetchImpl,
      now: () => Date.now(),
      cacheKey: MODELSDEV_CACHE_KEY,
    });

    this.bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => this.settings,
      getStore: () => this.store,
      aiFetch,
      resolveReasoningDepth: (settings) => this.reasoningDepthFor(settings),
      providerRequiredError: () => this.t("providerRequiredError"),
      getModelLimits: () => this.aiModelLimits(),
    });

    this.readingCache = new ReadingCache(
      {
        read: (path) => this.app.vault.adapter.read(path),
        write: (path, data) => this.app.vault.adapter.write(path, data),
        exists: (path) => this.app.vault.adapter.exists(path),
      },
      `${this.app.vault.configDir}/plugins/${this.manifest.id}/cache.json`
    );
    void this.readingCache.load();
    const readingTranslator = new ReadingTranslator({
      translateTexts: (texts, options) => this.bridge.translateTexts(texts, options),
      targetLanguage: () => this.settings.targetLanguage,
      cache: this.readingCache,
      // Google needs READING_CHUNK_SIZE-unit batches; the AI engine packs by
      // the model budget inside the bridge (plan 177), so lift the 20-block cap.
      chunkSize: () =>
        this.settings.engine === "ai" ? Number.MAX_SAFE_INTEGER : READING_CHUNK_SIZE,
    });
    this.readingView = new ReadingView(this, readingTranslator);
    this.registerMarkdownPostProcessor((el, ctx) => this.readingView.postProcess(el, ctx));
    // Recycled reading-view blocks keep their cached attributes; re-apply the
    // active map (coalesced) when the scroller moves.
    this.registerDomEvent(window, "scroll", () => this.readingView.handleReadingScroll(), true);
    this.applyReadingStyle();
    void this.loadBatchState();

    this.translationIndex = new TranslationIndex(
      {
        read: (path) => this.app.vault.adapter.read(path),
        write: (path, data) => this.app.vault.adapter.write(path, data),
        exists: (path) => this.app.vault.adapter.exists(path),
      },
      "DualTran/index.json"
    );
    void this.translationIndex.load();
    this.selectionBubble = new SelectionBubble({
      app: this.app,
      t: this.t,
      enabled: () => this.settings.readingSelectionBubble,
      translate: (text, signal) => this.translateSelectionText(text, signal),
    });
    this.selectionBubble.mount();
    this.readingCopy = new ReadingCopyButton({
      app: this.app,
      t: this.t,
      enabled: () => this.settings.readingCopyButton,
      notice: (text) => this.notice(text),
    });
    this.readingCopy.mount();

    this.settingsTab = new DualTranSettingTab(this.app, this);
    this.addSettingTab(this.settingsTab);
    // The models.dev catalogue refreshes itself: load the cached snapshot at
    // startup (the core store revalidates it in the background when it is
    // older than 24 h) and re-check hourly, fetching at most once a day.
    // The settings pane has no manual refresh row.
    this.catalogCheckedAt = Date.now();
    void this.ensureCatalog();
    this.registerInterval(window.setInterval(() => void this.refreshCatalogIfDue(), CATALOG_CHECK_INTERVAL_MS));
    this.registerCommands();
    this.addRibbonIcon("languages", this.t("ribbonTooltip"), (event: MouseEvent) => this.openRibbonMenu(event));
    this.registerEvent(this.app.workspace.on("layout-change", () => {
      this.updateReadingFab();
      this.readingCopy?.hide();
    }));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
      this.updateReadingFab();
      this.readingCopy?.hide();
    }));
    this.registerEvent(this.app.workspace.on("file-open", () => {
      this.updateReadingFab();
      this.readingCopy?.hide();
    }));
    this.registerEvent(
      this.app.workspace.on("file-open", (file) => {
        if (file) void this.notifyStale(file);
      })
    );
    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        this.hashCache.delete(file.path);
        this.staleNotified.delete(file.path);
      })
    );
    this.app.workspace.onLayoutReady(() => {
      this.updateReadingFab();
      void this.maybeShowFirstRun();
    });
  }

  onunload(): void {
    this.readingFab?.remove();
    this.readingFab = null;
    this.selectionBubble?.destroy();
    this.readingCopy?.destroy();
  }

  /** Body class drives the four `::after` styles in styles.css. */
  applyReadingStyle(): void {
    for (const style of READING_STYLES) {
      document.body.classList.remove(`dualtran-reading-style-${style}`);
    }
    document.body.classList.add(`dualtran-reading-style-${this.settings.readingStyle}`);
  }

  /** One floating action in reading view (mobile has no ribbon). */
  updateReadingFab(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const show = this.settings.readingButton && !!view && view.getMode() === "preview";
    if (!show) {
      this.readingFab?.remove();
      this.readingFab = null;
      return;
    }
    if (!this.readingFab) {
      this.readingFab = document.body.createDiv({ cls: "dualtran-reading-fab" });
      setIcon(this.readingFab, "languages");
      this.readingFab.setAttribute("role", "button");
      this.readingFab.setAttribute("tabindex", "0");
      this.readingFab.addEventListener("click", () => this.toggleReadingTranslation());
      this.readingFab.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          this.toggleReadingTranslation();
        }
      });
    }
    this.readingFab.setAttribute("aria-label", this.t("readingFabLabel"));
    this.readingFab.classList.toggle("is-active", this.readingView.isActive);
  }

  private toggleReadingTranslation(): void {
    if (this.readingView.isActive) {
      this.readingView.restore();
      this.readingCopy?.hide();
    } else {
      void this.readingView.translateCurrentNote();
    }
    window.setTimeout(() => this.updateReadingFab(), 100);
  }

  /** Re-read the copy-button setting after the settings pane changes it. */
  refreshReadingCopy(): void {
    this.readingCopy?.refresh();
  }

  /**
   * Resolve the interface language (settings override → Obsidian's own language)
   * and rebuild the translator. Called on load and whenever the picker changes.
   */
  applyLanguage(): void {
    const translator = createTranslator(this.settings.uiLang || obsidianLocale(getLanguage()));
    this.locale = translator.code;
    this.t = translator.t;
  }

  /** Commands are (re)registered so their names follow the interface language. */
  registerCommands(): void {
    const commands = [
      {
        id: "translate-selection-replace",
        name: this.t("cmdTranslateReplace"),
        editorCallback: (editor: Editor) => this.translateSelection(editor, "replace"),
      },
      {
        id: "translate-selection-insert",
        name: this.t("cmdTranslateInsert"),
        editorCallback: (editor: Editor) => this.translateSelection(editor, "insert"),
      },
      {
        id: "translate-note",
        name: this.t("cmdTranslateNote"),
        editorCallback: (editor: Editor, ctx: { file: TFile | null }) => this.translateNote(editor, ctx.file),
      },
      {
        id: "translate-selection-view",
        name: this.t("cmdSelectionView"),
        editorCallback: (editor: Editor) => this.translateSelectionView(editor),
      },
      {
        id: "reading-translate",
        name: this.t("cmdReadingTranslate"),
        callback: () => void this.readingView.translateCurrentNote(),
      },
      {
        id: "reading-restore",
        name: this.t("cmdReadingRestore"),
        callback: () => this.readingView.restore(),
      },
      {
        id: "batch-translate-folder",
        name: this.t("cmdBatchFolder"),
        callback: () => this.openBatchModal(),
      },
      {
        id: "batch-resume",
        name: this.t("cmdBatchResume"),
        callback: () => void this.resumeBatch(),
      },
      {
        id: "check-glossary",
        name: this.t("cmdCheckGlossary"),
        callback: () => void this.checkGlossary(),
      },
      {
        id: "check-stale-translations",
        name: this.t("cmdCheckStale"),
        callback: () => void this.checkStaleTranslations(),
      },
    ];
    for (const command of commands) {
      // Obsidian 1.4+ can drop a command before re-adding it; older builds only add.
      const remove = (this as unknown as { removeCommand?: (id: string) => void }).removeCommand;
      if (typeof remove === "function") remove.call(this, command.id);
      this.addCommand(command);
    }
  }

  // ── catalogue accessors (defensive: the pane must survive a core reshuffle) ──

  get builtInProviders(): ProviderDef[] {
    return Array.isArray(this.core?.BUILT_IN_PROVIDERS) ? this.core.BUILT_IN_PROVIDERS : [];
  }

  resolveProviderId(id: string): string {
    try {
      return this.core?.resolveModelsDevId ? this.core.resolveModelsDevId(id) : id;
    } catch {
      return id;
    }
  }

  /** SPEC 2.1: no provider chosen yet — AI translation must not run. */
  get providerUnconfigured(): boolean {
    return providerIsUnconfigured(this.settings.aiProvider);
  }

  /**
   * Translate through the bridge — the single entry point for both commands and
   * the note action. With no AI provider chosen it refuses with the localized
   * message and never opens a network request.
   */
  async translateBlocks(blocks: string[]): Promise<string[]> {
    if (this.settings.engine === "ai" && this.providerUnconfigured) {
      throw new Error(this.t("providerRequiredError"));
    }
    return this.bridge.translateBlocks(blocks);
  }

  smartDefaultModel(args: { provider: string; models: ModelOption[] }): string | null {
    try {
      return this.core?.getSmartDefaultModel ? this.core.getSmartDefaultModel(args) : null;
    } catch {
      return null;
    }
  }

  get languageTables(): Record<string, Record<string, string>> {
    return this.core?.allLanguagesNames || {};
  }

  /** Core's dialect-clipped effort options for the current provider + model. */
  reasoningOptionsFor(provider: string, model: string): Array<{ value: string; label?: string }> {
    try {
      const core = this.core;
      if (typeof core?.buildReasoningDepthOptions !== "function") return [];
      const reasoningOptions = modelReasoningOptions({
        data: this.catalog,
        resolveId: (id) => this.resolveProviderId(id),
        provider,
        model,
      });
      const npm = this.catalog?.[this.resolveProviderId(provider)]?.npm;
      // Call through the object so the receiver stays `core` (no unbound method).
      const options = core.buildReasoningDepthOptions({ provider, npm, reasoningOptions });
      return Array.isArray(options) ? options : [];
    } catch {
      return [];
    }
  }

  /** Stored setting → the value the core will send (`lowest` is resolved per model). */
  reasoningDepthFor(settings: DualTranSettings): string {
    return resolveReasoningDepth({
      setting: settings.aiReasoningDepth,
      options: this.reasoningOptionsFor(settings.aiProvider, settings.aiModel),
    });
  }

  // ── loading feedback ──────────────────────────────────────────────

  private loadingNotice: Notice | null = null;
  private loadingLabel: HTMLElement | null = null;

  showLoading(message: string, abort?: AbortController): void {
    this.hideLoading();
    const notice = new Notice("", 0);
    // CSS comes from styles.css (the directory forbids injecting <style>), so the
    // element only needs its class names here.
    notice.messageEl.classList.add("dualtran-loading");
    notice.messageEl.prepend(createSpan({ cls: "dualtran-spinner" }));
    this.loadingLabel = notice.messageEl.createSpan({ cls: "dualtran-loading-text", text: message });
    if (abort) {
      const cancel = notice.messageEl.createEl("button", {
        cls: "dualtran-notice-cancel",
        text: this.t("btnCancel"),
      });
      cancel.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        abort.abort();
      });
    }
    this.loadingNotice = notice;
  }

  updateLoading(message: string): void {
    if (this.loadingLabel) this.loadingLabel.textContent = message;
  }

  hideLoading(): void {
    if (!this.loadingNotice) return;
    this.loadingNotice.hide();
    this.loadingNotice = null;
    this.loadingLabel = null;
  }

  /**
   * Adopt the store's current catalogue snapshot. The first call reads the
   * device cache (and the core store revalidates it in the background when it
   * is older than 24 h); later calls are an in-memory read. Returns whether
   * the snapshot changed so the settings pane can redraw.
   */
  async ensureCatalog(): Promise<boolean> {
    if (!this.catalogTask) {
      this.catalogTask = this.adoptStoreCatalog().finally(() => {
        this.catalogTask = null;
      });
    }
    return this.catalogTask;
  }

  private async adoptStoreCatalog(): Promise<boolean> {
    let data: ModelsDevData | null = this.catalog;
    try {
      data = (await this.store.getProvidersData()) ?? this.catalog;
    } catch {
      // keep the previous snapshot
    }
    const changed = !this.catalogLoaded || data !== this.catalog;
    this.catalog = data;
    this.catalogLoaded = true;
    return changed;
  }

  /**
   * Daily background check (hourly tick, 24 h gate). `refreshProvidersData()`
   * skips the request itself while the core store's cache is younger than 24 h,
   * so an offline check costs nothing and a due check fetches once. Failures
   * keep the cached payload — there is no notice and no manual refresh row.
   */
  async refreshCatalogIfDue(): Promise<void> {
    const now = Date.now();
    if (!catalogRefreshDue({ lastCheckedAt: this.catalogCheckedAt, now })) return;
    this.catalogCheckedAt = now;
    try {
      await this.store.refreshProvidersData();
    } catch {
      // offline: keep the cached payload
    }
    if (await this.ensureCatalog()) this.settingsTab?.redrawIfIdle();
  }

  private async translateSelection(editor: Editor, mode: "replace" | "insert"): Promise<void> {
    const selection = editor.getSelection().trim();
    if (!selection) {
      new Notice(this.t("noticeNothingSelected"));
      return;
    }
    this.showLoading(this.t("loadingSelection"));
    try {
      const [translated] = await this.translateBlocks([selection]);
      if (mode === "replace") {
        replaceSelectionWith(editor, translated ?? "");
      } else {
        insertBelowSelection(editor, translated ?? "");
      }
      await this.recordSuccess();
    } catch (error) {
      this.hideLoading();
      noticeError(this.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    } finally {
      this.hideLoading();
    }
  }

  private async translateNote(editor: Editor, file: TFile | null): Promise<void> {
    const source = editor.getValue();
    if (!source.trim()) {
      new Notice(this.t("noticeNoteEmpty"));
      return;
    }
    if (!file) {
      new Notice(this.t("noticeNoActiveNote"));
      return;
    }
    new TranslateNoteModal(
      {
        app: this.app,
        t: this.t,
        languageNames: () => this.languageNames(),
        estimate: (text) => this.estimateForNote(text),
        translate: (text, target, options) => this.translateNoteToCopy(text, target, options),
      },
      source,
      file,
      {
        mode: this.settings.noteOutputMode,
        targetLanguage: this.settings.targetLanguage,
        translateFileName: this.settings.translateFileName,
        addBacklink: this.settings.addBacklink,
      }
    ).open();
  }

  /** Interface-language name table for the target-language dropdown. */
  languageNames(): Record<string, string> {
    const tables = this.languageTables;
    const interfaceLanguage = this.settings.uiLang || obsidianLocale(getLanguage());
    const key = languageTableKey(interfaceLanguage, Object.keys(tables));
    return tables[key] || tables.en || {};
  }

  /** Character count + optional price estimate for the whole-note dialog. */
  estimateForNote(source: string): { chars: number; usd: number | null; free: boolean } {
    const plan = planNote(source);
    const chars = translatableChars(plan.parsed);
    const estimate = estimateChars({ chars, pricing: this.pricingForNote() });
    return { chars, usd: estimate.usd, free: this.settings.engine === "google" };
  }

  private pricingForNote() {
    return findPricing(
      this.catalog,
      this.resolveProviderId(this.settings.aiProvider),
      this.settings.aiModel
    );
  }

  /**
   * Model context/output limits for the AI packing budget (plan 177). Reads the
   * in-memory catalogue only — never triggers a models.dev fetch. null falls back
   * to the bridge's conservative 4096-output-token budget.
   */
  aiModelLimits(): { context?: number; output?: number } | null {
    const provider = this.resolveProviderId(this.settings.aiProvider);
    return this.catalog?.[provider]?.models?.[this.settings.aiModel]?.limit ?? null;
  }

  /** Called by the modal: persist the chosen defaults, then run the translation. */
  async translateNoteToCopy(source: string, file: TFile, options: NoteModalOptions): Promise<void> {
    this.settings.noteOutputMode = options.mode;
    this.settings.targetLanguage = options.targetLanguage;
    this.settings.translateFileName = options.translateFileName;
    this.settings.addBacklink = options.addBacklink;
    await this.saveSettings();
    await this.performNoteTranslation(source, file, options);
  }

  private async performNoteTranslation(source: string, file: TFile, options: NoteModalOptions): Promise<void> {
    const abort = new AbortController();
    this.showLoading(this.t("loadingNote"), abort);
    try {
      const result = await this.writeNoteTranslation(source, file, options, {
        signal: abort.signal,
        onProgress: (done, total) =>
          this.updateLoading(this.t("loadingNoteProgress", { DONE: done, TOTAL: total })),
      });
      this.hideLoading();
      if (result.empty) {
        new Notice(this.t("noticeNoteEmpty"));
        return;
      }
      new Notice(this.t("noticeWrote", { PATH: result.path }));
      await this.recordSuccess();
      if (result.failed > 0) {
        noticeError(this.t("noticePartial", { FAILED: result.failed }));
      }
    } catch (error) {
      this.hideLoading();
      if (abort.signal.aborted) {
        new Notice(this.t("noticeCancelled"));
        return;
      }
      noticeError(this.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    } finally {
      this.hideLoading();
    }
  }

  /**
   * Quiet whole-note pipeline shared by the single-note command and the batch
   * queue: no loading Notice, no per-file success message, source never edited.
   */
  private async writeNoteTranslation(
    source: string,
    file: TFile,
    options: NoteModalOptions,
    run: { signal?: AbortSignal; openSplit?: boolean; onProgress?: (done: number, total: number) => void } = {}
  ): Promise<{ path: string; failed: number; empty: boolean }> {
    const plan = planNote(source);
    if (plan.items.length === 0) return { path: "", failed: 0, empty: true };
    const results = await this.bridge.translateTexts(
      plan.items.map((item) => item.protectedText),
      {
        preservePlaceholders: true,
        signal: run.signal,
        onProgress: run.onProgress,
      }
    );
    if (run.signal?.aborted) throw new Error("Cancelled");
    const applied = applyResults(plan, results);
    const translatableSegments = plan.parsed.segments.filter((segment) => segment.texts.length > 0).length;
    if (translatableSegments > 0 && applied.failedSegments / translatableSegments > 0.3) {
      throw new Error(
        this.t("noticeTooManyFailures", {
          FAILED: applied.failedSegments,
          TOTAL: translatableSegments,
        })
      );
    }
    const headingIndex = plan.parsed.segments.findIndex(
      (segment) => segment.kind === "heading" && segment.texts.length > 0
    );
    const translatedTitle = headingIndex >= 0 ? applied.translations[headingIndex]?.[0] ?? null : null;
    const built = buildOutput({
      parsed: plan.parsed,
      translations: applied.translations,
      mode: options.mode,
      sourcePath: file.path,
      sourceName: file.basename,
      targetLanguage: options.targetLanguage,
      translatedTitle,
      translateFileName: options.translateFileName,
      addBacklink: options.addBacklink,
      outputDir: this.outputDirFor(),
    });
    const outPath = uniquePath(
      built.path,
      (candidate) => this.app.vault.getAbstractFileByPath(candidate) !== null
    );
    await this.ensureOutputFolder(outPath);
    const outFile = await this.app.vault.create(outPath, built.content);
    await this.recordTranslation(file, outPath, source, options);
    if (options.mode === "split" && run.openSplit !== false) {
      const leaf = this.app.workspace.getLeaf("split");
      await leaf.openFile(outFile);
    }
    return { path: outPath, failed: applied.failedSegments, empty: false };
  }

  /** Read-only translation of the current selection; never edits the note. */
  private async translateSelectionView(editor: Editor): Promise<void> {
    const selection = editor.getSelection().trim();
    if (!selection) {
      new Notice(this.t("noticeNothingSelected"));
      return;
    }
    this.showLoading(this.t("loadingSelection"));
    try {
      const [translated] = await this.translateBlocks([selection]);
      this.hideLoading();
      new SelectionModal(this, translated ?? "").open();
      void this.recordSuccess(1, false);
    } catch (error) {
      this.hideLoading();
      noticeError(this.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    } finally {
      this.hideLoading();
    }
  }

  /** One short request with the configured engine; used by the settings pane. */
  async testConnection(): Promise<string> {
    const started = Date.now();
    const results = await this.bridge.translateTexts([this.t("translateExampleText")]);
    const failed = results.find((result) => !result.ok);
    if (failed) throw new Error(failed.error || "Translation failed");
    return this.t("noticeTestOk", {
      MODEL: this.settings.engine === "google" ? "Google" : this.settings.aiModel,
      MS: Date.now() - started,
    });
  }

  /** First-run target-language prompt for Chinese users (plan 132 §8.6). */
  private async maybeShowFirstRun(): Promise<void> {
    if (this.settings.firstRunDone || this.settings.firstRunSkips >= 2) return;
    if (this.settings.targetLanguage !== "en") return;
    const language = String(getLanguage() || "").toLowerCase();
    if (!language.startsWith("zh")) return;
    // The host is Chinese, but the plugin UI may be set to English. The
    // first-run explanation must match the host language, not uiLang.
    const hostT = createHostTranslator(getLanguage()).t;
    new FirstRunModal({
      app: this.app,
      t: hostT,
      choose: async (targetLanguage) => {
        this.settings.targetLanguage = targetLanguage;
        this.settings.firstRunDone = true;
        await this.saveSettings();
      },
      later: async () => {
        this.settings.firstRunSkips += 1;
        await this.saveSettings();
      },
    }).open();
  }

  /** Ribbon entry point: a small menu instead of a hidden command-only plugin. */
  private openRibbonMenu(event: MouseEvent): void {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdReadingTranslate"))
        .setIcon("book-open")
        .onClick(() => executeCommand(this.app, "dualtran-translate:reading-translate"))
    );
    if (this.readingView.isActive) {
      menu.addItem((item) =>
        item
          .setTitle(this.t("cmdReadingRestore"))
          .setIcon("undo-2")
          .onClick(() => executeCommand(this.app, "dualtran-translate:reading-restore"))
      );
    }
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdBatchFolder"))
        .setIcon("folder-input")
        .onClick(() => executeCommand(this.app, "dualtran-translate:batch-translate-folder"))
    );
    if (this.batchState) {
      menu.addItem((item) =>
        item
          .setTitle(this.t("cmdBatchResume"))
          .setIcon("play")
          .onClick(() => executeCommand(this.app, "dualtran-translate:batch-resume"))
      );
    }
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdCheckGlossary"))
        .setIcon("list-checks")
        .onClick(() => executeCommand(this.app, "dualtran-translate:check-glossary"))
    );
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdCheckStale"))
        .setIcon("history")
        .onClick(() => executeCommand(this.app, "dualtran-translate:check-stale-translations"))
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdTranslateNote"))
        .setIcon("file-output")
        .onClick(() => this.openNoteModalForActive())
    );
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdSelectionView"))
        .setIcon("languages")
        .onClick(() => executeCommand(this.app, "dualtran-translate:translate-selection-view"))
    );
    menu.addItem((item) =>
      item
        .setTitle(this.t("cmdTranslateInsert"))
        .setIcon("text-cursor-input")
        .onClick(() => executeCommand(this.app, "dualtran-translate:translate-selection-insert"))
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(this.t("settingsMenu"))
        .setIcon("settings")
        .onClick(() => {
          executeCommand(this.app, "app:open-settings");
          const app = this.app as unknown as { setting?: { openTabById: (id: string) => void } };
          window.setTimeout(() => app.setting?.openTabById(this.manifest.id), 50);
        })
    );
    menu.showAtMouseEvent(event);
  }

  private openNoteModalForActive(): void {
    const active = this.app.workspace.activeEditor;
    if (!active?.editor || !active.file) {
      new Notice(this.t("noticeNoActiveNote"));
      return;
    }
    void this.translateNote(active.editor, active.file);
  }

  // ── glossary consistency ───────────────────────────────────────────

  /** Folders for the batch picker; "" is the vault root. */
  folders(): string[] {
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder && file.path !== "/")
      .map((folder) => folder.path)
      .sort((a, b) => a.localeCompare(b));
    return ["", ...folders];
  }

  private batchStatePath(): string {
    return "DualTran/batch-state.json";
  }

  private async ensureDataFolder(): Promise<void> {
    if (!this.app.vault.getAbstractFileByPath("DualTran")) {
      await this.app.vault.createFolder("DualTran").catch(() => undefined);
    }
  }

  private async loadBatchState(): Promise<void> {
    try {
      const path = this.batchStatePath();
      if (!(await this.app.vault.adapter.exists(path))) return;
      const parsed = JSON.parse(await this.app.vault.adapter.read(path)) as unknown;
      if (!isValidBatchState(parsed) || parsed.done || !nextPending(parsed)) return;
      this.batchState = parsed;
    } catch {
      this.batchState = null;
    }
  }

  private async saveBatchState(): Promise<void> {
    if (!this.batchState) return;
    try {
      await this.ensureDataFolder();
      await this.app.vault.adapter.write(this.batchStatePath(), JSON.stringify(this.batchState, null, 2));
    } catch {
      // A read-only vault must not abort the translation itself.
    }
  }

  private async clearBatchState(): Promise<void> {
    try {
      if (await this.app.vault.adapter.exists(this.batchStatePath())) {
        await this.app.vault.adapter.remove(this.batchStatePath());
      }
    } catch {
      // Best effort; a stale state is ignored by loadBatchState when done.
    }
  }

  // ── selection bubble / stale index / output folder ─────────────────

  private async translateSelectionText(text: string, signal: AbortSignal): Promise<string> {
    const [result] = await this.bridge.translateTexts([text], { signal, preservePlaceholders: false });
    if (!result?.ok) throw new Error(result?.error || "Translation failed");
    void this.recordSuccess(1, false);
    return result.text;
  }

  private outputDirFor(): string {
    return this.settings.outputFolder.trim();
  }

  /** Create every missing segment under the source directory. */
  private async ensureOutputFolder(outPath: string): Promise<void> {
    const slash = outPath.lastIndexOf("/");
    if (slash < 0) return;
    const dir = outPath.slice(0, slash);
    let current = "";
    for (const segment of dir.split("/")) {
      if (!segment) continue;
      current = current ? `${current}/${segment}` : segment;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current).catch(() => undefined);
      }
    }
  }

  private async hashForFile(file: TFile): Promise<string> {
    const cached = this.hashCache.get(file.path);
    if (cached) return cached;
    const hash = hashText(await this.app.vault.read(file));
    this.hashCache.set(file.path, hash);
    while (this.hashCache.size > 5) {
      const oldest = this.hashCache.keys().next().value;
      if (oldest === undefined) break;
      this.hashCache.delete(oldest);
    }
    return hash;
  }

  private async recordTranslation(
    file: TFile,
    outputPath: string,
    source: string,
    options: NoteModalOptions
  ): Promise<void> {
    if (!this.translationIndex) return;
    this.translationIndex.set(file.path, {
      outputPath,
      sourceHash: hashText(source),
      translatedAt: Date.now(),
      targetLanguage: options.targetLanguage,
      mode: options.mode,
    });
    this.hashCache.delete(file.path);
    try {
      await this.ensureDataFolder();
      await this.translationIndex.flush();
    } catch {
      // A read-only vault must not make translation look like it failed.
    }
  }

  private async notifyStale(file: TFile): Promise<void> {
    if (file.extension !== "md" || file.path.startsWith("DualTran/")) return;
    if (file.path.endsWith(".bilingual.md") || / \(\d+\)\.md$/.test(file.path)) return;
    const entry = this.translationIndex?.get(file.path);
    if (!entry || this.staleNotified.has(file.path)) return;
    const output = this.app.vault.getAbstractFileByPath(entry.outputPath);
    if (!output) return;
    try {
      const current = await this.hashForFile(file);
      if (current !== entry.sourceHash) {
        this.staleNotified.add(file.path);
        new Notice(this.t("noticeStale"), 8000);
      }
    } catch {
      // Unreadable source: leave the index alone.
    }
  }

  async checkStaleTranslations(): Promise<void> {
    const entries = this.translationIndex?.all() ?? [];
    if (entries.length === 0) {
      new Notice(this.t("noticeStaleEmpty"));
      return;
    }
    const issues: string[] = [];
    for (const [sourcePath, entry] of entries) {
      const sourceFile = this.app.vault.getAbstractFileByPath(sourcePath);
      const output = this.app.vault.getAbstractFileByPath(entry.outputPath);
      if (!(sourceFile instanceof TFile) || !output) {
        issues.push(`${sourcePath} → ${entry.outputPath} (${this.t("staleMissing")})`);
        continue;
      }
      try {
        const status = staleStatus(entry, hashText(await this.app.vault.read(sourceFile)), true);
        if (status === "stale") {
          issues.push(`${sourcePath} → ${entry.outputPath} (${this.t("staleOutdated")})`);
        }
      } catch {
        issues.push(`${sourcePath} → ${entry.outputPath} (${this.t("staleUnreadable")})`);
      }
    }
    if (issues.length === 0) {
      new Notice(this.t("noticeStaleNone"));
      return;
    }
    new Notice(this.t("noticeStaleCount", { COUNT: issues.length }));
    new SelectionModal(this, issues.join("\n\n")).open();
  }

  async checkGlossary(): Promise<void> {
    const entries = this.settings.glossary;
    if (entries.length === 0) {
      new Notice(this.t("noticeGlossaryEmpty"));
      return;
    }
    const active = this.app.workspace.getActiveFile();
    if (!active) {
      new Notice(this.t("noticeNoActiveNote"));
      return;
    }
    let target = active;
    if (!active.path.endsWith(".bilingual.md")) {
      const candidate = outputPath({
        sourcePath: active.path,
        sourceName: active.basename,
        mode: "bilingual",
        targetLanguage: this.settings.targetLanguage,
        translatedTitle: null,
        translateFileName: false,
        outputDir: this.outputDirFor(),
      });
      const found = this.app.vault.getAbstractFileByPath(candidate);
      if (!(found instanceof TFile)) {
        new Notice(this.t("noticeGlossaryNeedsCopy"));
        return;
      }
      target = found;
    }
    const issues = scanConsistency(await this.app.vault.read(target), entries);
    if (issues.length === 0) {
      new Notice(this.t("noticeGlossaryConsistent"));
      return;
    }
    const text = issues
      .map((issue) => `L${issue.line}: ${issue.source} → ${issue.target}\n  ${issue.snippet}`)
      .join("\n\n");
    new Notice(this.t("noticeGlossaryIssues", { COUNT: issues.length }));
    new SelectionModal(this, text).open();
  }

  // ── batch queue ─────────────────────────────────────────────────────

  private openBatchModal(): void {
    new BatchTranslateModal(
      {
        app: this.app,
        t: this.t,
        languageNames: () => this.languageNames(),
        folders: () => this.folders(),
        preview: (options) => this.previewBatch(options),
        start: (options) => void this.startBatch(options),
      },
      {
        folder: "",
        recursive: false,
        mode: this.settings.noteOutputMode,
        targetLanguage: this.settings.targetLanguage,
        skipExisting: this.settings.batchSkipExisting,
        limit: Math.min(20, Math.max(1, this.settings.batchLimit)),
      }
    ).open();
  }

  private async previewBatch(options: BatchOptions): Promise<BatchPreview> {
    const paths = this.app.vault.getMarkdownFiles().map((file) => file.path);
    const candidates = listBatchFiles(paths, options);
    const selected = candidates.slice(0, Math.max(1, options.limit));
    let chars = 0;
    for (const path of selected) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) continue;
      try {
        chars += translatableChars(planNote(await this.app.vault.read(file)).parsed);
      } catch {
        // Unreadable file: count it but do not estimate its content.
      }
    }
    const estimate = estimateChars({ chars, pricing: this.pricingForNote() });
    return {
      count: candidates.length,
      chars,
      usd: estimate.usd,
      free: this.settings.engine === "google",
      overLimit: candidates.length > options.limit,
    };
  }

  private async startBatch(options: BatchOptions): Promise<void> {
    if (this.batchRunning) {
      new Notice(this.t("noticeBatchRunning"));
      return;
    }
    const paths = this.app.vault.getMarkdownFiles().map((file) => file.path);
    const candidates = listBatchFiles(paths, options);
    if (candidates.length === 0) {
      new Notice(this.t("noticeBatchEmpty"));
      return;
    }
    if (candidates.length > options.limit) {
      new Notice(this.t("noticeBatchOverLimit", { LIMIT: options.limit }));
      return;
    }
    this.settings.batchLimit = Math.min(20, Math.max(1, options.limit));
    this.settings.batchSkipExisting = options.skipExisting;
    this.settings.noteOutputMode = options.mode;
    this.settings.targetLanguage = options.targetLanguage;
    await this.saveSettings();
    this.batchState = createBatchState(options, candidates);
    await this.saveBatchState();
    await this.runBatch();
  }

  async resumeBatch(): Promise<void> {
    if (this.batchRunning) {
      new Notice(this.t("noticeBatchRunning"));
      return;
    }
    if (!this.batchState || this.batchState.done || !nextPending(this.batchState)) {
      new Notice(this.t("noticeNoBatch"));
      return;
    }
    await this.runBatch();
  }

  private async runBatch(): Promise<void> {
    const state = this.batchState;
    if (!state || this.batchRunning) return;
    this.batchRunning = true;
    const abort = new AbortController();
    const total = state.files.length;
    const update = () => {
      const done = state.files.filter((file) => file.status !== "pending").length;
      this.updateLoading(this.t("batchProgress", { DONE: done, TOTAL: total }));
    };
    update();
    this.showLoading(this.t("batchLoading"), abort);
    update();
    const claimed = new Set<string>();
    const worker = async (): Promise<void> => {
      for (;;) {
        if (abort.signal.aborted) return;
        const fileState = state.files.find((entry) => entry.status === "pending" && !claimed.has(entry.path));
        if (!fileState) return;
        claimed.add(fileState.path);
        try {
          const file = this.app.vault.getAbstractFileByPath(fileState.path);
          if (!(file instanceof TFile)) {
            markFile(state, fileState.path, "failed", { error: "File not found" });
            continue;
          }
          const expected = outputPath({
            sourcePath: file.path,
            sourceName: file.basename,
            mode: state.options.mode,
            targetLanguage: state.options.targetLanguage,
            translatedTitle: null,
            translateFileName: false,
            outputDir: this.outputDirFor(),
          });
          if (state.options.skipExisting && this.app.vault.getAbstractFileByPath(expected)) {
            markFile(state, fileState.path, "skipped", { output: expected });
            continue;
          }
          const source = await this.app.vault.read(file);
          const result = await this.writeNoteTranslation(
            source,
            file,
            {
              mode: state.options.mode,
              targetLanguage: state.options.targetLanguage,
              translateFileName: false,
              addBacklink: this.settings.addBacklink,
            },
            { signal: abort.signal, openSplit: false }
          );
          if (result.empty) {
            markFile(state, fileState.path, "skipped");
          } else {
            markFile(state, fileState.path, "done", { output: result.path });
            this.settings.successCount += 1;
          }
        } catch (error) {
          if (abort.signal.aborted) return;
          markFile(state, fileState.path, "failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          claimed.delete(fileState.path);
          update();
          await this.saveBatchState();
        }
      }
    };
    try {
      const workers = Math.min(3, Math.max(1, this.settings.batchConcurrency));
      await Promise.all(Array.from({ length: workers }, () => worker()));
    } finally {
      this.batchRunning = false;
      this.hideLoading();
    }
    if (abort.signal.aborted) {
      new Notice(this.t("noticeBatchCancelled"));
      return;
    }
    const summary = summarizeBatch(state);
    if (summary.pending === 0) {
      await this.clearBatchState();
      this.batchState = null;
      await this.saveSettings();
      new Notice(
        this.t("noticeBatchDone", {
          DONE: summary.done,
          SKIPPED: summary.skipped,
          FAILED: summary.failed,
        })
      );
      this.maybeShowReviewPrompt();
    } else {
      await this.saveBatchState();
      new Notice(this.t("noticeBatchPaused", { PENDING: summary.pending }));
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /** Count a successful translation; the counter never leaves this device. */
  async recordSuccess(count = 1, prompt = true): Promise<void> {
    this.settings.successCount += Math.max(0, count);
    await this.saveSettings().catch(() => undefined);
    if (prompt) this.maybeShowReviewPrompt();
  }

  /** One soft ask after 10 successes, cooldown 90 days, local-only. */
  maybeShowReviewPrompt(): void {
    if (this.reviewPromptShowing) return;
    if (!this.settings.firstRunDone && this.settings.targetLanguage === "en") return;
    if (!shouldShowReviewPrompt(this.settings, Date.now())) return;
    this.reviewPromptShowing = true;
    this.settings.reviewPromptedAt = Date.now();
    void this.saveSettings();
    new ReviewPromptModal({
      app: this.app,
      t: this.t,
      prompted: async () => {
        this.settings.reviewPromptedAt = Date.now();
        await this.saveSettings();
      },
      dontAsk: async () => {
        this.settings.reviewPromptDone = true;
        await this.saveSettings();
      },
      closed: () => {
        this.reviewPromptShowing = false;
      },
    }).open();
  }

  // ReadingView host adapters (kept thin so the view has no Notice dependency).
  notice(text: string): void {
    new Notice(text);
  }

  error(text: string): void {
    noticeError(text);
  }

  async saveReadingCache(): Promise<void> {
    await this.readingCache.flush();
  }
}

/** Host platform label for the feedback diagnostics (Obsidian's own API). */
function feedbackPlatform(): string {
  if (Platform.isMacOS) return "macOS";
  if (Platform.isWin) return "Windows";
  if (Platform.isLinux) return "Linux";
  if (Platform.isAndroidApp) return "Android";
  if (Platform.isIosApp) return "iOS";
  return "unknown";
}

class DualTranSettingTab extends PluginSettingTab {
  plugin: DualTranPlugin;

  constructor(app: App, plugin: DualTranPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.plugin.settings;
    const builtIns = this.plugin.builtInProviders;
    const resolveId = (id: string) => this.plugin.resolveProviderId(id);
    const data = this.plugin.catalog;

    new Setting(containerEl)
      .setName(this.plugin.t("settingLanguage"))
      .setDesc(this.plugin.t("settingLanguageDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("", this.plugin.t("languageAuto"));
        for (const code of LOCALE_CODES) dropdown.addOption(code, LOCALE_NAMES[code] || code);
        dropdown.setValue(this.plugin.settings.uiLang || "");
        dropdown.onChange(async (value) => {
          this.plugin.settings.uiLang = value;
          await this.plugin.saveSettings();
          this.plugin.applyLanguage();
          this.plugin.registerCommands();
          this.display();
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingEngine"))
      .setDesc(this.plugin.t("settingEngineDesc"))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ google: this.plugin.t("engineGoogle"), ai: this.plugin.t("engineAi") })
          .setValue(settings.engine)
          .onChange(async (value) => {
            settings.engine = value as DualTranSettings["engine"];
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingSource"))
      .setDesc(this.plugin.t("settingSourceDesc"))
      .addText((text) =>
        text.setValue(settings.sourceLanguage).onChange(async (value) => {
          settings.sourceLanguage = value.trim() || "auto";
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingTarget"))
      .setDesc(this.plugin.t("settingTargetDesc"))
      .addDropdown((dropdown) => {
        for (const option of languageOptions({ names: this.plugin.languageNames(), current: settings.targetLanguage })) {
          dropdown.addOption(option.value, option.text);
        }
        dropdown.setValue(settings.targetLanguage).onChange(async (value) => {
          settings.targetLanguage = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingProvider"))
      .setDesc(this.plugin.t("settingProviderDesc"))
      .addDropdown((dropdown) => {
        const unconfigured = providerIsUnconfigured(settings.aiProvider);
        // SPEC 2.1: a fresh install has no provider. The picker shows one
        // disabled, selected placeholder on top of the real options; it is not
        // part of the list and never takes part in the sort.
        if (unconfigured) {
          const placeholder = providerPlaceholderOption({ t: this.plugin.t });
          dropdown.addOption(placeholder.value, placeholder.label);
          // Disable the placeholder row, not the picker: the user must be able
          // to choose a provider from the empty state.
          const placeholderOption = dropdown.selectEl?.options?.[0];
          if (placeholderOption) placeholderOption.disabled = true;
        }
        for (const provider of providerPickerOptions({
          data,
          builtIns,
          selectedId: unconfigured ? "" : settings.aiProvider,
          resolveId,
          t: this.plugin.t,
        })) {
          dropdown.addOption(provider.id, provider.label);
        }

        dropdown.setValue(unconfigured ? "" : settings.aiProvider).onChange(async (value) => {
          // "" is the disabled placeholder: there is no way back to an empty
          // provider once one has been chosen, and no "None" entry.
          if (value) {
            await this.applyProviderChoice(value);
          }
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingApiKey"))
      .setDesc(this.plugin.t("settingApiKeyDesc"))
      .addText((text) => {
        text.inputEl.type = "password";
        text.setValue(settings.aiApiKey).onChange(async (value) => {
          settings.aiApiKey = value.trim();
          await this.plugin.saveSettings();
        });
      });

    // modelsForProvider always appends the free-text entry last. With no
    // provider chosen the picker is empty and disabled (SPEC 2.1).
    const modelState = modelPickerState({
      provider: settings.aiProvider,
      current: settings.aiModel,
      data,
      resolveId,
      t: this.plugin.t,
    });
    const models = modelState.options;
    const catalogueModels = models.filter((model) => model.value !== CUSTOM_MODEL_VALUE);
    const modelIsListed = catalogueModels.some((model) => model.value === settings.aiModel);
    const customModel = !modelState.disabled && !modelIsListed;
    let customRow: Setting | null = null;

    new Setting(containerEl)
      .setName(this.plugin.t("settingModel"))
      .setDesc(
        catalogueModels.length
          ? this.plugin.t("settingModelDescListed")
          : this.plugin.t("settingModelDescMissing")
      )
      .addDropdown((dropdown) => {
        if (modelState.disabled) {
          // Empty list, disabled, labelled "Select a provider first".
          dropdown.addOption("", modelState.placeholder);
          if (typeof dropdown.setDisabled === "function") dropdown.setDisabled(true);
          return;
        }
        for (const model of models) dropdown.addOption(model.value, model.text);
        dropdown.setValue(customModel ? CUSTOM_MODEL_VALUE : settings.aiModel).onChange(async (value) => {
          const wantsCustom = value === CUSTOM_MODEL_VALUE;
          if (customRow) customRow.settingEl.style.display = wantsCustom ? "" : "none";
          if (wantsCustom) {
            const input = customRow?.controlEl.querySelector("input") as HTMLInputElement | null;
            input?.focus();
            return;
          }
          settings.aiModel = value;
          await this.plugin.saveSettings();
          // Reasoning options are model-specific — refresh the pane so the
          // effort dropdown matches the model the user just picked.
          this.display();
        });
      });

    customRow = new Setting(containerEl)
      .setName(this.plugin.t("settingCustomModel"))
      .setDesc(this.plugin.t("settingCustomModelDesc"))
      .addText((text) =>
        text
          .setPlaceholder(this.plugin.t("placeholderModelId"))
          .setValue(settings.aiModel)
          .onChange(async (value) => {
            settings.aiModel = value.trim();
            await this.plugin.saveSettings();
          })
      );
    customRow.settingEl.style.display = customModel ? "" : "none";

    // Reasoning effort: options come from the model's models.dev declaration,
    // clipped by the core to what the provider dialect accepts. Without a
    // provider the picker is disabled and the stored sentinel is left alone.
    const reasoningDisabled = providerIsUnconfigured(settings.aiProvider);
    const reasoningOptions = reasoningDisabled
      ? []
      : this.plugin.reasoningOptionsFor(settings.aiProvider, settings.aiModel);
    const reasoningChoices = reasoningDepthChoices({ options: reasoningOptions, t: this.plugin.t });
    if (
      this.plugin.catalogLoaded &&
      settings.aiReasoningDepth &&
      !reasoningChoices.some((choice) => choice.value === settings.aiReasoningDepth)
    ) {
      // The newly selected model does not offer this level — fall back to lowest.
      settings.aiReasoningDepth = LOWEST_REASONING;
      void this.plugin.saveSettings();
    }
    const reasoningValue = reasoningChoices.some((choice) => choice.value === settings.aiReasoningDepth)
      ? settings.aiReasoningDepth
      : LOWEST_REASONING;
    const reasoningItems = reasoningChoices.some((choice) => choice.value === reasoningValue)
      ? reasoningChoices
      : [...reasoningChoices, { value: reasoningValue, text: reasoningValue }];

    new Setting(containerEl)
      .setName(this.plugin.t("settingReasoning"))
      .setDesc(reasoningOptions.length > 1 ? this.plugin.t("settingReasoningDesc") : this.plugin.t("settingReasoningDescNone"))
      .addDropdown((dropdown) => {
        if (reasoningDisabled) {
          // Stored sentinel stays untouched; the picker only waits for a provider.
          dropdown.addOption("", modelState.placeholder);
          if (typeof dropdown.setDisabled === "function") dropdown.setDisabled(true);
          return;
        }
        for (const choice of reasoningItems) dropdown.addOption(choice.value, choice.text);
        dropdown.setValue(reasoningValue).onChange(async (value) => {
          settings.aiReasoningDepth = value;
          await this.plugin.saveSettings();
        });
      });

    // The provider's api base is written into the value (not only a
    // placeholder) so the box is filled the moment a provider is chosen; it
    // stays an ordinary editable text override from there on. Without a
    // provider the box is empty and shows `https://` as its placeholder.
    const endpoint = endpointState({
      provider: settings.aiProvider,
      stored: settings.aiBaseUrl,
      data,
      builtIns,
      resolveId,
    });
    if (endpoint.autofill && !settings.aiBaseUrl.trim()) {
      settings.aiBaseUrl = endpoint.value;
      settings.aiEndpointStale = true;
      void this.plugin.saveSettings();
    }
    new Setting(containerEl)
      .setName(this.plugin.t("settingBaseUrl"))
      .setDesc(this.plugin.t("settingBaseUrlDesc"))
      .addText((text) =>
        text
          .setPlaceholder(endpoint.placeholder)
          .setValue(endpoint.value)
          .onChange(async (value) => {
            settings.aiBaseUrl = value.trim();
            // Anything typed here is the user's own value: never overwritten.
            settings.aiEndpointStale = false;
            await this.plugin.saveSettings();
          })
      );

    // The pane's primary action. Without an AI provider it stays disabled and
    // explains why with the same localized message the request path throws.
    const needsProvider = settings.engine === "ai" && providerIsUnconfigured(settings.aiProvider);
    new Setting(containerEl)
      .setName(this.plugin.t("settingTranslateNow"))
      .setDesc(this.plugin.t("settingTranslateNowDesc"))
      .addButton((button) => {
        button.setButtonText(this.plugin.t("btnTranslateNow")).onClick(() => this.translateExample());
        if (needsProvider) {
          button.setDisabled(true);
          button.buttonEl.setAttribute("title", this.plugin.t("providerRequiredError"));
          button.buttonEl.setAttribute("aria-label", this.plugin.t("providerRequiredError"));
        }
      });

    new Setting(containerEl).setName(this.plugin.t("sectionGlossary")).setHeading();
    const glossarySetting = new Setting(containerEl)
      .setName(this.plugin.t("settingGlossary"))
      .setDesc(this.plugin.t("settingGlossaryDesc", { COUNT: settings.glossary.length }));
    // Explicit row class instead of CSS :has() (community scan CSS LINT).
    glossarySetting.settingEl.addClass("dualtran-glossary-setting");
    glossarySetting.addTextArea((text) => {
      text.setValue(serializeGlossary(settings.glossary));
      text.inputEl.rows = 8;
      text.inputEl.addClass("dualtran-glossary-input");
      text.onChange(async (value) => {
        settings.glossary = parseGlossary(value);
        await this.plugin.saveSettings();
      });
    });
    glossarySetting.addButton((button) =>
      button.setButtonText(this.plugin.t("glossaryImport")).onClick(() => this.importGlossary())
    );
    glossarySetting.addButton((button) =>
      button.setButtonText(this.plugin.t("glossaryExport")).onClick(() => void this.exportGlossary())
    );

    new Setting(containerEl).setName(this.plugin.t("sectionBatch")).setHeading();
    new Setting(containerEl)
      .setName(this.plugin.t("settingBatchLimit"))
      .setDesc(this.plugin.t("settingBatchLimitDesc"))
      .addDropdown((dropdown) => {
        for (const value of [5, 10, 15, 20]) dropdown.addOption(String(value), String(value));
        dropdown.setValue(String(settings.batchLimit)).onChange(async (value) => {
          settings.batchLimit = Number(value);
          await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName(this.plugin.t("settingBatchConcurrency"))
      .addDropdown((dropdown) => {
        for (const value of [1, 2, 3]) dropdown.addOption(String(value), String(value));
        dropdown.setValue(String(settings.batchConcurrency)).onChange(async (value) => {
          settings.batchConcurrency = Number(value);
          await this.plugin.saveSettings();
        });
      });
    new Setting(containerEl)
      .setName(this.plugin.t("settingBatchSkip"))
      .setDesc(this.plugin.t("settingBatchSkipDesc"))
      .addToggle((toggle) =>
        toggle.setValue(settings.batchSkipExisting).onChange(async (value) => {
          settings.batchSkipExisting = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName(this.plugin.t("sectionReading")).setHeading();
    new Setting(containerEl)
      .setName(this.plugin.t("settingReadingStyle"))
      .setDesc(this.plugin.t("settingReadingStyleDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("accent", this.plugin.t("readingStyleAccent"));
        dropdown.addOption("quote", this.plugin.t("readingStyleQuote"));
        dropdown.addOption("muted", this.plugin.t("readingStyleMuted"));
        dropdown.addOption("underline", this.plugin.t("readingStyleUnderline"));
        dropdown.setValue(settings.readingStyle).onChange(async (value) => {
          settings.readingStyle = value as ReadingStyle;
          await this.plugin.saveSettings();
          this.plugin.applyReadingStyle();
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingReadingButton"))
      .setDesc(this.plugin.t("settingReadingButtonDesc"))
      .addToggle((toggle) =>
        toggle.setValue(settings.readingButton).onChange(async (value) => {
          settings.readingButton = value;
          await this.plugin.saveSettings();
          this.plugin.updateReadingFab();
        })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingReadingCopy"))
      .setDesc(this.plugin.t("settingReadingCopyDesc"))
      .addToggle((toggle) =>
        toggle.setValue(settings.readingCopyButton).onChange(async (value) => {
          settings.readingCopyButton = value;
          await this.plugin.saveSettings();
          this.plugin.refreshReadingCopy();
        })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingReadingBubble"))
      .setDesc(this.plugin.t("settingReadingBubbleDesc"))
      .addToggle((toggle) =>
        toggle.setValue(settings.readingSelectionBubble).onChange(async (value) => {
          settings.readingSelectionBubble = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl).setName(this.plugin.t("sectionNote")).setHeading();
    new Setting(containerEl)
      .setName(this.plugin.t("settingOutputMode"))
      .setDesc(this.plugin.t("settingOutputModeDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("bilingual", this.plugin.t("noteOutputBilingual"));
        dropdown.addOption("translation", this.plugin.t("noteOutputTranslation"));
        dropdown.addOption("split", this.plugin.t("noteOutputSplit"));
        dropdown.setValue(settings.noteOutputMode).onChange(async (value) => {
          settings.noteOutputMode = value as NoteOutputMode;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingTranslateTitle"))
      .addToggle((toggle) =>
        toggle.setValue(settings.translateFileName).onChange(async (value) => {
          settings.translateFileName = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingBacklink"))
      .addToggle((toggle) =>
        toggle.setValue(settings.addBacklink).onChange(async (value) => {
          settings.addBacklink = value;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName(this.plugin.t("settingOutputFolder"))
      .setDesc(this.plugin.t("settingOutputFolderDesc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("", this.plugin.t("outputFolderSame"));
        dropdown.addOption("译文", this.plugin.t("outputFolderSub"));
        dropdown.setValue(settings.outputFolder).onChange(async (value) => {
          settings.outputFolder = value;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(this.plugin.t("settingTest"))
      .setDesc(this.plugin.t("settingTestDesc"))
      .addButton((button) =>
        button.setButtonText(this.plugin.t("settingTest")).onClick(async () => {
          button.setDisabled(true).setButtonText(this.plugin.t("settingTesting"));
          try {
            new Notice(await this.plugin.testConnection());
          } catch (error) {
            noticeError(
              this.plugin.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) })
            );
          } finally {
            button.setDisabled(false).setButtonText(this.plugin.t("settingTest"));
          }
        })
      );
    // Feedback channel (FEEDBACK SPEC 1.0.0, F1–F4): one row, two destinations —
    // a pre-filled GitHub issue and the no-GitHub-account email fallback. The row
    // is rendered from `feedbackEntries()` so the gate asserts the same projection
    // the user sees.
    for (const entry of feedbackEntries((key) => this.plugin.t(key), {
      version: this.plugin.manifest.version,
      platform: feedbackPlatform(),
    })) {
      new Setting(containerEl)
        .setName(entry.name)
        .setDesc(entry.desc)
        .addButton((button) =>
          button.setButtonText(entry.buttons[0].text).onClick(() => openFeedback(entry.buttons[0].url))
        )
        .addButton((button) =>
          button.setButtonText(entry.buttons[1].text).onClick(() => openFeedback(entry.buttons[1].url))
        );
    }

    // Adopt the store snapshot every time the pane opens (cheap after the
    // first read); a background refresh that landed meanwhile redraws here.
    void this.plugin.ensureCatalog().then((changed) => {
      if (changed) this.redrawAfterLoad();
    });
  }

  /**
   * Provider picker choice (SPEC 2.1). Picking a real provider fills the model
   * list, writes the provider api into the endpoint *value*, enables reasoning
   * and redraws. An endpoint the user typed is never overwritten; the pane's own
   * autofilled value follows the provider. `""` (the placeholder) is ignored.
   */
  private async applyProviderChoice(value: string): Promise<void> {
    if (!value) return;
    const settings = this.plugin.settings;
    const builtIns = this.plugin.builtInProviders;
    const resolveId = (id: string) => this.plugin.resolveProviderId(id);
    const data = this.plugin.catalog;

    const nextModel = pickModelForProvider({
      models: modelsForProvider({ provider: value, data, resolveId }),
      current: settings.aiModel,
      provider: value,
      smartDefault: (args) => this.plugin.smartDefaultModel(args),
    });
    const nextBaseUrl = effectiveBaseUrl({ provider: value, data, builtIns, resolveId });
    const previousBaseUrl = effectiveBaseUrl({ provider: settings.aiProvider, data, builtIns, resolveId });
    const untouched = settings.aiEndpointStale;
    const previousEndpoint = settings.aiBaseUrl;
    // The endpoint box always carries a value: an untouched box (or one still
    // on the previous default) follows the provider, a typed override survives.
    const nextEndpoint = resolveEndpointOnProviderChange({
      current: settings.aiBaseUrl,
      previousDefault: previousBaseUrl,
      nextDefault: nextBaseUrl,
      untouched,
    });
    // Fresh provider: the model belongs to the old provider and must not leak.
    // This must also run on a fresh install where aiBaseUrl is still empty;
    // otherwise the model picker falls into its custom-entry state.
    if (value !== settings.aiProvider || !settings.aiModel) {
      settings.aiModel = nextModel || "";
    }
    settings.aiBaseUrl = nextEndpoint;
    settings.aiEndpointStale = untouched || nextEndpoint !== previousEndpoint;
    settings.aiProvider = value;
    await this.plugin.saveSettings();
    this.display();
  }

  /** Primary pane action: translate a short sample with the configured engine. */
  private async translateExample(): Promise<void> {
    try {
      const [translated] = await this.plugin.translateBlocks([this.plugin.t("translateExampleText")]);
      new Notice(this.plugin.t("noticeExample", { TEXT: translated ?? "" }));
    } catch (error) {
      noticeError(this.plugin.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** Import a `source=target` text file into the glossary. */
  private importGlossary(): void {
    const input = this.containerEl.createEl("input", { type: "file" });
    input.accept = ".txt,.md,text/plain,text/markdown";
    input.addClass("dualtran-file-input");
    input.addEventListener("change", () => {
      void this.readGlossaryFile(input);
    });
    input.click();
  }

  private async readGlossaryFile(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    try {
      const entries = parseGlossary(await file.text());
      this.plugin.settings.glossary = entries;
      await this.plugin.saveSettings();
      new Notice(this.plugin.t("noticeGlossaryImported", { COUNT: entries.length }));
      this.display();
    } catch (error) {
      noticeError(this.plugin.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** Export the glossary as `DualTran/glossary.txt` (round-trippable). */
  private async exportGlossary(): Promise<void> {
    try {
      if (!this.plugin.app.vault.getAbstractFileByPath("DualTran")) {
        await this.plugin.app.vault.createFolder("DualTran");
      }
      const path = "DualTran/glossary.txt";
      await this.plugin.app.vault.adapter.write(
        path,
        serializeGlossary(this.plugin.settings.glossary) + "\n"
      );
      new Notice(this.plugin.t("noticeGlossaryExported", { PATH: path }));
    } catch (error) {
      noticeError(this.plugin.t("noticeError", { ERROR: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** Redraw once the catalogue changed — but never while the user is typing in the pane. */
  private redrawAfterLoad(): void {
    const active = document.activeElement as HTMLElement | null;
    const typing =
      !!active &&
      (active.tagName === "INPUT" || active.tagName === "TEXTAREA") &&
      this.containerEl.contains(active);
    if (typing) return;
    this.display();
  }

  /** Called after a background catalogue refresh: redraw only while the pane is mounted and idle. */
  redrawIfIdle(): void {
    if (!this.containerEl.isConnected) return;
    this.redrawAfterLoad();
  }
}
