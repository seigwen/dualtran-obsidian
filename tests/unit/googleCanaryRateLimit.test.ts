/**
 * scripts/google-canary.mjs — HTTP 429 circuit breaker (offline).
 *
 * Own file so the vendored core's in-process memo starts cold. The replay fetch
 * answers every request with HTTP 429 (the real rate-limit response): the first
 * call trips the breaker and every later bridge attempt is short-circuited
 * locally (`shortCircuited: true`, never sent). One blocked canary run must
 * cost exactly ONE network request, not the 12 the bridge's shrink-retry would
 * otherwise make.
 */
import { describe, expect, it } from "vitest";
import { runCanary } from "../../scripts/google-canary.mjs";

describe("google canary — HTTP 429 circuit breaker", () => {
  it("sends one real request, short-circuits the rest, fails all 3 probes", async () => {
    let networkCalls = 0;
    const rateLimitedFetch = async () => {
      networkCalls += 1;
      return {
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        text: async () => "<html>Our systems have detected unusual traffic</html>",
        json: async () => JSON.parse("<html>"),
      };
    };

    const doc = await runCanary({
      fetchImpl: rateLimitedFetch,
      sleep: async () => {},
      requestGapMs: 0,
      probeGapMs: 0,
      commit: "429-replay",
      now: () => new Date("2026-12-25T10:26:00.000Z"),
    });

    expect(networkCalls).toBe(1);
    expect(doc.overall.passed).toBe(false);
    expect(doc.overall.drift).toBe(true);
    expect(doc.overall.probesPassed).toBe(0);
    expect(doc.overall.networkRequests).toBe(1);
    expect(doc.probes.map((probe: { passed: boolean }) => probe.passed)).toEqual([false, false, false]);
    expect(doc.probes.map((probe: { networkRequests: number }) => probe.networkRequests)).toEqual([1, 0, 0]);

    const allCalls = doc.probes.flatMap((probe: { calls: Array<{ status: number; shortCircuited?: boolean }> }) => probe.calls);
    expect(allCalls.length).toBeGreaterThan(1);
    expect(allCalls[0].status).toBe(429);
    expect(allCalls[0].shortCircuited).toBeUndefined();
    expect(allCalls.slice(1).every((call) => call.shortCircuited === true && call.status === 429)).toBe(true);
    const first = doc.probes[0].calls[0];
    expect(first.bodyPreview).toContain("unusual traffic");
  });
});
