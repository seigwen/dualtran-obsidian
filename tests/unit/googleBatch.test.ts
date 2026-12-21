import { describe, expect, it } from "vitest";
import type { TextTranslation } from "../../src/bridge";
import {
  GOOGLE_BATCH_SIZE,
  isRetryableGoogleError,
  runGoogleBatches,
  type GoogleBatchRunResult,
} from "../../src/googleBatch";

function okRange(start: number, end: number): TextTranslation[] {
  return Array.from({ length: end - start }, (_, index) => ({
    ok: true,
    text: `T:${start + index}`,
  }));
}

function failRange(start: number, end: number, error: string): TextTranslation[] {
  return Array.from({ length: end - start }, (_, index) => ({
    ok: false,
    text: `S:${start + index}`,
    error,
  }));
}

interface Harness {
  calls: Array<[number, number]>;
  sleeps: number[];
  options: Parameters<typeof runGoogleBatches>[0];
}

function harness(
  total: number,
  translate: (start: number, end: number) => Promise<TextTranslation[]>,
  overrides: Partial<Parameters<typeof runGoogleBatches>[0]> = {}
): Harness {
  const calls: Array<[number, number]> = [];
  const sleeps: number[] = [];
  const options: Parameters<typeof runGoogleBatches>[0] = {
    total,
    baseDelayMs: 100,
    maxDelayMs: 400,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    translate: async (start, end) => {
      calls.push([start, end]);
      return translate(start, end);
    },
    ...overrides,
  };
  return { calls, sleeps, options };
}

describe("isRetryableGoogleError", () => {
  it("recognises HTTP 429 and 5xx only", () => {
    expect(isRetryableGoogleError("Google translation failed: HTTP 429")).toBe(true);
    expect(isRetryableGoogleError("Google translation failed: HTTP 429 Too Many Requests")).toBe(true);
    expect(isRetryableGoogleError("Google translation failed: HTTP 500")).toBe(true);
    expect(isRetryableGoogleError("Google translation failed: HTTP 503 Service Unavailable")).toBe(true);
    expect(isRetryableGoogleError("Google translation failed: HTTP 599")).toBe(true);
    expect(isRetryableGoogleError("Google translation failed: HTTP 400 Bad Request")).toBe(false);
    expect(isRetryableGoogleError("Google translation failed: HTTP 401")).toBe(false);
    expect(isRetryableGoogleError("Google translation failed: HTTP 404")).toBe(false);
    expect(isRetryableGoogleError("Google returned fewer translations than requested")).toBe(false);
    expect(isRetryableGoogleError("request failed (network or HTTP error)")).toBe(false);
    expect(isRetryableGoogleError(undefined)).toBe(false);
    expect(isRetryableGoogleError("")).toBe(false);
  });
});

describe("runGoogleBatches", () => {
  it("keeps a short note in a single batch with no retry", async () => {
    const h = harness(5, async (start, end) => okRange(start, end));
    const seen: number[] = [];
    const progress: Array<[number, number]> = [];
    const outcome = await runGoogleBatches({
      ...h.options,
      onResult: (index) => seen.push(index),
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(h.calls).toEqual([[0, 5]]);
    expect(h.sleeps).toEqual([]);
    expect(outcome.results.map((result) => result.ok)).toEqual([true, true, true, true, true]);
    expect(outcome.stats).toEqual({
      requests: 1,
      retryableFailures: 0,
      retries: 0,
      backoffMs: [],
      failedUnits: 0,
      aborted: false,
    });
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(progress).toEqual([[5, 5]]);
  });

  it(`shrinks a 429 chunk from ${GOOGLE_BATCH_SIZE} to 10 after backoff and succeeds`, async () => {
    const h = harness(20, async (start, end) => {
      if (end - start > 10) return failRange(start, end, "Google translation failed: HTTP 429");
      return okRange(start, end);
    });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
    ]);
    expect(h.sleeps).toEqual([100, 100]);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
    expect(outcome.results[0].text).toBe("T:0");
    expect(outcome.results[19].text).toBe("T:19");
    expect(outcome.stats).toEqual({
      requests: 3,
      retryableFailures: 1,
      retries: 2,
      backoffMs: [100, 100],
      failedUnits: 0,
      aborted: false,
    });
  });

  it("never turns a persistent 429 into success and bounds the retries", async () => {
    const h = harness(20, async (start, end) => failRange(start, end, "Google translation failed: HTTP 429"));
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
    ]);
    expect(h.sleeps).toEqual([100, 200]);
    expect(outcome.results.every((result) => !result.ok)).toBe(true);
    expect(outcome.results.every((result) => /HTTP 429/.test(result.error || ""))).toBe(true);
    expect(outcome.results[0].text).toBe("S:0");
    expect(outcome.stats).toEqual({
      requests: 3,
      retryableFailures: 3,
      retries: 2,
      backoffMs: [100, 200],
      failedUnits: 20,
      aborted: false,
    });
  });

  it("continues with later chunks after a failed chunk", async () => {
    const h = harness(25, async (start, end) => {
      if (start < 20) return failRange(start, end, "Google translation failed: HTTP 429");
      return okRange(start, end);
    });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
      [20, 25],
    ]);
    expect(h.sleeps).toEqual([100, 200]);
    expect(outcome.results.slice(0, 20).every((result) => !result.ok)).toBe(true);
    expect(outcome.results.slice(20).every((result) => result.ok)).toBe(true);
    expect(outcome.results[20].text).toBe("T:20");
    expect(outcome.results[24].text).toBe("T:24");
    expect(outcome.stats.retries).toBe(2);
    expect(outcome.stats.failedUnits).toBe(20);
    expect(outcome.stats.requests).toBe(4);
  });

  it("backs off exponentially across consecutive failures and caps the delay", async () => {
    const h = harness(40, async (start, end) => failRange(start, end, "Google translation failed: HTTP 429"), {
      maxDelayMs: 300,
    });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
      [20, 40],
      [20, 30],
      [30, 40],
    ]);
    expect(h.sleeps).toEqual([100, 200, 300, 300]);
    expect(outcome.stats.retryableFailures).toBe(6);
    expect(outcome.stats.retries).toBe(4);
    expect(outcome.stats.failedUnits).toBe(40);
  });

  it("resets the backoff after a successful chunk", async () => {
    const h = harness(60, async (start, end) => {
      if (start === 20 && end === 40) return okRange(start, end);
      return failRange(start, end, "Google translation failed: HTTP 429");
    });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
      [20, 40],
      [40, 60],
      [40, 50],
      [50, 60],
    ]);
    expect(h.sleeps).toEqual([100, 200, 100, 200]);
    expect(outcome.stats.retries).toBe(4);
    expect(outcome.stats.failedUnits).toBe(40);
  });

  it("does not retry non-retryable HTTP errors", async () => {
    const h = harness(20, async (start, end) => failRange(start, end, "Google translation failed: HTTP 400 Bad Request"));
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([[0, 20]]);
    expect(h.sleeps).toEqual([]);
    expect(outcome.stats.retries).toBe(0);
    expect(outcome.stats.retryableFailures).toBe(0);
    expect(outcome.stats.failedUnits).toBe(20);
    expect(outcome.results[0].error).toMatch(/HTTP 400/);
  });

  it("treats 5xx as retryable", async () => {
    const h = harness(20, async (start, end) => {
      if (end - start > 10) return failRange(start, end, "Google translation failed: HTTP 503 Service Unavailable");
      return okRange(start, end);
    });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
    ]);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
    expect(outcome.stats.retryableFailures).toBe(1);
  });

  it("turns a thrown error into a batch failure and retries retryable throws", async () => {
    let attempts = 0;
    const h = harness(20, async (start, end) => {
      attempts += 1;
      if (attempts === 1) throw new Error("Google translation failed: HTTP 429");
      return okRange(start, end);
    });
    const outcome = await runGoogleBatches(h.options);
    expect(outcome.results.every((result) => result.ok)).toBe(true);
    expect(h.calls).toEqual([
      [0, 20],
      [0, 10],
      [10, 20],
    ]);
  });

  it("stops before any request when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness(10, async (start, end) => okRange(start, end), { signal: controller.signal });
    const outcome = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([]);
    expect(outcome.stats.aborted).toBe(true);
    expect(outcome.stats.failedUnits).toBe(10);
    expect(outcome.stats.requests).toBe(0);
    expect(outcome.results.every((result) => !result.ok && result.error === "Cancelled")).toBe(true);
  });

  it("aborts during the backoff wait without sending the retry request", async () => {
    const controller = new AbortController();
    const h = harness(20, async (start, end) => failRange(start, end, "Google translation failed: HTTP 429"), {
      signal: controller.signal,
      sleep: async (ms) => {
        h.sleeps.push(ms);
        controller.abort();
      },
    });
    const outcome: GoogleBatchRunResult = await runGoogleBatches(h.options);
    expect(h.calls).toEqual([[0, 20]]);
    expect(h.sleeps).toEqual([100]);
    expect(outcome.stats.aborted).toBe(true);
    expect(outcome.stats.retries).toBe(0);
    expect(outcome.stats.failedUnits).toBe(20);
    expect(outcome.results.every((result) => !result.ok)).toBe(true);
  });
});
