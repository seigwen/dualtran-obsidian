/**
 * Whole-note translation orchestration, pure and Obsidian-free.
 *
 * `planNote` flattens every translatable unit, protects inline structures and
 * records where each result belongs. `applyResults` restores placeholders and
 * returns one translation array per segment; a segment with any failed unit is
 * null so the caller keeps its source text verbatim.
 */
import { parseNote, protectInline, restoreInline, type ParsedNote, type Placeholder } from "./markdown";
import type { TextTranslation } from "./bridge";

export interface PlannedText {
  segmentIndex: number;
  textIndex: number;
  original: string;
  protectedText: string;
  placeholders: Placeholder[];
}

export interface NotePlan {
  parsed: ParsedNote;
  items: PlannedText[];
}

export interface AppliedNote {
  translations: Array<string[] | null>;
  failedSegments: number;
  failedTexts: number;
}

/** Flatten translatable units; non-translatable segments contribute nothing. */
export function planNote(source: string): NotePlan {
  const parsed = parseNote(source);
  const items: PlannedText[] = [];
  parsed.segments.forEach((segment, segmentIndex) => {
    segment.texts.forEach((original, textIndex) => {
      const protectedText = protectInline(original);
      items.push({
        segmentIndex,
        textIndex,
        original,
        protectedText: protectedText.text,
        placeholders: protectedText.placeholders,
      });
    });
  });
  return { parsed, items };
}

/**
 * Map per-text results back onto segments. A failed text (engine error, missing
 * placeholder, duplicate placeholder) voids the whole segment: for a table that
 * means the original table survives, not a half-translated one.
 */
export function applyResults(plan: NotePlan, results: TextTranslation[]): AppliedNote {
  const slots: Array<Array<string | null> | null> = plan.parsed.segments.map((segment) =>
    segment.texts.length > 0 ? new Array<string | null>(segment.texts.length).fill(null) : null
  );
  const failedSegments = new Set<number>();
  let failedTexts = 0;
  let cursor = 0;

  for (let segmentIndex = 0; segmentIndex < plan.parsed.segments.length; segmentIndex += 1) {
    const segment = plan.parsed.segments[segmentIndex];
    for (let textIndex = 0; textIndex < segment.texts.length; textIndex += 1) {
      const item = plan.items[cursor];
      const result = results[cursor];
      cursor += 1;
      if (!result || !result.ok) {
        failedTexts += 1;
        failedSegments.add(segmentIndex);
        continue;
      }
      const restored = restoreInline(result.text, item.placeholders);
      if (!restored.ok) {
        failedTexts += 1;
        failedSegments.add(segmentIndex);
        continue;
      }
      const slot = slots[segmentIndex];
      if (slot) slot[textIndex] = restored.text;
    }
  }

  // Any hole in a segment voids the whole segment.
  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (slot && slot.some((value) => value === null)) {
      slots[index] = null;
      failedSegments.add(index);
    }
  }

  const translations: Array<string[] | null> = slots.map((slot) => (slot ? (slot as string[]) : null));

  return {
    translations,
    failedSegments: failedSegments.size,
    failedTexts,
  };
}
