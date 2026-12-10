/**
 * Glossary: user-supplied `source=target` terms, applied before/after every
 * translation. Pure functions only so the matcher stays unit-testable.
 *
 * Terms are protected as ⟦GT:n⟧ tokens before the engine sees the text and
 * restored afterwards. This is stronger than prompt-only injection: it works
 * for Google/MT and for any AI model, including models that ignore instructions.
 */
export interface GlossaryEntry {
  source: string;
  target: string;
}

export const MAX_GLOSSARY_ENTRIES = 2000;
export const MAX_GLOSSARY_INJECTION = 100;
const TOKEN_PREFIX = "⟦GT:";

function isWordChar(char: string | undefined): boolean {
  return !!char && /[A-Za-z0-9]/.test(char);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Trim, drop empty/duplicate rows (last wins), cap at the public maximum. */
export function sanitizeGlossary(value: unknown): GlossaryEntry[] {
  if (!Array.isArray(value)) return [];
  const bySource = new Map<string, GlossaryEntry>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const sourceValue = (raw as { source?: unknown }).source;
    const targetValue = (raw as { target?: unknown }).target;
    if (typeof sourceValue !== "string" || typeof targetValue !== "string") continue;
    const source = sourceValue.trim();
    const target = targetValue.trim();
    if (!source || !target || source.length > 200) continue;
    bySource.set(source.toLowerCase(), { source, target });
  }
  return Array.from(bySource.values()).slice(0, MAX_GLOSSARY_ENTRIES);
}

/** One `source=target` per line; `#` comments and blank lines are ignored. */
export function parseGlossary(text: string): GlossaryEntry[] {
  const entries: GlossaryEntry[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const source = line.slice(0, at).trim();
    const target = line.slice(at + 1).trim();
    if (!source || !target || source.length > 200) continue;
    // Later duplicates win, matching sanitizeGlossary.
    const existing = entries.findIndex((entry) => entry.source.toLowerCase() === source.toLowerCase());
    if (existing >= 0) entries.splice(existing, 1);
    entries.push({ source, target });
  }
  return entries.slice(0, MAX_GLOSSARY_ENTRIES);
}

export function serializeGlossary(entries: GlossaryEntry[]): string {
  return sanitizeGlossary(entries)
    .map((entry) => `${entry.source}=${entry.target}`)
    .join("\n");
}

/** Terms that actually occur in this text, longest first, capped for the prompt. */
export function selectGlossaryForText(
  text: string,
  entries: GlossaryEntry[],
  limit = MAX_GLOSSARY_INJECTION
): GlossaryEntry[] {
  const lower = String(text || "").toLowerCase();
  return sanitizeGlossary(entries)
    .filter((entry) => lower.includes(entry.source.toLowerCase()))
    .sort((a, b) => b.source.length - a.source.length)
    .slice(0, Math.max(0, limit));
}

export function glossaryPrompt(entries: GlossaryEntry[]): string {
  if (entries.length === 0) return "";
  const rows = entries.map((entry) => `- ${entry.source} => ${entry.target}`).join("\n");
  return [
    "Use exactly the following translations for these terms. Do not translate, explain or alter the target terms:",
    rows,
  ].join("\n");
}

export interface ProtectedText {
  text: string;
  placeholders: Array<{ token: string; target: string }>;
}

/**
 * Replace glossary terms with ⟦GT:n⟧ tokens. Existing ⟦DT:n⟧ placeholders are
 * left untouched, so callers can protect inline structures first or last.
 */
export function protectGlossary(text: string, entries: GlossaryEntry[]): ProtectedText {
  const source = String(text || "");
  const selected = sanitizeGlossary(entries).sort((a, b) => b.source.length - a.source.length);
  if (selected.length === 0) return { text: source, placeholders: [] };

  const placeholders: Array<{ token: string; target: string }> = [];
  const tokenFor = new Map<string, string>();
  let next = 0;

  const replaceChunk = (chunk: string): string => {
    let out = chunk;
    for (const entry of selected) {
      const key = entry.source.toLowerCase();
      if (!containsTerm(out, entry.source)) continue;
      const lower = out.toLowerCase();
      let token = tokenFor.get(key);
      if (!token) {
        token = `${TOKEN_PREFIX}${next}⟧`;
        next += 1;
        tokenFor.set(key, token);
        placeholders.push({ token, target: entry.target });
      }
      const needle = key;
      let cursor = 0;
      let replaced = false;
      let result = "";
      for (;;) {
        const index = lower.indexOf(needle, cursor);
        if (index < 0) break;
        const before = out[index - 1];
        const after = out[index + needle.length];
        if (isWordChar(needle[0]) && isWordChar(before)) {
          cursor = index + 1;
          continue;
        }
        if (isWordChar(needle[needle.length - 1]) && isWordChar(after)) {
          cursor = index + 1;
          continue;
        }
        result += out.slice(cursor, index) + token;
        cursor = index + needle.length;
        replaced = true;
      }
      if (replaced) out = result + out.slice(cursor);
    }
    return out;
  };

  // Keep ⟦DT:n⟧ spans out of the matcher.
  const parts = source.split(/(⟦DT:\d+⟧)/);
  const textOut = parts.map((part) => (/^⟦DT:\d+⟧$/.test(part) ? part : replaceChunk(part))).join("");
  return { text: textOut, placeholders };
}

export interface RestoredText {
  ok: boolean;
  text: string;
}

/** Replace every ⟦GT:n⟧ token; missing tokens mean the engine corrupted them. */
export function restoreGlossary(text: string, placeholders: Array<{ token: string; target: string }>): RestoredText {
  let out = String(text || "");
  for (const placeholder of placeholders) {
    if (!out.includes(placeholder.token)) return { ok: false, text: out };
    out = out.split(placeholder.token).join(placeholder.target);
  }
  return { ok: true, text: out };
}

/**
 * Post-process helper for engines that already translated a term: exact,
 * case-insensitive replacement of any surviving source term.
 */
export function applyGlossary(text: string, entries: GlossaryEntry[]): string {
  const protectedText = protectGlossary(text, entries);
  return restoreGlossary(protectedText.text, protectedText.placeholders).text;
}

/** True when `text` contains `term` on a word boundary (case-insensitive). */
export function containsTerm(text: string, term: string): boolean {
  const haystack = String(text || "").toLowerCase();
  const needle = String(term || "").toLowerCase();
  if (!needle) return false;
  let cursor = 0;
  for (;;) {
    const index = haystack.indexOf(needle, cursor);
    if (index < 0) return false;
    const before = haystack[index - 1];
    const after = haystack[index + needle.length];
    if (!(isWordChar(needle[0]) && isWordChar(before)) && !(isWordChar(needle[needle.length - 1]) && isWordChar(after))) {
      return true;
    }
    cursor = index + 1;
  }
}

/** For tests/diagnostics: the regex used by callers is intentionally simple. */
export function glossaryTokenPattern(): RegExp {
  return new RegExp(`${escapeRegExp(TOKEN_PREFIX)}\\d+⟧`, "g");
}
