/**
 * 171 W9 (DUAA-107) — mock fidelity self-test.
 *
 * The test double must not lie about degenerate input: an empty / whitespace
 * piece stays empty (never "译文"), the reply separator matches the request,
 * a verbatim batch is echoed whole, and impossible input fails closed. The
 * proxy imports exactly the function tested here.
 */
import { describe, expect, it } from "vitest";
import {
  GOOGLE_REPLY_SEPARATOR,
  buildGoogleReply,
  isTargetLanguagePiece,
} from "../../e2e/mitm-proxy-lib.mjs";

function replyText(body: string): string {
  const parsed = JSON.parse(body) as unknown;
  if (!Array.isArray(parsed)) return "";
  // translate_a/t: an array of aligned items (sl=auto items are [text, lang]).
  return parsed
    .map((item) => (Array.isArray(item) ? String(item[0] ?? "") : typeof item === "string" ? item : ""))
    .join("\n\n\n");
}

function replyPieces(body: string): string[] {
  return replyText(body).split(GOOGLE_REPLY_SEPARATOR);
}

function replyDetected(body: string): string | null {
  const parsed = JSON.parse(body) as unknown;
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) return null;
  const detected = (parsed[0] as unknown[])[1];
  return typeof detected === "string" ? detected : null;
}

describe("171 W9 — buildGoogleReply keeps degenerate input honest", () => {
  it("echoes empty and whitespace-only pieces unchanged and never invents 译文", () => {
    const units = ["Alpha paragraph.", "", "   ", "Beta paragraph."];
    const body = buildGoogleReply(units, "zh-CN", { status: 200 });
    const pieces = replyPieces(body);
    expect(pieces).toEqual(["译文", "", "   ", "译文"]);
    expect(pieces[1]).toBe("");
    expect(pieces[2]).toBe("   ");
    expect(pieces[1]).not.toContain("译文");
    expect(pieces[2]).not.toContain("译文");
    // Fidelity of the real endpoint shape: a blank unit keeps the six-newline
    // gap (the shape core's five-newline split truncates at).
    expect(replyText(body)).toBe(["译文", "", "   ", "译文"].join("\n\n\n"));
    expect(replyText(body).includes("\n\n\n\n\n\n")).toBe(true);
  });

  it("keeps the reply separator identical to the request separator", () => {
    const units = ["One.", "Two.", "Three."];
    const body = buildGoogleReply(units, "zh-CN", { status: 200 });
    const text = replyText(body);
    expect(GOOGLE_REPLY_SEPARATOR).toBe("\n\n\n");
    expect(text).toBe(units.map(() => "译文").join(GOOGLE_REPLY_SEPARATOR));
    expect(text.split(GOOGLE_REPLY_SEPARATOR)).toHaveLength(units.length);
    expect(text.includes("\n\n\n\n")).toBe(false);
  });

  it("verbatim mode echoes a target-language batch whole and detects one language", () => {
    const mixed = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"];
    const body = buildGoogleReply(mixed, "zh-CN", { status: 200, verbatim: true });
    expect(replyText(body)).toBe(mixed.join(GOOGLE_REPLY_SEPARATOR));
    expect(replyPieces(body)).toEqual(mixed);
    expect(replyDetected(body)).toBe("zh-CN");

    const singleTarget = ["敏捷的棕色狐狸跳过了懒狗。"];
    const singleBody = buildGoogleReply(singleTarget, "zh-CN", { status: 200, verbatim: true });
    expect(replyText(singleBody)).toBe(singleTarget[0]);
    expect(isTargetLanguagePiece(singleTarget[0], "zh-CN")).toBe(true);

    const singleEnglish = ["The quick brown fox jumps over the lazy dog."];
    const englishBody = buildGoogleReply(singleEnglish, "zh-CN", { status: 200, verbatim: true });
    expect(replyPieces(englishBody)).toEqual(["译文"]);
  });

  it("verbatim mode still leaves blank pieces blank (never a translation)", () => {
    const units = ["Alpha paragraph.", "", "Beta paragraph."];
    const body = buildGoogleReply(units, "zh-CN", { status: 200, verbatim: true });
    expect(replyPieces(body)).toEqual(["译文", "", "译文"]);
  });

  it("fails closed on impossible input instead of fabricating a translation", () => {
    expect(() => buildGoogleReply([], "zh-CN")).toThrow(/non-empty string array/);
    expect(() => buildGoogleReply([undefined as unknown as string], "zh-CN")).toThrow(/not a string/);
    expect(() => buildGoogleReply([42 as unknown as string], "zh-CN")).toThrow(/not a string/);
    // Whitespace-only input is valid degenerate input: echo it, don't throw and don't translate.
    expect(replyPieces(buildGoogleReply(["", "  "], "zh-CN"))).toEqual(["", "  "]);
  });

  it("keeps the protection tokens in place for non-blank pieces", () => {
    const body = buildGoogleReply(["The fox ⟦DT:1⟧ jumps."], "zh-CN", { status: 200 });
    expect(replyText(body)).toContain("⟦DT:1⟧");
    expect(replyText(body)).not.toBe("The fox ⟦DT:1⟧ jumps.");
  });

  it("returns the mock error shape for non-200 status without a translation", () => {
    const body = buildGoogleReply(["Alpha paragraph."], "zh-CN", { status: 429 });
    expect(JSON.parse(body)).toEqual({ error: { message: "mock HTTP 429" } });
    expect(body).not.toContain("译文");
  });
});
