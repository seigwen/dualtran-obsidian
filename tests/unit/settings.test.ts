import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, LOWEST_REASONING, sanitizeSettings } from "../../src/settings";

describe("sanitizeSettings", () => {
  it("returns defaults for absent or malformed input", () => {
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings("nope")).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  it("merges partial data over the defaults", () => {
    const s = sanitizeSettings({ engine: "ai", aiApiKey: "k" });
    expect(s.engine).toBe("ai");
    expect(s.aiApiKey).toBe("k");
    expect(s.targetLanguage).toBe(DEFAULT_SETTINGS.targetLanguage);
  });

  it("rejects an unknown engine value", () => {
    expect(sanitizeSettings({ engine: "yandex" }).engine).toBe(DEFAULT_SETTINGS.engine);
  });

  it("coerces non-string string fields back to defaults", () => {
    expect(sanitizeSettings({ targetLanguage: 42 }).targetLanguage).toBe(DEFAULT_SETTINGS.targetLanguage);
  });

  it("defaults the reasoning effort to the lowest setting", () => {
    expect(DEFAULT_SETTINGS.aiReasoningDepth).toBe(LOWEST_REASONING);
    expect(sanitizeSettings(undefined).aiReasoningDepth).toBe(LOWEST_REASONING);
  });

  it("keeps a valid reasoning effort and rejects non-strings", () => {
    expect(sanitizeSettings({ aiReasoningDepth: "high" }).aiReasoningDepth).toBe("high");
    expect(sanitizeSettings({ aiReasoningDepth: 3 }).aiReasoningDepth).toBe(LOWEST_REASONING);
  });

  // ── SPEC 2.1: a fresh install has no AI provider at all ────────────────────
  it("leaves the AI provider empty on a fresh install (no OpenAI / custom default)", () => {
    expect(DEFAULT_SETTINGS.aiProvider).toBe("");
    expect(sanitizeSettings(undefined).aiProvider).toBe("");
    expect(sanitizeSettings({}).aiProvider).toBe("");
    expect(sanitizeSettings({ engine: "ai" }).aiProvider).toBe("");
  });

  it("never rewrites a stored provider (empty stays empty, any id is kept verbatim)", () => {
    expect(sanitizeSettings({ aiProvider: "" }).aiProvider).toBe("");
    expect(sanitizeSettings({ aiProvider: "anthropic" }).aiProvider).toBe("anthropic");
    expect(sanitizeSettings({ aiProvider: "my-gateway" }).aiProvider).toBe("my-gateway");
  });

  it("keeps the reasoning sentinel on a fresh install", () => {
    expect(sanitizeSettings(undefined).aiReasoningDepth).toBe(LOWEST_REASONING);
  });
});

describe("v0.5 settings", () => {
  it("defaults to a bilingual copy with title/backlink on and no first-run answer", () => {
    expect(DEFAULT_SETTINGS.noteOutputMode).toBe("bilingual");
    expect(DEFAULT_SETTINGS.translateFileName).toBe(true);
    expect(DEFAULT_SETTINGS.addBacklink).toBe(true);
    expect(DEFAULT_SETTINGS.firstRunDone).toBe(false);
    expect(DEFAULT_SETTINGS.firstRunSkips).toBe(0);
  });

  it("keeps valid output modes and rejects unknown ones", () => {
    expect(sanitizeSettings({ noteOutputMode: "translation" }).noteOutputMode).toBe("translation");
    expect(sanitizeSettings({ noteOutputMode: "split" }).noteOutputMode).toBe("split");
    expect(sanitizeSettings({ noteOutputMode: "pdf" }).noteOutputMode).toBe("bilingual");
  });

  it("keeps booleans and rejects non-booleans", () => {
    expect(sanitizeSettings({ translateFileName: false }).translateFileName).toBe(false);
    expect(sanitizeSettings({ addBacklink: false }).addBacklink).toBe(false);
    expect(sanitizeSettings({ firstRunDone: true }).firstRunDone).toBe(true);
    expect(sanitizeSettings({ translateFileName: "no" }).translateFileName).toBe(true);
  });

  it("accepts a non-negative firstRunSkips and floors it", () => {
    expect(sanitizeSettings({ firstRunSkips: 2 }).firstRunSkips).toBe(2);
    expect(sanitizeSettings({ firstRunSkips: 2.9 }).firstRunSkips).toBe(2);
    expect(sanitizeSettings({ firstRunSkips: -1 }).firstRunSkips).toBe(0);
    expect(sanitizeSettings({ firstRunSkips: "3" }).firstRunSkips).toBe(0);
  });

  it("loads an old data.json without losing existing values", () => {
    const old = { engine: "ai", aiProvider: "openai", aiModel: "gpt-5", targetLanguage: "zh-CN" };
    const settings = sanitizeSettings(old);
    expect(settings.engine).toBe("ai");
    expect(settings.aiProvider).toBe("openai");
    expect(settings.aiModel).toBe("gpt-5");
    expect(settings.targetLanguage).toBe("zh-CN");
    expect(settings.noteOutputMode).toBe("bilingual");
  });
});

describe("v0.11 reading copy", () => {
  it("defaults the copy button on and keeps a valid boolean", () => {
    expect(DEFAULT_SETTINGS.readingCopyButton).toBe(true);
    expect(sanitizeSettings({ readingCopyButton: false }).readingCopyButton).toBe(false);
    expect(sanitizeSettings({ readingCopyButton: "no" }).readingCopyButton).toBe(true);
  });
});
