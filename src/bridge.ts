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
import {
  glossaryPrompt,
  protectGlossary,
  restoreGlossary,
  selectGlossaryForText,
  type GlossaryEntry,
} from "./glossary";
import { buildTranslationUnit, parseAiTranslationReply } from "./aiProtocol";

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
  /** @dualtran/core sends a WHATWG Headers instance for POST form bodies. */
  headers?: Record<string, string> | Headers;
  body?: string;
  signal?: AbortSignal;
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
 * Obsidian's requestUrl() takes plain header records, while @dualtran/core
 * (built on the WHATWG fetch shape) passes a `Headers` instance. Flatten every
 * supported header shape before the requestUrl call; passing a Headers object
 * straight through loses the Content-Type of the Google batch POST.
 */
export function normalizeRequestHeaders(headers: unknown): Record<string, string> | undefined {
  if (!headers) return undefined;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const record: Record<string, string> = {};
    headers.forEach((value, key) => {
      record[key] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    const record: Record<string, string> = {};
    for (const pair of headers) {
      if (Array.isArray(pair) && typeof pair[0] === "string") {
        record[pair[0]] = String(pair[1]);
      }
    }
    return record;
  }
  return headers as Record<string, string>;
}

/**
 * Adapt Obsidian's requestUrl() (no CORS on desktop or mobile) to the fetch
 * surface @dualtran/core expects: (url, init) → { ok, status, statusText, text() }.
 * throw:false keeps HTTP errors as data so the core maps them to its own
 * "Google translation failed: …" error messages instead of raw exceptions.
 */
/** Find a Content-Type header regardless of key casing. */
function findContentType(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "content-type") return value;
  }
  return undefined;
}

export function createRequestUrlFetch(
  requestUrl: (req: {
    url: string;
    method?: string;
    headers?: unknown;
    contentType?: string;
    body?: unknown;
    throw?: boolean;
  }) => Promise<{
    status: number;
    text: string;
  }>
): FetchLike {
  return async (url, init = {}) => {
    const headers = normalizeRequestHeaders(init.headers);
    const contentType = findContentType(headers);
    const res = await requestUrl({
      url,
      method: init.method || "GET",
      headers,
      ...(contentType ? { contentType } : {}),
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
  requestUrl: (req: {
    url: string;
    method?: string;
    headers?: unknown;
    contentType?: string;
    body?: unknown;
    throw?: boolean;
  }) => Promise<{
    status: number;
    headers?: Record<string, string>;
    text: string;
  }>
): ResponseFetchLike {
  return async (url, init = {}) => {
    const requestHeaders = normalizeRequestHeaders(init.headers);
    const requestContentType = findContentType(requestHeaders);
    const res = await requestUrl({
      url,
      method: init.method || "GET",
      headers: requestHeaders,
      ...(requestContentType ? { contentType: requestContentType } : {}),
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
        // Message shape mirrors the extension's fetchSSE assembly
        // (src/contentScript/fetchSSE.js: system → assistant ack → user XML) so
        // the model gets what its system prompt describes: an XML unit inside
        // <译泽> tags. A bare user string made models answer "请提供需要翻译的
        // XML 内容。" and that refusal was saved as the translation.
        const unitId = `dt-${index}`;
        const messages = [
          { role: "system", content: system },
          {
            role: "assistant",
            content: prompt.assistant || "I understand. Please give me the text.",
          },
          { role: "user", content: buildTranslationUnit(protectedBlock.text, unitId) },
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
        // Only a <译泽> block is a translation; a reply that asks for the XML
        // (or acknowledges the acknowledgement) fails this unit instead of
        // being written into the note.
        const parsed = parseAiTranslationReply(text, unitId);
        if (!parsed.ok) {
          throw new Error(parsed.error);
        }
        const restored = restoreGlossary(parsed.text, protectedBlock.placeholders);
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

    // Every unit goes out in the batch. Local "already target language" text
    // filtering is deliberately NOT attempted here: a handwritten character
    // table misses common Simplified/Traditional variants (电/话/壞/電/話 …)
    // and silently skips conversions Google would perform. Instead, a verbatim
    // whole-batch reply is caught below and retried unit by unit.
    const results = new Array<TextTranslation>(blocks.length);
    const outcome = await runGoogleBatches({
      total: blocks.length,
      batchSize: googleRetry?.batchSize ?? GOOGLE_BATCH_SIZE,
      maxRetryBatchSize: googleRetry?.retryBatchSize,
      baseDelayMs: googleRetry?.baseDelayMs,
      maxDelayMs: googleRetry?.maxDelayMs,
      sleep: googleRetry?.sleep,
      signal: options.signal,
      translate: async (start, end) => {
        const sliceIndexes = Array.from({ length: end - start }, (_, offset) => start + offset);
        const slice = protectedBlocks.slice(start, end);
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
            const original = blocks[start + index];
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
        results[index] = result;
        options.onUnitResult?.(index, result);
      },
      onProgress: (done) => options.onProgress?.(done, blocks.length),
    });
    lastGoogleStats = outcome.stats;
    outcome.results.forEach((result, index) => {
      results[index] = result;
    });
    return results;
  }

  /**
   * Blank/whitespace-only units are resolved locally as passthrough: they must
   * never enter an engine request. Inside a Google batch an empty piece turns
   * the three-newline join into six newlines, which the core's five-newline
   * response split reads as a second concatenated request and truncates every
   * unit after it (DUAA-102). The result array stays index-aligned with the
   * input so planNote/applyResults pairing is unaffected.
   */
  function resolveBlankUnits(
    blocks: string[],
    options: TranslateOptions,
    pending: number[]
  ): TextTranslation[] {
    const results = new Array<TextTranslation>(blocks.length);
    for (let index = 0; index < blocks.length; index += 1) {
      const block = blocks[index];
      if (block.trim().length > 0) {
        pending.push(index);
        continue;
      }
      const local: TextTranslation = { ok: true, text: block, passthrough: true };
      results[index] = local;
      options.onUnitResult?.(index, local);
    }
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
    // An aborted run reports Cancelled for every unit, never an ok passthrough.
    if (effective.signal?.aborted) {
      return settings.engine === "ai"
        ? translateTextsAi(blocks, settings, effective)
        : translateTextsGoogle(blocks, settings, effective);
    }
    const pending: number[] = [];
    const results = resolveBlankUnits(blocks, effective, pending);
    if (pending.length === 0) {
      if (settings.engine !== "ai") lastGoogleStats = { ...emptyGoogleBatchStats() };
      effective.onProgress?.(blocks.length, blocks.length);
      return results;
    }
    const pendingBlocks = pending.map((index) => blocks[index]);
    const blankCount = blocks.length - pending.length;
    const engineOptions: TranslateOptions = {
      ...effective,
      onUnitResult: (index, result) => {
        const originalIndex = pending[index];
        if (originalIndex === undefined) return;
        results[originalIndex] = result;
        effective.onUnitResult?.(originalIndex, result);
      },
      onProgress: (done) =>
        effective.onProgress?.(Math.min(blocks.length, done + blankCount), blocks.length),
    };
    const engineResults =
      settings.engine === "ai"
        ? await translateTextsAi(pendingBlocks, settings, engineOptions)
        : await translateTextsGoogle(pendingBlocks, settings, engineOptions);
    pending.forEach((originalIndex, index) => {
      if (results[originalIndex] === undefined) {
        results[originalIndex] = engineResults[index] ?? {
          ok: false,
          text: blocks[originalIndex],
          error: "missing result",
        };
      }
    });
    return results;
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
