/**
 * The AI translation protocol shared with the browser extension.
 *
 * `@dualtran/core`'s `buildTranslationMessages` returns a system prompt that
 * tells the model to translate *the XML given by the user*: "Translate the
 * content within the tags of `<译泽>`, do not translate the tagnames or
 * attributes … respond with the same format as the given xml", plus an
 * assistant acknowledgement that opens the exchange. The extension therefore
 * sends `system → assistant(ack) → user(<译泽 id="…">source</译泽>)` and reads
 * the translation back out of the `<译泽>` block
 * (`src/contentScript/fetchSSE.js` + `aiStreamMessage.js`).
 *
 * The Obsidian port used to send the bare source as a second *user* turn and
 * take the raw reply as the translation. Chatty/reasoning models answered that
 * mismatch with "请提供需要翻译的 XML 内容。" (or prefixed "我明白了。请把文本给我。"),
 * and that sentence was stored as the translation — in the 2026-12-29 incident
 * it became the output note's H1 and file name.
 */

/** Tag the system prompt asks the model to answer inside. */
export const AI_TRANSLATION_TAG = "译泽";

/** Wrap one unit in the `<译泽 id="…">…</译泽>` block the prompt describes. */
export function buildTranslationUnit(content: string, id: string): string {
  return `<${AI_TRANSLATION_TAG} id="${id}">${content}</${AI_TRANSLATION_TAG}>`;
}

export type ParsedAiReply = { ok: true; text: string } | { ok: false; error: string };

const BLOCK_RE = new RegExp(
  `<${AI_TRANSLATION_TAG}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${AI_TRANSLATION_TAG}\\s*>`,
  "g"
);

function excerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? `${oneLine.slice(0, 77)}…` : oneLine;
}

function blockId(block: string): string {
  const open = block.match(new RegExp(`^<${AI_TRANSLATION_TAG}(\\s[^>]*)?>`));
  const attr = open?.[1]?.match(/\bid\s*=\s*["']([^"']*)["']/);
  return attr?.[1] ?? "";
}

/**
 * Read the translation out of a model reply.
 *
 * A reply with no `<译泽>` block is a FAILED unit, never a translation: models
 * answer the XML prompt with an acknowledgement or a request for content when
 * the request was malformed, and storing that text silently corrupts the note.
 */
export function parseAiTranslationReply(reply: string, id: string): ParsedAiReply {
  const text = String(reply ?? "");
  const blocks: Array<{ id: string; inner: string }> = [];
  BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLOCK_RE.exec(text)) !== null) {
    blocks.push({ id: blockId(match[0]), inner: match[1].trim() });
  }
  if (blocks.length === 0) {
    const opening = new RegExp(`<${AI_TRANSLATION_TAG}(?:\\s[^>]*)?>`).test(text);
    if (opening) {
      return {
        ok: false,
        error: `The AI reply opened a <${AI_TRANSLATION_TAG}> block but never closed it: "${excerpt(text)}"`,
      };
    }
    return {
      ok: false,
      error: `The AI reply was not a <${AI_TRANSLATION_TAG}> translation: "${excerpt(text)}"`,
    };
  }
  const wanted = blocks.find((block) => block.id === id) ?? (blocks.length === 1 ? blocks[0] : undefined);
  if (!wanted) {
    return {
      ok: false,
      error: `The AI reply contained ${blocks.length} <${AI_TRANSLATION_TAG}> blocks and none carried id "${id}"`,
    };
  }
  if (!wanted.inner) {
    return { ok: false, error: `The AI reply returned an empty <${AI_TRANSLATION_TAG}> block` };
  }
  return { ok: true, text: wanted.inner };
}

/** One closed `<译泽 id="…">…</译泽>` block of a multi-unit reply. */
export interface AiTranslationBlock {
  id: string;
  inner: string;
}

/**
 * Every closed `<译泽>` block of `reply`, in order. An unclosed block (a reply
 * truncated mid-way) is omitted, so its id is reported as missing.
 */
export function parseAiBlockList(reply: string): AiTranslationBlock[] {
  const text = String(reply ?? "");
  const blocks: AiTranslationBlock[] = [];
  BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BLOCK_RE.exec(text)) !== null) {
    blocks.push({ id: blockId(match[0]), inner: match[1].trim() });
  }
  return blocks;
}

/** How a multi-unit reply resolved against the ids that were sent. */
export interface AiBlockResolution {
  /** Resolved, non-empty translations by id (first block wins). */
  texts: Map<string, string>;
  /** Ids whose first block was present but empty (not a translation). */
  empty: string[];
  /** Ids with no block at all. */
  missing: string[];
}

/**
 * Map a multi-unit reply onto the ids the request carried.
 *
 * 1. exact id match first (a later duplicate of the same id is ignored);
 * 2. when NO block carries any requested id and the block count matches, map
 *    by position (models sometimes rewrite ids);
 * 3. an empty block is not a translation: the id is reported as `empty`;
 * 4. anything else is `missing`.
 */
export function resolveAiBlocks(reply: string, ids: string[]): AiBlockResolution {
  const blocks = parseAiBlockList(reply);
  const wanted = new Set(ids);
  const texts = new Map<string, string>();
  const empty = new Set<string>();
  const matchedIds = new Set<string>();
  let anyIdMatched = false;
  for (const block of blocks) {
    if (!wanted.has(block.id) || matchedIds.has(block.id)) continue;
    matchedIds.add(block.id);
    anyIdMatched = true;
    if (block.inner) texts.set(block.id, block.inner);
    else empty.add(block.id);
  }
  if (!anyIdMatched && blocks.length === ids.length) {
    ids.forEach((id, index) => {
      const block = blocks[index];
      if (!block || matchedIds.has(id)) return;
      if (block.inner) texts.set(id, block.inner);
      else empty.add(id);
    });
  }
  return {
    texts,
    empty: ids.filter((id) => empty.has(id)),
    missing: ids.filter((id) => !texts.has(id) && !empty.has(id)),
  };
}

/** Failure text for a unit the reply never returned. */
export function missingAiBlockError(id: string): string {
  return `The AI reply did not include a <${AI_TRANSLATION_TAG}> block for unit ${id}`;
}

/** Failure text for a unit whose block was present but empty. */
export function emptyAiBlockError(id: string): string {
  return `The AI reply returned an empty <${AI_TRANSLATION_TAG}> block for unit ${id}`;
}

/** Failure text for a reply with no usable block at all (refusal / truncation). */
export function aiReplyNotTranslationError(reply: string): string {
  const text = String(reply ?? "");
  const opening = new RegExp(`<${AI_TRANSLATION_TAG}(?:\\s[^>]*)?>`).test(text);
  if (opening) {
    return `The AI reply opened a <${AI_TRANSLATION_TAG}> block but never closed it: "${excerpt(text)}"`;
  }
  return `The AI reply was not a <${AI_TRANSLATION_TAG}> translation: "${excerpt(text)}"`;
}

/**
 * System-prompt sentence appended only when one request carries several
 * blocks; single-unit requests keep the extension-identical prompt.
 */
export const AI_MULTI_UNIT_INSTRUCTION = `The user message contains several <${AI_TRANSLATION_TAG}> blocks. Translate every one of them and return exactly one <${AI_TRANSLATION_TAG}> block per input block, keeping each id attribute and the original order.`;
