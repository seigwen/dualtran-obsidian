/**
 * Whole-note output assembly: translation-only, interleaved bilingual, or the
 * split-view variant. Pure functions only — the plugin supplies the vault path
 * existence check and writes the file.
 */
import { renderSegment, type ParsedNote, type Segment } from "./markdown";
import type { NoteOutputMode } from "./settings";

export interface OutputPathArgs {
  sourcePath: string;
  sourceName: string;
  mode: NoteOutputMode;
  targetLanguage: string;
  translatedTitle?: string | null;
  translateFileName: boolean;
  /** Vault-relative subfolder under the source directory ("" = same dir). */
  outputDir?: string;
}

export interface BuildOutputArgs extends OutputPathArgs {
  parsed: ParsedNote;
  /** Aligned with parsed.segments; null means "keep the source text". */
  translations: Array<string[] | null>;
  addBacklink: boolean;
}

export interface BuiltOutput {
  path: string;
  content: string;
  mode: NoteOutputMode;
}

const ILLEGAL_FILENAME = /[\\/:*?"<>|#^[\]]/g;

/** Make a title safe as a note name; empty result means "fall back to source". */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(ILLEGAL_FILENAME, "-")
    .replace(/\s+/g, " ")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 80)
    .trim();
  return cleaned;
}

/** `[[name|name]]`, with the characters Obsidian's parser treats specially. */
export function backlinkLine(sourceName: string): string {
  const safe = sourceName.replace(/\|/g, "\\|").replace(/\]/g, "\\]");
  return `> 原文：[[${safe}|${safe}]]`;
}

function indentOf(text: string): string {
  return (text.match(/^\s*/) || [""])[0];
}

function translationOf(translations: string[] | null, segment: Segment): string | null {
  if (!translations || translations.length === 0) return null;
  return translations[0] ?? segment.texts[0] ?? null;
}

function bilingualBlock(segment: Segment, translations: string[] | null, newline: string): string | null {
  if (segment.texts.length === 0) return null;
  if (translations === null) return null;

  if (segment.kind === "table") {
    const translated = renderSegment(segment, translations, newline as "\n" | "\r\n");
    if (translated === segment.raw) return null;
    return translated;
  }
  if (segment.kind === "frontmatter" || segment.kind === "calloutMarker") return null;

  const text = translationOf(translations, segment);
  if (!text) return null;
  if (segment.kind === "listItem") {
    // A 2-space continuation keeps the translated line inside the list item.
    return `${indentOf(segment.prefix)}  ${text}`;
  }
  return text;
}

/** Insert the backlink after frontmatter, never before it. */
function insertBacklink(body: string, sourceName: string, newline: string): string {
  const link = backlinkLine(sourceName);
  if (body.startsWith("---")) {
    const closing = body.indexOf(`${newline}---`, 3);
    if (closing >= 0) {
      const after = closing + newline.length + 3;
      return `${body.slice(0, after)}${newline}${link}${body.slice(after)}`;
    }
  }
  return `${link}${newline}${newline}${body}`;
}

/** Assemble the output note for the requested mode. */
export function buildOutput(args: BuildOutputArgs): BuiltOutput {
  const { parsed, translations, mode, sourceName, addBacklink } = args;
  const newline = parsed.newline;
  const body =
    mode === "bilingual"
      ? parsed.segments
          .map((segment, index) => {
            // Frontmatter is translated in place (never duplicated); everything
            // else keeps the source block and gets a translation below it.
            const original =
              segment.kind === "frontmatter"
                ? renderSegment(segment, translations[index] ?? null, newline)
                : renderSegment(segment, null, newline);
            const translated = bilingualBlock(segment, translations[index] ?? null, newline);
            return translated ? `${original}${newline}${newline}${translated}` : original;
          })
          .join(newline)
      : parsed.segments
          .map((segment, index) => renderSegment(segment, translations[index] ?? null, newline))
          .join(newline);

  const content = addBacklink ? insertBacklink(body, sourceName, newline) : body;
  return { path: outputPath(args), content, mode };
}

const LANGUAGE_SUFFIX = /[^A-Za-z0-9_-]/g;

function languageSuffix(targetLanguage: string): string {
  const cleaned = String(targetLanguage || "").trim().replace(LANGUAGE_SUFFIX, "-");
  return cleaned || "translated";
}

/** Desired output path before collision handling. */
export function outputPath(args: OutputPathArgs): string {
  const { sourcePath, sourceName, mode, targetLanguage, translatedTitle, translateFileName, outputDir } = args;
  const sourceDir = sourcePath.includes("/") ? sourcePath.slice(0, sourcePath.lastIndexOf("/") + 1) : "";
  const sub = String(outputDir || "").replace(/^\/+|\/+$/g, "");
  const dir = sub ? `${sourceDir}${sub}/` : sourceDir;
  const title = translateFileName && translatedTitle ? sanitizeFileName(translatedTitle) : "";
  const base = title || sourceName;
  const suffix = mode === "bilingual" ? ".bilingual" : `.${languageSuffix(targetLanguage)}`;
  return `${dir}${base}${suffix}.md`;
}

/**
 * Never overwrite: append ` (2)`, ` (3)`… until `exists` is false.
 * `exists` is injected so tests don't need a vault.
 */
export function uniquePath(path: string, exists: (candidate: string) => boolean): string {
  if (!exists(path)) return path;
  const match = path.match(/^(.*?)(\.md)?$/);
  const stem = match ? match[1] : path;
  const ext = match && match[2] ? match[2] : "";
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${stem} (${index})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  throw new Error("Could not find a free output file name");
}
