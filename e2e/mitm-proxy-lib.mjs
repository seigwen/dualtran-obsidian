/**
 * Pure response builder shared by `e2e/mitm-proxy.mjs` and
 * `tests/unit/mockFidelity.test.ts` (171 W9 / DUAA-107).
 *
 * A test double must not lie about degenerate input: real Google keeps an
 * empty/whitespace-only piece empty (so a blank unit inside a batch produces
 * six consecutive newlines — the shape the core's five-newline split
 * truncates). This module makes that fidelity self-testable without starting
 * the proxy.
 */

export const GOOGLE_REPLY_SEPARATOR = "\n\n\n";
const REQUEST_SEPARATOR = "\n\n\n";

// Small fixture-scoped variant table for the mock engine only (never product
// code). It lets a zh-TW/zh-CN request exercise real variant conversion without
// shipping a character table in the plugin (DUAA-87 removed that).
const SIMPLIFIED_TO_TRADITIONAL = {
  电: "電",
  话: "話",
  坏: "壞",
  脑: "腦",
  体: "體",
  医: "醫",
  飞: "飛",
  机: "機",
  时: "時",
  间: "間",
  头: "頭",
  条: "條",
  这: "這",
  个: "個",
  问: "問",
  题: "題",
  们: "們",
  会: "會",
  讨: "討",
  论: "論",
};
const TRADITIONAL_TO_SIMPLIFIED = Object.fromEntries(
  Object.entries(SIMPLIFIED_TO_TRADITIONAL).map(([simplified, traditional]) => [traditional, simplified])
);

/**
 * Which side of the language pair does this mocked Google consider the target
 * language? Only used when opts.verbatim is on (matrix / semantic e2e).
 */
export function isTargetLanguagePiece(piece, tl) {
  const lower = String(tl || "").toLowerCase();
  if (!lower) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(piece);
  const hasLatin = /[A-Za-z]/.test(piece);
  if (lower.startsWith("zh")) {
    if (!hasCjk || hasLatin) return false;
    const hasSimplified = [...piece].some((char) => SIMPLIFIED_TO_TRADITIONAL[char]);
    const hasTraditional = [...piece].some((char) => TRADITIONAL_TO_SIMPLIFIED[char]);
    if (lower === "zh-tw") return hasTraditional || !hasSimplified;
    return !hasTraditional;
  }
  if (lower.startsWith("en")) return hasLatin && !hasCjk;
  return false;
}

/** Mock translation of a non-target piece (keeps ⟦DT/GT⟧ tokens in place). */
export function translatePiece(piece, tl) {
  const tokens = (piece.match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
  const lower = String(tl || "").toLowerCase();
  if (lower.startsWith("zh")) {
    const table = lower === "zh-tw" ? SIMPLIFIED_TO_TRADITIONAL : TRADITIONAL_TO_SIMPLIFIED;
    const converted = [...piece].map((char) => table[char] ?? char).join("");
    if (converted !== piece) return tokens ? `${converted} ${tokens}` : converted;
    return tokens ? `译文 ${tokens}` : "译文";
  }
  return tokens ? `Translated ${tokens}` : "Translated";
}

/**
 * Build a translate_a/t-shaped answer for every logical piece in the request.
 *
 * `units` is the per-piece request array (`q.split("\n\n\n")`). Returns the raw
 * JSON response body string for the batch transport the plugin actually uses:
 * one POST `q` carrying all pieces, answered by one aligned item
 * (`[[translatedJoined, detected]]` for sl=auto, `[translatedJoined]` otherwise).
 *
 * Empty/whitespace-only pieces are echoed unchanged and NEVER turned into a
 * translation constant: a blank unit inside a batch must keep the six-newline
 * gap so the mock reproduces the real endpoint shape (DUAA-102).
 *
 * opts:
 *   - status   HTTP status (default 200); non-200 returns the mock error body
 *   - sl       source language query param (default "auto"); controls whether
 *              the reply is an array of `[text, detected]` pairs or plain strings
 *   - verbatim when true, model the real DUAA-86 endpoint shape: a multi-piece
 *              batch containing a target-language unit echoes the whole batch;
 *              a single target-language unit echoes; other units translate.
 *
 * Fail-closed: impossible input (empty units array or non-string unit) throws.
 */
export function buildGoogleReply(units, tl, opts = {}) {
  if (!Array.isArray(units) || units.length === 0) {
    throw new Error("buildGoogleReply: units must be a non-empty string array");
  }
  units.forEach((unit, index) => {
    if (typeof unit !== "string") {
      throw new Error(`buildGoogleReply: unit[${index}] is not a string (${typeof unit})`);
    }
  });
  const status = opts.status ?? 200;
  if (status !== 200) {
    return JSON.stringify({ error: { message: `mock HTTP ${status}` } });
  }
  const query = units.join(REQUEST_SEPARATOR);
  const reply = (translatedJoined, detected) =>
    (opts.sl ?? "auto") === "auto"
      ? JSON.stringify([[translatedJoined, detected]])
      : JSON.stringify([translatedJoined]);
  if (!opts.verbatim) {
    const translated = units.map((piece) => {
      if (piece.trim().length === 0) return piece;
      // Echo the protection tokens so the plugin's placeholder validator can
      // restore links/code exactly as it would with a well-behaved engine.
      const tokens = (piece.match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
      return tokens ? `译文 ${tokens}` : "译文";
    });
    const fullTranslatedText = translated.join(GOOGLE_REPLY_SEPARATOR);
    return reply(fullTranslatedText, "en");
  }
  const hasTargetPiece = units.some((piece) => isTargetLanguagePiece(piece, tl));
  const detected = hasTargetPiece
    ? tl
    : units.some((piece) => /[\u4e00-\u9fff]/.test(piece))
      ? "zh-CN"
      : "en";
  // Real Google detects ONE language for the joined q: any target-language
  // piece makes the whole multi-piece batch come back verbatim. Blank pieces
  // stay blank (same fidelity as the default path above).
  const translated =
    units.length > 1 && hasTargetPiece
      ? units
      : units.map((piece) =>
          piece.trim().length === 0
            ? piece
            : isTargetLanguagePiece(piece, tl)
              ? piece
              : translatePiece(piece, tl)
        );
  const fullTranslatedText = translated.join(GOOGLE_REPLY_SEPARATOR);
  return reply(fullTranslatedText, detected);
}
