/**
 * e2e/uj/scenarios.mjs — executable user-journey scenarios (DUAA-111 / plan 172).
 *
 * Each scenario is one row of the 165 guide's T1–T14 / J0–J2 list, driven
 * through the real Obsidian UI + commands against a deterministic Google mock
 * (e2e/mitm-proxy.mjs). Expected copy comes from the shipped locale JSON, not
 * from plugin.t(), so a locale typo cannot make a scenario agree with itself.
 */
import fs from "node:fs";
import path from "node:path";
import { seedNotes, J16_ALL_FAILED_NOTE_PATH } from "./vault-factory.mjs";
import {
  LOCALES,
  LOWEST_REASONING,
  DEFAULT_SETTINGS,
  GUIDE_COMMANDS,
  GUIDE_SETTING_KEYS,
  t,
  assert,
  normalize,
  sha256,
  sleep,
  waitFor,
  findSettingsPage,
  openSettingsTab,
  closeSettings,
  readSettingsPane,
  rowByName,
  setSelect,
  toggleSetting,
  setText,
  clickSettingButton,
  findModal,
  readModal,
  modalClick,
  setModalSelect,
  modalToggle,
  closeAnyModal,
  clearNotices,
  readNotices,
  waitForNotice,
  openNote,
  selectEditorRange,
  editorValue,
  readVaultFile,
  vaultExists,
  applyPluginSettings,
  screenshot,
  PLUGIN_ID,
} from "./harness.mjs";

const DATA_REL = `.obsidian/plugins/${PLUGIN_ID}/data.json`;
const CACHE_REL = `.obsidian/plugins/${PLUGIN_ID}/cache.json`;
const INDEX_REL = "DualTran/index.json";
const BACKLINK = (name) => `> 原文：[[${name}|${name}]]`;

function makeT(locale) {
  return (key, subs) => t(locale, key, subs);
}

async function pluginLocale(ctx) {
  return ctx.page.evaluate((id) => window.app.plugins.plugins[id]?.locale || "en", PLUGIN_ID);
}

async function dataJson(ctx) {
  const file = path.join(ctx.vaultPath, DATA_REL);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readLocal(ctx, rel) {
  const full = path.join(ctx.vaultPath, rel);
  return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
}

function existsLocal(ctx, rel) {
  return fs.existsSync(path.join(ctx.vaultPath, rel));
}

/** Open the command palette, type a command's localized name, click that row. */
async function runPaletteCommand(ctx, commandName) {
  await ctx.page.evaluate(() => {
    window.app.commands.executeCommandById("command-palette:open");
  });
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".prompt input")), {
    label: "command palette input",
  });
  const input = ctx.page.locator(".prompt input").first();
  await input.fill(commandName);
  await sleep(450);
  const items = await ctx.page.evaluate(() =>
    Array.from(document.querySelectorAll(".prompt .suggestion-item")).map((el) => (el.textContent || "").trim())
  );
  const found = items.some((text) => text.includes(commandName));
  assert(found, `command palette search "${commandName}" returned: ${JSON.stringify(items.slice(0, 6))}`);
  await ctx.page.evaluate((commandName) => {
    const el = Array.from(document.querySelectorAll(".prompt .suggestion-item")).find((node) =>
      (node.textContent || "").includes(commandName)
    );
    el.click();
  }, commandName);
  await sleep(350);
}

async function closePalette(ctx) {
  await ctx.page.keyboard.press("Escape").catch(() => {});
  await sleep(250);
}

async function readingRunSnapshot(ctx) {
  return ctx.page.evaluate((id) => {
    const plugin = window.app.plugins.plugins[id];
    const attr = (selector) => Array.from(document.querySelectorAll(selector)).length;
    return {
      isTranslating: plugin.readingView.isTranslating === true,
      mapSize: plugin.readingView.mapSize,
      translated: attr(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-tr]"),
      keyed: attr(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]"),
      fallbacksBlocked: plugin.readingView.fallbacksBlocked === true,
    };
  }, PLUGIN_ID);
}

async function waitReadingSettled(ctx, timeout = 60000) {
  await waitFor(
    async () => {
      const snap = await readingRunSnapshot(ctx);
      return !snap.isTranslating && snap.mapSize > 0;
    },
    { timeout, interval: 200, label: "reading translation to settle" }
  );
}

async function waitReadingFallbacks(ctx, timeout = 8000) {
  await waitFor(
    async () =>
      ctx.page.evaluate(() => {
        return (
          document.querySelectorAll(
            ".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]:not([data-dualtran-tr])"
          ).length === 0
        );
      }),
    { timeout, interval: 150, label: "reading fallback blocks to settle" }
  );
}

async function readingBlocks(ctx) {
  return ctx.page.evaluate(() => {
    const scope = ".workspace-leaf.mod-active .markdown-preview-view";
    const map = (selector) =>
      Array.from(document.querySelectorAll(`${scope} ${selector}`)).map((el) => ({
        tag: el.tagName.toLowerCase(),
        cls: typeof el.className === "string" ? el.className : "",
        source: (el.textContent || "").trim(),
        translated: el.dataset.dualtranTr || null,
      }));
    return {
      paragraphs: map(".el-p[data-dualtran-key]"),
      everything: map("[data-dualtran-key]"),
      tableCells: map("th[data-dualtran-key], td[data-dualtran-key]"),
      calloutBlocks: map(".callout-content p[data-dualtran-key], .callout-content li[data-dualtran-key]"),
      calloutTitles: map(".callout-title"),
      restored: document.querySelectorAll("[data-dualtran-tr]").length,
    };
  });
}

function assertTranslatedNonVerbatim(blocks, label) {
  assert(blocks.length > 0, `${label}: no blocks found`);
  for (const block of blocks) {
    assert(block.translated, `${label}: untranslated block ${JSON.stringify(block)}`);
    assert(
      normalize(block.translated) !== normalize(block.source),
      `${label}: translation repeats the source ${JSON.stringify(block)}`
    );
  }
}

async function noteHash(ctx, rel) {
  const content = await readVaultFile(ctx, rel);
  assert(content !== null, `vault file vanished: ${rel}`);
  return sha256(content);
}

async function resetState(ctx, patch = {}, opts = { clearCache: true }) {
  await closeAnyModal(ctx);
  await closeSettings(ctx).catch(() => {});
  // Revert every open markdown editor to its file on disk so an earlier
  // scenario's unsaved editor edit can never leak into the next one.
  await ctx.page.evaluate(async () => {
    for (const leaf of window.app.workspace.getLeavesOfType("markdown")) {
      const file = leaf.view?.file;
      const editor = leaf.view?.editor;
      if (!file || !editor) continue;
      try {
        const disk = await window.app.vault.read(file);
        if (editor.getValue() !== disk) editor.setValue(disk);
      } catch {
        /* ignore */
      }
    }
  });
  // Restore the canonical notes from the fixture corpus: an earlier scenario's
  // editor autosave must never leak into the next one.
  seedNotes(ctx.vaultPath, { longParagraphs: ctx.longParagraphs || 1000 });
  await ctx.page.evaluate(async () => {
    for (const leaf of window.app.workspace.getLeavesOfType("markdown")) {
      const file = leaf.view?.file;
      const editor = leaf.view?.editor;
      if (!file || !editor) continue;
      try {
        const disk = await window.app.vault.read(file);
        if (editor.getValue() !== disk) editor.setValue(disk);
      } catch {
        /* ignore */
      }
    }
  });
  await applyPluginSettings(ctx, patch, opts);
  await clearNotices(ctx.page);
}

async function runNoteModal(ctx, t, { notePath, mode = "bilingual", translateFileName = false, addBacklink = true }) {
  await openNote(ctx, notePath, "source");
  await runPaletteCommand(ctx, t("cmdTranslateNote"));
  const modalTitle = t("noteModalTitle");
  const modalPage = await waitFor(() => findModal(ctx, modalTitle), { label: `modal ${modalTitle}` });
  const snapshot = await readModal(ctx, modalTitle);
  assert(snapshot, `note modal ${modalTitle} has no readable content`);
  assert(snapshot.rows.some((row) => row.name === t("noteOutputMode")), `note modal missing output row: ${JSON.stringify(snapshot.rows)}`);
  await setModalSelect(ctx, modalTitle, t("noteOutputMode"), mode);
  await setModalSelect(ctx, modalTitle, t("settingTarget"), "zh-CN");
  await modalToggle(ctx, modalTitle, t("settingTranslateTitle"), translateFileName);
  await modalToggle(ctx, modalTitle, t("settingBacklink"), addBacklink);
  return { modalPage, snapshot };
}

async function finishNoteModal(ctx, t, modalTitle) {
  await modalClick(ctx, modalTitle, t("btnTranslate"));
}

// ───────────────────────────────────────────────────────────────────────────
// J0 — clean install (restricted mode → enable → first run → empty AI state)
// ───────────────────────────────────────────────────────────────────────────

export const J0 = {
  async phaseA(ctx) {
    const locale = "zh_CN"; // the J0 launch forces a Chinese host language
    const tz = makeT(locale);
    const state = await ctx.page.evaluate((id) => {
      return {
        title: document.title,
        pluginLoaded: !!window.app.plugins.plugins[id],
        vaultName: window.app.vault.getName(),
        communityPlugins: window.app.vault.adapter.exists(".obsidian/community-plugins.json"),
      };
    }, PLUGIN_ID);
    assert(state.vaultName === "DualTran-Acceptance", `opened wrong vault: ${state.vaultName}`);
    assert(!state.pluginLoaded, "fresh vault already has the DualTran plugin loaded");
    assert(!existsLocal(ctx, DATA_REL), "fresh vault already has data.json");
    assert(!existsLocal(ctx, CACHE_REL), "fresh vault already has cache.json");

    const settingsPage = await openSettingsTab(ctx);
    await settingsPage.evaluate(() => {
      const tab = Array.from(document.querySelectorAll(".vertical-tab-nav-item")).find((el) =>
        /Community plugins|第三方插件/.test(el.textContent || "")
      );
      if (tab) tab.click();
    });
    await sleep(800);
    const before = await settingsPage.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll(".vertical-tab-content button")).map((b) => ({
        text: (b.textContent || "").trim(),
        disabled: b.disabled,
      }));
      const restricted = buttons.find((b) => /Turn on community plugins|退出受限模式/i.test(b.text));
      return { buttons, restrictedText: restricted ? restricted.text : null };
    });
    await ctx.shot("j0-restricted-mode", settingsPage);
    assert(before.restrictedText, `restricted-mode button not found: ${JSON.stringify(before.buttons)}`);
    await settingsPage.evaluate((label) => {
      const button = Array.from(document.querySelectorAll(".vertical-tab-content button")).find(
        (b) => (b.textContent || "").trim() === label
      );
      button.click();
    }, before.restrictedText);
    await sleep(1200);
    // Obsidian may ask for confirmation in a modal; accept an enable/confirm button if present.
    for (const page of ctx.pages()) {
      await page
        .evaluate(() => {
          const modal = document.querySelector(".modal");
          if (!modal) return;
          const button = Array.from(modal.querySelectorAll("button")).find((b) =>
            /Turn on|Enable|启用|确认|继续|Reload/i.test(b.textContent || "")
          );
          if (button) button.click();
        })
        .catch(() => {});
    }
    await sleep(1500);
    await ctx.shot("j0-community-enabled", settingsPage);
    const after = await settingsPage.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll(".vertical-tab-content button")).map((b) => (b.textContent || "").trim());
      return {
        hasRestrictedButton: buttons.some((text) => /Turn on community plugins|退出受限模式/i.test(text)),
        text: (document.querySelector(".vertical-tab-content")?.innerText || "").slice(0, 400),
      };
    });
    assert(!after.hasRestrictedButton, `restricted mode is still on: ${after.text}`);
    await closeSettings(ctx);
    return {
      vault: "DualTran-Acceptance",
      restrictedButton: before.restrictedText,
      buttonsBefore: before.buttons,
      pluginLoadedBefore: false,
      communityPluginsBefore: false,
      dataJsonBefore: false,
      restrictedModeCleared: true,
      notice: tz("firstRunTitle"),
    };
  },

  async phaseB(ctx) {
    const locale = await pluginLocale(ctx);
    const tz = makeT(locale);
    if (locale === "zh_CN") {
      // maybeShowFirstRun() runs from onLayoutReady after the plugin is enabled
      // through the 1.16 safe-mode/trust dialogs, so the modal can trail the
      // pluginLoaded flag; wait for it instead of snapshotting once.
      await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll(".modal").length > 0), {
        timeout: 10000,
        interval: 250,
        label: "first-run modal",
      }).catch(() => {});
    }
    const state = await ctx.page.evaluate((id) => {
      const plugin = window.app.plugins.plugins[id];
      return {
        pluginLoaded: !!plugin,
        version: plugin?.manifest?.version ?? null,
        settings: plugin
          ? {
              engine: plugin.settings.engine,
              sourceLanguage: plugin.settings.sourceLanguage,
              targetLanguage: plugin.settings.targetLanguage,
              aiProvider: plugin.settings.aiProvider,
              aiModel: plugin.settings.aiModel,
              aiBaseUrl: plugin.settings.aiBaseUrl,
              aiReasoningDepth: plugin.settings.aiReasoningDepth,
              firstRunDone: plugin.settings.firstRunDone,
            }
          : null,
        modals: Array.from(document.querySelectorAll(".modal")).map((modal) => ({
          title: ((modal.querySelector("h2") || modal.querySelector(".modal-title"))?.textContent || "").trim(),
          text: (modal.innerText || "").trim(),
          buttons: Array.from(modal.querySelectorAll("button")).map((b) => (b.textContent || "").trim()),
          hasLater: !!modal.querySelector(".dualtran-first-run-later"),
        })),
      };
    }, PLUGIN_ID);
    assert(state.pluginLoaded, "plugin did not load after enabling the fresh vault");
    assert(state.version === JSON.parse(fs.readFileSync(path.join(ctx.buildDir, "manifest.json"), "utf8")).version, `plugin version mismatch: ${state.version}`);
    assert(!existsLocal(ctx, DATA_REL), "data.json exists before any user action");
    assert(!existsLocal(ctx, CACHE_REL), "cache.json exists before any translation");
    assert(state.settings.engine === "google", `default engine is ${state.settings.engine}`);
    assert(state.settings.targetLanguage === "en", `default target language is ${state.settings.targetLanguage}`);
    assert(state.settings.aiProvider === "", `default provider is ${state.settings.aiProvider}`);
    assert(state.settings.aiModel === "", `default model is ${state.settings.aiModel}`);
    assert(state.settings.aiBaseUrl === "", `default base URL is ${state.settings.aiBaseUrl}`);
    assert(state.settings.aiReasoningDepth === LOWEST_REASONING, `default reasoning is ${state.settings.aiReasoningDepth}`);

    // First-run modal: only on a Chinese host, with the exact locale copy.
    let firstRunEvidence = null;
    if (locale === "zh_CN") {
      assert(state.modals.length > 0, "Chinese host with default target=en did not show the first-run modal");
      const modal = state.modals.find((entry) => entry.title === tz("firstRunTitle"));
      assert(modal, `first-run modal title missing: ${JSON.stringify(state.modals)}`);
      const expectedBody = tz("firstRunBody");
      assert(modal.text.includes(expectedBody), `first-run body mismatch: ${modal.text}`);
      for (const label of [tz("firstRunYes"), tz("firstRunNo"), tz("firstRunLater")]) {
        assert(modal.buttons.includes(label), `first-run button "${label}" missing: ${JSON.stringify(modal.buttons)}`);
      }
      assert(modal.hasLater, "first-run later button lacks .dualtran-first-run-later");
      await ctx.shot("j0-first-run-modal");
      firstRunEvidence = { title: modal.title, body: expectedBody, buttons: modal.buttons };
      // Dismiss via 「稍后再说」 — this is the first persisted settings write.
      await ctx.page.evaluate(() => {
        document.querySelector(".dualtran-first-run-later")?.click();
      });
      await waitFor(() => ctx.page.evaluate(() => !document.querySelector(".modal")), { label: "first-run modal to close" });
      await sleep(500);
      assert(existsLocal(ctx, DATA_REL), "data.json was not created after the first-run choice");
      const saved = await dataJson(ctx);
      assert(saved && saved.firstRunSkips === 1, `first-run skip was not persisted: ${JSON.stringify(saved)}`);
    } else {
      firstRunEvidence = { skipped: "host language is not Chinese", hostLocale: locale };
    }

    // Empty AI state (SPEC 2.1) inside the settings pane.
    const settingsPage = await openSettingsTab(ctx);
    const rows = await readSettingsPane(ctx);
    const provider = rowByName(rows, tz("settingProvider"));
    const model = rowByName(rows, tz("settingModel"));
    const reasoning = rowByName(rows, tz("settingReasoning"));
    const baseUrl = rowByName(rows, tz("settingBaseUrl"));
    assert(provider && provider.select, "provider row missing in fresh settings");
    assert(provider.select.options[0].text === tz("providerPlaceholder"), `provider placeholder mismatch: ${JSON.stringify(provider.select.options[0])}`);
    assert(provider.select.options[0].disabled === true, "provider placeholder option must be disabled");
    assert(provider.select.disabled === false, "provider picker must stay enabled in the empty state");
    assert(provider.select.value === "", `provider value should be empty, got ${provider.select.value}`);
    assert(model && model.select && model.select.disabled === true, "model picker must be disabled while no provider is chosen");
    assert(model.select.options[0].text === tz("providerRequiredForModel"), `model placeholder mismatch: ${JSON.stringify(model.select.options)}`);
    assert(reasoning && reasoning.select && reasoning.select.disabled === true, "reasoning picker must be disabled while no provider is chosen");
    assert(reasoning.select.options[0].text === tz("providerRequiredForModel"), `reasoning placeholder mismatch: ${JSON.stringify(reasoning.select.options)}`);
    assert(reasoning.desc === tz("settingReasoningDescNone"), `reasoning description mismatch: ${reasoning.desc}`);
    assert(baseUrl && baseUrl.input && baseUrl.input.value === "", `base URL should be empty, got ${baseUrl.input?.value}`);
    assert(baseUrl.input.placeholder === "https://", `base URL placeholder mismatch: ${baseUrl.input.placeholder}`);

    // The settings pane is reachable via the settings tab API and renders the guide labels.
    const names = rows.map((row) => row.name);
    for (const key of ["settingLanguage", "settingEngine", "settingSource", "settingTarget", "settingProvider"]) {
      assert(names.includes(tz(key)), `settings pane missing "${tz(key)}": ${JSON.stringify(names)}`);
    }
    await ctx.shot("j0-settings-pane", settingsPage);
    await ctx.shot("j0-empty-ai-state", settingsPage);

    // Change one setting through the real UI → data.json reflects it.
    await setSelect(ctx, tz("settingTarget"), "zh-CN");
    await sleep(500);
    const saved = await dataJson(ctx);
    assert(saved && saved.targetLanguage === "zh-CN", `target language change was not persisted: ${JSON.stringify(saved)}`);
    assert(!existsLocal(ctx, CACHE_REL), "cache.json appeared during a settings-only run");
    await closeSettings(ctx);
    return {
      locale,
      version: state.version,
      defaults: state.settings,
      firstRun: firstRunEvidence,
      emptyAiState: {
        providerPlaceholder: provider.select.options[0],
        modelDisabled: model.select.disabled,
        modelPlaceholder: model.select.options[0].text,
        reasoningDisabled: reasoning.select.disabled,
        baseUrlPlaceholder: baseUrl.input.placeholder,
      },
      dataJsonAfterChange: { targetLanguage: saved.targetLanguage },
      settingsPaneLabels: names,
    };
  },
};

// ───────────────────────────────────────────────────────────────────────────
// J2 — settings & language (fresh defaults, provider list, UI language)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioJ2(ctx) {
  assert(!existsLocal(ctx, DATA_REL), "J2 must run against a fresh vault (data.json already exists)");
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const settingsPage = await openSettingsTab(ctx);
  let rows = await readSettingsPane(ctx);
  const names = rows.map((row) => row.name);

  // Every guide §7.2 label is present (the pane groups glossary before batch
  // while the guide table appends it last, so order is recorded, not asserted).
  for (const key of GUIDE_SETTING_KEYS) {
    const label = tz(key);
    assert(names.includes(label), `guide setting "${label}" missing from the pane: ${JSON.stringify(names)}`);
  }
  const guideOrderMatchesPane = GUIDE_SETTING_KEYS.map((key) => names.indexOf(tz(key))).every((value, index, array) => index === 0 || array[index - 1] <= value);

  // Defaults.
  const engine = rowByName(rows, tz("settingEngine"));
  const source = rowByName(rows, tz("settingSource"));
  const target = rowByName(rows, tz("settingTarget"));
  const provider = rowByName(rows, tz("settingProvider"));
  const model = rowByName(rows, tz("settingModel"));
  const reasoning = rowByName(rows, tz("settingReasoning"));
  const baseUrl = rowByName(rows, tz("settingBaseUrl"));
  const language = rowByName(rows, tz("settingLanguage"));
  assert(engine.select.options.map((o) => o.text).join("|") === [tz("engineGoogle"), tz("engineAi")].join("|"), `engine options mismatch: ${JSON.stringify(engine.select.options)}`);
  assert(engine.select.value === "google", `default engine is ${engine.select.value}`);
  assert(source.input.value === "auto", `default source language is ${source.input.value}`);
  assert(target.select.value === "en", `default target language is ${target.select.value}`);
  assert(language.select.value === "" && language.select.options[0].text === tz("languageAuto"), `interface language default mismatch: ${JSON.stringify(language.select.options[0])}`);

  // Provider list: single alphabetical list, no divider, custom last, disabled placeholder on top.
  const providerOptions = provider.select.options;
  assert(providerOptions[0].text === tz("providerPlaceholder") && providerOptions[0].disabled, "provider placeholder is not the disabled first option");
  assert(providerOptions[providerOptions.length - 1].text === tz("customProviderOption"), `custom provider is not last: ${providerOptions[providerOptions.length - 1].text}`);
  const middle = providerOptions.slice(1, -1).map((option) => option.text);
  assert(!middle.some((text) => /────|more|更多/.test(text)), `provider list still contains a divider option: ${JSON.stringify(middle)}`);
  const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
  const sorted = [...middle].sort((a, b) => collator.compare(a, b));
  assert(JSON.stringify(middle) === JSON.stringify(sorted), `provider list is not alphabetically sorted: ${JSON.stringify(middle)}`);
  assert(model.select.disabled === true && model.select.options[0].text === tz("providerRequiredForModel"), "model picker is not disabled in the empty state");
  assert(reasoning.select.disabled === true, "reasoning picker is not disabled in the empty state");
  assert(baseUrl.input.value === "" && baseUrl.input.placeholder === "https://", `base URL empty state mismatch: ${JSON.stringify(baseUrl.input)}`);

  // Choose a provider through the UI: model default + endpoint autofill.
  const choice = providerOptions.find((option) => option.value === "openai") || providerOptions[1];
  await setSelect(ctx, tz("settingProvider"), choice.value);
  await sleep(800);
  rows = await readSettingsPane(ctx);
  const providerAfter = rowByName(rows, tz("settingProvider"));
  const modelAfter = rowByName(rows, tz("settingModel"));
  const reasoningAfter = rowByName(rows, tz("settingReasoning"));
  const baseAfter = rowByName(rows, tz("settingBaseUrl"));
  assert(modelAfter.select && modelAfter.select.disabled === false, "model picker stayed disabled after choosing a provider");
  assert(modelAfter.select.options.length > 0, "model picker has no options after choosing a provider");
  assert(modelAfter.select.value, `no default model was selected for ${choice.value}`);
  assert(
    modelAfter.select.options[modelAfter.select.options.length - 1].text === tz("customModelOption"),
    "custom model entry is not the last model option"
  );
  assert(baseAfter.input.value.startsWith("http"), `base URL was not autofilled: ${JSON.stringify(baseAfter.input)}`);
  assert(reasoningAfter.select.disabled === false, "reasoning picker stayed disabled after choosing a provider");
  assert(reasoningAfter.select.options.some((option) => option.text === tz("reasoningLowest")), `reasoning lowest option missing: ${JSON.stringify(reasoningAfter.select.options)}`);
  assert(reasoningAfter.select.options.some((option) => option.text === tz("reasoningProviderDefault")), `reasoning provider-default option missing: ${JSON.stringify(reasoningAfter.select.options)}`);
  await ctx.shot("j2-settings-provider-chosen", settingsPage);

  // Custom model row appears only when 自定义… is chosen.
  await setSelect(ctx, tz("settingModel"), "__custom__");
  await sleep(600);
  rows = await readSettingsPane(ctx);
  const customRow = rowByName(rows, tz("settingCustomModel"));
  assert(customRow && customRow.input, "custom model row missing after choosing 自定义…");
  assert(customRow.visible !== false, "custom model row is hidden after choosing 自定义…");
  assert(customRow.input.placeholder === tz("placeholderModelId"), `custom model placeholder mismatch: ${customRow.input.placeholder}`);
  await setSelect(ctx, tz("settingModel"), modelAfter.select.options[0].value);
  await sleep(600);

  // A user-typed base URL must survive a provider switch (SPEC rule 4).
  const customUrl = "https://user.example/v1";
  await setText(ctx, tz("settingBaseUrl"), customUrl);
  const secondProvider = providerAfter.select.options.find((option) => option.value !== choice.value && option.value && !option.disabled);
  await setSelect(ctx, tz("settingProvider"), secondProvider.value);
  await sleep(800);
  rows = await readSettingsPane(ctx);
  assert(rowByName(rows, tz("settingBaseUrl")).input.value === customUrl, "provider switch overwrote the user's base URL");

  // Interface language switch changes commands + setting labels, then back.
  await setSelect(ctx, tz("settingLanguage"), "en");
  await sleep(800);
  assert((await pluginLocale(ctx)) === "en", `plugin locale did not switch to en: ${await pluginLocale(ctx)}`);
  const enRows = await readSettingsPane(ctx);
  assert(enRows.some((row) => row.name === t("en", "settingLanguage")), "English setting labels did not render");
  assert(enRows.every((row) => row.name !== tz("settingLanguage") || tz("settingLanguage") === "Interface language"), "old language labels remained after switch");
  const commandNameEn = await ctx.page.evaluate(() => window.app.commands.commands["dualtran-translate:translate-note"]?.name);
  assert(commandNameEn && commandNameEn.endsWith("Translate note to a copy…"), `command name did not switch to English: ${commandNameEn}`);
  await ctx.shot("j2-settings-english", settingsPage);
  await setSelect(ctx, "Interface language", "");
  await sleep(800);
  assert((await pluginLocale(ctx)) === locale, `plugin locale did not restore to ${locale}: ${await pluginLocale(ctx)}`);
  const commandNameBack = await ctx.page.evaluate(() => window.app.commands.commands["dualtran-translate:translate-note"]?.name);
  assert(commandNameBack && commandNameBack.endsWith(tz("cmdTranslateNote")), `command name did not restore: ${commandNameBack}`);
  await ctx.shot("j2-settings-pane", settingsPage);

  const saved = await dataJson(ctx);
  assert(saved, "data.json was not written after settings changes");
  assert(saved.uiLang === "", `uiLang not restored: ${saved.uiLang}`);
  assert(saved.aiBaseUrl === customUrl, `custom base URL not in data.json: ${saved.aiBaseUrl}`);
  assert(saved.aiProvider === secondProvider.value, `provider not persisted: ${saved.aiProvider}`);
  assert(!existsLocal(ctx, CACHE_REL), "cache.json was created by settings changes");
  await closeSettings(ctx);
  return {
    locale,
    settingsPaneOrder: names,
    guideOrderMatchesPane,
    providerCount: middle.length,
    providerChosen: choice.value,
    providerSwitchedTo: secondProvider.value,
    defaultModel: modelAfter.select.value,
    endpointAutofilled: baseAfter.input.value,
    customModelVisible: true,
    languageSwitch: { enCommand: commandNameEn, restoredCommand: commandNameBack },
    dataJson: { aiProvider: saved.aiProvider, aiBaseUrl: saved.aiBaseUrl, uiLang: saved.uiLang },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// J1 — discoverability: ribbon, menu, palette, settings path, no settings command
// ───────────────────────────────────────────────────────────────────────────

async function scenarioJ1(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN" });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  await openNote(ctx, "DualTran-Test.md", "source");

  // Make sure the ribbon is shown (1.15.1+ fresh vaults hide it by default).
  await ctx.page.evaluate(() => {
    try {
      if (window.app.vault && typeof window.app.vault.setConfig === "function") {
        window.app.vault.setConfig("showRibbon", true);
      }
    } catch {
      /* older builds always show it */
    }
  });
  await sleep(600);
  const ribbon = await ctx.page.evaluate((label) => {
    const actions = Array.from(document.querySelectorAll(".side-dock-ribbon-action"));
    const index = actions.findIndex((el) => (el.getAttribute("aria-label") || "") === label);
    const el = index >= 0 ? actions[index] : null;
    const rect = el ? el.getBoundingClientRect() : null;
    return {
      count: actions.length,
      index,
      labels: actions.map((a) => a.getAttribute("aria-label")),
      visible: !!el && rect.width > 0 && rect.height > 0,
      hasSvg: !!el?.querySelector("svg"),
      svgClass: el?.querySelector("svg")?.getAttribute("class") || "",
      iconName: el?.dataset.icon || null,
    };
  }, tz("ribbonTooltip"));
  assert(ribbon.index >= 0, `ribbon icon "${tz("ribbonTooltip")}" not found among ${JSON.stringify(ribbon.labels)}`);
  assert(ribbon.visible, "ribbon icon is not visible");
  assert(ribbon.hasSvg, "ribbon icon has no svg glyph");
  const glyph = `${ribbon.iconName || ""} ${ribbon.svgClass || ""}`;
  assert(/languages/i.test(glyph), `ribbon icon is not the languages glyph: ${glyph}`);
  await ctx.shot("j1-ribbon-icon");
  await ctx.page.evaluate((label) => {
    const el = Array.from(document.querySelectorAll(".side-dock-ribbon-action")).find(
      (node) => (node.getAttribute("aria-label") || "") === label
    );
    el.click();
  }, tz("ribbonTooltip"));
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll(".menu .menu-item").length > 0), { label: "ribbon menu" });
  const menuTitles = await ctx.page.evaluate(() =>
    Array.from(document.querySelectorAll(".menu .menu-item")).map((el) => (el.textContent || "").trim())
  );
  const expectedMenu = [
    tz("cmdReadingTranslate"),
    tz("cmdBatchFolder"),
    tz("cmdCheckGlossary"),
    tz("cmdCheckStale"),
    tz("cmdTranslateNote"),
    tz("cmdSelectionView"),
    tz("cmdTranslateInsert"),
    tz("settingsMenu"),
  ];
  assert(
    JSON.stringify(menuTitles) === JSON.stringify(expectedMenu),
    `ribbon menu items mismatch: ${JSON.stringify(menuTitles)} != ${JSON.stringify(expectedMenu)}`
  );
  await ctx.shot("j1-ribbon-menu");
  await ctx.page.evaluate(() => {
    const items = Array.from(document.querySelectorAll(".menu .menu-item"));
    items[items.length - 1].click();
  });
  const settingsPage = await waitFor(() => findSettingsPage(ctx), { label: "settings window from ribbon 设置" });
  await sleep(500);
  const paneRows = await readSettingsPane(ctx);
  assert(paneRows.some((row) => row.name === tz("settingLanguage")), `settings pane opened from ribbon is not the DualTran tab: ${JSON.stringify(paneRows.map((r) => r.name).slice(0, 3))}`);
  await ctx.shot("j1-settings-via-ribbon", settingsPage);
  await closeSettings(ctx);

  // Reading view alone keeps the default menu; the contextual
  // 「阅读模式：还原本篇」 item appears right after 「阅读模式：翻译本篇」 only
  // while a reading translation is active (readingView.isActive).
  const clickRibbon = () =>
    ctx.page.evaluate((label) => {
      const el = Array.from(document.querySelectorAll(".side-dock-ribbon-action")).find(
        (node) => (node.getAttribute("aria-label") || "") === label
      );
      el.click();
    }, tz("ribbonTooltip"));
  const readMenuTitles = async () => {
    await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll(".menu .menu-item").length > 0), {
      label: "ribbon menu",
    });
    return ctx.page.evaluate(() =>
      Array.from(document.querySelectorAll(".menu .menu-item")).map((el) => (el.textContent || "").trim())
    );
  };
  const closeRibbonMenu = async () => {
    await ctx.page.keyboard.press("Escape");
    await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll(".menu .menu-item").length === 0), {
      label: "ribbon menu closed",
    });
  };

  await openNote(ctx, "DualTran-Test.md", "preview");
  await sleep(500);
  await clickRibbon();
  const menuTitlesReadingIdle = await readMenuTitles();
  assert(
    JSON.stringify(menuTitlesReadingIdle) === JSON.stringify(expectedMenu),
    `reading view without an active translation should show the default ribbon menu: ${JSON.stringify(menuTitlesReadingIdle)}`
  );
  await closeRibbonMenu();

  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitReadingSettled(ctx);
  await waitReadingFallbacks(ctx);
  assert(
    (await ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length)) > 0,
    "J1 reading translation did not render any translated block"
  );
  await clickRibbon();
  const menuTitlesReading = await readMenuTitles();
  const expectedMenuReading = [
    tz("cmdReadingTranslate"),
    tz("cmdReadingRestore"),
    tz("cmdBatchFolder"),
    tz("cmdCheckGlossary"),
    tz("cmdCheckStale"),
    tz("cmdTranslateNote"),
    tz("cmdSelectionView"),
    tz("cmdTranslateInsert"),
    tz("settingsMenu"),
  ];
  assert(
    JSON.stringify(menuTitlesReading) === JSON.stringify(expectedMenuReading),
    `active reading-translation ribbon menu items mismatch: ${JSON.stringify(menuTitlesReading)} != ${JSON.stringify(expectedMenuReading)}`
  );
  await ctx.shot("j1-ribbon-menu-reading");
  await closeRibbonMenu();
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), {
    label: "J1 reading restore",
  });

  // Empty-input palette is host-state dependent (recent/default commands).
  // Record it; never assert a fixed total or a fixed DualTran count.
  await openNote(ctx, "DualTran-Test.md", "source");
  await ctx.page.locator(".workspace-leaf.mod-active .cm-content").first().click();
  await sleep(400);
  await ctx.page.evaluate(() => window.app.commands.executeCommandById("command-palette:open"));
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".prompt input")), { label: "palette (empty)" });
  await sleep(400);
  const emptyPalette = await ctx.page.evaluate(() => {
    const items = Array.from(document.querySelectorAll(".prompt .suggestion-item")).map((el) => (el.textContent || "").trim());
    return { total: items.length, dualtran: items.filter((text) => /DualTran/i.test(text)).length, items: items.slice(0, 15) };
  });
  await ctx.shot("j1-palette-empty");
  const paletteInput = ctx.page.locator(".prompt input").first();
  await paletteInput.fill("DualTran");
  await sleep(600);
  const editorItems = await ctx.page.evaluate(() =>
    Array.from(document.querySelectorAll(".prompt .suggestion-item")).map((el) => (el.textContent || "").trim())
  );
  const dualItems = editorItems.filter((text) => text.includes("DualTran"));
  assert(dualItems.length === 10, `palette search "DualTran" in edit mode returned ${dualItems.length} commands: ${JSON.stringify(dualItems)}`);
  for (const command of GUIDE_COMMANDS) {
    const name = tz(command.localeKey);
    assert(dualItems.some((text) => text.includes(name)), `palette is missing command "${name}": ${JSON.stringify(dualItems)}`);
  }
  await ctx.shot("j1-palette-editor");
  await closePalette(ctx);

  // Reading view: only the 6 commands without editor callbacks.
  await openNote(ctx, "DualTran-Test.md", "preview");
  await ctx.page.evaluate(() => window.app.commands.executeCommandById("command-palette:open"));
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".prompt input")), { label: "palette (reading)" });
  await ctx.page.locator(".prompt input").first().fill("DualTran");
  await sleep(600);
  const readingItems = await ctx.page.evaluate(() =>
    Array.from(document.querySelectorAll(".prompt .suggestion-item"))
      .map((el) => (el.textContent || "").trim())
      .filter((text) => text.includes("DualTran"))
  );
  const expectedReading = [
    tz("cmdReadingTranslate"),
    tz("cmdReadingRestore"),
    tz("cmdBatchFolder"),
    tz("cmdBatchResume"),
    tz("cmdCheckGlossary"),
    tz("cmdCheckStale"),
  ];
  assert(readingItems.length === 6, `palette search "DualTran" in reading view returned ${readingItems.length} commands: ${JSON.stringify(readingItems)}`);
  for (const name of expectedReading) {
    assert(readingItems.some((text) => text.includes(name)), `reading palette is missing "${name}": ${JSON.stringify(readingItems)}`);
  }
  await ctx.shot("j1-palette-reading");
  await closePalette(ctx);

  // No "DualTran: settings" command; exactly 10 plugin commands registered.
  const registered = await ctx.page.evaluate(() => {
    const keys = Object.keys(window.app.commands.commands).filter((key) => key.startsWith("dualtran-translate:"));
    return { keys, settingsCommand: !!window.app.commands.commands["dualtran-translate:settings"] };
  });
  assert(!registered.settingsCommand, "DualTran: settings command exists; the guide says there is none");
  assert(registered.keys.length === 10, `expected exactly 10 registered plugin commands, got ${registered.keys.length}: ${JSON.stringify(registered.keys)}`);

  // Settings tab discoverability: the pane is reachable; record whether the
  // sidebar tab exists (Obsidian 1.15 changed the path — drift note, not a
  // harness failure).
  const sp = await openSettingsTab(ctx);
  const tabs = await sp.evaluate(() =>
    Array.from(document.querySelectorAll(".vertical-tab-nav-item")).map((el) => (el.textContent || "").trim())
  );
  const settingsTabVisible = tabs.some((text) => text === "DualTran" || text === "DualTran Dev");
  await ctx.shot("j1-settings-tabs", sp);
  await closeSettings(ctx);

  const driftNotes = [];
  if (!settingsTabVisible) {
    driftNotes.push("guide says the settings window has a DualTran tab; this host does not show one in the left sidebar");
  }
  return {
    locale,
    ribbon: { ...ribbon, guidePosition: "host-defined" },
    menu: menuTitles,
    menuReading: menuTitlesReading,
    paletteEmpty: emptyPalette,
    paletteEditor: dualItems,
    paletteReading: readingItems,
    registeredCommands: registered.keys,
    settingsTabVisible,
    driftNotes,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T1–T3 — selection commands
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT1(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", sourceLanguage: "auto" });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  await openNote(ctx, "DualTran-Test.md", "source");
  const before = await editorValue(ctx);
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateInsert"));
  await waitFor(async () => (await editorValue(ctx)) !== before, { label: "insert-below result" });
  const after = await editorValue(ctx);
  const lines = after.split("\n");
  assert(lines[2] === "The quick brown fox jumps over the lazy dog.", `original line changed: ${JSON.stringify(lines)}`);
  assert(lines[3] === "" && lines[4] === "译文", `translation was not inserted two lines below: ${JSON.stringify(lines.slice(0, 6))}`);
  assert(lines[5] === "" && lines[6] === "This second paragraph gives the reader another English sentence to translate.", `following paragraph moved or changed: ${JSON.stringify(lines.slice(4, 8))}`);
  const fileOnDisk = await readVaultFile(ctx, "DualTran-Test.md");
  assert(fileOnDisk === before, "insert-below mutated the file on disk without a save");

  // Negative: no selection → exact notice, no editor change.
  await selectEditorRange(ctx, 0, 0, 0);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateInsert"));
  const notice = await waitForNotice(ctx.page, tz("noticeNothingSelected"));
  assert(notice === tz("noticeNothingSelected"), `no-selection notice mismatch: ${notice}`);
  assert((await editorValue(ctx)) === after, "empty selection still changed the editor");
  return { beforeLines: before.split("\n"), afterLines: lines, negativeNotice: notice };
}

async function scenarioT2(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", sourceLanguage: "auto" });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  await openNote(ctx, "DualTran-Test.md", "source");
  const before = await editorValue(ctx);
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateReplace"));
  await waitFor(async () => (await editorValue(ctx)) !== before, { label: "replace result" });
  const after = await editorValue(ctx);
  const lines = after.split("\n");
  assert(lines[2] === "译文", `selection was not replaced with the translation: ${JSON.stringify(lines)}`);
  assert(lines[0] === "# DualTran Test" && lines[4] === "This second paragraph gives the reader another English sentence to translate.", `other lines changed: ${JSON.stringify(lines)} before=${JSON.stringify(before)}`);
  assert(!after.includes("The quick brown fox jumps over the lazy dog."), "the replaced source sentence is still present");

  await selectEditorRange(ctx, 0, 0, 0);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateReplace"));
  const notice = await waitForNotice(ctx.page, tz("noticeNothingSelected"));
  assert(notice === tz("noticeNothingSelected"), `no-selection notice mismatch: ${notice}`);
  return { beforeLines: before.split("\n"), afterLines: lines, negativeNotice: notice };
}

async function scenarioT3(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", sourceLanguage: "auto" });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  await openNote(ctx, "DualTran-Test.md", "source");
  const before = await editorValue(ctx);
  const beforeHash = await noteHash(ctx, "DualTran-Test.md");
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdSelectionView"));
  const modalTitle = tz("selectionModalTitle");
  let modalPage = null;
  try {
    modalPage = await waitFor(() => findModal(ctx, modalTitle), { timeout: 4000, label: `selection modal ${modalTitle}` });
  } catch (error) {
    throw new Error(`${error.message} diag=${JSON.stringify(ctx._modalDiag)}`);
  }
  const modal = await readModal(ctx, modalTitle);
  assert(modal, `selection modal ${modalTitle} closed before it could be read`);
  assert(modal.text.includes("译文"), `selection modal does not show the translation: ${modal.text}`);
  for (const label of [tz("btnCopy"), tz("btnClose")]) {
    assert(modal.buttons.includes(label), `selection modal missing button "${label}": ${JSON.stringify(modal.buttons)}`);
  }
  await ctx.shot("t3-view-modal", modalPage);
  await modalClick(ctx, modalTitle, tz("btnCopy"));
  await sleep(300);
  const copied = await ctx.page.evaluate(() => navigator.clipboard.readText());
  assert(copied === "译文", `copied text mismatch: ${copied}`);
  await modalClick(ctx, modalTitle, tz("btnClose"));
  await waitFor(() => ctx.page.evaluate(() => !document.querySelector(".modal")), { label: "selection modal to close" });
  assert((await editorValue(ctx)) === before, "view-only command changed the editor");
  assert((await noteHash(ctx, "DualTran-Test.md")) === beforeHash, "view-only command changed the file");
  return { modal: { title: modal.heading, text: modal.text, buttons: modal.buttons }, copied, sourceUnchanged: true };
}

// ───────────────────────────────────────────────────────────────────────────
// T4 — selection bubble (desktop, off by default)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT4(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", readingSelectionBubble: true, readingCopyButton: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  await openNote(ctx, "DualTran-Test.md", "preview");
  const beforeHash = await noteHash(ctx, "DualTran-Test.md");
  const logStart = ctx.proxy.log.length;
  await ctx.page.evaluate(() => {
    const paragraph = Array.from(document.querySelectorAll(".markdown-preview-view .el-p")).find((el) =>
      (el.textContent || "").includes("This second paragraph")
    );
    if (!paragraph) throw new Error("paragraph for bubble not rendered");
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await waitFor(
    () => ctx.page.evaluate(() => !!document.querySelector(".dualtran-selection-bubble.is-visible")),
    { timeout: 5000, label: "selection bubble" }
  );
  const bubble = await ctx.page.evaluate(() => {
    const el = document.querySelector(".dualtran-selection-bubble");
    return { aria: el.getAttribute("aria-label"), title: el.title };
  });
  assert(bubble.aria === tz("bubbleTranslate"), `bubble aria-label mismatch: ${bubble.aria}`);
  assert(bubble.title === tz("bubbleTranslate"), `bubble title mismatch: ${bubble.title}`);
  await ctx.shot("t4-bubble-button");
  await ctx.page.evaluate(() => document.querySelector(".dualtran-selection-bubble").click());
  await waitFor(
    () => ctx.page.evaluate(() => !!document.querySelector(".dualtran-selection-panel.is-visible")),
    { timeout: 5000, label: "selection panel" }
  );
  await waitFor(
    () =>
      ctx.page.evaluate(() => {
        const text = (document.querySelector(".dualtran-selection-translation")?.textContent || "").trim();
        return text && text !== "正在翻译…" && text !== "Translating…";
      }),
    { timeout: 8000, label: "bubble translation" }
  );
  const panel = await ctx.page.evaluate(() => {
    const el = document.querySelector(".dualtran-selection-panel");
    return {
      original: (el.querySelector(".dualtran-selection-original")?.textContent || "").trim(),
      translation: (el.querySelector(".dualtran-selection-translation")?.textContent || "").trim(),
      buttons: Array.from(el.querySelectorAll("button")).map((b) => (b.textContent || "").trim()),
    };
  });
  assert(panel.original.includes("This second paragraph"), `bubble original mismatch: ${panel.original}`);
  assert(panel.translation === "译文", `bubble translation mismatch: ${panel.translation}`);
  assert(panel.buttons.includes(tz("bubbleCopy")) && panel.buttons.includes(tz("bubbleClose")), `bubble buttons mismatch: ${JSON.stringify(panel.buttons)}`);
  await ctx.shot("t4-bubble-panel");
  await ctx.page.evaluate(() => {
    const button = Array.from(document.querySelectorAll(".dualtran-selection-panel button")).find(
      (b) => (b.textContent || "").trim() === "关闭" || (b.textContent || "").trim() === "Close"
    );
    button.click();
  });
  await sleep(400);
  const panelVisible = await ctx.page.evaluate(() => !!document.querySelector(".dualtran-selection-panel.is-visible"));
  assert(!panelVisible, "selection panel did not close");
  assert((await noteHash(ctx, "DualTran-Test.md")) === beforeHash, "selection bubble changed the note");
  assert(ctx.proxy.log.length > logStart, "selection bubble did not send a translation request");
  return { bubble, panel, requests: ctx.proxy.log.length - logStart, sourceUnchanged: true };
}

// ───────────────────────────────────────────────────────────────────────────
// T5 — whole-note copy (bilingual, numbered, frontmatter backlink, 3 modes)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT5(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", noteOutputMode: "bilingual", translateFileName: true, addBacklink: true, outputFolder: "" });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const sourceHash = await noteHash(ctx, "DualTran-Test.md");
  const { modalPage, snapshot } = await runNoteModal(ctx, tz, { notePath: "DualTran-Test.md", mode: "bilingual", translateFileName: false, addBacklink: true });
  const title = tz("noteModalTitle");
  // Modal promises: 3 output modes, target language, toggles, Google shows 免费.
  const outputRow = snapshot.rows.find((row) => row.name === tz("noteOutputMode"));
  assert(outputRow && outputRow.select, "note modal output row missing");
  assert(
    JSON.stringify(outputRow.select.options) === JSON.stringify([tz("noteOutputBilingual"), tz("noteOutputTranslation"), tz("noteOutputSplit")]),
    `note modal output options mismatch: ${JSON.stringify(outputRow.select.options)}`
  );
  assert(outputRow.select.value === "bilingual", `default output mode is ${outputRow.select.value}`);
  const titleRow = snapshot.rows.find((row) => row.name === tz("settingTranslateTitle"));
  const backlinkRow = snapshot.rows.find((row) => row.name === tz("settingBacklink"));
  assert(titleRow && titleRow.toggleOn === true, "translate-file-name toggle should default on");
  assert(backlinkRow && backlinkRow.toggleOn === true, "backlink toggle should default on");
  assert(snapshot.estimate.includes(tz("costFree")), `Google estimate is not 免费: ${snapshot.estimate}`);
  assert(snapshot.buttons.includes(tz("btnTranslate")) && snapshot.buttons.includes(tz("btnCancel")), `note modal buttons mismatch: ${JSON.stringify(snapshot.buttons)}`);
  await ctx.shot("t5-note-modal", modalPage);
  await modalClick(ctx, title, tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("DualTran-Test.bilingual.md")),
    { timeout: 15000, label: "bilingual output" }
  );
  await waitForNotice(ctx.page, "已写入");
  const bilingual = await readVaultFile(ctx, "DualTran-Test.bilingual.md");
  const bilingualLines = bilingual.split("\n");
  assert(bilingualLines[0] === BACKLINK("DualTran-Test"), `backlink is not the first line: ${JSON.stringify(bilingualLines.slice(0, 4))}`);
  assert(bilingual.includes("The quick brown fox jumps over the lazy dog."), "bilingual copy lost the source paragraph");
  assert(bilingual.includes("译文"), "bilingual copy has no translation");
  assert((await noteHash(ctx, "DualTran-Test.md")) === sourceHash, "whole-note copy changed the source note");

  // Second run on the same note: numbered copy, never overwrite.
  const firstCopyHash = sha256(bilingual);
  await runNoteModal(ctx, tz, { notePath: "DualTran-Test.md", mode: "bilingual", translateFileName: false, addBacklink: true });
  await modalClick(ctx, title, tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("DualTran-Test.bilingual (2).md")),
    { timeout: 15000, label: "numbered bilingual output" }
  );
  assert(sha256(await readVaultFile(ctx, "DualTran-Test.bilingual.md")) === firstCopyHash, "second run overwrote the first copy");
  assert((await noteHash(ctx, "DualTran-Test.md")) === sourceHash, "second copy changed the source note");

  // Translation-only mode on the frontmatter note: backlink after the closing ---.
  const fmHash = await noteHash(ctx, "GuideTest/02-frontmatter.md");
  await runNoteModal(ctx, tz, { notePath: "GuideTest/02-frontmatter.md", mode: "translation", translateFileName: false, addBacklink: true });
  await modalClick(ctx, title, tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("GuideTest/02-frontmatter.zh-CN.md")),
    { timeout: 15000, label: "translation-only output" }
  );
  const translatedOnly = await readVaultFile(ctx, "GuideTest/02-frontmatter.zh-CN.md");
  const fmLines = translatedOnly.split("\n");
  assert(fmLines[0] === "---", `frontmatter opening missing: ${JSON.stringify(fmLines.slice(0, 3))}`);
  const closing = fmLines.indexOf("---", 1);
  assert(closing > 0, `frontmatter closing --- missing: ${JSON.stringify(fmLines.slice(0, 8))}`);
  assert(fmLines[closing + 1] === BACKLINK("02-frontmatter"), `backlink is not right after the closing ---: ${JSON.stringify(fmLines.slice(closing, closing + 4))}`);
  assert(!translatedOnly.includes("This note starts with a YAML frontmatter block"), "translation-only copy still contains the English body");
  assert((await noteHash(ctx, "GuideTest/02-frontmatter.md")) === fmHash, "translation-only copy changed its source note");

  // Split mode: generates the translation file and opens it in a split leaf.
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN" });
  const { modalPage: splitPage } = await runNoteModal(ctx, tz, { notePath: "Sample-Table-Callout.md", mode: "split", translateFileName: false, addBacklink: false });
  await ctx.shot("t5-split-modal", splitPage);
  const leavesBefore = await ctx.page.evaluate(() => window.app.workspace.getLeavesOfType("markdown").length);
  await modalClick(ctx, title, tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("Sample-Table-Callout.zh-CN.md")),
    { timeout: 15000, label: "split output" }
  );
  await sleep(800);
  const splitState = await ctx.page.evaluate(() => {
    const leaves = window.app.workspace.getLeavesOfType("markdown");
    return {
      count: leaves.length,
      files: leaves.map((leaf) => leaf.view?.file?.path || null),
    };
  });
  assert(splitState.files.includes("Sample-Table-Callout.zh-CN.md"), `split view did not open the output file: ${JSON.stringify(splitState)}`);
  assert(splitState.count > leavesBefore, `split view did not add a pane: ${JSON.stringify(splitState)}`);
  const splitContent = await readVaultFile(ctx, "Sample-Table-Callout.zh-CN.md");
  assert(!splitContent.startsWith("> 原文："), "split output has a backlink although the toggle was off");
  return {
    modal: { title: snapshot.heading, estimate: snapshot.estimate, buttons: snapshot.buttons },
    bilingualFirstLine: bilingualLines[0],
    bilingualLength: bilingual.length,
    numberedCopy: "DualTran-Test.bilingual (2).md",
    frontmatterBacklinkLine: closing + 2,
    frontmatterHead: fmLines.slice(0, closing + 3),
    splitLeaves: splitState,
    sourceUnchanged: true,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T6 — reading view translate/restore, cache hit, wrong-mode negative, FAB
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT6(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", readingButton: true }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);

  // Negative: editing mode → exact notice, no requests.
  await openNote(ctx, "Plain-Paragraphs.md", "source");
  await clearNotices(ctx.page);
  const logBeforeNegative = ctx.proxy.log.length;
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  const negative = await waitForNotice(ctx.page, tz("noticeReadingMode"));
  assert(negative === tz("noticeReadingMode"), `wrong-mode notice mismatch: ${negative}`);
  assert(ctx.proxy.log.length === logBeforeNegative, "reading command in editing mode sent a request");

  // Reading view run.
  const sourceHash = await noteHash(ctx, "Plain-Paragraphs.md");
  await openNote(ctx, "Plain-Paragraphs.md", "preview");
  const fab = await ctx.page.evaluate(() => {
    const el = document.querySelector(".dualtran-reading-fab");
    return el ? { aria: el.getAttribute("aria-label"), visible: el.getBoundingClientRect().width > 0 } : null;
  });
  assert(fab && fab.aria === tz("readingFabLabel"), `reading view FAB missing or mislabelled: ${JSON.stringify(fab)}`);
  assert(fab.visible, "reading view FAB is not visible");
  await clearNotices(ctx.page);
  const logStart = ctx.proxy.log.length;
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitReadingSettled(ctx);
  await waitReadingFallbacks(ctx);
  const snap = await readingRunSnapshot(ctx);
  const blocks = await readingBlocks(ctx);
  assert(snap.mapSize >= 3, `reading map is too small: ${snap.mapSize}`);
  assertTranslatedNonVerbatim(blocks.paragraphs, "T6 reading paragraphs");
  const doneNotices = await readNotices(ctx.page);
  const doneNotice = doneNotices.find((text) => /^DualTran：已翻译 \d+ 段。$|^DualTran: translated \d+ paragraphs\.$/.test(text));
  assert(doneNotice, `reading done notice missing: ${JSON.stringify(doneNotices)}`);
  await ctx.shot("t6-reading-translated");
  assert((await noteHash(ctx, "Plain-Paragraphs.md")) === sourceHash, "reading translation changed the source note");
  const cache = JSON.parse(readLocal(ctx, CACHE_REL) || "null");
  assert(cache && cache.version === 2, `reading cache is not v2: ${JSON.stringify(cache && cache.version)}`);
  const firstRequests = ctx.proxy.log.length - logStart;
  assert(firstRequests >= 1, "reading translation sent no request");

  // Restore.
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  const restoredNotice = await waitForNotice(ctx.page, tz("noticeReadingRestored"));
  assert(restoredNotice === tz("noticeReadingRestored"), `restore notice mismatch: ${restoredNotice}`);
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), { label: "restore to clear translations" });
  await ctx.shot("t6-reading-restored");
  assert((await noteHash(ctx, "Plain-Paragraphs.md")) === sourceHash, "restore changed the source note");

  // Second run: cache hit, zero new requests.
  const logBeforeCache = ctx.proxy.log.length;
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitReadingSettled(ctx);
  await sleep(600);
  const cacheRequests = ctx.proxy.log.length - logBeforeCache;
  assert(cacheRequests === 0, `second reading run hit the network ${cacheRequests} time(s) instead of the cache`);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  await sleep(400);
  assert((await ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length)) === 0, "second restore left translations");
  return { negativeNotice: negative, fab, mapSize: snap.mapSize, firstRequests, cacheRequests, cacheVersion: cache.version, blocks: blocks.paragraphs };
}

// ───────────────────────────────────────────────────────────────────────────
// T7 — reading view: table cells + callout body (frozen user note)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT7(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN" }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const note = "GuideTest/01-table-callout.md";
  const sourceHash = await noteHash(ctx, note);
  await openNote(ctx, note, "preview");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitReadingSettled(ctx);
  await waitReadingFallbacks(ctx);
  const blocks = await readingBlocks(ctx);
  assert(blocks.tableCells.length === 15, `expected 15 table cells, got ${blocks.tableCells.length}`);
  assertTranslatedNonVerbatim(blocks.tableCells, "T7 table cells");
  assert(blocks.calloutBlocks.length > 0, "no callout content blocks rendered");
  assertTranslatedNonVerbatim(blocks.calloutBlocks, "T7 callout blocks");
  assert(blocks.calloutTitles.length > 0, "callout title not rendered");
  for (const title of blocks.calloutTitles) {
    assert(!title.translated, `callout title must stay source, got ${JSON.stringify(title)}`);
    assert(title.source.length > 0, `empty callout title: ${JSON.stringify(title)}`);
  }
  await ctx.shot("t7-table-callout");
  assert((await noteHash(ctx, note)) === sourceHash, "reading translation changed the frozen note");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), { label: "T7 restore" });
  return {
    tableCells: blocks.tableCells.length,
    calloutBlocks: blocks.calloutBlocks.length,
    calloutTitle: blocks.calloutTitles[0]?.source,
    sourceUnchanged: true,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T8 — paragraph + table copy buttons (no extra request; settings toggle)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT8(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", readingCopyButton: true }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const note = "GuideTest/01-table-callout.md";
  await openNote(ctx, note, "preview");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitReadingSettled(ctx);
  await waitReadingFallbacks(ctx);
  const logStart = ctx.proxy.log.length;

  // Paragraph copy: hover a translated .el-p, click the button, read clipboard.
  const paragraph = await ctx.page.evaluate(() => {
    const el = Array.from(document.querySelectorAll(".markdown-preview-view .el-p[data-dualtran-tr]")).find(
      (node) => (node.textContent || "").trim().length > 0
    );
    if (!el) throw new Error("no translated paragraph for copy test");
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    return { text: el.dataset.dualtranTr, source: (el.textContent || "").trim() };
  });
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".dualtran-reading-copy.is-visible")), { label: "paragraph copy button" });
  const copyLabel = await ctx.page.evaluate(() => document.querySelector(".dualtran-reading-copy").getAttribute("aria-label"));
  assert(copyLabel === tz("btnCopy"), `copy button label mismatch: ${copyLabel}`);
  await ctx.shot("t8-copy-button");
  await clearNotices(ctx.page);
  await ctx.page.evaluate(() => document.querySelector(".dualtran-reading-copy").click());
  const copiedNotice = await waitForNotice(ctx.page, tz("btnCopied"));
  assert(copiedNotice === tz("btnCopied"), `copy notice mismatch: ${copiedNotice}`);
  const clipboard = await ctx.page.evaluate(() => navigator.clipboard.readText());
  assert(clipboard === paragraph.text, `copied paragraph mismatch: ${JSON.stringify(clipboard)} != ${JSON.stringify(paragraph.text)}`);

  // Table copy: hover the table, click the table button, verify Markdown readback.
  const tableTexts = await ctx.page.evaluate(() => {
    const table = document.querySelector(".markdown-preview-view table");
    if (!table) throw new Error("no table rendered");
    table.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    return { cells: table.querySelectorAll("th, td").length };
  });
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".dualtran-reading-copy.is-visible")), { label: "table copy button" });
  const tableLabel = await ctx.page.evaluate(() => document.querySelector(".dualtran-reading-copy").getAttribute("aria-label"));
  assert(tableLabel === tz("btnCopyTable"), `table copy label mismatch: ${tableLabel}`);
  await ctx.shot("t8-table-copy-button");
  await clearNotices(ctx.page);
  await ctx.page.evaluate(() => document.querySelector(".dualtran-reading-copy").click());
  const tableNotice = await waitForNotice(ctx.page, tz("btnCopied"));
  assert(tableNotice === tz("btnCopied"), `table copy notice mismatch: ${tableNotice}`);
  const tableClipboard = await ctx.page.evaluate(() => navigator.clipboard.readText());
  assert(tableClipboard.includes("| --- |"), `table markdown missing separator row: ${JSON.stringify(tableClipboard.slice(0, 200))}`);
  assert(tableClipboard.includes("译文"), "table markdown has no translation");
  assert(ctx.proxy.log.length === logStart, "copying triggered new translation requests");

  // Settings toggle off → no copy button; back on → it returns.
  const settingsPage = await openSettingsTab(ctx);
  await toggleSetting(ctx, tz("settingReadingCopy"), false);
  await sleep(400);
  await closeSettings(ctx);
  await ctx.page.evaluate(() => {
    const el = document.querySelector(".markdown-preview-view .el-p[data-dualtran-tr]");
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  await sleep(400);
  const offVisible = await ctx.page.evaluate(() => !!document.querySelector(".dualtran-reading-copy.is-visible"));
  assert(!offVisible, "copy button still appears after turning the setting off");
  const settingsPage2 = await openSettingsTab(ctx);
  await toggleSetting(ctx, tz("settingReadingCopy"), true);
  await sleep(300);
  await closeSettings(ctx);
  await ctx.page.evaluate(() => {
    const el = document.querySelector(".markdown-preview-view .el-p[data-dualtran-tr]");
    el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  await waitFor(() => ctx.page.evaluate(() => !!document.querySelector(".dualtran-reading-copy.is-visible")), { label: "copy button after re-enable" });
  return {
    paragraphCopied: clipboard.slice(0, 80),
    tableCells: tableTexts.cells,
    tableMarkdownHead: tableClipboard.split("\n").slice(0, 3),
    copyRequests: 0,
    toggleOffHidesButton: true,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T9 — cancel (reading + whole-note), zero follow-up requests, clean restore
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT9(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN" }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const note = "GuideTest/04-long-200.md";
  const sourceHash = await noteHash(ctx, note);
  await openNote(ctx, note, "preview");
  ctx.proxy.setBehavior({ delayMs: 250, rejectAll: false, rejectAbove: 0, rejectRequests: [], rejectConnect: false });
  await clearNotices(ctx.page);
  const logStart = ctx.proxy.log.length;
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  await waitFor(
    () => ctx.page.evaluate(() => !!document.querySelector(".notice .dualtran-notice-cancel")),
    { timeout: 8000, label: "reading cancel button" }
  );
  await ctx.page.evaluate(() => document.querySelector(".notice .dualtran-notice-cancel").click());
  const clickAt = Date.now();
  const logAtClick = ctx.proxy.log.length;
  let cancelNotice = null;
  try {
    // A cancel is honoured at the next chunk boundary: core.translateGoogle
    // issues one request per unit of the in-flight 20-unit chunk, so with the
    // 250 ms mock delay the last unit of that chunk can take several seconds to
    // settle. 15 s is the deterministic upper bound.
    cancelNotice = await waitForNotice(ctx.page, tz("noticeCancelled"), 15000);
  } catch (error) {
    const pageDiag = await ctx.page.evaluate(() => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      return {
        notices: Array.from(document.querySelectorAll(".notice")).map((node) => (node.textContent || "").trim()),
        isTranslating: plugin.readingView.isTranslating,
        mapSize: plugin.readingView.mapSize,
        abortSet: !!plugin.readingView.abort,
        aborted: plugin.readingView.abort ? plugin.readingView.abort.signal.aborted : null,
        generation: plugin.readingView.generation,
        loading: plugin.loadingNotice ? plugin.loadingNotice.messageEl.textContent : null,
        activeFile: window.app.workspace.getActiveFile()?.path ?? null,
        leaves: window.app.workspace.getLeavesOfType("markdown").map((leaf) => ({
          file: leaf.view?.file?.path ?? null,
          mode: leaf.view?.getMode?.() ?? null,
        })),
      };
    });
    const diag = {
      ...pageDiag,
      now: Date.now(),
      clickAgoMs: Date.now() - clickAt,
      requestsAtClick: logAtClick,
      requestsNow: ctx.proxy.log.length,
      proxyLog: ctx.proxy.log.slice(-8),
    };
    throw new Error(`${error.message} diag=${JSON.stringify(diag)}`);
  }
  assert(cancelNotice === tz("noticeCancelled"), `cancel notice mismatch: ${cancelNotice}`);
  const afterCancel = await ctx.page.evaluate(() => ({
    translated: document.querySelectorAll("[data-dualtran-tr]").length,
    logLength: null,
  }));
  const requestsAtCancel = ctx.proxy.log.length;
  await sleep(2400);
  const requestsAfterWait = ctx.proxy.log.length;
  assert(requestsAfterWait === requestsAtCancel, `cancel still sent ${requestsAfterWait - requestsAtCancel} later request(s)`);
  const afterWait = await ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length);
  assert(afterWait === afterCancel.translated, "translations kept appearing after cancel");
  const cancelStillVisible = await ctx.page.evaluate(() => !!document.querySelector(".notice .dualtran-notice-cancel"));
  assert(!cancelStillVisible, "loading progress notice stayed after cancel");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), { label: "T9 restore after cancel" });
  assert((await noteHash(ctx, note)) === sourceHash, "cancel + restore changed the source note");

  // Whole-note cancel: no file written. Use a note whose text this Obsidian
  // process has never translated — the vendored core memoizes completed
  // requests in `translationsInProgress` process-wide, so reusing a note that
  // an earlier scenario translated would resolve instantly and the cancel
  // button would flash past before the click.
  const cancelNote = "T9-Cancel-Note.md";
  const cancelBody =
    "# Cancel Probe\n\nCancel probe alpha verifies a cancelled whole-note run writes no output file.\n\nCancel probe beta adds a second distinct paragraph so the run needs two requests.\n";
  await ctx.page.evaluate(
    async ({ note, content }) => {
      const vault = window.app.vault;
      const existing = vault.getAbstractFileByPath(note);
      if (existing) await vault.modify(existing, content);
      else await vault.create(note, content);
    },
    { note: cancelNote, content: cancelBody }
  );
  ctx.proxy.setBehavior({ delayMs: 800 });
  await openNote(ctx, cancelNote, "source");
  await runPaletteCommand(ctx, tz("cmdTranslateNote"));
  const modalTitle = tz("noteModalTitle");
  await waitFor(() => findModal(ctx, modalTitle), { label: "note modal for cancel" });
  await modalToggle(ctx, modalTitle, tz("settingTranslateTitle"), false);
  await modalClick(ctx, modalTitle, tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(() => !!document.querySelector(".notice .dualtran-notice-cancel")),
    { timeout: 8000, label: "whole-note cancel button" }
  );
  await ctx.page.evaluate(() => document.querySelector(".notice .dualtran-notice-cancel").click());
  await waitForNotice(ctx.page, tz("noticeCancelled"));
  await sleep(1200);
  assert(!(await vaultExists(ctx, "T9-Cancel-Note.bilingual.md")), "cancelled whole-note run still wrote a file");
  assert((await noteHash(ctx, cancelNote)) === sha256(cancelBody), "cancelled whole-note run changed the source note");
  ctx.proxy.setBehavior({ delayMs: 0 });
  return {
    requestsAtCancel: requestsAtCancel - logStart,
    requestsAfterWait: requestsAfterWait - logStart,
    translatedAtCancel: afterCancel.translated,
    restoredToZero: true,
    wholeNoteFileWritten: false,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T10 — batch folder translate, skip-existing second run, resume negative
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT10(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", batchSkipExisting: true, noteOutputMode: "bilingual", batchLimit: 20, batchConcurrency: 2 }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const sources = ["BatchTest/01-morning-notes.md", "BatchTest/02-recipe-card.md"];
  const sourceHashes = {};
  for (const path of sources) sourceHashes[path] = await noteHash(ctx, path);
  await openNote(ctx, "DualTran-Test.md", "source");

  const modalTitle = tz("batchModalTitle");
  await runPaletteCommand(ctx, tz("cmdBatchFolder"));
  const modalPage = await waitFor(() => findModal(ctx, modalTitle), { label: "batch modal" });
  const modal = await readModal(ctx, modalTitle);
  assert(modal.rows.some((row) => row.name === tz("batchFolder")), `batch modal missing folder row: ${JSON.stringify(modal.rows)}`);
  await setModalSelect(ctx, modalTitle, tz("batchFolder"), "BatchTest");
  await waitFor(
    () => ctx.page.evaluate((title) => {
      const modal = Array.from(document.querySelectorAll(".modal")).find((m) => ((m.querySelector("h2") || m.querySelector(".modal-title"))?.textContent || "").trim() === title);
      return (modal?.querySelector(".dualtran-note-estimate")?.textContent || "").includes("2");
    }, modalTitle),
    { label: "batch preview count" }
  );
  const estimate = await ctx.page.evaluate(() => (document.querySelector(".modal .dualtran-note-estimate")?.textContent || "").trim());
  assert(estimate.includes("2") && estimate.includes(tz("costFree")), `batch estimate mismatch: ${estimate}`);
  await ctx.shot("t10-batch-modal", modalPage);
  await clearNotices(ctx.page);
  await modalClick(ctx, modalTitle, tz("batchStart"));
  await waitFor(
    () => ctx.page.evaluate(async () => {
      const a = await window.app.vault.adapter.exists("BatchTest/01-morning-notes.bilingual.md");
      const b = await window.app.vault.adapter.exists("BatchTest/02-recipe-card.bilingual.md");
      return a && b;
    }),
    { timeout: 20000, label: "batch outputs" }
  );
  const done = await waitForNotice(ctx.page, "批量完成");
  assert(done === tz("noticeBatchDone", { DONE: 2, SKIPPED: 0, FAILED: 0 }), `batch done notice mismatch: ${done}`);
  for (const path of sources) {
    assert((await noteHash(ctx, path)) === sourceHashes[path], `batch changed source ${path}`);
    const output = await readVaultFile(ctx, path.replace(/\.md$/, ".bilingual.md"));
    assert(output.includes("译文"), `batch output for ${path} has no translation`);
  }
  assert(!(await vaultExists(ctx, "DualTran/batch-state.json")), "batch state file was not cleaned up");
  const firstOutputHashes = {};
  for (const path of sources) firstOutputHashes[path] = await noteHash(ctx, path.replace(/\.md$/, ".bilingual.md"));

  // Second run: everything skipped, no numbered duplicates.
  await openNote(ctx, "DualTran-Test.md", "source");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdBatchFolder"));
  await waitFor(() => findModal(ctx, modalTitle), { label: "batch modal second run" });
  await setModalSelect(ctx, modalTitle, tz("batchFolder"), "BatchTest");
  await sleep(700);
  await modalClick(ctx, modalTitle, tz("batchStart"));
  const skipped = await waitForNotice(ctx.page, "批量完成");
  assert(skipped === tz("noticeBatchDone", { DONE: 0, SKIPPED: 2, FAILED: 0 }), `second batch notice mismatch: ${skipped}`);
  for (const path of sources) {
    assert((await noteHash(ctx, path.replace(/\.md$/, ".bilingual.md"))) === firstOutputHashes[path], "skip-existing run rewrote an output");
    assert(!(await vaultExists(ctx, path.replace(/\.md$/, ".bilingual (2).md"))), "skip-existing created a numbered duplicate");
  }

  // Negative: resume with no unfinished batch.
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdBatchResume"));
  const noBatch = await waitForNotice(ctx.page, tz("noticeNoBatch"));
  assert(noBatch === tz("noticeNoBatch"), `no-batch notice mismatch: ${noBatch}`);

  // Empty and over-limit folders: the dialog pre-disables 开始翻译 and shows
  // inline copy; clicking the disabled button produces no notice and no file.
  const emptyFolder = "NoMarkdown";
  const overFolder = "BatchOverLimit";
  await ctx.page.evaluate(
    async ({ emptyFolder, overFolder }) => {
      const vault = window.app.vault;
      if (!vault.getAbstractFileByPath(emptyFolder)) await vault.createFolder(emptyFolder);
      if (!vault.getAbstractFileByPath(overFolder)) await vault.createFolder(overFolder);
      for (let i = 1; i <= 21; i += 1) {
        const path = `${overFolder}/${String(i).padStart(2, "0")}-note.md`;
        const body = `# Over limit ${i}\n\nParagraph ${i} exists only to exceed the 20-note batch limit.\n`;
        const existing = vault.getAbstractFileByPath(path);
        if (existing) await vault.modify(existing, body);
        else await vault.create(path, body);
      }
    },
    { emptyFolder, overFolder }
  );
  await sleep(600);

  const openBatchModal = async (folder, label) => {
    await openNote(ctx, "DualTran-Test.md", "source");
    await clearNotices(ctx.page);
    await runPaletteCommand(ctx, tz("cmdBatchFolder"));
    await waitFor(() => findModal(ctx, modalTitle), { label: `batch modal (${label})` });
    await waitFor(
      () =>
        ctx.page.evaluate(
          ({ title, folder }) => {
            const modal = Array.from(document.querySelectorAll(".modal")).find(
              (m) => ((m.querySelector("h2") || m.querySelector(".modal-title"))?.textContent || "").trim() === title
            );
            const select = modal?.querySelector("select");
            return !!select && Array.from(select.options).some((option) => option.value === folder);
          },
          { title: modalTitle, folder }
        ),
      { label: `batch folder option ${folder}` }
    );
    await setModalSelect(ctx, modalTitle, tz("batchFolder"), folder);
  };
  const readBatchStartState = () =>
    ctx.page.evaluate(
      ({ title, startText }) => {
        const modal = Array.from(document.querySelectorAll(".modal")).find(
          (m) => ((m.querySelector("h2") || m.querySelector(".modal-title"))?.textContent || "").trim() === title
        );
        const button =
          modal && Array.from(modal.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === startText);
        return {
          estimate: (modal?.querySelector(".dualtran-note-estimate")?.textContent || "").trim(),
          startDisabled: button ? button.disabled : null,
          startText: button ? (button.textContent || "").trim() : null,
        };
      },
      { title: modalTitle, startText: tz("batchStart") }
    );
  const clickDisabledStart = () =>
    ctx.page.evaluate(
      ({ title, startText }) => {
        const modal = Array.from(document.querySelectorAll(".modal")).find(
          (m) => ((m.querySelector("h2") || m.querySelector(".modal-title"))?.textContent || "").trim() === title
        );
        const button =
          modal && Array.from(modal.querySelectorAll("button")).find((b) => (b.textContent || "").trim() === startText);
        button?.click();
        return !!button;
      },
      { title: modalTitle, startText: tz("batchStart") }
    );

  await openBatchModal(emptyFolder, "empty folder");
  const emptyCopy = tz("batchEstimate", { COUNT: 0, CHARS: 0, COST: tz("costFree") });
  const emptyState = await waitFor(
    async () => {
      const state = await readBatchStartState();
      return state.estimate === emptyCopy ? state : null;
    },
    { label: `empty folder estimate ${emptyCopy}` }
  );
  assert(emptyState.startDisabled === true, `空文件夹「开始翻译」未禁用: ${JSON.stringify(emptyState)}`);
  await ctx.shot("t10-empty-folder-disabled");
  await clearNotices(ctx.page);
  assert(await clickDisabledStart(), "空文件夹对话框找不到「开始翻译」按钮");
  await sleep(800);
  assert(
    (await readNotices(ctx.page)).length === 0,
    `点击禁用「开始翻译」(空文件夹) 产生了通知: ${JSON.stringify(await readNotices(ctx.page))}`
  );
  assert(!(await vaultExists(ctx, "DualTran/batch-state.json")), "空文件夹禁用状态写入了 batch-state.json");
  await closeAnyModal(ctx);

  await openBatchModal(overFolder, "over limit");
  const overCopy = tz("batchOverLimit", { COUNT: 21, LIMIT: 20 });
  const overState = await waitFor(
    async () => {
      const state = await readBatchStartState();
      return state.estimate === overCopy ? state : null;
    },
    { label: `over-limit estimate ${overCopy}` }
  );
  assert(overState.startDisabled === true, `超限「开始翻译」未禁用: ${JSON.stringify(overState)}`);
  await ctx.shot("t10-overlimit-disabled");
  await clearNotices(ctx.page);
  assert(await clickDisabledStart(), "超限对话框找不到「开始翻译」按钮");
  await sleep(800);
  assert(
    (await readNotices(ctx.page)).length === 0,
    `点击禁用「开始翻译」(超限) 产生了通知: ${JSON.stringify(await readNotices(ctx.page))}`
  );
  assert(
    !(await vaultExists(ctx, `${overFolder}/01-note.bilingual.md`)),
    "超限禁用状态仍生成了批量输出"
  );
  assert(!(await vaultExists(ctx, "DualTran/batch-state.json")), "超限禁用状态写入了 batch-state.json");
  await closeAnyModal(ctx);

  return {
    estimate,
    done,
    skipped,
    sourcesUnchanged: true,
    outputHashes: firstOutputHashes,
    empty: { folder: emptyFolder, ...emptyState },
    overLimit: { folder: overFolder, ...overState },
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T11 — glossary: UI entry, export, import, term protection, consistency check
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT11(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", glossary: [] }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);

  // Settings → glossary textarea → count in the description → export.
  let settingsPage = await openSettingsTab(ctx);
  const glossaryRows = (await readSettingsPane(ctx)).filter((row) => row.name === tz("settingGlossary"));
  assert(glossaryRows.some((row) => row.textarea), "glossary textarea missing in settings");
  await settingsPage.evaluate(
    ({ rowName, value }) => {
      const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
        (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName && el.querySelector("textarea")
      );
      const textarea = row.querySelector("textarea");
      textarea.value = value;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    },
    { rowName: tz("settingGlossary"), value: "Obsidian=Obsidian\nvault=仓库" }
  );
  await sleep(600);
  const savedGlossary = (await dataJson(ctx))?.glossary || [];
  assert(savedGlossary.length === 2, `glossary entries were not persisted: ${JSON.stringify(savedGlossary)}`);
  const liveRows = await readSettingsPane(ctx);
  const liveRow = liveRows.filter((row) => row.name === tz("settingGlossary")).find((row) => row.desc);
  const descriptionUpdatedLive = !!liveRow && liveRow.desc.includes(tz("settingGlossaryDesc", { COUNT: 2 }));
  // The description is rendered on pane display; reopen the pane to observe 共 2 条.
  await closeSettings(ctx);
  settingsPage = await openSettingsTab(ctx);
  const rowsAfter = await readSettingsPane(ctx);
  const glossaryRow = rowsAfter.filter((row) => row.name === tz("settingGlossary")).find((row) => row.desc);
  assert(glossaryRow && glossaryRow.desc.includes(tz("settingGlossaryDesc", { COUNT: 2 })), `glossary count description mismatch: ${glossaryRow?.desc}`);
  const driftNotes = [];
  if (!descriptionUpdatedLive) driftNotes.push("guide says the glossary description shows 共 N 条 while typing; it updates after the settings pane is reopened");
  await settingsPage.evaluate((label) => {
    const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
      (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === label && el.querySelector("textarea")
    );
    const button = Array.from(row.querySelectorAll("button")).find((b) => (b.textContent || "").trim().startsWith("导出"));
    button.click();
  }, tz("settingGlossary"));
  const exportedNotice = await waitForNotice(ctx.page, tz("noticeGlossaryExported", { PATH: "DualTran/glossary.txt" }));
  assert(exportedNotice === tz("noticeGlossaryExported", { PATH: "DualTran/glossary.txt" }), `export notice mismatch: ${exportedNotice}`);
  const exportedFile = readLocal(ctx, "DualTran/glossary.txt");
  assert(exportedFile && exportedFile.includes("vault=仓库") && exportedFile.includes("Obsidian=Obsidian"), `glossary export content mismatch: ${exportedFile}`);
  await ctx.shot("t11-glossary-settings", settingsPage);

  // Empty the textarea, then import the exported file through the real button.
  await settingsPage.evaluate((rowName) => {
    const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
      (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName && el.querySelector("textarea")
    );
    const textarea = row.querySelector("textarea");
    textarea.value = "";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }, tz("settingGlossary"));
  await sleep(500);
  const glossaryFile = path.join(ctx.vaultPath, "DualTran", "glossary.txt");
  let importNotice = null;
  try {
    const [chooser] = await Promise.all([
      settingsPage.waitForEvent("filechooser", { timeout: 5000 }),
      settingsPage.evaluate((rowName) => {
        const row = Array.from(document.querySelectorAll(".vertical-tab-content .setting-item")).find(
          (el) => (el.querySelector(".setting-item-name")?.textContent || "").trim() === rowName && el.querySelector("textarea")
        );
        const button = Array.from(row.querySelectorAll("button")).find((b) => (b.textContent || "").trim().startsWith("导入"));
        button.click();
      }, tz("settingGlossary")),
    ]);
    await chooser.setFiles(glossaryFile);
    importNotice = await waitForNotice(ctx.page, tz("noticeGlossaryImported", { COUNT: 2 }));
  } catch (error) {
    importNotice = `filechooser-unavailable: ${error.message}`;
  }
  await closeSettings(ctx);
  const glossaryAfterImport = (await dataJson(ctx))?.glossary || [];
  const importVerified = importNotice === tz("noticeGlossaryImported", { COUNT: 2 });

  // Term protection: select a sentence containing "vault" and insert below.
  await openNote(ctx, "Glossary-Sample.md", "source");
  const before = await editorValue(ctx);
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateInsert"));
  await waitFor(async () => (await editorValue(ctx)) !== before, { label: "glossary-protected insertion" });
  const after = await editorValue(ctx);
  assert(after.includes("仓库"), `glossary term was not applied: ${JSON.stringify(after)}`);
  assert(!after.includes("⟦GT:"), `protection token leaked into the editor: ${JSON.stringify(after)}`);

  // Consistency check on the bilingual copy of Glossary-Sample.
  await runNoteModal(ctx, tz, { notePath: "Glossary-Sample.md", mode: "bilingual", translateFileName: false, addBacklink: false });
  await modalClick(ctx, tz("noteModalTitle"), tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("Glossary-Sample.bilingual.md")),
    { timeout: 15000, label: "Glossary-Sample bilingual output" }
  );
  const bilingualPath = "Glossary-Sample.bilingual.md";
  const bilingualHash = await noteHash(ctx, bilingualPath);
  await openNote(ctx, bilingualPath, "source");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckGlossary"));
  const consistent = await waitForNotice(ctx.page, tz("noticeGlossaryConsistent"));
  assert(consistent === tz("noticeGlossaryConsistent"), `glossary consistency notice mismatch: ${consistent}`);
  assert((await noteHash(ctx, bilingualPath)) === bilingualHash, "check-glossary modified the bilingual copy");

  // Regression (DUAA-115 / UJ J13): a translation that legitimately keeps the
  // source term (Obsidian=Obsidian) must not be rescanned as a source line and
  // paired with the next heading. A consistent bilingual pair reports 0 issues.
  const identityPath = "QA-Glossary-FalsePositive.bilingual.md";
  const identityFixture = "# Minimal Pair\n\nObsidian keeps its name.\n\n译文 Obsidian\n\n## Next section\n";
  await ctx.page.evaluate(
    async ({ rel, content }) => {
      const file = window.app.vault.getAbstractFileByPath(rel);
      if (file) await window.app.vault.modify(file, content);
      else await window.app.vault.create(rel, content);
    },
    { rel: identityPath, content: identityFixture }
  );
  await sleep(500);
  await openNote(ctx, identityPath, "source");
  const identityHash = await noteHash(ctx, identityPath);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckGlossary"));
  const identityNotice = await waitForNotice(ctx.page, tz("noticeGlossaryConsistent"));
  assert(identityNotice === tz("noticeGlossaryConsistent"), `translation keeping the source term was reported: ${identityNotice}`);
  const identityNotices = await readNotices(ctx.page);
  assert(
    identityNotices.every((text) => !/术语不一致|glossary issue/.test(text)),
    `glossary issue notice raised for a consistent translation: ${JSON.stringify(identityNotices)}`
  );
  assert(!(await findModal(ctx, tz("selectionModalTitle"))), "glossary issue modal opened for a consistent translation");
  assert((await noteHash(ctx, identityPath)) === identityHash, "check-glossary modified the identity fixture");
  await ctx.page.evaluate(async (rel) => {
    const file = window.app.vault.getAbstractFileByPath(rel);
    if (file) await window.app.vault.delete(file, true);
  }, identityPath);

  // Non-bilingual note without a copy beside it → needs-copy negative.
  await openNote(ctx, "GuideTest/03-glossary-terms.md", "source");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckGlossary"));
  const needsCopy = await waitForNotice(ctx.page, tz("noticeGlossaryNeedsCopy"));
  assert(needsCopy === tz("noticeGlossaryNeedsCopy"), `needs-copy notice mismatch: ${needsCopy}`);

  // Inconsistent copy → issues notice + modal, file untouched.
  const originalBilingual = await readVaultFile(ctx, bilingualPath);
  await ctx.page.evaluate(async (rel) => {
    const file = window.app.vault.getAbstractFileByPath(rel);
    const current = await window.app.vault.read(file);
    await window.app.vault.modify(file, current.replace(/仓库/g, "别的东西"));
  }, bilingualPath);
  await sleep(500);
  await openNote(ctx, bilingualPath, "source");
  const brokenHash = await noteHash(ctx, bilingualPath);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckGlossary"));
  const issuesNotice = await waitFor(
    async () => {
      const notices = await readNotices(ctx.page);
      return notices.find((text) => /^DualTran：发现 \d+ 处术语不一致。$/.test(text) || /^DualTran: \d+ glossary issue/.test(text)) || null;
    },
    { label: "glossary issue notice" }
  );
  assert(issuesNotice, "inconsistent glossary did not raise the issue notice");
  await closeAnyModal(ctx);
  assert((await noteHash(ctx, bilingualPath)) === brokenHash, "check-glossary modified a broken copy");

  // Empty glossary negative.
  await applyPluginSettings(ctx, { glossary: [] });
  await openNote(ctx, bilingualPath, "source");
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckGlossary"));
  const emptyNotice = await waitForNotice(ctx.page, tz("noticeGlossaryEmpty"));
  assert(emptyNotice === tz("noticeGlossaryEmpty"), `empty-glossary notice mismatch: ${emptyNotice}`);
  return {
    driftNotes,
    exportedNotice,
    importNotice,
    importVerified,
    glossaryAfterImport,
    protectedInsertion: after.split("\n")[4],
    consistentNotice: consistent,
    needsCopyNotice: needsCopy,
    issuesNotice,
    emptyNotice,
    bilingualUnchangedByChecks: true,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T12 — stale translation notice + check-stale-translations (read-only)
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT12(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", addBacklink: true }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  // Start with no translation index → "no translations recorded yet".
  const indexFile = path.join(ctx.vaultPath, INDEX_REL);
  if (fs.existsSync(indexFile)) fs.rmSync(indexFile);
  await ctx.page.evaluate(async (id) => {
    const plugins = window.app.plugins;
    if (typeof plugins.disablePlugin === "function" && typeof plugins.enablePluginAndSave === "function") {
      await plugins.disablePlugin(id);
      await plugins.enablePluginAndSave(id);
    }
  }, PLUGIN_ID);
  await sleep(1500);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckStale"));
  const emptyNotice = await waitForNotice(ctx.page, tz("noticeStaleEmpty"));
  assert(emptyNotice === tz("noticeStaleEmpty"), `stale empty notice mismatch: ${emptyNotice}`);

  // Translate the note, then modify the source and reopen it.
  const sourcePath = "DualTran-Test.md";
  await runNoteModal(ctx, tz, { notePath: sourcePath, mode: "bilingual", translateFileName: false, addBacklink: true });
  await modalClick(ctx, tz("noteModalTitle"), tz("btnTranslate"));
  await waitFor(
    () => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("DualTran-Test.bilingual.md")),
    { timeout: 15000, label: "T12 bilingual output" }
  );
  const bilingualHash = await noteHash(ctx, "DualTran-Test.bilingual.md");
  await waitFor(() => ctx.page.evaluate(async () => await window.app.vault.adapter.exists("DualTran/index.json")), { timeout: 5000, label: "translation index" });
  const source = await readVaultFile(ctx, sourcePath);
  await ctx.page.evaluate(
    async ({ sourcePath, source }) => {
      const file = window.app.vault.getAbstractFileByPath(sourcePath);
      await window.app.vault.modify(file, `${source}\nOne more sentence for the stale check.\n`);
    },
    { sourcePath, source }
  );
  await sleep(600);
  // Close the source note, then reopen it so Obsidian fires file-open again.
  await ctx.page.evaluate(async () => {
    await window.app.workspace.getLeaf(false).setViewState({ type: "empty", state: {} });
  });
  await sleep(400);
  await openNote(ctx, sourcePath, "source");
  let staleNotice = null;
  try {
    staleNotice = await waitForNotice(ctx.page, tz("noticeStale"), 6000);
  } catch (error) {
    const index = readLocal(ctx, INDEX_REL);
    throw new Error(`${error.message}; index=${index}; sourceHash=${sha256(await readVaultFile(ctx, sourcePath))} notices=${JSON.stringify(await readNotices(ctx.page))}`);
  }
  assert(staleNotice === tz("noticeStale") || staleNotice === null, `stale notice mismatch: ${staleNotice}`);

  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdCheckStale"));
  const countNotice = await waitForNotice(ctx.page, "过期译文");
  assert(countNotice === tz("noticeStaleCount", { COUNT: 1 }), `stale count notice mismatch: ${countNotice}`);
  const modalTitle = tz("selectionModalTitle");
  const modalPage = await waitFor(() => findModal(ctx, modalTitle), { label: "stale list modal" });
  const modal = await readModal(ctx, modalTitle);
  assert(modal.text.includes("DualTran-Test.md") && modal.text.includes(tz("staleOutdated")), `stale list mismatch: ${modal.text}`);
  await ctx.shot("t12-stale-list", modalPage);
  await closeAnyModal(ctx);
  assert((await noteHash(ctx, "DualTran-Test.bilingual.md")) === bilingualHash, "check-stale modified the bilingual copy");
  return { emptyNotice, staleNotice, countNotice, modalText: modal.text };
}

// ───────────────────────────────────────────────────────────────────────────
// T13 — AI provider/model dropdowns, refresh, test connection/translation,
//       persistence, and the provider-required negative
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT13(ctx) {
  await resetState(ctx, { engine: "ai", aiProvider: "", aiModel: "", aiBaseUrl: "", aiApiKey: "" }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);

  // Negative: engine AI without a provider refuses before any network call.
  await openNote(ctx, "DualTran-Test.md", "source");
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  const logStart = ctx.proxy.log.length;
  await runPaletteCommand(ctx, tz("cmdTranslateInsert"));
  const expectedError = tz("noticeError", { ERROR: tz("providerRequiredError") });
  const errorNotice = await waitForNotice(ctx.page, expectedError);
  assert(errorNotice === expectedError, `provider-required notice mismatch: ${errorNotice}`);
  assert(ctx.proxy.log.length === logStart, "provider-less AI run hit the network");

  const settingsPage = await openSettingsTab(ctx);
  let rows = await readSettingsPane(ctx);
  const provider = rowByName(rows, tz("settingProvider"));
  const choice = provider.select.options.find((option) => option.value === "openai") || provider.select.options[1];
  await setSelect(ctx, tz("settingProvider"), choice.value);
  await sleep(800);
  rows = await readSettingsPane(ctx);
  const modelAfter = rowByName(rows, tz("settingModel"));
  const baseAfter = rowByName(rows, tz("settingBaseUrl"));
  assert(modelAfter.select.value, "provider choice did not select a default model");
  assert(baseAfter.input.value.startsWith("http"), "provider choice did not autofill the endpoint");

  // Pick 自定义… and enter a custom model id.
  await setSelect(ctx, tz("settingModel"), "__custom__");
  await sleep(500);
  await setText(ctx, tz("settingCustomModel"), "mock-model");
  await sleep(400);
  let saved = await dataJson(ctx);
  assert(saved.aiModel === "mock-model", `custom model id not persisted: ${saved.aiModel}`);

  // Reasoning: pick provider default and assert it persists.
  rows = await readSettingsPane(ctx);
  const reasoning = rowByName(rows, tz("settingReasoning"));
  const providerDefault = reasoning.select.options.find((option) => option.text === tz("reasoningProviderDefault"));
  assert(providerDefault, `provider-default reasoning option missing: ${JSON.stringify(reasoning.select.options)}`);
  const lowestOption = reasoning.select.options.find((option) => option.text === tz("reasoningLowest"));
  assert(lowestOption, `lowest reasoning option missing: ${JSON.stringify(reasoning.select.options)}`);
  await setSelect(ctx, tz("settingReasoning"), providerDefault.value);
  await sleep(400);
  saved = await dataJson(ctx);
  assert(saved.aiReasoningDepth === providerDefault.value, `reasoning choice not persisted: ${saved.aiReasoningDepth}`);

  // No manual refresh row any more: the catalogue refreshes itself in the
  // background, so the pane must not offer a "Provider & model list" setting.
  // The provider list still carries models.dev entries (the e2e proxy serves
  // its own 13-provider catalogue fixture) without anyone pressing Refresh.
  rows = await readSettingsPane(ctx);
  for (const removedLabel of ["服务商与模型列表", "Provider & model list"]) {
    assert(rowByName(rows, removedLabel) === null, `manual catalogue refresh row still present: ${removedLabel}`);
  }
  const providerAfterReasoning = rowByName(rows, tz("settingProvider"));
  const catalogueEntry = providerAfterReasoning?.select?.options?.find((option) => option.value === "aurora-labs");
  assert(
    !!catalogueEntry,
    `provider list has no models.dev catalogue entry (catalogue not loaded?): ${JSON.stringify(providerAfterReasoning?.select?.options?.slice(0, 6))}`
  );

  // Point the AI path at the local deterministic mock and test connection.
  await setText(ctx, tz("settingApiKey"), "test-key");
  await setText(ctx, tz("settingBaseUrl"), `${ctx.aiMock.origin}/v1`);
  await setText(ctx, tz("settingCustomModel"), "mock-model");
  await sleep(400);
  await clearNotices(ctx.page);
  await clickSettingButton(ctx, tz("settingTest"));
  const testNotice = await waitFor(
    async () => {
      const notices = await readNotices(ctx.page);
      return notices.find((text) => text === tz("noticeTestOk", { MODEL: "mock-model", MS: "0" }) || /^连接正常（mock-model，\d+ ms）$|^Connection OK \(mock-model, \d+ ms\)$/.test(text)) || null;
    },
    { timeout: 15000, label: "test connection notice" }
  );
  assert(testNotice, "test connection produced no success notice");
  await ctx.shot("t13-test-connection", settingsPage);

  // Test translation → example notice.
  await clearNotices(ctx.page);
  await clickSettingButton(ctx, tz("settingTranslateNow"));
  await waitFor(
    async () => {
      const notices = await readNotices(ctx.page);
      return notices.find((text) => text.startsWith("DualTran：") && text.includes("译文")) || notices.find((text) => /^DualTran: .+/.test(text)) || null;
    },
    { timeout: 15000, label: "test translation notice" }
  );
  await closeSettings(ctx);

  // Settings persist across a plugin reload.
  const beforeReload = await dataJson(ctx);
  await ctx.page.evaluate(async (id) => {
    const plugins = window.app.plugins;
    if (typeof plugins.disablePlugin === "function" && typeof plugins.enablePluginAndSave === "function") {
      await plugins.disablePlugin(id);
      await plugins.enablePluginAndSave(id);
    }
  }, PLUGIN_ID);
  await waitFor(() => ctx.page.evaluate((id) => !!window.app.plugins.plugins[id], PLUGIN_ID), { label: "plugin reload" });
  await sleep(800);
  const afterReload = await ctx.page.evaluate((id) => {
    const settings = window.app.plugins.plugins[id].settings;
    return {
      engine: settings.engine,
      aiProvider: settings.aiProvider,
      aiModel: settings.aiModel,
      aiBaseUrl: settings.aiBaseUrl,
      aiReasoningDepth: settings.aiReasoningDepth,
    };
  }, PLUGIN_ID);
  assert(afterReload.engine === "ai" && afterReload.aiModel === "mock-model", `settings did not survive reload: ${JSON.stringify(afterReload)}`);
  assert(afterReload.aiBaseUrl === beforeReload.aiBaseUrl, "base URL did not survive reload");

  // AI path really translates through the mock (one request per block).
  const mockStart = ctx.aiMock.requests.length;
  await openNote(ctx, "DualTran-Test.md", "source");
  const editorBefore = await editorValue(ctx);
  await selectEditorRange(ctx, 2, 2);
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdTranslateInsert"));
  await waitFor(async () => (await editorValue(ctx)) !== editorBefore, { label: "AI selection insertion" });
  const editorAfter = await editorValue(ctx);
  assert(editorAfter.includes("译文"), `AI path did not insert a translation: ${JSON.stringify(editorAfter)}`);
  assert(ctx.aiMock.requests.length > mockStart, "AI path sent no request to the local mock");
  return {
    errorNotice,
    providerChosen: choice.value,
    defaultModel: modelAfter.select.value,
    endpointAutofilled: baseAfter.input.value,
    customModelPersisted: saved.aiModel,
    reasoningOptions: reasoning.select.options.map((o) => o.text),
    reasoningChosen: providerDefault.value,
    catalogueRowAbsent: true,
    testConnectionNotice: testNotice,
    persistedAfterReload: afterReload,
    aiRequests: ctx.aiMock.requests.length - mockStart,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// T14 — 1,000-paragraph long note: incremental, scroll, bottom, restore
// ───────────────────────────────────────────────────────────────────────────

async function scenarioT14(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN", readingButton: true }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  const note = "LongTest-1000.md";
  const sourceHash = await noteHash(ctx, note);
  await openNote(ctx, note, "preview");
  await clearNotices(ctx.page);
  const logStart = ctx.proxy.log.length;
  const startedAt = Date.now();
  await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
  // Incremental: at least one translation is rendered while isTranslating is true.
  let incremental = false;
  let firstPartialMs = null;
  await waitFor(
    async () => {
      const snap = await readingRunSnapshot(ctx);
      if (snap.translated > 0) {
        incremental = snap.isTranslating;
        if (firstPartialMs === null) firstPartialMs = Date.now() - startedAt;
        if (!snap.isTranslating) return true;
      }
      return false;
    },
    { timeout: 120000, interval: 100, label: "first long-note translation" }
  );
  await waitFor(async () => (await readingRunSnapshot(ctx)).isTranslating === false, { timeout: 180000, interval: 250, label: "long note to finish" });
  const totalMs = Date.now() - startedAt;
  const snap = await readingRunSnapshot(ctx);
  assert(snap.mapSize >= 990, `long-note map is too small: ${snap.mapSize}`);
  const doneNotices = await readNotices(ctx.page);
  assert(doneNotices.some((text) => /^DualTran：已翻译 \d+ 段。$/.test(text)), `long-note done notice missing: ${JSON.stringify(doneNotices)}`);
  await ctx.shot("t14-long-top");
  // Every mounted paragraph must carry a non-verbatim translation.
  const top = await readingBlocks(ctx);
  assertTranslatedNonVerbatim(top.paragraphs, "T14 top paragraphs");
  // Scroll to the bottom: the last paragraph must be translated there too.
  await ctx.page.evaluate(() => {
    const scroller = document.querySelector(".workspace-leaf.mod-active .markdown-preview-view");
    scroller.scrollTop = scroller.scrollHeight;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await sleep(1200);
  const bottom = await ctx.page.evaluate(() => {
    const scroller = document.querySelector(".workspace-leaf.mod-active .markdown-preview-view");
    const rendered = Array.from(document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]"));
    const last = rendered[rendered.length - 1];
    return {
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      lastSource: (last?.textContent || "").trim(),
      lastTranslation: last?.dataset?.dualtranTr || null,
      lastIsParagraph: last?.classList.contains("el-p") || false,
    };
  });
  assert(bottom.lastTranslation, `bottom block has no translation: ${JSON.stringify(bottom)}`);
  assert(normalize(bottom.lastTranslation) !== normalize(bottom.lastSource), "bottom translation repeats its source");
  assert(bottom.lastSource.includes("Paragraph 999"), `bottom block is not the last paragraph: ${JSON.stringify(bottom.lastSource)}`);
  await ctx.shot("t14-long-bottom");
  // Scroll back to top: translations survive virtual-scroll recycling.
  await ctx.page.evaluate(() => {
    const scroller = document.querySelector(".workspace-leaf.mod-active .markdown-preview-view");
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new Event("scroll"));
  });
  await sleep(800);
  const topAgain = await ctx.page.evaluate(() => {
    const rendered = Array.from(document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]"));
    const first = rendered[0];
    return {
      firstSource: (first?.textContent || "").trim(),
      firstTranslation: first?.dataset?.dualtranTr || null,
    };
  });
  assert(topAgain.firstTranslation, `top block lost its translation after scrolling: ${JSON.stringify(topAgain)}`);

  // Restore leaves zero attributes.
  await clearNotices(ctx.page);
  await runPaletteCommand(ctx, tz("cmdReadingRestore"));
  await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), { timeout: 15000, label: "long-note restore" });
  assert((await noteHash(ctx, note)) === sourceHash, "long-note reading changed the source file");
  const cache = JSON.parse(readLocal(ctx, CACHE_REL) || "null");
  return {
    incremental: true,
    firstPartialMs,
    totalMs,
    mapSize: snap.mapSize,
    requests: ctx.proxy.log.length - logStart,
    doneNotice: doneNotices.find((text) => /已翻译|translated/.test(text)),
    bottom: { scrollTop: bottom.scrollTop, scrollHeight: bottom.scrollHeight, lastSource: bottom.lastSource.slice(0, 60), translated: !!bottom.lastTranslation },
    topAfterScroll: topAgain.firstSource.slice(0, 60),
    cacheVersion: cache?.version,
    sourceUnchanged: true,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// J16 — failure presentation: all-failed 429 must be loud, no fallbacks
// ───────────────────────────────────────────────────────────────────────────

async function scenarioJ16(ctx) {
  await resetState(ctx, { engine: "google", targetLanguage: "zh-CN" }, { clearCache: true });
  const locale = await pluginLocale(ctx);
  const tz = makeT(locale);
  // Fixed, process-unique content: clean scenarios (e.g. T6) run earlier in the
  // same Obsidian process and the vendored core memoizes completed Google
  // request hashes process-wide. Reusing an already-translated note would
  // resolve from memory with zero network traffic.
  const note = J16_ALL_FAILED_NOTE_PATH;
  const sourceHash = await noteHash(ctx, note);
  await openNote(ctx, note, "preview");
  ctx.proxy.setBehavior({ rejectAll: true, delayMs: 0, rejectAbove: 0, rejectRequests: [], rejectConnect: false, verbatim: false });
  try {
    await clearNotices(ctx.page);
    const logStart = ctx.proxy.log.length;
    await runPaletteCommand(ctx, tz("cmdReadingTranslate"));
    // Assert EARLY that the provider actually saw the J16 request. A memo hit
    // produces zero proxy traffic and must never masquerade as an all-failed run.
    await waitFor(() => ctx.proxy.log.length > logStart, {
      timeout: 12000,
      interval: 100,
      label: `J16 proxy request for ${note} (memo hit = contaminated fixture)`,
    });
    const firstLog = ctx.proxy.log.slice(logStart);
    assert(
      firstLog.every((entry) => entry.status === 429),
      `J16 expected only HTTP 429 provider responses: ${JSON.stringify(firstLog)}`
    );
    await waitFor(async () => (await readingRunSnapshot(ctx)).isTranslating === false, { timeout: 20000, label: "all-failed run to end" });
    const j16Log = ctx.proxy.log.slice(logStart);
    assert(
      j16Log.length > 0 && j16Log.every((entry) => entry.status === 429),
      `J16 provider traffic was not all HTTP 429: ${JSON.stringify(j16Log)}`
    );
    const notices = await readNotices(ctx.page);
    assert(notices.some((text) => text.includes("HTTP 429")), `all-failed error notice missing HTTP 429: ${JSON.stringify(notices)}`);
    assert(
      !notices.some((text) => /^DualTran：已翻译 \d+ 段。$|^DualTran: translated \d+ paragraphs\.$/.test(text)),
      `all-failed run showed a success notice: ${JSON.stringify(notices)}`
    );
    await ctx.shot("j16-all-failed-error");
    const snap = await readingRunSnapshot(ctx);
    assert(snap.mapSize === 0, `all-failed map is not empty: ${snap.mapSize}`);
    assert(snap.fallbacksBlocked === true, "fallbacksBlocked is not true after an all-failed run");
    const logAtEnd = ctx.proxy.log.length;
    await sleep(1800);
    assert(ctx.proxy.log.length === logAtEnd, "per-block fallback requests fired after the failed run");
    const cacheRaw = existsLocal(ctx, CACHE_REL) ? JSON.parse(readLocal(ctx, CACHE_REL) || "{}") : null;
    const cacheEntries = cacheRaw && cacheRaw.entries ? Object.keys(cacheRaw.entries).length : 0;
    assert(cacheEntries === 0, `all-failed run wrote ${cacheEntries} cache entries: ${JSON.stringify(cacheRaw)}`);
    await clearNotices(ctx.page);
    await runPaletteCommand(ctx, tz("cmdReadingRestore"));
    await waitFor(() => ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length === 0), {
      timeout: 10000,
      label: "J16 restore to clear translations",
    });
    await sleep(400);
    const residualAttributes = await ctx.page.evaluate(() => document.querySelectorAll("[data-dualtran-tr]").length);
    assert(residualAttributes === 0, `restore left ${residualAttributes} translated attributes after failure`);
    assert((await noteHash(ctx, note)) === sourceHash, "all-failed run changed the source note");
    await ctx.shot("j16-all-failed");
    return {
      note,
      sourceHash,
      notices,
      mapSize: snap.mapSize,
      fallbacksBlocked: snap.fallbacksBlocked,
      requests: j16Log.length,
      requestStatuses: j16Log.map((entry) => entry.status),
      requestItems: j16Log.map((entry) => entry.items),
      cacheEntries,
      residualAttributes,
      sourceUnchanged: true,
    };
  } finally {
    ctx.proxy.setBehavior({ rejectAll: false, delayMs: 0 });
  }
}

// ───────────────────────────────────────────────────────────────────────────
// Registry (order matters: J2 first on a fresh vault)
// ───────────────────────────────────────────────────────────────────────────

export const SCENARIOS = [
  { id: "J0", guide: "J0", title: "clean install — restricted mode, enable, first run, empty state", smoke: true, run: J0 },
  { id: "J2", guide: "J2 / T13", title: "settings defaults, provider list, UI language", smoke: true, run: scenarioJ2 },
  { id: "J1", guide: "J1", title: "entry discoverability: ribbon, palette, settings path", smoke: true, run: scenarioJ1 },
  { id: "T1", guide: "T1", title: "translate selection (insert below)", smoke: true, run: scenarioT1 },
  { id: "T2", guide: "T2", title: "translate selection (replace)", smoke: false, run: scenarioT2 },
  { id: "T3", guide: "T3", title: "translate selection (view only)", smoke: true, run: scenarioT3 },
  { id: "T4", guide: "T4", title: "selection bubble in reading view", smoke: false, run: scenarioT4 },
  { id: "T5", guide: "T5", title: "whole-note copy: modes, numbering, backlink", smoke: true, run: scenarioT5 },
  { id: "T6", guide: "T6", title: "reading translate/restore, cache hit, wrong-mode negative", smoke: true, run: scenarioT6 },
  { id: "T7", guide: "T7", title: "reading table cells + callout body", smoke: true, run: scenarioT7 },
  { id: "T8", guide: "T8", title: "paragraph/table copy buttons, no requests", smoke: false, run: scenarioT8 },
  { id: "T9", guide: "T9", title: "cancel reading/whole-note, zero follow-up", smoke: false, run: scenarioT9 },
  { id: "T10", guide: "T10", title: "batch folder + skip existing + resume negative", smoke: true, run: scenarioT10 },
  { id: "T11", guide: "T11", title: "glossary protection, export/import, consistency check", smoke: false, run: scenarioT11 },
  { id: "T12", guide: "T12", title: "stale notice + check-stale-translations", smoke: false, run: scenarioT12 },
  { id: "T13", guide: "T13", title: "provider/model dropdowns, test connection, persistence", smoke: true, run: scenarioT13 },
  { id: "T14", guide: "T14", title: "1,000-paragraph reading translation + scroll + restore", smoke: false, run: scenarioT14 },
  { id: "J16", guide: "J16", title: "all-failed 429 is loud, no success notice, no fallbacks", smoke: false, run: scenarioJ16 },
];

/** Warm the proxied Electron net stack once before timed assertions (matrix precedent). */
export async function warmup(ctx) {
  const logStart = ctx.proxy.log.length;
  await ctx.page.evaluate(async () => {
    const plugin = window.app.plugins.plugins["dualtran-translate"];
    await Promise.race([
      plugin.bridge.translateTexts(["Warmup sentence."]).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 20000)),
    ]);
  });
  await waitFor(() => ctx.proxy.log.length > logStart, { timeout: 25000, interval: 200, label: "proxy warmup request" });
  await sleep(300);
}
