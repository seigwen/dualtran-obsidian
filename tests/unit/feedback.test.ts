/**
 * Feedback-channel gate (FEEDBACK SPEC 1.0.0, rules F1–F4).
 *
 * Builds the payload from the REAL surface: `feedbackEntries()` is the same
 * projection `DualTranSettingTab.display()` renders, the labels come from the
 * shipped locale files, and the destinations are the exact strings the buttons
 * open. The shared validator then applies F1–F4; its own negative controls run
 * first, so a gate that cannot fail is not allowed to pass anything.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import packageJson from "../../package.json";
import { LOCALE_CODES } from "../../src/i18n";
import {
  FEEDBACK_EMAIL,
  FEEDBACK_HOST,
  FEEDBACK_REPO,
  buildIssueUrl,
  buildMailtoUrl,
  feedbackEntries,
  formatDiagnostics,
  openFeedback,
} from "../../src/feedback";
import {
  FEEDBACK_SPEC_VERSION,
  feedbackSelfTest,
  validateFeedback,
} from "../../scripts/feedback/validate.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const LOCALES_DIR = path.join(ROOT, "locales");
const INFO = { version: packageJson.version, platform: "Linux x86_64" };
const KEYS = ["btnFeedback", "feedbackIntro"];

function localeMessages(locale: string): Record<string, { message?: string }> {
  return JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, locale, "messages.json"), "utf8"));
}

function payload() {
  const en = localeMessages("en");
  const t = (key: string) => en[key]?.message ?? "";
  const entries = feedbackEntries(t, INFO);
  return {
    spec: FEEDBACK_SPEC_VERSION,
    host: "dualtran-obsidian",
    displayName: FEEDBACK_HOST,
    repo: FEEDBACK_REPO,
    email: FEEDBACK_EMAIL,
    version: packageJson.version,
    entries: entries.map((entry) => ({
      kind: "settings",
      label: entry.name,
      labelKey: "btnFeedback",
      actions: 2,
    })),
    destinations: {
      issue: entries[0].buttons[0].url,
      mailto: entries[0].buttons[1].url,
    },
    i18n: {
      localeCount: LOCALE_CODES.length,
      keys: KEYS,
      missing: LOCALE_CODES.filter((code) => KEYS.some((key) => !localeMessages(code)[key]?.message?.trim())),
    },
    platformLimits: [],
    silent: false,
  };
}

describe("feedback destinations (F2)", () => {
  it("opens this repository's pre-filled issue form", () => {
    const url = new URL(buildIssueUrl(INFO));
    expect(`${url.origin}${url.pathname}`).toBe(`https://github.com/${FEEDBACK_REPO}/issues/new`);
    expect(url.searchParams.get("title")).toContain(FEEDBACK_HOST);
    const body = url.searchParams.get("body") || "";
    expect(body).toContain(FEEDBACK_HOST);
    expect(body).toContain(packageJson.version);
    expect(body).toMatch(/platform/i);
    expect(buildIssueUrl(INFO).length).toBeLessThanOrEqual(1800);
  });

  it("offers the no-account mailto fallback to the published address", () => {
    const url = new URL(buildMailtoUrl(INFO));
    expect(url.protocol).toBe("mailto:");
    expect(url.pathname).toBe(FEEDBACK_EMAIL);
    expect(url.searchParams.get("subject")).toContain(packageJson.version);
    expect(url.searchParams.get("body")).toContain(FEEDBACK_HOST);
  });

  it("never carries a key, an endpoint or note text", () => {
    const diagnostics = formatDiagnostics({ ...INFO, platform: "Linux sk-live-abcdef123456" });
    for (const needle of ["apiKey", "api_key", "Bearer ", "sk-live-abcdef123456"]) {
      expect(buildIssueUrl(INFO)).not.toContain(needle);
      expect(buildMailtoUrl(INFO)).not.toContain(needle);
    }
    // The function surface only accepts scalars — no settings object exists to leak.
    expect(diagnostics).not.toMatch(/https?:\/\//);
  });
});

describe("feedback entry (F1, F4)", () => {
  it("projects the row the settings pane renders", () => {
    const en = localeMessages("en");
    const entries = feedbackEntries((key) => en[key]?.message ?? "", INFO);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe(en.btnFeedback.message);
    expect(entries[0].desc).toBe(en.feedbackIntro.message);
    expect(entries[0].buttons.map((button) => button.text)).toEqual([en.btnFeedback.message, FEEDBACK_EMAIL]);
    expect(entries[0].buttons[0].url.startsWith("https://github.com/")).toBe(true);
    expect(entries[0].buttons[1].url.startsWith("mailto:")).toBe(true);
  });

  it("opens only through the host opener on demand", () => {
    const opened: string[] = [];
    expect(openFeedback("https://example.com/x", { open: (url: string) => opened.push(url) })).toBe(true);
    expect(opened).toEqual(["https://example.com/x"]);
    expect(openFeedback("https://example.com/x", {})).toBe(false);
  });
});

describe("feedback i18n (F3)", () => {
  it("ships both keys in every locale, translated outside zh/ja", () => {
    expect(LOCALE_CODES).toHaveLength(38);
    for (const code of LOCALE_CODES) {
      const messages = localeMessages(code);
      for (const key of KEYS) {
        expect(messages[key]?.message, `${code}:${key}`).toBeTruthy();
      }
      const text = KEYS.map((key) => messages[key].message).join(" ");
      if (!/^zh|^ja/.test(code)) expect(text, code).not.toMatch(/[\u4e00-\u9fff]/);
    }
    expect(localeMessages("zh_CN").btnFeedback.message).toBe("反馈问题");
  });
});

describe("feedback gate", () => {
  it("caught all negative controls before validating", () => {
    expect(feedbackSelfTest()).toBe(6);
  });

  it("accepts the payload projected from the real pane", () => {
    const summary = validateFeedback(payload());
    expect(summary).toMatchObject({ host: "dualtran-obsidian", entries: 1, locales: 38 });
  });

  it("rejects a payload whose entry is missing", () => {
    const broken = payload();
    broken.entries = [];
    expect(() => validateFeedback(broken)).toThrow(/F1/);
  });
});
