/**
 * Settings shape for DualTran for Obsidian. Pure module — no obsidian import,
 * so it stays unit-testable.
 */
import { sanitizeGlossary, type GlossaryEntry } from "./glossary";

export type Engine = "google" | "ai";

/** Reading-view translation style; all values map to CSS classes. */
export type ReadingStyle = "accent" | "quote" | "muted" | "underline";

export const READING_STYLES: ReadingStyle[] = ["accent", "quote", "muted", "underline"];

/** How a whole-note translation is written next to the source note. */
export type NoteOutputMode = "translation" | "bilingual" | "split";

export const NOTE_OUTPUT_MODES: NoteOutputMode[] = ["translation", "bilingual", "split"];

/** Default is the interleaved copy (D4): information-preserving and easy to check. */
export const DEFAULT_NOTE_OUTPUT_MODE: NoteOutputMode = "bilingual";

/**
 * Persisted value meaning "use the lowest reasoning level the current model
 * accepts". Resolved at request time (model-dependent), never sent to the core.
 */
export const LOWEST_REASONING = "__lowest__";

/** Placeholder shown in the AI endpoint box while no provider is selected. */
export const ENDPOINT_PLACEHOLDER = "https://";

export interface DualTranSettings {
  engine: Engine;
  sourceLanguage: string;
  targetLanguage: string;
  /** models.dev / built-in provider id; "" = unconfigured (fresh install). */
  aiProvider: string;
  aiApiKey: string;
  aiModel: string;
  aiReasoningDepth: string;
  aiBaseUrl: string;
  /**
   * True when the endpoint box was filled with a provider default and the user
   * has not typed anything yet (false otherwise, and always false while no
   * provider is selected). Lets a provider switch tell "untouched" apart from
   * "the user typed exactly the previous default".
   */
  aiEndpointStale: boolean;
  /** Interface language override ("" = follow Obsidian). */
  uiLang: string;
  /** Whole-note output: translation-only, interleaved, or split view. */
  noteOutputMode: NoteOutputMode;
  /** Translate the note title and use it as the output file name. */
  translateFileName: boolean;
  /** Prepend a `[[source]]` backlink to translated copies. */
  addBacklink: boolean;
  /** First-run target-language prompt has been answered. */
  firstRunDone: boolean;
  /** How many times the user chose "later" on the first-run prompt. */
  firstRunSkips: number;
  /** Reading-view translation style. */
  readingStyle: ReadingStyle;
  /** Show the floating translate button in reading view. */
  readingButton: boolean;
  /** Show a copy button when hovering a translated block (desktop). */
  readingCopyButton: boolean;
  /** Show the selection bubble in desktop reading view. */
  readingSelectionBubble: boolean;
  /** Optional vault-relative subfolder for translated copies ("" = same dir). */
  outputFolder: string;
  /** Library-wide `source=target` terms. */
  glossary: GlossaryEntry[];
  /** Maximum notes in one batch (1–20). */
  batchLimit: number;
  /** Parallel notes in a batch (1–3). */
  batchConcurrency: number;
  /** Skip notes whose canonical output already exists. */
  batchSkipExisting: boolean;
  /** Number of successful translations (local only). */
  successCount: number;
  /** Last time the review prompt was shown (0 = never). */
  reviewPromptedAt: number;
  /** User asked not to see the review prompt again. */
  reviewPromptDone: boolean;
}

/**
 * A fresh install has NO AI provider. The picker shows a disabled placeholder
 * until the user chooses one, and every AI path refuses to run without it —
 * there is no silent OpenAI (or custom) fallback.
 */
export const DEFAULT_SETTINGS: DualTranSettings = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "en",
  aiProvider: "",
  aiApiKey: "",
  aiModel: "",
  aiReasoningDepth: LOWEST_REASONING,
  aiBaseUrl: "",
  aiEndpointStale: false,
  uiLang: "",
  noteOutputMode: DEFAULT_NOTE_OUTPUT_MODE,
  translateFileName: true,
  addBacklink: true,
  firstRunDone: false,
  firstRunSkips: 0,
  readingStyle: "accent",
  readingButton: true,
  readingCopyButton: true,
  readingSelectionBubble: false,
  outputFolder: "",
  glossary: [],
  batchLimit: 20,
  batchConcurrency: 2,
  batchSkipExisting: true,
  successCount: 0,
  reviewPromptedAt: 0,
  reviewPromptDone: false,
};

/**
 * Coerce persisted data (loadData() may return anything) into a valid settings
 * object: unknown fields are dropped, non-string strings fall back to the
 * defaults, an unknown engine value falls back to the default engine, and a
 * stored endpoint that differs from the provider default counts as user-edited.
 *
 * Stored values are never rewritten: an empty provider stays empty and any
 * provider id is kept verbatim.
 */
export function sanitizeSettings(raw: unknown): DualTranSettings {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const settings: DualTranSettings = { ...DEFAULT_SETTINGS };
  if (source.engine === "google" || source.engine === "ai") {
    settings.engine = source.engine;
  }
  const stringKeys = [
    "sourceLanguage",
    "targetLanguage",
    "aiProvider",
    "aiApiKey",
    "aiModel",
    "aiReasoningDepth",
    "aiBaseUrl",
    "uiLang",
  ] as const;
  for (const key of stringKeys) {
    if (typeof source[key] === "string") {
      settings[key] = source[key];
    }
  }
  if (typeof source.aiEndpointStale === "boolean") {
    settings.aiEndpointStale = source.aiEndpointStale;
  } else {
    // No flag persisted yet (older install or a hand-written config): a
    // non-empty box counts as user text and is never overwritten.
    settings.aiEndpointStale = false;
  }
  if (typeof source.noteOutputMode === "string" && NOTE_OUTPUT_MODES.includes(source.noteOutputMode as NoteOutputMode)) {
    settings.noteOutputMode = source.noteOutputMode as NoteOutputMode;
  }
  for (const key of ["translateFileName", "addBacklink", "firstRunDone"] as const) {
    if (typeof source[key] === "boolean") settings[key] = source[key];
  }
  if (typeof source.firstRunSkips === "number" && Number.isFinite(source.firstRunSkips) && source.firstRunSkips >= 0) {
    settings.firstRunSkips = Math.floor(source.firstRunSkips);
  }
  if (typeof source.readingStyle === "string" && READING_STYLES.includes(source.readingStyle as ReadingStyle)) {
    settings.readingStyle = source.readingStyle as ReadingStyle;
  }
  if (typeof source.readingButton === "boolean") settings.readingButton = source.readingButton;
  if (typeof source.readingCopyButton === "boolean") {
    settings.readingCopyButton = source.readingCopyButton;
  }
  if (typeof source.readingSelectionBubble === "boolean") {
    settings.readingSelectionBubble = source.readingSelectionBubble;
  }
  if (typeof source.outputFolder === "string") {
    const folder = source.outputFolder.trim().replace(/^\/+|\/+$/g, "");
    if (folder && !folder.includes("..") && folder.length <= 40) settings.outputFolder = folder;
  }
  settings.glossary = sanitizeGlossary(source.glossary);
  if (typeof source.batchLimit === "number" && Number.isFinite(source.batchLimit)) {
    settings.batchLimit = Math.min(20, Math.max(1, Math.floor(source.batchLimit)));
  }
  if (typeof source.batchConcurrency === "number" && Number.isFinite(source.batchConcurrency)) {
    settings.batchConcurrency = Math.min(3, Math.max(1, Math.floor(source.batchConcurrency)));
  }
  if (typeof source.batchSkipExisting === "boolean") settings.batchSkipExisting = source.batchSkipExisting;
  if (typeof source.successCount === "number" && Number.isFinite(source.successCount) && source.successCount >= 0) {
    settings.successCount = Math.floor(source.successCount);
  }
  if (typeof source.reviewPromptedAt === "number" && Number.isFinite(source.reviewPromptedAt) && source.reviewPromptedAt >= 0) {
    settings.reviewPromptedAt = Math.floor(source.reviewPromptedAt);
  }
  if (typeof source.reviewPromptDone === "boolean") settings.reviewPromptDone = source.reviewPromptDone;
  return settings;
}
