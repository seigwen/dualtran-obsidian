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
import {
  AI_MULTI_UNIT_INSTRUCTION,
  AI_TRANSLATION_TAG,
  aiReplyNotTranslationError,
  buildTranslationUnit,
  emptyAiBlockError,
  missingAiBlockError,
  parseAiBlockList,
  parseAiTranslationReply,
  resolveAiBlocks,
} from "./aiProtocol";
import { aiPackCharBudget, packAiBlocks, type ModelLimit } from "./aiBatch";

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
    signal?: AbortSignal;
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

/** One block prepared for the AI engine (glossary-protected, stable id). */
interface PreparedAiUnit {
  index: number;
  id: string;
  content: string;
  protectedText: string;
  placeholders: Array<{ token: string; target: string }>;
}

/** Outcome of one streaming request over a pack of units. */
interface AiAttemptResult {
  aborted: boolean;
  /** Request-level failure: provider error, empty stream. */
  error?: string;
  /** Units this attempt settled as ok. */
  resolved: number;
  /** Ids whose first block was present but empty. */
  empty: Set<string>;
  /** Raw reply text, for refusal / missing diagnostics. */
  reply: string;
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
  getModelLimits,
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
  /**
   * Model context/output limits for the AI packing budget (plan 177). null or
   * omitted = unknown (catalogue not loaded, custom provider/model) → fallback.
   */
  getModelLimits?: () => ModelLimit | null;
}) {
  let lastGoogleStats: GoogleBatchStats | null = null;

  /**
   * AI path (plan 177): consecutive blocks are packed into one streaming chat
   * request under a budget derived from the model's output limit, so a short
   * note is a single request. Blocks settle from the stream as their <译泽>
   * block closes; a partly resolved pack retries only its missing ids once;
   * a reply with no block at all (refusal, auth/network error) fails the pack
   * without retry.
   */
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
    const targetLanguageName =
      core.codeToLanguageNameInEnglish?.(settings.targetLanguage) || settings.targetLanguage;

    const units: PreparedAiUnit[] = blocks.map((content, index) => {
      const glossaryEntries = selectGlossaryForText(content, options.glossary ?? []);
      const protectedBlock = protectGlossary(content, glossaryEntries);
      return {
        index,
        id: `dt-${index}`,
        content,
        protectedText: protectedBlock.text,
        placeholders: protectedBlock.placeholders,
      };
    });

    const results = new Array<TextTranslation>(blocks.length);
    const settled = new Array<boolean>(blocks.length).fill(false);
    let done = 0;
    const settle = (unit: PreparedAiUnit, result: TextTranslation): void => {
      if (settled[unit.index]) return;
      settled[unit.index] = true;
      results[unit.index] = result;
      options.onUnitResult?.(unit.index, result);
      done += 1;
      options.onProgress?.(done, blocks.length);
    };
    const settleRemainingCancelled = (): void => {
      for (const unit of units) {
        if (!settled[unit.index]) {
          settle(unit, { ok: false, text: unit.content, error: "Cancelled" });
        }
      }
    };

    const budget = aiPackCharBudget(getModelLimits ? getModelLimits() : null);
    const packs = packAiBlocks(
      units.map((unit) => unit.protectedText),
      budget
    );

    const attemptPack = async (pack: PreparedAiUnit[]): Promise<AiAttemptResult> => {
      const ids = pack.map((unit) => unit.id);
      const idMap = new Map(pack.map((unit) => [unit.id, unit] as const));
      // Every unit keeps its own placeholder table; the system prompt lists the
      // union of the glossary terms the pack needs.
      const glossaryEntries: GlossaryEntry[] = [];
      const seenGlossary = new Set<string>();
      for (const unit of pack) {
        for (const entry of selectGlossaryForText(unit.content, options.glossary ?? [])) {
          const key = `${entry.source}\u0000${entry.target}`;
          if (seenGlossary.has(key)) continue;
          seenGlossary.add(key);
          glossaryEntries.push(entry);
        }
      }
      // Message shape mirrors the extension's fetchSSE assembly
      // (src/contentScript/fetchSSE.js: system → assistant ack → user XML) so
      // the model gets what its system prompt describes: XML units inside
      // <译泽> tags. A bare user string made models answer "请提供需要翻译的
      // XML 内容。" and that refusal was saved as the translation.
      const userContent = pack
        .map((unit) => buildTranslationUnit(unit.protectedText, unit.id))
        .join("\n");
      // A single-block request passes the raw block here, byte-identical to the
      // pre-packing prompt call; a pack passes the joined XML units.
      const promptContent = pack.length === 1 && pack[0] ? pack[0].protectedText : userContent;
      const prompt = core.buildTranslationMessages({
        content: promptContent,
        targetLanguageName,
      });
      let system = prompt.system;
      const promptGlossary = glossaryPrompt(glossaryEntries);
      if (promptGlossary) system += `\n\n${promptGlossary}`;
      if (options.preservePlaceholders) {
        system +=
          "\n\nKeep every ⟦DT:n⟧ and ⟦GT:n⟧ token exactly as written. Do not translate, remove, duplicate, or reorder these tokens.";
      }
      if (pack.length > 1) system += `\n\n${AI_MULTI_UNIT_INSTRUCTION}`;
      const messages = [
        { role: "system", content: system },
        {
          role: "assistant",
          content: prompt.assistant || "I understand. Please give me the text.",
        },
        { role: "user", content: userContent },
      ];

      let text = "";
      let scannedFrom = 0;
      const seenIds = new Set<string>();
      let resolved = 0;
      const applyText = (id: string, raw: string): void => {
        const unit = idMap.get(id);
        if (!unit || settled[unit.index]) return;
        const restored = restoreGlossary(raw, unit.placeholders);
        if (!restored.ok) {
          settle(unit, {
            ok: false,
            text: unit.content,
            error: "The AI provider dropped a glossary token",
          });
          return;
        }
        resolved += 1;
        settle(unit, { ok: true, text: restored.text });
      };
      // Emit blocks as their closing tag arrives (streaming progress, per-block
      // reading-view updates). Only exact-id blocks stream; positional mapping
      // needs the whole reply and happens after the stream ends.
      const scanClosedBlocks = (): void => {
        // A body that arrives after Cancel must not settle blocks as ok.
        if (options.signal?.aborted) return;
        if (text.indexOf(`</${AI_TRANSLATION_TAG}>`, scannedFrom) === -1) return;
        scannedFrom = text.length;
        for (const block of parseAiBlockList(text)) {
          if (seenIds.has(block.id) || !idMap.has(block.id)) continue;
          seenIds.add(block.id);
          if (!block.inner) continue; // empty blocks are resolved at the end
          applyText(block.id, block.inner);
        }
      };
      try {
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
          signal: options.signal,
          onChunk: (chunk) => {
            text += chunk;
            scanClosedBlocks();
          },
        });
        if (options.signal?.aborted) {
          return { aborted: true, resolved, empty: new Set(), reply: text };
        }
        if (streamError) {
          return {
            aborted: false,
            error: core.formatAiError(streamError).message,
            resolved,
            empty: new Set(),
            reply: text,
          };
        }
        if (totalChunks === 0) {
          return {
            aborted: false,
            error: "No response from AI provider",
            resolved,
            empty: new Set(),
            reply: text,
          };
        }
        if (pack.length === 1) {
          // Single-unit request: keep the exact single-block protocol (id
          // rewrite tolerance and refusal wording) the 176 fix shipped.
          const unit = pack[0];
          if (unit && !settled[unit.index]) {
            const parsed = parseAiTranslationReply(text, unit.id);
            if (parsed.ok) applyText(unit.id, parsed.text);
            else settle(unit, { ok: false, text: unit.content, error: parsed.error });
          }
          return { aborted: false, resolved, empty: new Set(), reply: text };
        }
        const resolution = resolveAiBlocks(text, ids);
        for (const [id, inner] of resolution.texts) applyText(id, inner);
        return { aborted: false, resolved, empty: new Set(resolution.empty), reply: text };
      } catch (error) {
        if (options.signal?.aborted) {
          return { aborted: true, resolved, empty: new Set(), reply: text };
        }
        return {
          aborted: false,
          error: error instanceof Error ? error.message : String(error),
          resolved,
          empty: new Set(),
          reply: text,
        };
      }
    };

    for (const packIndexes of packs) {
      if (options.signal?.aborted) {
        settleRemainingCancelled();
        return results;
      }
      const pack = packIndexes.map((index) => units[index]);
      const first = await attemptPack(pack);
      if (first.aborted || options.signal?.aborted) {
        settleRemainingCancelled();
        return results;
      }
      let remaining = pack.filter((unit) => !settled[unit.index]);
      let last = first;
      // Missing-block continuation: only when the pack partly resolved. A pack
      // with nothing resolved is a refusal / transport failure — never retry.
      if (remaining.length > 0 && remaining.length < pack.length) {
        const retry = await attemptPack(remaining);
        if (retry.aborted || options.signal?.aborted) {
          settleRemainingCancelled();
          return results;
        }
        last = retry;
        remaining = pack.filter((unit) => !settled[unit.index]);
      }
      if (remaining.length > 0) {
        const hasBlocks = parseAiBlockList(last.reply).length > 0;
        for (const unit of remaining) {
          const error = last.empty.has(unit.id)
            ? emptyAiBlockError(unit.id)
            : last.error
              ? last.error
              : hasBlocks
                ? missingAiBlockError(unit.id)
                : aiReplyNotTranslationError(last.reply);
          settle(unit, { ok: false, text: unit.content, error });
        }
      }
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
