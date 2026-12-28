/**
 * e2e/uj/harness.mjs — shared helpers for the user-journey scenarios.
 *
 * No product code is imported. Expected UI copy comes from the shipped locale
 * JSON (the same files check-guide-drift.mjs compares with the guide), so a
 * scenario asserts the exact text a user sees instead of the plugin's own t().
 */
import crypto from "node:crypto";
import enMessages from "../../locales/en/messages.json" with { type: "json" };
import zhCnMessages from "../../locales/zh_CN/messages.json" with { type: "json" };

export const PLUGIN_ID = "dualtran-translate";
export const LOWEST_REASONING = "__lowest__";

function flatten(raw) {
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = typeof value === "string" ? value : value && typeof value === "object" ? value.message : "";
  }
  return out;
}

export const LOCALES = {
  en: flatten(enMessages),
  zh_CN: flatten(zhCnMessages),
};

export function t(localeCode, key, subs) {
  const table = LOCALES[localeCode] || LOCALES.en;
  let message = table[key] ?? LOCALES.en[key] ?? key;
  if (subs) {
    message = message.replace(/\$([A-Z0-9_]+)\$/g, (whole, name) =>
      subs[name] !== undefined ? String(subs[name]) : whole
    );
  }
  return message;
}

/** The 10 commands in the order the guide's §7.1 table lists them. */
export const GUIDE_COMMANDS = [
  { id: "translate-selection-insert", localeKey: "cmdTranslateInsert" },
  { id: "translate-selection-replace", localeKey: "cmdTranslateReplace" },
  { id: "translate-selection-view", localeKey: "cmdSelectionView" },
  { id: "translate-note", localeKey: "cmdTranslateNote" },
  { id: "reading-translate", localeKey: "cmdReadingTranslate" },
  { id: "reading-restore", localeKey: "cmdReadingRestore" },
  { id: "batch-translate-folder", localeKey: "cmdBatchFolder" },
  { id: "batch-resume", localeKey: "cmdBatchResume" },
  { id: "check-glossary", localeKey: "cmdCheckGlossary" },
  { id: "check-stale-translations", localeKey: "cmdCheckStale" },
];

/** Setting labels the guide §7.2 table promises, in guide order. */
export const GUIDE_SETTING_KEYS = [
  "settingLanguage",
  "settingEngine",
  "settingSource",
  "settingTarget",
  "settingProvider",
  "settingApiKey",
  "settingModel",
  "settingReasoning",
  "settingBaseUrl",
  "settingReadingStyle",
  "settingReadingButton",
  "settingReadingCopy",
  "settingReadingBubble",
  "settingOutputMode",
  "settingTranslateTitle",
  "settingBacklink",
  "settingOutputFolder",
  "settingBatchLimit",
  "settingBatchConcurrency",
  "settingBatchSkip",
  "settingGlossary",
];

/** Mirror of src/settings.ts DEFAULT_SETTINGS (test-only clone). */
export const DEFAULT_SETTINGS = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "en",
  aiProvider: "",
  aiApiKey: "",
  aiModel: "",
  aiReasoningDepth: LOWEST_REASONING,
  aiBaseUrl: "",
  aiEndpointStale: false,
  uiLang: "",
  noteOutputMode: "bilingual",
  translateFileName: true,
  addBacklink: true,
  firstRunDone: false,
  firstRunSkips: 0,
  readingStyle: "accent",
  readingButton: true,
  readingCopyButton: true,
  readingSelectionBubble: false,
  outputFolder: "",
  glossary: [],
  batchLimit: 20,
  batchConcurrency: 2,
  batchSkipExisting: true,
  successCount: 0,
  reviewPromptedAt: 0,
  reviewPromptDone: false,
};

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function normalize(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export async function waitFor(fn, { timeout = 15000, interval = 100, label = "condition" } = {}) {
  const started = Date.now();
  let lastError = null;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() - started > timeout) {
      throw new Error(`timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`);
    }
    await sleep(interval);
  }
}

/** Find the settings window (Obsidian opens it as its own CDP page). */
export async function findSettingsPage(ctx) {
  for (const page of ctx.pages()) {
    const ok = await page
      .evaluate(() => !!document.querySelector(".vertical-tab-nav-item, .vertical-tab-content"))
      .catch(() => false);
    if (ok) return page;
  }
  return null;
}

export async function openSettingsTab(ctx) {
  await ctx.page.evaluate((id) => {
    const setting = window.app.setting;
    setting.open();
    if (typeof setting.openTabById === "function") setting.openTabById(id);
  }, PLUGIN_ID);
  return waitFor(() => findSettingsPage(ctx), { timeout: 15000, label: "settings window" });
}

export async function closeSettings(ctx) {
  await ctx.page.evaluate(() => {
    if (window.app.setting && typeof window.app.setting.close === "function") window.app.setting.close();
  });
  await sleep(400);
  for (const page of ctx.pages()) {
    const isSettings = await page
      .evaluate(() => !!document.querySelector(".vertical-tab-nav-item"))
      .catch(() => false);
    if (isSettings && page !== ctx.page) await page.close().catch(() => {});
  }
  await sleep(200);
}

/** Snapshot every setting row in the currently displayed pane. */
export async function readSettingsPane(ctx) {
  const page = await findSettingsPage(ctx);
  assert(page, "settings pane is not open");
  return page.evaluate(() => {
    const content = document.querySelector(".vertical-tab-content");
    if (!content) return [];
    return Array.from(content.querySelectorAll(".setting-item")).map((row) => {
      const select = row.querySelector("select");
      const input = row.querySelector("input");
      const textarea = row.querySelector("textarea");
      const toggle = row.querySelector(".checkbox-container");
      const button = row.querySelector("button");
      return {
        name: (row.querySelector(".setting-item-name")?.textContent || "").trim(),
        desc: (row.querySelector(".setting-item-description")?.textContent || "").trim(),
        select: select
          ? {
              value: select.value,
              disabled: select.disabled,
              options: Array.from(select.options).map((option) => ({
                text: option.textContent || "",
                value: option.value,
                disabled: option.disabled,
              })),
            }
          : null,
        input: input
          ? {
              value: input.value,
              placeholder: input.placeholder,
              type: input.type,
              disabled: input.disabled,
            }
          : null,
        textarea: textarea ? { value: textarea.value, placeholder: textarea.placeholder || "" } : null,
        toggleOn: toggle ? toggle.classList.contains("is-enabled") : null,
        buttonText: button ? (button.textContent || "").trim() : null,
        visible: row.offsetParent !== null,
      };
    });
  });
}

export function rowByName(rows, name) {
  return rows.find((row) => row.name === name) || null;
}

/** Drive a select and let the pane's onChange run. */
export async function setSelect(ctx, rowName, value) {
  const page = await findSettingsPage(ctx);
  const done = await page.evaluate(
    ({ rowName, value }) => {
      const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
      );
      const select = row?.querySelector("select");
      if (!select) return false;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    { rowName, value }
  );
  assert(done, `no select row named ${rowName}`);
  await sleep(500);
}

/** Click the toggle of a settings row. */
export async function toggleSetting(ctx, rowName, wantOn) {
  const page = await findSettingsPage(ctx);
  const done = await page.evaluate(
    ({ rowName, wantOn }) => {
      const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
      );
      const box = row?.querySelector(".checkbox-container");
      if (!box) return false;
      const isOn = box.classList.contains("is-enabled");
      if (isOn !== wantOn) box.click();
      return true;
    },
    { rowName, wantOn }
  );
  assert(done, `no toggle row named ${rowName}`);
  await sleep(400);
}

/** Type into a text input row. */
export async function setText(ctx, rowName, value) {
  const page = await findSettingsPage(ctx);
  const done = await page.evaluate(
    ({ rowName, value }) => {
      const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
      );
      const input = row?.querySelector("input, textarea");
      if (!input) return false;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.blur();
      return true;
    },
    { rowName, value }
  );
  assert(done, `no text row named ${rowName}`);
  await sleep(400);
}

/** Click the button inside a settings row (e.g. Refresh). */
export async function clickSettingButton(ctx, rowName) {
  const page = await findSettingsPage(ctx);
  const done = await page.evaluate((rowName) => {
    const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
      (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
    );
    const button = row?.querySelector("button");
    if (!button) return false;
    button.click();
    return true;
  }, rowName);
  assert(done, `no button row named ${rowName}`);
  await sleep(300);
}

/** Find a modal by its h2 title across every Obsidian page. */
export async function findModal(ctx, title) {
  const diag = [];
  for (const page of ctx.pages()) {
    let info = null;
    try {
      info = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        modals: Array.from(document.querySelectorAll(".modal")).map((m) => ({
          h2: (m.querySelector("h2")?.textContent || "").trim(),
          modalTitle: (m.querySelector(".modal-title")?.textContent || "").trim(),
          cls: m.className,
        })),
        h2s: Array.from(document.querySelectorAll("h2")).map((h) => (h.textContent || "").trim()),
      }));
    } catch (error) {
      info = { error: error.message };
    }
    diag.push(info);
    const found = info && Array.isArray(info.modals) && info.modals.some((m) => m.h2 === title || m.modalTitle === title);
    if (found) return page;
  }
  ctx._modalDiag = diag;
  return null;
}

export async function modalDebug(ctx) {
  const out = [];
  for (const page of ctx.pages()) {
    try {
      out.push(await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        modals: Array.from(document.querySelectorAll(".modal")).map((m) => ({
          h2: (m.querySelector("h2")?.textContent || "").trim(),
          modalTitle: (m.querySelector(".modal-title")?.textContent || "").trim(),
          inner: (m.innerText || "").slice(0, 80),
        })),
      })));
    } catch (error) {
      out.push({ error: error.message });
    }
  }
  return out;
}

export async function readModal(ctx, title) {
  const page = await findModal(ctx, title);
  if (!page) return null;
  return page.evaluate((title) => {
    const modal = Array.from(document.querySelectorAll(".modal")).find((m) => {
      const heading = m.querySelector("h2") || m.querySelector(".modal-title");
      return heading && (heading.textContent || "").trim() === title;
    });
    if (!modal) return null;
    const selects = Array.from(modal.querySelectorAll(".setting-item")).map((row) => {
      const select = row.querySelector("select");
      return {
        name: (row.querySelector(".setting-item-name")?.textContent || "").trim(),
        select: select
          ? {
              value: select.value,
              options: Array.from(select.options).map((o) => o.textContent || ""),
            }
          : null,
        toggleOn: row.querySelector(".checkbox-container")
          ? row.querySelector(".checkbox-container").classList.contains("is-enabled")
          : null,
      };
    });
    return {
      text: modal.innerText || "",
      heading: ((modal.querySelector("h2") || modal.querySelector(".modal-title"))?.textContent || "").trim(),
      estimate: (modal.querySelector(".dualtran-note-estimate")?.textContent || "").trim(),
      buttons: Array.from(modal.querySelectorAll("button")).map((b) => (b.textContent || "").trim()),
      rows: selects,
    };
  }, title);
}

export async function modalClick(ctx, title, buttonText) {
  const page = await findModal(ctx, title);
  assert(page, `modal "${title}" is not open`);
  const ok = await page.evaluate(
    ({ title, buttonText }) => {
      const modal = Array.from(document.querySelectorAll(".modal")).find((m) => {
        const heading = m.querySelector("h2") || m.querySelector(".modal-title");
        return heading && (heading.textContent || "").trim() === title;
      });
      const button = modal && Array.from(modal.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === buttonText);
      if (!button) return false;
      button.click();
      return true;
    },
    { title, buttonText }
  );
  assert(ok, `button "${buttonText}" not found in modal "${title}"`);
  await sleep(500);
}

export async function setModalSelect(ctx, title, rowName, value) {
  const page = await findModal(ctx, title);
  assert(page, `modal "${title}" is not open`);
  const ok = await page.evaluate(
    ({ title, rowName, value }) => {
      const modal = Array.from(document.querySelectorAll(".modal")).find((m) => {
        const heading = m.querySelector("h2") || m.querySelector(".modal-title");
        return heading && (heading.textContent || "").trim() === title;
      });
      const row = modal && Array.from(modal.querySelectorAll(".setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
      );
      const select = row?.querySelector("select");
      if (!select) return false;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    },
    { title, rowName, value }
  );
  assert(ok, `select row "${rowName}" not found in modal "${title}"`);
  await sleep(300);
}

export async function modalToggle(ctx, title, rowName, wantOn) {
  const page = await findModal(ctx, title);
  assert(page, `modal "${title}" is not open`);
  const ok = await page.evaluate(
    ({ title, rowName, wantOn }) => {
      const modal = Array.from(document.querySelectorAll(".modal")).find((m) => {
        const heading = m.querySelector("h2") || m.querySelector(".modal-title");
        return heading && (heading.textContent || "").trim() === title;
      });
      const row = modal && Array.from(modal.querySelectorAll(".setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName
      );
      const box = row?.querySelector(".checkbox-container");
      if (!box) return false;
      if (box.classList.contains("is-enabled") !== wantOn) box.click();
      return true;
    },
    { title, rowName, wantOn }
  );
  assert(ok, `toggle row "${rowName}" not found in modal "${title}"`);
  await sleep(300);
}

/** Dismiss any open modal on any page (Escape). */
export async function closeAnyModal(ctx) {
  for (const page of ctx.pages()) {
    const open = await page
      .evaluate(() => !!document.querySelector(".modal"))
      .catch(() => false);
    if (open) {
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(300);
    }
  }
}

/** Clear and read the persistent Notice area on the main page. */
export async function clearNotices(page) {
  await page.evaluate(() => {
    const doc = typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
    doc.querySelectorAll(".notice").forEach((node) => node.remove());
  });
}

export async function readNotices(page) {
  return page.evaluate(() => {
    const doc = typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
    return Array.from(doc.querySelectorAll(".notice")).map((node) => (node.textContent || "").trim());
  });
}

export async function waitForNotice(page, includes, timeout = 8000) {
  return waitFor(
    async () => {
      const notices = await readNotices(page);
      return notices.find((text) => text.includes(includes)) || null;
    },
    { timeout, label: `notice containing ${JSON.stringify(includes)}` }
  );
}

/** Open a note in the active leaf in preview (reading) or source (editing) mode. */
export async function openNote(ctx, notePath, mode = "source") {
  await ctx.page.evaluate(
    async ({ notePath, mode }) => {
      const file = window.app.vault.getAbstractFileByPath(notePath);
      if (!file) throw new Error(`note not found: ${notePath}`);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: notePath, mode } });
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      if (mode !== "preview") {
        // Start from the file on disk so unsaved edits from an earlier scenario
        // never leak into this one.
        const disk = await window.app.vault.read(file);
        const editor = leaf.view && leaf.view.editor;
        if (editor && editor.getValue() !== disk) {
          editor.setValue(disk);
          editor.setCursor({ line: 0, ch: 0 });
        }
      }
    },
    { notePath, mode }
  );
  const selector = mode === "preview" ? ".markdown-preview-view .el-p" : ".cm-editor";
  await waitFor(
    () => ctx.page.evaluate((sel) => !!document.querySelector(sel), selector),
    { timeout: 15000, label: `${mode} view for ${notePath}` }
  );
  await sleep(400);
  if (mode !== "preview") {
    // After the editor is mounted, force its buffer to the file on disk so an
    // earlier scenario's unsaved edit cannot leak in.
    await ctx.page.evaluate(async (notePath) => {
      const file = window.app.vault.getAbstractFileByPath(notePath);
      const disk = await window.app.vault.read(file);
      for (const leaf of window.app.workspace.getLeavesOfType("markdown")) {
        if (leaf.view?.file?.path === notePath && leaf.view?.editor) {
          if (leaf.view.editor.getValue() !== disk) leaf.view.editor.setValue(disk);
          leaf.view.editor.setCursor({ line: 0, ch: 0 });
        }
      }
    }, notePath);
    await sleep(200);
  }
}

/** Select a range in the active Markdown editor. */
export async function selectEditorRange(ctx, fromLine, toLine, endCh) {
  await ctx.page.evaluate(
    ({ fromLine, toLine, endCh }) => {
      const leaf = window.app.workspace.activeLeaf;
      const editor = leaf?.view?.editor;
      if (!editor) throw new Error("no active editor");
      const lineText = editor.getLine(toLine);
      const ch = endCh === undefined ? (lineText || "").length : endCh;
      editor.setSelection({ line: fromLine, ch: 0 }, { line: toLine, ch });
      editor.focus();
    },
    { fromLine, toLine, endCh }
  );
  await sleep(150);
}

export async function editorValue(ctx) {
  return ctx.page.evaluate(() => {
    const leaf = window.app.workspace.activeLeaf;
    return leaf?.view?.editor?.getValue?.() ?? null;
  });
}

export async function readVaultFile(ctx, relPath) {
  return ctx.page.evaluate(async (relPath) => {
    const file = window.app.vault.getAbstractFileByPath(relPath);
    if (!file) return null;
    return await window.app.vault.read(file);
  }, relPath);
}

export async function vaultExists(ctx, relPath) {
  return ctx.page.evaluate(async (relPath) => {
    return await window.app.vault.adapter.exists(relPath);
  }, relPath);
}

/** Reset the plugin to an explicit settings state (test isolation, no reload). */
export async function applyPluginSettings(ctx, patch = {}, { clearCache = false, clearData = true } = {}) {
  await ctx.page.evaluate(
    async ({ patch, clearCache, clearData, defaults }) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const base = { ...defaults, ...patch, firstRunDone: true, reviewPromptDone: true };
      Object.assign(plugin.settings, base);
      await plugin.saveSettings();
      plugin.applyLanguage();
      plugin.registerCommands();
      const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
      if (clearCache) {
        await window.app.vault.adapter.remove(cachePath).catch(() => {});
        plugin.readingCache?.entries?.clear?.();
      }
    },
    { patch, clearCache, clearData, defaults: DEFAULT_SETTINGS }
  );
  await sleep(300);
}

/** Screenshot helper: writes PNG into the evidence directory. */
export async function screenshot(ctx, name, page = ctx.page) {
  if (!ctx.evidenceDir) return null;
  const fs = await import("node:fs");
  const path = await import("node:path");
  fs.mkdirSync(ctx.evidenceDir, { recursive: true });
  const file = path.join(ctx.evidenceDir, `${name}.png`);
  await page.screenshot({ path: file });
  return file;
}
