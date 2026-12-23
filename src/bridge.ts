/**
 * Host-agnostic translation bridge over @dualtran/core.
 *
 * Everything is dependency-injected ({ core, fetchImpl, getSettings }) so the
 * unit suite runs against stub cores with zero module mocking and zero network.
 * The only real import of the vendored core lives in src/coreAdapter.ts.
 */
import { LOWEST_REASONING, type DualTranSettings } from "./settings";
import {
  emptyGoogleBatchStats,
  GOOGLE_BATCH_SIZE,
  isVerbatimBatch,
  normalizeForCompare,
  runGoogleBatches,
  type GoogleBatchStats,
} from "./googleBatch";
import { isLikelyTargetLanguage } from "./targetLanguage";
import {
  glossaryPrompt,
  protectGlossary,
  restoreGlossary,
  selectGlossaryForText,
  type GlossaryEntry,
} from "./glossary";

/** English source string for the unconfigured-provider error (overridable). */
export const PROVIDER_REQUIRED_ERROR = "Choose an AI provider in settings before translating.";

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export type FetchLike = (url: string, init?: FetchInitLike) => Promise<FetchResponseLike>;

/**
 * The AI SDK calls a WHATWG `fetch` and reads `response.headers`/`response.body`,
 * so the AI path cannot use the thin FetchResponseLike adapter above — it needs
 * a real Response. requestUrl still backs it (Electron's net stack ignores CORS),
 * which is what keeps providers like Anthropic usable from the `app://` origin.
 */
export type ResponseFetchLike = (url: string, init?: FetchInitLike) => Promise<Response>;

export interface CoreLike {
  translateGoogle(args: {
    sourceArray: string[];
    sourceLanguage: string;
    targetLanguage: string;
    cache: unknown;
    fetchImpl: FetchLike | null;
  }): Promise<string[]>;
  streamChat(args: {
    provider: string;
    apiKey: string;
    model: string;
    messages: Array<{ role: string; content: string }>;
    extra?: Record<string, unknown>;
    store?: unknown;
    fetch?: unknown;
    reasoningDepth?: string;
    onChunk?: (text: string) => void;
  }): Promise<{ totalChunks: number; streamError: unknown }>;
  buildTranslationMessages(args: { content: string; targetLanguageName: string }): {
    system: string;
    assistant: string;
  };
  codeToLanguageNameInEnglish?(code: string): string;
  formatAiError(error: unknown): { message: string };
}

/** Trim every block, drop the ones that became empty, keep the order. */
export function normalizeBlocks(blocks: string[]): string[] {
  return blocks.map((block) => block.trim()).filter((block) => block.length > 0);
}

/** Per-text outcome so one failed paragraph never discards the whole note. */
export interface TextTranslation {
  ok: boolean;
  text: string;
  error?: string;
  /**
   * The engine returned the source unchanged (the unit is already in the
   * target language, or Google echoed a whole batch verbatim). Callers must
   * not treat this as a fresh translation: reading view neither displays nor
   * caches it.
   */
  passthrough?: boolean;
}

export interface TranslateOptions {
  /** Note path: ask the model to keep ⟦DT:n⟧ tokens intact. */
  preservePlaceholders?: boolean;
  onProgress?: (done: number, total: number) => void;
  /** Called as soon as one input unit has an outcome (AI: per block). */
  onUnitResult?: (index: number, result: TextTranslation) => void;
  signal?: AbortSignal;
  /** Library glossary; defaults to the settings value at dispatch time. */
  glossary?: GlossaryEntry[];
}

/**
 * Adapt Obsidian's requestUrl() (no CORS on desktop or mobile) to the fetch
 * surface @dualtran/core expects: (url, init) → { ok, status, statusText, text() }.
 * throw:false keeps HTTP errors as data so the core maps them to its own
 * "Google translation failed: …" error messages instead of raw exceptions.
 */
export function createRequestUrlFetch(
  requestUrl: (req: { url: string; method?: string; headers?: unknown; body?: unknown; throw?: boolean }) => Promise<{
    status: number;
    text: string;
  }>
): FetchLike {
  return async (url, init = {}) => {
    const res = await requestUrl({
      url,
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      throw: false,
    });
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      statusText: "",
      text: async () => res.text,
      // models.dev store and core client resolution read JSON bodies.
      json: async () => JSON.parse(res.text) as unknown,
    };
  };
}

export function createResponseFetch(
  requestUrl: (req: { url: string; method?: string; headers?: unknown; body?: unknown; throw?: boolean }) => Promise<{
    status: number;
    headers?: Record<string, string>;
    text: string;
  }>
): ResponseFetchLike {
  return async (url, init = {}) => {
    const res = await requestUrl({
      url,
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      throw: false,
    });
    const headers = new Headers();
    const contentType = res.headers?.["content-type"] || res.headers?.["Content-Type"];
    if (contentType) headers.set("content-type", contentType);
    // 204/304 must not carry a body, otherwise the Response constructor throws.
    const body = res.status === 204 || res.status === 304 ? null : res.text;
    return new Response(body, { status: res.status, headers });
  };
}

export function createBridge({
  core,
  fetchImpl,
  getSettings,
  getStore,
  aiFetch,
  resolveReasoningDepth,
  providerRequiredError,
  googleRetry,
}: {
  core: CoreLike;
  fetchImpl: FetchLike | null;
  getSettings: () => DualTranSettings;
  /** models.dev store; lets the core resolve catalogue-only providers' endpoints. */
  getStore?: () => unknown;
  /** CORS-free transport for the AI SDK; without it the renderer's fetch applies. */
  aiFetch?: ResponseFetchLike;
  /** Model-aware effort resolution; defaults to the stored string (sentinel → ""). */
  resolveReasoningDepth?: (settings: DualTranSettings) => string;
  /**
   * Localized "no provider chosen" message (SPEC 2.1). Without it the English
   * source string is used, so an unconfigured AI request never guesses a
   * provider or reaches the network.
   */
  providerRequiredError?: () => string;
  /** Tuning for the Google 429/5xx shrink-retry fallback (tests inject sleep). */
  googleRetry?: {
    batchSize?: number;
    retryBatchSize?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  };
}) {
  let lastGoogleStats: GoogleBatchStats | null = null;

  /** AI path: one streaming chat request per block, per-block failures reported. */
  async function translateTextsAi(
    blocks: string[],
    settings: DualTranSettings,
    options: TranslateOptions
  ): Promise<TextTranslation[]> {
    // SPEC 2.1: no provider means no request. Never substitute a default
    // provider here — the user has to choose one in settings first.
    const provider = (settings.aiProvider || "").trim();
    if (!provider) {
      throw new Error(providerRequiredError ? providerRequiredError() : PROVIDER_REQUIRED_ERROR);
    }
    const results: TextTranslation[] = [];
    for (let index = 0; index < blocks.length; index += 1) {
      const content = blocks[index];
      if (options.signal?.aborted) {
        const cancelled = { ok: false, text: content, error: "Cancelled" };
        results.push(cancelled);
        options.onUnitResult?.(index, cancelled);
        continue;
      }
      try {
        const targetLanguageName =
          core.codeToLanguageNameInEnglish?.(settings.targetLanguage) || settings.targetLanguage;
        const glossaryEntries = selectGlossaryForText(content, options.glossary ?? []);
        const protectedBlock = protectGlossary(content, glossaryEntries);
        const prompt = core.buildTranslationMessages({ content: protectedBlock.text, targetLanguageName });
        let system = prompt.system;
        const promptGlossary = glossaryPrompt(glossaryEntries);
        if (promptGlossary) system += `\n\n${promptGlossary}`;
        if (options.preservePlaceholders) {
          system +=
            "\n\nKeep every ⟦DT:n⟧ and ⟦GT:n⟧ token exactly as written. Do not translate, remove, duplicate, or reorder these tokens.";
        }
        // Message shape mirrors the extension's fetchSSE assembly (system prompt +
        // acknowledgment + content) so translation quality matches the product.
        const messages = [
          { role: "system", content: system },
          { role: "user", content: "I understand. Please give me the text." },
          { role: "user", content: protectedBlock.text },
        ];
        let text = "";
        const reasoningDepth = resolveReasoningDepth
          ? resolveReasoningDepth(settings)
          : settings.aiReasoningDepth === LOWEST_REASONING
            ? ""
            : settings.aiReasoningDepth || "";
        const { totalChunks, streamError } = await core.streamChat({
          provider,
          apiKey: settings.aiApiKey,
          model: settings.aiModel,
          messages,
          extra: settings.aiBaseUrl ? { baseURL: settings.aiBaseUrl } : {},
          store: getStore ? getStore() ?? null : null,
          fetch: aiFetch,
          reasoningDepth,
          onChunk: (chunk) => {
            text += chunk;
          },
        });
        if (streamError) {
          throw new Error(core.formatAiError(streamError).message);
        }
        if (totalChunks === 0) {
          throw new Error("No response from AI provider");
        }
        const restored = restoreGlossary(text, protectedBlock.placeholders);
        if (!restored.ok) {
          throw new Error("The AI provider dropped a glossary token");
        }
        const result = { ok: true, text: restored.text };
        results.push(result);
        options.onUnitResult?.(index, result);
      } catch (error) {
        const result = {
          ok: false,
          text: content,
          error: error instanceof Error ? error.message : String(error),
        };
        results.push(result);
        options.onUnitResult?.(index, result);
      }
      options.onProgress?.(index + 1, blocks.length);
    }
    return results;
  }

  /** Final text for one Google unit; an unchanged reply is a passthrough, not a translation. */
  function finishGoogleUnit(
    entry: { text: string; placeholders: Array<{ token: string; target: string }> },
    translatedText: string,
    original: string
  ): TextTranslation {
    const restored = restoreGlossary(translatedText, entry.placeholders);
    if (!restored.ok) {
      return { ok: false, text: original, error: "Google dropped a glossary token" };
    }
    if (normalizeForCompare(restored.text) === normalizeForCompare(original)) {
      // Google echoed the source: the unit is already in the target language
      // (or the batch auto-detect matched it). Never accept it as a translation.
      return { ok: true, text: original, passthrough: true };
    }
    return { ok: true, text: restored.text };
  }

  /**
   * Last-resort fallback for a batch Google echoed verbatim: ask for every
   * unit on its own so each one gets its own auto-detection.
   */
  async function retryGoogleUnitsIndividually(
    indexes: number[],
    protectedBlocks: Array<{ text: string; placeholders: Array<{ token: string; target: string }> }>,
    blocks: string[],
    settings: DualTranSettings,
    options: TranslateOptions
  ): Promise<TextTranslation[]> {
    const units: TextTranslation[] = [];
    for (const index of indexes) {
      const original = blocks[index];
      if (options.signal?.aborted) {
        units.push({ ok: false, text: original, error: "Cancelled" });
        continue;
      }
      const entry = protectedBlocks[index];
      try {
        const [translated] = await core.translateGoogle({
          sourceArray: [entry.text],
          sourceLanguage: settings.sourceLanguage,
          targetLanguage: settings.targetLanguage,
          cache: null,
          fetchImpl,
        });
        if (!translated) {
          units.push({
            ok: false,
            text: original,
            error: "Google returned fewer translations than requested",
          });
          continue;
        }
        units.push(finishGoogleUnit(entry, translated, original));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        units.push({ ok: false, text: original, error: message });
      }
    }
    return units;
  }

  /** Google path: 20-unit batches with a bounded 429/5xx shrink retry. */
  async function translateTextsGoogle(
    blocks: string[],
    settings: DualTranSettings,
    options: TranslateOptions
  ): Promise<TextTranslation[]> {
    const protectedBlocks = blocks.map((text) =>
      protectGlossary(text, selectGlossaryForText(text, options.glossary ?? []))
    );
    lastGoogleStats = null;

    // Cancelled before the first request: every unit (including the ones that
    // would be skipped locally) reports Cancelled, never a success.
    if (options.signal?.aborted) {
      const cancelled = blocks.map((text) => ({ ok: false, text, error: "Cancelled" }));
      cancelled.forEach((result, index) => options.onUnitResult?.(index, result));
      options.onProgress?.(blocks.length, blocks.length);
      lastGoogleStats = { ...emptyGoogleBatchStats(), aborted: true };
      return cancelled;
    }

    // A unit already in the target language can make Google auto-detect the
    // whole joined batch as the target language and echo every unit verbatim.
    // Leave those units out of the request entirely.
    const results = new Array<TextTranslation>(blocks.length);
    const pending: number[] = [];
    blocks.forEach((block, index) => {
      if (isLikelyTargetLanguage(block, settings.targetLanguage)) {
        const result: TextTranslation = { ok: true, text: block, passthrough: true };
        results[index] = result;
        options.onUnitResult?.(index, result);
      } else {
        pending.push(index);
      }
    });
    if (pending.length === 0) {
      options.onProgress?.(blocks.length, blocks.length);
      lastGoogleStats = emptyGoogleBatchStats();
      return results;
    }

    const prefilled = blocks.length - pending.length;
    const outcome = await runGoogleBatches({
      total: pending.length,
      batchSize: googleRetry?.batchSize ?? GOOGLE_BATCH_SIZE,
      maxRetryBatchSize: googleRetry?.retryBatchSize,
      baseDelayMs: googleRetry?.baseDelayMs,
      maxDelayMs: googleRetry?.maxDelayMs,
      sleep: googleRetry?.sleep,
      signal: options.signal,
      translate: async (start, end) => {
        const sliceIndexes = pending.slice(start, end);
        const slice = sliceIndexes.map((index) => protectedBlocks[index]);
        try {
          const translated = await core.translateGoogle({
            sourceArray: slice.map((entry) => entry.text),
            sourceLanguage: settings.sourceLanguage,
            targetLanguage: settings.targetLanguage,
            cache: null,
            fetchImpl,
          });
          // Google detects ONE language for the whole q; a verbatim reply is
          // not a translation. Retry unit by unit so each unit is detected on
          // its own (single-unit auto-detection is correct).
          if (
            slice.length > 1 &&
            translated.length === slice.length &&
            isVerbatimBatch(
              slice.map((entry) => entry.text),
              translated
            )
          ) {
            return retryGoogleUnitsIndividually(sliceIndexes, protectedBlocks, blocks, settings, options);
          }
          return slice.map((entry, index) => {
            const result = translated[index];
            const original = blocks[sliceIndexes[index]];
            if (!result) {
              return {
                ok: false,
                text: original,
                error: "Google returned fewer translations than requested",
              };
            }
            return finishGoogleUnit(entry, result, original);
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return sliceIndexes.map((index) => ({
            ok: false,
            text: blocks[index],
            error: message,
          }));
        }
      },
      onResult: (index, result) => {
        const original = pending[index];
        results[original] = result;
        options.onUnitResult?.(original, result);
      },
      onProgress: (done) => options.onProgress?.(prefilled + done, blocks.length),
    });
    lastGoogleStats = outcome.stats;
    pending.forEach((original, index) => {
      results[original] = outcome.results[index];
    });
    return results;
  }

  /** Dispatch to the configured engine; empty input never touches the network. */
  async function translateTexts(blocks: string[], options: TranslateOptions = {}): Promise<TextTranslation[]> {
    if (blocks.length === 0) return [];
    const settings = getSettings();
    const effective: TranslateOptions = {
      ...options,
      glossary: options.glossary ?? settings.glossary ?? [],
    };
    if (settings.engine === "ai") {
      return translateTextsAi(blocks, settings, effective);
    }
    return translateTextsGoogle(blocks, settings, effective);
  }

  return {
    /**
     * Translate a batch of text blocks. Google goes out as ONE batched request
     * (the core builds it); AI streams one request per block. Empty input
     * short-circuits without touching the engine.
     */
    async translateBlocks(blocks: string[], options: TranslateOptions = {}): Promise<string[]> {
      const normalized = normalizeBlocks(blocks);
      if (normalized.length === 0) {
        return [];
      }
      const results = await translateTexts(normalized, options);
      const failed = results.find((result) => !result.ok);
      if (failed) {
        throw new Error(failed.error || "Translation failed");
      }
      return results.map((result) => result.text);
    },

    /** Per-text translation for whole notes: one failure keeps the others. */
    async translateTexts(blocks: string[], options: TranslateOptions = {}): Promise<TextTranslation[]> {
      return translateTexts(blocks, options);
    },

    /**
     * One aggregated error/retry snapshot from the most recent Google call
     * (null before the first call or while a call is in flight). Never emitted
     * per retry or per unit.
     */
    get lastGoogleStats(): GoogleBatchStats | null {
      return lastGoogleStats;
    },
  };
}
