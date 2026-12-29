/**
 * scripts/google-canary.mjs — recorded-contract replay (offline).
 *
 * The live canary runs only on the home node; CI replays the same recorded
 * fixtures through the same bridge + ReadingTranslator/ReadingCache path and
 * asserts the three W4 probes are green with zero drift, plus the exact
 * request sequence (4 + 2 + 1).
 */
import { describe, expect, it } from "vitest";
import {
  NODE_LABEL,
  compareWithContract,
  fixtureExpectation,
  runCanary,
  summarizeGoogleResponse,
} from "../../scripts/google-canary.mjs";
import { createReplayFetch, loadContractFixtures } from "../helpers/canaryReplay";

describe("google canary — recorded contract replay", () => {
  it("runs the 3 probes green with recorded fixtures (4 + 2 + 1 requests, no drift)", async () => {
    const fixtures = loadContractFixtures();
    const replay = createReplayFetch(fixtures);
    const doc = await runCanary({
      fetchImpl: replay.fetchImpl,
      sleep: async () => {},
      requestGapMs: 0,
      probeGapMs: 0,
      commit: "replay",
      now: () => new Date("2026-12-25T10:00:00.000Z"),
    });

    expect(doc.overall).toEqual({ passed: true, drift: false, probesPassed: 3, probesTotal: 3, networkRequests: 7 });
    expect(doc.config).toEqual({ requestGapMs: 0, probeGapMs: 0, serial: true, retries: 0, circuitBreakerOn429: true });
    expect(doc.probes.map((probe: { id: string }) => probe.id)).toEqual([
      "mixed-three-units-zh-cn",
      "variant-conversion",
      "english-two-units-zh-cn",
    ]);
    expect(doc.probes.map((probe: { requests: number }) => probe.requests)).toEqual([4, 2, 1]);
    expect(doc.probes.map((probe: { passed: boolean }) => probe.passed)).toEqual([true, true, true]);
    expect(doc.probes.map((probe: { drift: boolean }) => probe.drift)).toEqual([false, false, false]);
    expect(doc.fetchedAt).toBe("2026-12-25T10:00:00.000Z");
    expect(doc.date).toBe("2026-12-25");
    expect(doc.node).toBe(NODE_LABEL);
    expect(doc.build.commit).toBe("replay");
    expect(doc.contract.drift).toBe(false);

    expect(replay.hits).toEqual([
      "mixed-three-units-zh-cn",
      "unit-single-dualtran-test-zh-cn",
      "unit-single-en-fox-zh-cn",
      "unit-single-zh-fox-zh-cn",
      "variant-simplified-to-zh-tw",
      "variant-traditional-to-zh-cn",
      "en-two-units-zh-cn",
    ]);

    const mixed = doc.probes[0];
    expect(mixed.calls[0].verbatim).toBe(true);
    expect(mixed.calls[0].detected).toBe("zh-CN");
    expect(mixed.calls.map((call: { unitCount: number }) => call.unitCount)).toEqual([3, 1, 1, 1]);
    expect(mixed.outcome).toEqual({ mapSize: 2, cacheHits: 0, translated: 2, failed: 0 });
    expect(mixed.assertions.every((entry: { ok: boolean }) => entry.ok)).toBe(true);

    const variant = doc.probes[1];
    expect(variant.assertions.every((entry: { ok: boolean }) => entry.ok)).toBe(true);
    const english = doc.probes[2];
    expect(english.assertions.every((entry: { ok: boolean }) => entry.ok)).toBe(true);
  });

  it("classifies recorded responses and reports contract drift explicitly", () => {
    const fixtures = loadContractFixtures();
    const byId = (id: string) => {
      const found = fixtures.find((fixture) => fixture.id === id);
      if (!found) throw new Error(`missing fixture ${id}`);
      return found;
    };

    const mixed = fixtureExpectation(byId("mixed-three-units-zh-cn"));
    expect(mixed.verbatim).toBe(true);
    expect(mixed.detected).toBe("zh-CN");
    expect(mixed.outputs).toHaveLength(3);
    expect(
      compareWithContract(mixed, {
        status: 200,
        parsed: true,
        detected: "zh-CN",
        verbatim: true,
        outputs: mixed.outputs,
      })
    ).toEqual([]);

    const drifted = compareWithContract(mixed, {
      status: 200,
      parsed: true,
      detected: "zh-CN",
      verbatim: false,
      outputs: ["双传输测试", ...(mixed.outputs ?? []).slice(1)],
    });
    expect(drifted.join("\n")).toContain("verbatim echo: recorded true, live false");
    expect(drifted.join("\n")).toContain("unit 0 text: recorded");

    const en = fixtureExpectation(byId("en-two-units-zh-cn"));
    expect(en.verbatim).toBe(false);
    expect(en.outputs).toHaveLength(2);
    expect(en.detected).toBe("en");

    expect(summarizeGoogleResponse("<html>429 Too Many Requests</html>")).toMatchObject({
      parsed: false,
      detected: null,
      units: [],
    });
  });
});
