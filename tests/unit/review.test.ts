import { describe, expect, it } from "vitest";
import { REVIEW_COOLDOWN_MS, REVIEW_MIN_SUCCESSES, shouldShowReviewPrompt } from "../../src/review";

const base = { successCount: 0, reviewPromptedAt: 0, reviewPromptDone: false };

describe("shouldShowReviewPrompt", () => {
  it("waits for the minimum number of successful translations", () => {
    expect(shouldShowReviewPrompt({ ...base, successCount: REVIEW_MIN_SUCCESSES - 1 }, 1)).toBe(false);
    expect(shouldShowReviewPrompt({ ...base, successCount: REVIEW_MIN_SUCCESSES }, 1)).toBe(true);
  });

  it("honours the 90-day cooldown and the permanent opt-out", () => {
    expect(
      shouldShowReviewPrompt(
        { ...base, successCount: 10, reviewPromptedAt: 1_000 },
        1_000 + REVIEW_COOLDOWN_MS - 1
      )
    ).toBe(false);
    expect(
      shouldShowReviewPrompt(
        { ...base, successCount: 10, reviewPromptedAt: 1_000 },
        1_000 + REVIEW_COOLDOWN_MS
      )
    ).toBe(true);
    expect(
      shouldShowReviewPrompt({ ...base, successCount: 99, reviewPromptDone: true }, 10_000)
    ).toBe(false);
  });
});
