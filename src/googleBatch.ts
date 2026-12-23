/**
 * Google batch execution with a bounded 429/5xx fallback.
 *
 * A chunk that fails with HTTP 429 or 5xx is retried once after an exponential
 * backoff as smaller sub-batches (20 → 10). If the shrunken retry also fails,
 * its units keep their source text and the next chunk still runs: the fallback
 * never loops and never turns a rate-limit response into a success.
 */
import type { TextTranslation } from "./bridge";

/** Units per Google request; matches the reading-view chunk size. */
export const GOOGLE_BATCH_SIZE = 20;
/** First backoff wait after a retryable chunk failure. */
export const GOOGLE_RETRY_BASE_DELAY_MS = 1000;
/** Cap for the exponential backoff across consecutive retryable failures. */
export const GOOGLE_RETRY_MAX_DELAY_MS = 4000;

export interface GoogleBatchStats {
  /** Requests sent, including shrunken retries. */
  requests: number;
  /** Attempts that ended with a retryable HTTP 429/5xx failure. */
  retryableFailures: number;
  /** Retry requests sent after a failed chunk (one pass per failed chunk). */
  retries: number;
  /** Backoff waits, in order (ms). */
  backoffMs: number[];
  /** Units whose final outcome is a failure (source text kept). */
  failedUnits: number;
  /** True when the run stopped early because its signal was aborted. */
  aborted: boolean;
}

export interface GoogleBatchRunOptions {
  total: number;
  batchSize?: number;
  /** Largest sub-batch used for the one shrunken retry (default ceil(batchSize / 2)). */
  maxRetryBatchSize?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Translate the half-open slice [start, end); may throw a retryable error. */
  translate: (start: number, end: number) => Promise<TextTranslation[]>;
  onResult?: (index: number, result: TextTranslation) => void;
  onProgress?: (done: number, total: number) => void;
}

export interface GoogleBatchRunResult {
  results: TextTranslation[];
  stats: GoogleBatchStats;
}

/** Retry only rate limits and server errors; HTTP 4xx stays a hard failure. */
export function isRetryableGoogleError(message: string | undefined | null): boolean {
  if (!message) return false;
  return /\bHTTP\s+(?:429|5\d\d)\b/i.test(message);
}

/** Whitespace-insensitive comparison used to spot a verbatim "translation". */
export function normalizeForCompare(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * True when a Google reply is just the request text repeated. The free
 * endpoint detects ONE language for the joined q and echoes the whole batch
 * when that detection equals the target language.
 */
export function isVerbatimBatch(sources: string[], translated: string[]): boolean {
  if (sources.length === 0 || sources.length !== translated.length) return false;
  return sources.every(
    (source, index) => normalizeForCompare(source) === normalizeForCompare(translated[index] ?? "")
  );
}

/** Zeroed stats snapshot (e.g. when every unit was already in the target language). */
export function emptyGoogleBatchStats(): GoogleBatchStats {
  return { requests: 0, retryableFailures: 0, retries: 0, backoffMs: [], failedUnits: 0, aborted: false };
}

/** Abortable sleep used between retryable failures. */
export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runGoogleBatches(options: GoogleBatchRunOptions): Promise<GoogleBatchRunResult> {
  const total = Math.max(0, Math.floor(options.total));
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? GOOGLE_BATCH_SIZE));
  const retryBatchSize = Math.max(
    1,
    Math.floor(options.maxRetryBatchSize ?? Math.ceil(batchSize / 2))
  );
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? GOOGLE_RETRY_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? GOOGLE_RETRY_MAX_DELAY_MS);
  const sleep = options.sleep ?? sleepWithSignal;
  const signal = options.signal;
  const results = new Array<TextTranslation>(total);
  const stats: GoogleBatchStats = emptyGoogleBatchStats();
  let done = 0;

  const finalize = (start: number, list: TextTranslation[]): void => {
    for (let offset = 0; offset < list.length; offset += 1) {
      const index = start + offset;
      if (index >= total || results[index]) continue;
      const result = list[offset] ?? { ok: false, text: "", error: "missing result" };
      results[index] = result;
      done += 1;
      options.onResult?.(index, result);
    }
    options.onProgress?.(done, total);
  };

  const finish = (): GoogleBatchRunResult => {
    stats.failedUnits = results.reduce((count, result) => count + (result && result.ok ? 0 : 1), 0);
    return { results, stats };
  };

  const abortRun = (from: number): GoogleBatchRunResult => {
    stats.aborted = true;
    for (let index = from; index < total; index += 1) {
      if (results[index]) continue;
      results[index] = { ok: false, text: "", error: "Cancelled" };
      done += 1;
      options.onResult?.(index, results[index]);
    }
    options.onProgress?.(done, total);
    return finish();
  };

  const attempt = async (
    start: number,
    end: number
  ): Promise<{ list: TextTranslation[]; retryable: boolean }> => {
    stats.requests += 1;
    let list: TextTranslation[];
    try {
      const returned = await options.translate(start, end);
      list = [];
      for (let index = start; index < end; index += 1) {
        list.push(returned[index - start] ?? { ok: false, text: "", error: "missing result" });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      list = Array.from({ length: end - start }, () => ({ ok: false, text: "", error: message }));
    }
    const retryable =
      list.length > 0 &&
      list.every((result) => !result.ok && isRetryableGoogleError(result.error));
    return { list, retryable };
  };

  let backoffStep = 0;
  const waitBackoff = async (): Promise<void> => {
    const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** backoffStep);
    backoffStep += 1;
    stats.backoffMs.push(delay);
    await sleep(delay, signal);
  };

  let offset = 0;
  while (offset < total) {
    if (signal?.aborted) return abortRun(offset);
    const end = Math.min(total, offset + batchSize);
    const first = await attempt(offset, end);
    if (signal?.aborted) return abortRun(offset);
    if (!first.retryable) {
      if (first.list.some((result) => result.ok)) backoffStep = 0;
      finalize(offset, first.list);
      offset = end;
      continue;
    }

    // One shrunken retry pass for this chunk, split into at most half-size
    // requests (20 → 10). Each retry request waits an exponential backoff, and
    // a failed sub-batch is kept as source text: no further recursion.
    stats.retryableFailures += 1;
    const size = end - offset;
    const subSize = size <= 1 ? 1 : Math.min(retryBatchSize, Math.ceil(size / 2));
    let sub = offset;
    while (sub < end) {
      const subEnd = Math.min(end, sub + subSize);
      if (signal?.aborted) return abortRun(sub);
      await waitBackoff();
      if (signal?.aborted) return abortRun(sub);
      stats.retries += 1;
      const retry = await attempt(sub, subEnd);
      if (signal?.aborted) return abortRun(sub);
      if (retry.retryable) {
        stats.retryableFailures += 1;
      } else if (retry.list.some((result) => result.ok)) {
        backoffStep = 0;
      }
      finalize(sub, retry.list);
      sub = subEnd;
    }
    offset = end;
  }

  return finish();
}
