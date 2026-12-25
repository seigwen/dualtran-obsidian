/**
 * scripts/google-canary.mjs — evidence node label.
 *
 * The home node is the default runner; the VPS direct fallback passes
 * --node-label so the evidence names the machine that actually reached Google
 * (hostname carries the un-faked OS hostname).
 */
import os from "node:os";
import { describe, expect, it } from "vitest";
import { runCanary } from "../../scripts/google-canary.mjs";
import { createReplayFetch, loadContractFixtures } from "../helpers/canaryReplay";

describe("google canary — node label override (VPS fallback)", () => {
  it("records the nodeLabel it was given and never fakes the OS hostname", async () => {
    const fixtures = loadContractFixtures();
    const label = "VPS srv1850541 (direct egress fallback; home-node proxy exit returned HTTP 429)";
    const doc = await runCanary({
      fetchImpl: createReplayFetch(fixtures).fetchImpl,
      sleep: async () => {},
      requestGapMs: 0,
      probeGapMs: 0,
      commit: "replay",
      nodeLabel: label,
      now: () => new Date("2026-12-25T10:00:00.000Z"),
    });

    expect(doc.node).toBe(label);
    expect(doc.hostname).toBe(os.hostname());
    expect(doc.overall.passed).toBe(true);
    expect(doc.overall.drift).toBe(false);
  });
});
