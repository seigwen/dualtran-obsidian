import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LOCALE_NAMES, createHostTranslator, createTranslator, detectLocale, languageTableKey, normalizeTag, obsidianLocale } from "../../src/i18n";
import { LOCALE_CODES, LOCALES } from "../../src/i18n.generated";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const EN = JSON.parse(fs.readFileSync(path.join(ROOT, "locales", "en", "messages.json"), "utf8"));
const EN_KEYS = Object.keys(EN);

/** The same 38 languages the browser extension ships (see DualTran-manage/98). */
const EXPECTED = [
  "af", "ar", "ca", "cs", "da", "de", "el", "en", "es", "fa", "fi", "fr", "he", "hi", "hr",
  "hu", "is", "it", "ja", "ko", "lv", "nl", "no", "pl", "pt_BR", "pt_PT", "ro", "ru", "sl",
  "sr", "sv", "th", "tr", "ug", "uk", "vi", "zh_CN", "zh_TW",
];

describe("normalizeTag / detectLocale", () => {
  it("maps regional tags onto catalogue codes", () => {
    expect(normalizeTag("zh-CN")).toBe("zh_CN");
    expect(normalizeTag("zh-Hant-HK")).toBe("zh_TW");
    expect(normalizeTag("pt-BR")).toBe("pt_BR");
    expect(normalizeTag("de-AT")).toBe("de");
    expect(normalizeTag(undefined)).toBe("");
  });

  it("falls back base language, then English", () => {
    expect(detectLocale("zh-TW", EXPECTED)).toBe("zh_TW");
    expect(detectLocale("fr-CA", EXPECTED)).toBe("fr");
    expect(detectLocale("xx-YY", EXPECTED)).toBe("en");
  });
});

describe("createTranslator", () => {
  it("translates, falls back per key and interpolates", () => {
    const { code, t } = createTranslator("de-DE");
    expect(code).toBe("de");
    expect(t("settingLanguage")).not.toBe("settingLanguage");
    expect(t("noticeWrote", { PATH: "a.md" })).toContain("a.md");
    expect(t("no-such-key")).toBe("no-such-key");
  });

  it("uses English when nothing else matches", () => {
    const { code, t } = createTranslator("xx");
    expect(code).toBe("en");
    expect(t("settingLanguage")).toBe("Interface language");
  });
});

describe("first-run host language", () => {
  it("can use the host language even when the plugin UI uses English", () => {
    const host = createTranslator("zh-CN");
    const pluginUi = createTranslator("en");
    expect(host.code).toBe("zh_CN");
    expect(pluginUi.code).toBe("en");
    expect(host.t("firstRunTitle")).not.toBe(pluginUi.t("firstRunTitle"));
    expect(host.t("firstRunTitle")).toBeTruthy();
  });

  it("builds the host translator from Obsidian's language, not the UI override", () => {
    expect(createHostTranslator("zh-CN").code).toBe("zh_CN");
    expect(createHostTranslator("en-US").code).toBe("en");
    expect(createHostTranslator("zh-CN").t("firstRunTitle")).not.toBe(
      createHostTranslator("en-US").t("firstRunTitle")
    );
  });
});

describe("languageTableKey", () => {
  // The keys the core ships in allLanguagesNames (snapshot from the bundle).
  const CORE_KEYS = [
    "en", "ar", "ca", "zh-CN", "zh-TW", "hr", "cs", "da", "nl", "fi", "fr", "de",
    "el", "he", "hi", "hu", "it", "ja", "ko", "fa", "pl", "pt-PT", "pt-BR", "ro",
    "ru", "sl", "es", "sv", "th", "tr", "uk", "vi", "is",
  ];

  it("maps catalogue codes onto the core BCP-47 keys", () => {
    expect(languageTableKey("zh_CN", CORE_KEYS)).toBe("zh-CN");
    expect(languageTableKey("zh_TW", CORE_KEYS)).toBe("zh-TW");
    expect(languageTableKey("pt_BR", CORE_KEYS)).toBe("pt-BR");
    expect(languageTableKey("pt_PT", CORE_KEYS)).toBe("pt-PT");
    expect(languageTableKey("en", CORE_KEYS)).toBe("en");
    expect(languageTableKey("de", CORE_KEYS)).toBe("de");
  });

  it("is case- and separator-insensitive and falls back through base language", () => {
    expect(languageTableKey("ZH-cn", CORE_KEYS)).toBe("zh-CN");
    expect(languageTableKey("pt_br", CORE_KEYS)).toBe("pt-BR");
    expect(languageTableKey("pt-PT", CORE_KEYS)).toBe("pt-PT");
    expect(languageTableKey("de-AT", CORE_KEYS)).toBe("de");
    expect(languageTableKey("zh-Hant-HK", CORE_KEYS)).toBe("zh-CN");
  });

  it("falls back to English, or the first available table, when nothing matches", () => {
    expect(languageTableKey("xx-YY", CORE_KEYS)).toBe("en");
    expect(languageTableKey("", CORE_KEYS)).toBe("en");
    expect(languageTableKey(undefined, CORE_KEYS)).toBe("en");
    expect(languageTableKey("xx", ["fr", "de"])).toBe("fr");
    expect(languageTableKey("de", [])).toBe("en");
  });
});

describe("obsidianLocale", () => {
  it("resolves to a catalogue the plugin ships (jsdom has no Obsidian locale)", () => {
    expect(typeof obsidianLocale()).toBe("string");
    expect(createTranslator(obsidianLocale()).code).toBe("en");
  });

  it("uses the language the host passes in (Obsidian getLanguage())", () => {
    // main.ts passes getLanguage(); this module must not fall back to the
    // renderer's moment/localStorage (plan 101, prefer-get-language).
    expect(obsidianLocale("zh-CN")).toBe("zh-CN");
    expect(createTranslator(obsidianLocale("zh-CN")).code).toBe("zh_CN");
  });
});

describe("locale catalogues", () => {
  it("ships the agreed 38 languages", () => {
    expect([...LOCALE_CODES].sort()).toEqual([...EXPECTED].sort());
    for (const code of LOCALE_CODES) expect(LOCALE_NAMES[code], `${code}: endonym`).toBeTruthy();
  });

  it("has every English key, non-empty, in every locale", () => {
    for (const code of LOCALE_CODES) {
      const catalogue = LOCALES[code];
      expect(Object.keys(catalogue), `${code}: key set`).toEqual(EN_KEYS);
      for (const key of EN_KEYS) {
        const value = catalogue[key] && catalogue[key].message;
        expect(typeof value === "string" && value.trim().length > 0, `${code}: ${key}`).toBe(true);
      }
    }
  });

  it("keeps every placeholder of the English source", () => {
    for (const code of LOCALE_CODES) {
      for (const key of EN_KEYS) {
        const tokens = EN[key].message.match(/\$[A-Z0-9_]+\$/g) || [];
        for (const token of tokens) {
          expect(LOCALES[code][key].message, `${code}: ${key} lost ${token}`).toContain(token);
        }
      }
    }
  });

  it("does not bypass the translator for user-visible text", () => {
    const main = fs.readFileSync(path.join(ROOT, "src", "main.ts"), "utf8");
    // main.ts may not hard-code the English source of providerRequiredError:
    // the message comes from the injected translator.
    const source = main.replace(/export const PROVIDER_REQUIRED_ERROR = "[^"]*";/g, "");
    const offenders: string[] = [];
    for (const pattern of [/\.setName\(\s*"/g, /\.setDesc\(\s*"/g, /\.setText\(\s*"/g, /\.setPlaceholder\(\s*"/g]) {
      for (const match of source.matchAll(pattern)) offenders.push(match[0]);
    }
    expect(offenders, offenders.join(" | ")).toEqual([]);
  });

  it("ships the SPEC 2.1 provider keys in English and Chinese", () => {
    expect(EN.providerPlaceholder.message).toBe("Select a provider");
    expect(EN.providerRequiredForModel.message).toBe("Select a provider first");
    expect(EN.providerRequiredError.message).toBe("Choose an AI provider in settings before translating.");
    expect(LOCALES.zh_CN.providerPlaceholder.message).toBe("请选择 AI 提供商");
    expect(LOCALES.zh_CN.providerRequiredForModel.message).toBe("请先选择提供商");
    expect(LOCALES.zh_CN.providerRequiredError.message).toBe("翻译前请先在设置中选择 AI 提供商。");
  });

  it("does not leave Chinese in non-Chinese locales", () => {
    for (const code of LOCALE_CODES) {
      if (code.startsWith("zh") || code.startsWith("ja")) continue;
      expect(/[\u4e00-\u9fff]/.test(JSON.stringify(LOCALES[code])), `${code}: Chinese left over`).toBe(false);
    }
  });
});
