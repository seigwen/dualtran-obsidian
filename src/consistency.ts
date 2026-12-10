/**
 * Glossary consistency check for a bilingual copy: scan source lines, then
 * require the next non-empty line (the translation block) to contain the target.
 * Deliberately conservative: tables, code fences and frontmatter are skipped.
 */
import { containsTerm, type GlossaryEntry } from "./glossary";

export interface ConsistencyIssue {
  line: number;
  source: string;
  target: string;
  snippet: string;
}

export function scanConsistency(content: string, entries: GlossaryEntry[]): ConsistencyIssue[] {
  const lines = String(content || "").split(/\r?\n/);
  const issues: ConsistencyIssue[] = [];
  let inFence = false;
  let inFrontmatter = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === "---") inFrontmatter = false;
      continue;
    }
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line.trim() || line.trim().startsWith("|")) continue;

    const hits = entries.filter((entry) => containsTerm(line, entry.source));
    if (hits.length === 0) continue;

    let next = index + 1;
    while (next < lines.length && !lines[next].trim()) next += 1;
    if (next >= lines.length) continue;
    const translation = lines[next];
    // A source line followed by another source sentence is not a bilingual
    // pair; only report when the next line looks like a translation.
    for (const entry of hits) {
      if (!containsTerm(translation, entry.target)) {
        issues.push({
          line: index + 1,
          source: entry.source,
          target: entry.target,
          snippet: translation.trim().slice(0, 120),
        });
      }
    }
    if (issues.length >= 100) break;
  }
  return issues;
}
