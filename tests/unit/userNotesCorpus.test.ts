/**
 * Frozen user-note corpus (171 W7 / DUAA-107).
 *
 * The seven GuideTest notes are copied byte-for-byte from the management
 * staging folder; every sha256 in manifest.json must match the file on disk.
 * 01-table-callout.md is the DUAA-101/DUAA-102 incident note (one blank `>`
 * line inside a callout).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = path.resolve(HERE, "../fixtures/user-notes");
const GUIDE_01_SHA256 = "6b3af138e851c31b7ea7fc3f7f9b5260f06a38b8ab91697fb1465f50dc8dae69";

interface ManifestFile {
  path: string;
  source: string;
  sha256: string;
  bytes: number;
  role: string;
}

interface Manifest {
  version: number;
  source: string;
  note: string;
  files: ManifestFile[];
}

function sha256File(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

describe("frozen user-note corpus (171 W7)", () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(CORPUS_DIR, "manifest.json"), "utf8")
  ) as Manifest;

  it("lists the seven GuideTest notes under the source-relative layout", () => {
    expect(manifest.version).toBe(1);
    expect(manifest.files).toHaveLength(7);
    expect(manifest.files.map((entry) => entry.path)).toEqual([
      "GuideTest/01-table-callout.md",
      "GuideTest/02-frontmatter.md",
      "GuideTest/03-glossary-terms.md",
      "GuideTest/04-long-200.md",
      "GuideTest/BatchTest/01-morning-notes.md",
      "GuideTest/BatchTest/02-recipe-card.md",
      "GuideTest/BatchTest/03-travel-checklist.md",
    ]);
    for (const entry of manifest.files) {
      expect(entry.source).toBe(entry.path);
      expect(entry.role.length).toBeGreaterThan(0);
    }
  });

  it("matches every manifest sha256 on disk (the 01 incident note pinned)", () => {
    for (const entry of manifest.files) {
      const file = path.join(CORPUS_DIR, entry.path);
      expect(fs.existsSync(file), `missing corpus note: ${entry.path}`).toBe(true);
      expect(sha256File(file), `sha256 drift: ${entry.path}`).toBe(entry.sha256);
      expect(fs.statSync(file).size).toBe(entry.bytes);
    }
    expect(sha256File(path.join(CORPUS_DIR, "GuideTest/01-table-callout.md"))).toBe(GUIDE_01_SHA256);
    expect(manifest.files.find((entry) => entry.path.endsWith("01-table-callout.md"))?.sha256).toBe(
      GUIDE_01_SHA256
    );
  });
});
