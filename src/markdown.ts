/**
 * Markdown segmentation + inline protection for whole-note translation.
 *
 * This is deliberately an AST-lite parser, not a CommonMark implementation:
 * Obsidian notes are line-oriented and the structures we must never break are
 * fenced code, math, frontmatter, links, wikilinks, embeds, tables and tags.
 * Every function here is pure so the protection rules are unit-testable in
 * node without Obsidian.
 */

export type SegmentKind =
  | "frontmatter"
  | "fence"
  | "mathBlock"
  | "htmlBlock"
  | "heading"
  | "listItem"
  | "table"
  | "calloutMarker"
  | "quote"
  | "footnote"
  | "paragraph"
  | "blank";

export interface Placeholder {
  token: string;
  value: string;
}

export interface FrontmatterEntry {
  key: string;
  /** 0-based line index inside the frontmatter block. */
  line: number;
  /** `title: ` including indentation and spaces. */
  prefix: string;
  value: string;
  quote: '"' | "'" | "";
}

export interface TableRow {
  raw: string;
  cells: string[];
  separator: boolean;
}

export interface SegmentMeta {
  frontmatter?: { lines: string[]; entries: FrontmatterEntry[] };
  table?: { rows: TableRow[]; leadingPipe: boolean; trailingPipe: boolean };
}

export interface Segment {
  kind: SegmentKind;
  /** Verbatim source for this segment, including markers/indentation. */
  raw: string;
  /** 1-based, inclusive. */
  lineStart: number;
  lineEnd: number;
  /** Marker/indent kept in front of the translated text. */
  prefix: string;
  /** Marker kept after the translated text (unused by most kinds). */
  suffix: string;
  /** Texts to translate, in order. Empty means "never translate". */
  texts: string[];
  meta?: SegmentMeta;
}

export interface ParsedNote {
  segments: Segment[];
  newline: "\n" | "\r\n";
}

const INLINE_RE =
  /(!?\[\[[^\]]+\]\]|`+[^`]*`+|\$\$[^$]*\$\$|\$[^$\n]+\$|\[[^\]]*\]\([^)]+\)|https?:\/\/[^\s)>\]]+|\[\^[^\]]+\]|<[^>\n]+>)/g;
const TAG_RE = /(^|[\s(])(#[A-Za-z0-9_/-]+)/g;
const TOKEN_PREFIX = "⟦DT:";
const TOKEN_RE = /⟦DT:(\d+)⟧/g;

/** Replace structures that must never be translated with opaque tokens. */
export function protectInline(text: string): { text: string; placeholders: Placeholder[] } {
  const placeholders: Placeholder[] = [];
  const token = (value: string): string => {
    const created = `${TOKEN_PREFIX}${placeholders.length}⟧`;
    placeholders.push({ token: created, value });
    return created;
  };
  let output = text.replace(INLINE_RE, (match) => token(match));
  output = output.replace(TAG_RE, (_match, lead: string, tag: string) => `${lead}${token(tag)}`);
  return { text: output, placeholders };
}

/**
 * Restore placeholders. Each placeholder must occur exactly once: a missing
 * token means the engine dropped a link/code span; a duplicate means it
 * hallucinated one. Either way the caller keeps the original segment.
 */
export function restoreInline(
  translated: string,
  placeholders: Placeholder[]
): { text: string; ok: boolean; reason?: string } {
  const expected = new Set(placeholders.map((placeholder) => placeholder.token));
  const seen = new Map<string, number>();
  for (const match of translated.matchAll(TOKEN_RE)) {
    const token = match[0];
    seen.set(token, (seen.get(token) || 0) + 1);
  }
  for (const placeholder of placeholders) {
    const count = seen.get(placeholder.token) || 0;
    if (count !== 1) {
      return { text: translated, ok: false, reason: `placeholder ${placeholder.token} occurred ${count} times` };
    }
  }
  for (const token of seen.keys()) {
    if (!expected.has(token)) {
      return { text: translated, ok: false, reason: `unexpected placeholder ${token}` };
    }
  }
  let output = translated;
  for (const placeholder of placeholders) {
    output = output.split(placeholder.token).join(placeholder.value);
  }
  return { text: output, ok: true };
}

function indentOf(line: string): string {
  return (line.match(/^\s*/) || [""])[0];
}

function isFence(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

function isMathBlock(line: string): boolean {
  return /^\s*\$\$/.test(line);
}

function isHtmlBlock(line: string): boolean {
  return /^\s*</.test(line);
}

function isHeading(line: string): boolean {
  return /^\s*#{1,6}\s+/.test(line);
}

function isQuote(line: string): boolean {
  return /^\s*>/.test(line);
}

function isFootnote(line: string): boolean {
  return /^\s*\[\^[^\]]+\]:/.test(line);
}

function isListItem(line: string): boolean {
  return /^\s*([-*+]|\d+\.)\s+/.test(line);
}

function isTableLine(line: string): boolean {
  return /^\s*\|/.test(line);
}

function isBlank(line: string): boolean {
  return line.trim().length === 0;
}

function startsBlock(line: string): boolean {
  return (
    isFence(line) ||
    isMathBlock(line) ||
    isHtmlBlock(line) ||
    isHeading(line) ||
    isQuote(line) ||
    isFootnote(line) ||
    isListItem(line) ||
    isTableLine(line) ||
    isBlank(line)
  );
}

/** Split a table row on unescaped pipes. */
export function splitTableRow(line: string): { cells: string[]; leadingPipe: boolean; trailingPipe: boolean } {
  const trimmed = line.trim();
  const leadingPipe = trimmed.startsWith("|");
  const trailingPipe = trimmed.endsWith("|") && !trimmed.endsWith("\\|");
  let body = trimmed;
  if (leadingPipe) body = body.slice(1);
  if (trailingPipe) body = body.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  let inWikilink = false;
  let inCode = false;
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char === "\\" && body[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (char === "`") {
      inCode = !inCode;
      current += char;
      continue;
    }
    if (!inCode && char === "[" && body[i + 1] === "[") {
      inWikilink = true;
      current += "[[";
      i += 1;
      continue;
    }
    if (!inCode && inWikilink && char === "]" && body[i + 1] === "]") {
      inWikilink = false;
      current += "]]";
      i += 1;
      continue;
    }
    if (char === "|" && !inWikilink && !inCode) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  cells.push(current.trim());
  return { cells, leadingPipe, trailingPipe };
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?[\s:|-]+\|?\s*$/.test(line) && line.includes("-");
}

function parseFrontmatter(line: string): { prefix: string; key: string; value: string; quote: '"' | "'" | "" } | null {
  const match = line.match(/^(\s*)([A-Za-z0-9_-]+)(\s*:\s*)(.*)$/);
  if (!match) return null;
  const [, indent, key, separator, rest] = match;
  if (key !== "title" && key !== "description") return null;
  const rawValue = rest;
  // Block scalars (| or >) and empty values are left alone.
  if (!rawValue || rawValue === "|" || rawValue === ">" || rawValue.startsWith("|") || rawValue.startsWith(">")) {
    return null;
  }
  let value = rawValue;
  let quote: '"' | "'" | "" = "";
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    quote = '"';
    value = value.slice(1, -1);
  } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    quote = "'";
    value = value.slice(1, -1);
  }
  return { prefix: `${indent}${key}${separator}`, key, value, quote };
}

/**
 * Parse a note into ordered segments. `raw` is always verbatim; reassembling
 * every `raw` in order must reproduce the input byte for byte.
 */
export function parseNote(source: string): ParsedNote {
  const newline: "\n" | "\r\n" = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const segments: Segment[] = [];
  let i = 0;

  const push = (segment: Segment): void => {
    segments.push(segment);
  };

  while (i < lines.length) {
    const line = lines[i];

    // Frontmatter: only at the very start, closed by a `---` line.
    if (i === 0 && line.trim() === "---") {
      let end = -1;
      for (let j = 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "---") {
          end = j;
          break;
        }
      }
      if (end !== -1) {
        const blockLines = lines.slice(0, end + 1);
        const entries: FrontmatterEntry[] = [];
        for (let j = 1; j < blockLines.length - 1; j += 1) {
          const parsed = parseFrontmatter(blockLines[j]);
          if (parsed) entries.push({ ...parsed, line: j });
        }
        push({
          kind: "frontmatter",
          raw: blockLines.join(newline),
          lineStart: 1,
          lineEnd: end + 1,
          prefix: "",
          suffix: "",
          texts: entries.map((entry) => entry.value),
          meta: { frontmatter: { lines: blockLines, entries } },
        });
        i = end + 1;
        continue;
      }
    }

    if (isBlank(line)) {
      push({ kind: "blank", raw: line, lineStart: i + 1, lineEnd: i + 1, prefix: "", suffix: "", texts: [] });
      i += 1;
      continue;
    }

    if (isFence(line)) {
      const marker = line.trim().startsWith("~~~") ? "~~~" : "```";
      let end = i;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim().startsWith(marker)) {
          end = j;
          break;
        }
      }
      const raw = lines.slice(i, end + 1).join(newline);
      push({ kind: "fence", raw, lineStart: i + 1, lineEnd: end + 1, prefix: "", suffix: "", texts: [] });
      i = end + 1;
      continue;
    }

    if (isMathBlock(line)) {
      let end = i;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim().startsWith("$$")) {
          end = j;
          break;
        }
      }
      const raw = lines.slice(i, end + 1).join(newline);
      push({ kind: "mathBlock", raw, lineStart: i + 1, lineEnd: end + 1, prefix: "", suffix: "", texts: [] });
      i = end + 1;
      continue;
    }

    if (isHtmlBlock(line)) {
      let end = i;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (isBlank(lines[j])) break;
        end = j;
      }
      const raw = lines.slice(i, end + 1).join(newline);
      push({ kind: "htmlBlock", raw, lineStart: i + 1, lineEnd: end + 1, prefix: "", suffix: "", texts: [] });
      i = end + 1;
      continue;
    }

    const heading = line.match(/^(\s*#{1,6}\s+)(.*)$/);
    if (heading) {
      push({
        kind: "heading",
        raw: line,
        lineStart: i + 1,
        lineEnd: i + 1,
        prefix: heading[1],
        suffix: "",
        texts: [heading[2]],
      });
      i += 1;
      continue;
    }

    const callout = line.match(/^(\s*>\s*\[![^\]]+\][+-]?\s*)(.*)$/);
    if (callout) {
      push({
        kind: "calloutMarker",
        raw: line,
        lineStart: i + 1,
        lineEnd: i + 1,
        prefix: "",
        suffix: "",
        texts: [],
      });
      i += 1;
      continue;
    }

    const quote = line.match(/^(\s*>\s?)(.*)$/);
    if (quote) {
      push({
        kind: "quote",
        raw: line,
        lineStart: i + 1,
        lineEnd: i + 1,
        prefix: quote[1],
        suffix: "",
        texts: [quote[2]],
      });
      i += 1;
      continue;
    }

    const footnote = line.match(/^(\s*\[\^[^\]]+\]:\s*)(.*)$/);
    if (footnote) {
      push({
        kind: "footnote",
        raw: line,
        lineStart: i + 1,
        lineEnd: i + 1,
        prefix: footnote[1],
        suffix: "",
        texts: [footnote[2]],
      });
      i += 1;
      continue;
    }

    const listItem = line.match(/^(\s*)([-*+]|\d+\.)(\s+)(\[[ xX]\]\s+)?(.*)$/);
    if (listItem) {
      const prefix = `${listItem[1]}${listItem[2]}${listItem[3]}${listItem[4] || ""}`;
      push({
        kind: "listItem",
        raw: line,
        lineStart: i + 1,
        lineEnd: i + 1,
        prefix,
        suffix: "",
        texts: [listItem[5]],
      });
      i += 1;
      continue;
    }

    if (isTableLine(line)) {
      const rows: TableRow[] = [];
      let end = i;
      while (end < lines.length && isTableLine(lines[end])) {
        rows.push({
          raw: lines[end],
          cells: splitTableRow(lines[end]).cells,
          separator: isTableSeparator(lines[end]),
        });
        end += 1;
      }
      const leadingPipe = splitTableRow(lines[i]).leadingPipe;
      const trailingPipe = splitTableRow(lines[i]).trailingPipe;
      const texts: string[] = [];
      for (const row of rows) {
        if (!row.separator) texts.push(...row.cells);
      }
      push({
        kind: "table",
        raw: lines.slice(i, end).join(newline),
        lineStart: i + 1,
        lineEnd: end,
        prefix: "",
        suffix: "",
        texts,
        meta: { table: { rows, leadingPipe, trailingPipe } },
      });
      i = end;
      continue;
    }

    // Paragraph: consume until a blank line or the start of another block.
    let end = i;
    while (end < lines.length && !startsBlock(lines[end])) {
      end += 1;
    }
    if (end === i) {
      // Defensive: an unrecognised single line still becomes a paragraph.
      end = i + 1;
    }
    const raw = lines.slice(i, end).join(newline);
    push({
      kind: "paragraph",
      raw,
      lineStart: i + 1,
      lineEnd: end,
      prefix: "",
      suffix: "",
      texts: [raw],
    });
    i = end;
  }

  return { segments, newline };
}

/** Re-render one segment with its translations (null = keep source text). */
export function renderSegment(segment: Segment, translated: string[] | null, newline: "\n" | "\r\n" = "\n"): string {
  if (segment.kind === "frontmatter") {
    const meta = segment.meta?.frontmatter;
    if (!meta) return segment.raw;
    if (!translated) return segment.raw;
    const lines = meta.lines.slice();
    meta.entries.forEach((entry, index) => {
      let value = String(translated?.[index] ?? entry.value).replace(/\r?\n/g, " ");
      if (entry.quote === '"') value = value.replace(/"/g, "'");
      if (entry.quote === "'") value = value.replace(/'/g, "’");
      lines[entry.line] = `${entry.prefix}${entry.quote}${value}${entry.quote}`;
    });
    return lines.join(newline);
  }

  if (segment.kind === "table") {
    const meta = segment.meta?.table;
    if (!meta) return segment.raw;
    if (!translated) return segment.raw;
    let textIndex = 0;
    return meta.rows
      .map((row) => {
        if (row.separator) return row.raw;
        const cells = row.cells.map((cell) => {
          const value = translated?.[textIndex] ?? cell;
          textIndex += 1;
          const text = String(value);
          // A restored wikilink alias may contain a pipe; escaping it would
          // break the link, so leave that cell alone (Obsidian's table parser
          // understands pipes inside [[...]]). Plain text pipes are escaped.
          return text.includes("[[") ? text : text.replace(/\|/g, "\\|");
        });
        const indent = indentOf(row.raw);
        const left = meta.leadingPipe ? "| " : "";
        const right = meta.trailingPipe ? " |" : "";
        return `${indent}${left}${cells.join(" | ")}${right}`;
      })
      .join(newline);
  }

  if (segment.texts.length === 0) return segment.raw;
  return `${segment.prefix}${translated?.[0] ?? segment.texts[0]}${segment.suffix}`;
}

/** Reassemble a parsed note, optionally replacing translations per segment. */
export function renderNote(parsed: ParsedNote, translations: Array<string[] | null>): string {
  return parsed.segments
    .map((segment, index) => renderSegment(segment, translations[index] ?? null, parsed.newline))
    .join(parsed.newline);
}

/** Count translatable characters (for the cost estimate). */
export function translatableChars(parsed: ParsedNote): number {
  return parsed.segments.reduce(
    (total, segment) => total + segment.texts.reduce((sum, text) => sum + text.length, 0),
    0
  );
}
