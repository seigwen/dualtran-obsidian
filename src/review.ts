/** Local-only review prompt policy: no network, no telemetry. */
export const REVIEW_STORE_URL = "https://community.obsidian.md/plugins/dualtran-translate";
export const REVIEW_MIN_SUCCESSES = 10;
export const REVIEW_COOLDOWN_MS = 90 * 24 * 60 * 60 * 1000;

export interface ReviewState {
  successCount: number;
  reviewPromptedAt: number;
  reviewPromptDone: boolean;
}

export function shouldShowReviewPrompt(state: ReviewState, now: number): boolean {
  if (state.reviewPromptDone) return false;
  if (state.successCount < REVIEW_MIN_SUCCESSES) return false;
  if (state.reviewPromptedAt > 0 && now - state.reviewPromptedAt < REVIEW_COOLDOWN_MS) return false;
  return true;
}
