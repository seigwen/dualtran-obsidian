/** Pure geometry/text helpers for the reading-view copy button. */

export const COPY_BUTTON_SIZE = 24;
export const COPY_BUTTON_INSET = 6;
export const COPY_BUTTON_MARGIN = 8;

export interface CopyRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Position the copy button in the top-right corner of a translated block.
 * Clamp to the viewport so a block at the edge does not push it off-screen.
 */
export function copyButtonPosition(
  rect: CopyRect,
  viewport: { width: number; height: number }
): { left: number; top: number } {
  const maxLeft = Math.max(COPY_BUTTON_MARGIN, viewport.width - COPY_BUTTON_SIZE - COPY_BUTTON_MARGIN);
  const maxTop = Math.max(COPY_BUTTON_MARGIN, viewport.height - COPY_BUTTON_SIZE - COPY_BUTTON_MARGIN);
  const left = Math.min(
    Math.max(rect.right - COPY_BUTTON_SIZE - COPY_BUTTON_INSET, COPY_BUTTON_MARGIN),
    maxLeft
  );
  const top = Math.min(Math.max(rect.top + COPY_BUTTON_INSET, COPY_BUTTON_MARGIN), maxTop);
  return { left, top };
}

/** Return the exact rendered translation stored on a block, or null. */
export function translationFromDataset(dataset: { dualtranTr?: string }): string | null {
  const text = dataset.dualtranTr;
  return typeof text === "string" && text.length > 0 ? text : null;
}
