/**
 * DUAA-117 — guard the J16 all-failed fixture against memo contamination.
 *
 * The vendored core memoizes completed Google request hashes process-wide
 * (`translationsInProgress`), so an all-failed scenario that translates the
 * same text as an earlier clean scenario resolves from memory with zero
 * network requests. J16 therefore uses its own fixed note whose paragraphs
 * appear in no other seeded note or frozen fixture.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  DUALTRAN_TEST_NOTE,
  GLOSSARY_NOTE,
  J16_ALL_FAILED_NOTE,
  J16_ALL_FAILED_NOTE_PATH,
  PLAIN_PARAGRAPHS_NOTE,
  T7_SAMPLE_NOTE,
  seedNotes,
} from "../../e2e/uj/vault-factory.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUIDE_TEST = path.resolve(HERE, "../fixtures/user-notes/GuideTest");

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function paragraphs(note: string): string[] {
  return note
    .split(/\n{2,}/)
    .map(normalize)
    .filter((piece) => piece.length > 0);
}

function fixtureCorpusTexts(): string[] {
  const texts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else texts.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(GUIDE_TEST);
  return texts;
}

describe("UJ acceptance fixtures — J16 all-failed note (DUAA-117)", () => {
  it("seeds the fixed J16 note into the acceptance vault with reviewable content", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "uj-fixture-"));
    const vault = path.join(root, "DualTran-Acceptance");
    try {
      fs.mkdirSync(vault, { recursive: true });
      seedNotes(vault, { longParagraphs: 0 });
      const file = path.join(vault, J16_ALL_FAILED_NOTE_PATH);
      expect(fs.existsSync(file), `missing ${J16_ALL_FAILED_NOTE_PATH}`).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe(J16_ALL_FAILED_NOTE);
      expect(paragraphs(J16_ALL_FAILED_NOTE)).toHaveLength(3);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps every J16 paragraph unique across seeded notes and the frozen corpus", () => {
    const j16Paragraphs = paragraphs(J16_ALL_FAILED_NOTE);
    const others = [
      DUALTRAN_TEST_NOTE,
      GLOSSARY_NOTE,
      PLAIN_PARAGRAPHS_NOTE,
      T7_SAMPLE_NOTE,
      ...fixtureCorpusTexts(),
    ].map(normalize);
    for (const paragraph of j16Paragraphs) {
      for (const other of others) {
        expect(
          other.includes(paragraph),
          `J16 paragraph reused in another fixture (memo contamination risk): ${JSON.stringify(paragraph)}`
        ).toBe(false);
      }
    }
  });
});
