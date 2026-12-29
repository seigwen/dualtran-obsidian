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
