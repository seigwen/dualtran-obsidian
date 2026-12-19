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
export type CopyButtonPlacement = "inside" | "outside-right";

export function copyButtonPosition(
  rect: CopyRect,
  viewport: { width: number; height: number },
  placement: CopyButtonPlacement = "inside"
): { left: number; top: number } {
  const maxLeft = Math.max(COPY_BUTTON_MARGIN, viewport.width - COPY_BUTTON_SIZE - COPY_BUTTON_MARGIN);
  const maxTop = Math.max(COPY_BUTTON_MARGIN, viewport.height - COPY_BUTTON_SIZE - COPY_BUTTON_MARGIN);
  const insideLeft = Math.min(
    Math.max(rect.right - COPY_BUTTON_SIZE - COPY_BUTTON_INSET, COPY_BUTTON_MARGIN),
    maxLeft
  );
  const top = Math.min(Math.max(rect.top + COPY_BUTTON_INSET, COPY_BUTTON_MARGIN), maxTop);
  if (placement === "inside") return { left: insideLeft, top };

  const outsideLeft = rect.right + COPY_BUTTON_INSET;
  if (outsideLeft <= maxLeft) return { left: outsideLeft, top };

  // No room to the right: place it above the table's top-right corner, still
  // outside the table, then below if the top edge is too close to the viewport.
  const aboveTop = rect.top - COPY_BUTTON_SIZE - COPY_BUTTON_INSET;
  const fallbackTop = aboveTop >= COPY_BUTTON_MARGIN ? aboveTop : rect.bottom + COPY_BUTTON_INSET;
  return {
    left: insideLeft,
    top: Math.min(Math.max(fallbackTop, COPY_BUTTON_MARGIN), maxTop),
  };
}

/** Return the exact rendered translation stored on a block, or null. */
export function translationFromDataset(dataset: { dualtranTr?: string }): string | null {
  const text = dataset.dualtranTr;
  return typeof text === "string" && text.length > 0 ? text : null;
}

export interface TableCopyCell {
  /** Rendered source text; used when no translation exists. */
  text: string;
  /** Rendered translation from `data-dualtran-tr`, if any. */
  translation?: string;
}

/** Serialize a table as a translated Markdown table (one `---` row). */
export function tableRowsToMarkdown(rows: TableCopyCell[][]): string {
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  if (width === 0) return "";
  const cells = rows.map((row) =>
    Array.from({ length: width }, (_, index) => {
      const cell = row[index];
      const text = cell?.translation && cell.translation.trim() ? cell.translation : cell?.text || "";
      return escapeTableCell(text);
    })
  );
  const lines = [cells[0], Array.from({ length: width }, () => "---"), ...cells.slice(1)];
  return lines.map((row) => `| ${row.join(" | ")} |`).join("\n");
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|").trim();
}
