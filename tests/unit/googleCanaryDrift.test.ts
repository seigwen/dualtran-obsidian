/**
 * scripts/google-canary.mjs — drift and failure detection (offline).
 *
 * Runs in its own test file so the vendored core's in-process
 * `translationsInProgress` memo starts cold (the real canary is a fresh process
 * every day). Two contract mutations are replayed:
 *   - the mixed batch returns real translations instead of the verbatim echo
 *     -> the bridge no longer retries unit by unit (1 request): probe 1 FAILS
 *     and is flagged as drift;
 *   - one English unit's recorded wording changed -> probe 3 still PASSES
 *     semantically but is flagged as drift (never silently accepted).
 */
import { describe, expect, it } from "vitest";
import { runCanary } from "../../scripts/google-canary.mjs";
import { createReplayFetch, loadContractFixtures, type CanaryContractFixture } from "../helpers/canaryReplay";

function mutateBody(fixture: CanaryContractFixture): string | undefined {
  if (fixture.id === "mixed-three-units-zh-cn") {
    const parsed = JSON.parse(fixture.response.body) as unknown[];
    const segments = parsed[0] as Array<Array<unknown>>;
    segments[0][0] =
      "双传输测试\n\n\n敏捷的棕色狐狸跳过了那只懒狗。\n\n\n敏捷的棕色狐狸跳过了懒狗。";
    return JSON.stringify(parsed);
  }
  if (fixture.id === "en-two-units-zh-cn") {
    const parsed = JSON.parse(fixture.response.body) as unknown[];
    const segments = parsed[0] as Array<Array<unknown>>;
    segments[0][0] = "敏捷的棕色狐狸跳过了那只懒狗。\n\n\n来自合同记录器的被改写译文。";
    return JSON.stringify(parsed);
  }
  return undefined;
}

describe("google canary — drift and failure detection", () => {
  it("flags a changed mixed batch as a failed probe + drift, and a wording change as drift only", async () => {
    const replay = createReplayFetch(loadContractFixtures(), mutateBody);
    const doc = await runCanary({
      fetchImpl: replay.fetchImpl,
      sleep: async () => {},
      requestGapMs: 0,
      probeGapMs: 0,
      commit: "drift-replay",
      now: () => new Date("2026-12-25T10:05:00.000Z"),
    });

    expect(doc.overall.passed).toBe(false);
    expect(doc.overall.drift).toBe(true);
    expect(doc.overall.probesPassed).toBe(2);
    expect(doc.contract.drift).toBe(true);

    const mixed = doc.probes[0];
    expect(mixed.passed).toBe(false);
    expect(mixed.drift).toBe(true);
    expect(mixed.requests).toBe(1);
    expect(mixed.driftDetails.join("\n")).toContain("verbatim echo: recorded true, live false");
    expect(mixed.driftDetails.join("\n")).toContain("unit 0 text: recorded");
    expect(mixed.assertions.find((entry: { ok: boolean }) => !entry.ok)).toBeTruthy();
    expect(mixed.assertions.map((entry: { name: string }) => entry.name)).toContain(
      "4 requests in order: 1 mixed batch + 3 unit-by-unit"
    );

    const variant = doc.probes[1];
    expect(variant.passed).toBe(true);
    expect(variant.drift).toBe(false);
    expect(variant.requests).toBe(2);

    const english = doc.probes[2];
    expect(english.passed).toBe(true);
    expect(english.drift).toBe(true);
    expect(english.requests).toBe(1);
    expect(english.driftDetails.join("\n")).toContain("unit 1 text: recorded");
  });
});
