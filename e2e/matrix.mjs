/**
 * e2e/matrix.mjs — the 10-cell input/state matrix for DualTran for Obsidian
 * (W3 / DUAA-96). Reads tests/fixtures/matrix.json and drives the real
 * Obsidian build through every cell using the verbatim-capable mitm proxy.
 *
 *   npm run e2e:matrix            # all 10 cells
 *   npm run e2e                  # ... then this script --quick (3 cells)
 *
 * Linux needs a display: `xvfb-run -a npm run e2e:matrix`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ensureObsidian } from "./install.mjs";
import { startMitmProxy } from "./mitm-proxy.mjs";
import { calloutBlankNote, blankQuoteNote, inlineMathNote } from "../tests/helpers/noteGenerator.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const ARTIFACTS = path.join(ROOT, "e2e-artifacts", "matrix");
const MATRIX_PATH = path.join(ROOT, "tests", "fixtures", "matrix.json");
const SAMPLE_DIR = path.join(ROOT, "tests", "fixtures", "multilang-sample");
const POISONED_CACHE = path.join(ROOT, "tests", "fixtures", "poisoned-v1-cache.json");
const GUIDE_01_PATH = path.join(ROOT, "tests", "fixtures", "user-notes", "GuideTest", "01-table-callout.md");
const GUIDE_01_SHA256 = "6b3af138e851c31b7ea7fc3f7f9b5260f06a38b8ab91697fb1465f50dc8dae69";
const CALLOUT_BLANK_NOTE = calloutBlankNote();
// Unique text variants for the all-failed cells: the vendored core memoizes
// completed request hashes process-wide, so reusing the exact clean-cell note
// would return memoized (non-network) results instead of hitting rejectAll.
const CALLOUT_BLANK_ALL_FAILED_NOTE = CALLOUT_BLANK_NOTE.replace(/e/g, "ė");
const GUIDE_01_ALL_FAILED_NOTE = fs.readFileSync(GUIDE_01_PATH, "utf8").replace(/e/g, "ė");
const BLANK_QUOTE_NOTE = blankQuoteNote();
const INLINE_MATH_NOTE = inlineMathNote();
const PLUGIN_ID = "dualtran-translate";
const DEBUG_PORT = Number(process.env.DT_MATRIX_PORT || process.env.DT_OBSIDIAN_PORT || 9334);

const MIXED_SOURCES = [
  "DualTran Test",
  "The quick brown fox jumps over the lazy dog.",
  "敏捷的棕色狐狸跳过了懒狗。",
];
const MIXED_NOTE = `${MIXED_SOURCES.join("\n\n")}\n`;
const EN_FOX = MIXED_SOURCES[1];
const ZH_FOX = MIXED_SOURCES[2];
const VARIANT_SOURCES = ["电话", "我的电话坏了。"];
const VARIANT_NOTE = `${VARIANT_SOURCES.join("\n\n")}\n`;
const EN_TARGET_NOTE = `${ZH_FOX}\n\n${EN_FOX}\n`;
const LOOPBACK_NOTE = `${EN_FOX}\n\n${ZH_FOX}\n`;
const SELECTION_FOX = "Select this English sentence for replacement.";
const SELECTION_ZH = "选中这段英文并替换。";
const SELECTION_NOTE = `Keep this line.\n${SELECTION_FOX}\n${SELECTION_ZH}\n`;
const FOLDER_MIXED_SOURCES = [
  "Folder mixed English one.",
  "Folder mixed English two.",
  "文件夹混合中文段落。",
];
const FOLDER_MIXED_NOTE = `${FOLDER_MIXED_SOURCES.join("\n\n")}\n`;
const FOLDER_BILINGUAL_EN = "A bilingual note keeps both languages side by side.";
const FOLDER_BILINGUAL_ZH = "双语笔记把两种语言并排放在一起。";
const FOLDER_BILINGUAL_NOTE = `# Bilingual sample\n\n${FOLDER_BILINGUAL_EN}\n\n${FOLDER_BILINGUAL_ZH}\n`;
const LONG_NOTE_PARTS = (() => {
  const parts = [];
  for (let i = 0; i < 16; i += 1) {
    parts.push(`Matrix long English paragraph ${i} talks about the quiet river.`);
  }
  for (let i = 16; i < 20; i += 1) {
    parts.push(`矩阵长段落 ${i} 讲述安静河流每天早晨的故事。`);
  }
  parts.push("Matrix long English tail paragraph 20 closes the river walk.");
  parts.push("Matrix long English tail paragraph 21 remembers the morning mist.");
  return parts;
})();
const LONG_NOTE = `${LONG_NOTE_PARTS.join("\n\n")}\n`;

// A note above the 6144-char AI packing budget (plan 177, catalogue fixture has
// no model `limit` so the bridge uses its 4096-token fallback): 45 paragraphs
// cost ~7.8k chars → the bridge must split it into two requests (34 + 11).
const PACKED_SPLIT_BLOCK_COUNT = 45;
const PACKED_SPLIT_NOTE = Array.from(
  { length: PACKED_SPLIT_BLOCK_COUNT },
  (_, index) =>
    `Packed split paragraph ${index + 1} keeps a unique sentence so a mis-mapped block would be visible, and pads the note past the packing budget.`
).join("\n\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function normalize(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function cacheHasVerbatim(cache, sources) {
  if (!cache || !cache.entries) return false;
  const normalized = sources.map(normalize);
  return Object.values(cache.entries).some((value) => normalized.includes(normalize(value)));
}

function cacheEntryCount(cache) {
  return cache && cache.entries ? Object.keys(cache.entries).length : 0;
}

/** Every rendered keyed block must carry a non-verbatim translation. */
function assertEveryKeyedBlockTranslated(run, label) {
  assert(run.keyedBlocks.length > 0, `${label}: no keyed blocks rendered`);
  for (const block of run.keyedBlocks) {
    assert(
      block.translated,
      `${label}: untranslated block ${JSON.stringify(block)}`
    );
    assert(
      normalize(block.translated) !== normalize(block.source),
      `${label}: translation repeats source ${JSON.stringify(block)}`
    );
  }
}

/** Success path must stay quiet: no engine error / partial notice. */
function assertQuietNotices(run, label) {
  assert(
    !run.notices.some((text) => /HTTP \d|failed|error|Translation failed/i.test(text)),
    `${label}: success path raised an error notice: ${JSON.stringify(run.notices)}`
  );
  assert(
    !run.notices.some((text) => run.noticePartialMarker && text.includes(run.noticePartialMarker)),
    `${label}: success path raised a partial notice: ${JSON.stringify(run.notices)}`
  );
}

/** All-failed oracle shared by the structure all-failed cells. */
async function assertAllFailedRun(run, log, proxy, label) {
  assert(
    run.notices.some((text) => text.includes("HTTP 429")),
    `${label}: error notice missing HTTP 429: ${JSON.stringify(run.notices)}`
  );
  assert(
    !run.notices.some((text) => run.doneNotice && text.includes(run.doneNotice)),
    `${label}: success notice appeared on an all-failed run: ${JSON.stringify(run.notices)}`
  );
  assert(run.mapSize === 0, `${label}: map is not empty (${run.mapSize})`);
  assert(run.fallbacksBlocked === true, `${label}: fallbacksBlocked is not true`);
  assert(log.length > 0 && log.every((entry) => entry.blanks === 0), `${label}: blank unit entered a request: ${JSON.stringify(log)}`);
  assert(
    log.every((entry) => entry.status === 429),
    `${label}: non-429 response in an all-failed run: ${JSON.stringify(log)}`
  );
}

async function startAiMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* keep raw */
      }
      requests.push({ url: req.url, body });
      if (!req.url.startsWith("/v1/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const lastUser = Array.isArray(body?.messages)
        ? String(body.messages[body.messages.length - 1]?.content || "")
        : "";
      // Answer in the AI protocol shape: every requested unit arrives wrapped in
      // <译泽 id="…"> (one per block, packed into one request since plan 177) and
      // the translation must come back inside the same block.
      const units = [];
      const unitRe = /<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g;
      let unitMatch;
      while ((unitMatch = unitRe.exec(lastUser)) !== null) {
        const tokens = (unitMatch[2].match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
        const translated = tokens ? `译文 ${tokens}` : "译文";
        units.push(`<译泽 id="${unitMatch[1]}">${translated}</译泽>`);
      }
      const content = units.length > 0 ? units.join("\n") : "译文";
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify({ id: "matrix", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ id: "matrix", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    clear: () => (requests.length = 0),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function readSampleFiles() {
  const manifestPath = path.join(SAMPLE_DIR, "manifest.json");
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  return manifest.files.map((entry) => ({
    name: entry.name,
    role: entry.role,
    content: fs.readFileSync(path.join(SAMPLE_DIR, entry.name), "utf8"),
  }));
}

function seedVault(base) {
  const vault = path.join(base, "vault");
  const pluginDir = path.join(vault, ".obsidian", "plugins", PLUGIN_ID);
  fs.mkdirSync(pluginDir, { recursive: true });
  const write = (rel, content) => {
    const full = path.join(vault, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };
  write("matrix-mixed.md", MIXED_NOTE);
  write("matrix-variant.md", VARIANT_NOTE);
  write("matrix-mixed-en-target.md", EN_TARGET_NOTE);
  write("matrix-loopback.md", LOOPBACK_NOTE);
  write("matrix-selection.md", SELECTION_NOTE);
  write("matrix-mixed-long.md", LONG_NOTE);
  write("matrix-callout-blank.md", CALLOUT_BLANK_NOTE);
  write("matrix-callout-blank-all-failed.md", CALLOUT_BLANK_ALL_FAILED_NOTE);
  write("matrix-blank-quote.md", BLANK_QUOTE_NOTE);
  write("matrix-inline-math.md", INLINE_MATH_NOTE);
  write("matrix-pack-split.md", PACKED_SPLIT_NOTE);
  write("guide-01.md", fs.readFileSync(GUIDE_01_PATH, "utf8"));
  write("guide-01-fail.md", GUIDE_01_ALL_FAILED_NOTE);
  write("matrix-folder/mixed.md", FOLDER_MIXED_NOTE);
  write("matrix-folder/bilingual.md", FOLDER_BILINGUAL_NOTE);
  for (const sample of readSampleFiles()) {
    // A generated *.bilingual.md name is excluded from batch sources by
    // isGeneratedOutput(); seed the real mixed loopback sample under a plain name.
    const seededName = sample.name === "季度报告摘要.bilingual.md" ? "季度报告摘要-回环.md" : sample.name;
    write(`matrix-folder/${seededName}`, sample.content);
  }
  fs.writeFileSync(path.join(pluginDir, "main.js"), fs.readFileSync(path.join(ROOT, "main.js")));
  fs.writeFileSync(path.join(pluginDir, "manifest.json"), fs.readFileSync(path.join(ROOT, "manifest.json")));
  fs.writeFileSync(path.join(pluginDir, "styles.css"), fs.readFileSync(path.join(ROOT, "styles.css")));
  fs.writeFileSync(path.join(vault, ".obsidian", "community-plugins.json"), JSON.stringify([PLUGIN_ID]), "utf8");
  fs.writeFileSync(path.join(vault, ".obsidian", "app.json"), JSON.stringify({ legacyEditor: false }), "utf8");
  const registry = path.join(base, "home", ".config", "obsidian");
  fs.mkdirSync(registry, { recursive: true });
  const vaultId = Buffer.from(vault).toString("hex").slice(0, 16);
  fs.writeFileSync(
    path.join(registry, "obsidian.json"),
    JSON.stringify({ vaults: { [vaultId]: { path: vault, ts: Date.now(), open: true } } }),
    "utf8"
  );
  return vault;
}

async function launchObsidian(bin, base, proxyUrl) {
  const child = spawn(
    bin,
    [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--proxy-server=${proxyUrl}`,
      "--ignore-certificate-errors",
    ],
    {
      env: {
        ...process.env,
        HOME: path.join(base, "home"),
        XDG_CONFIG_HOME: path.join(base, "home", ".config"),
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    }
  );
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));
  return { child, log };
}

async function waitForEndpoint(url, timeoutMs = 60000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${url}`);
}

/** Runs inside the Obsidian renderer. Translates a note in reading view and returns the evidence. */
async function translateReadingInPage(input) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const plugin = window.app.plugins.plugins["dualtran-translate"];
  await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
  await sleep(250);
  if (input.engine === "ai") {
    Object.assign(plugin.settings, {
      engine: "ai",
      targetLanguage: input.target,
      aiProvider: "openai",
      aiApiKey: "test-key",
      aiModel: "gpt-5",
      aiBaseUrl: `${input.aiOrigin}/v1`,
      aiReasoningDepth: "high",
      glossary: [],
    });
  } else {
    Object.assign(plugin.settings, {
      engine: "google",
      sourceLanguage: "auto",
      targetLanguage: input.target,
      glossary: [],
    });
  }
  await plugin.saveSettings();
  const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
  if (typeof input.cacheResetRaw === "string") {
    await window.app.vault.adapter.write(cachePath, input.cacheResetRaw);
    plugin.readingCache.entries.clear();
    plugin.readingCache.dirty = false;
    await plugin.readingCache.load();
  } else if (input.resetCache) {
    plugin.readingCache.entries.clear();
    plugin.readingCache.dirty = true;
    await plugin.readingCache.flush();
    plugin.readingCache.dirty = false;
  }
  const cacheSizeAfterReset = plugin.readingCache.size;
  const file = window.app.vault.getAbstractFileByPath(input.note);
  const sourceBefore = await window.app.vault.read(file);
  const leaf = window.app.workspace.getLeaf(true);
  await leaf.openFile(file);
  await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
  const renderDeadline = Date.now() + 10000;
  while (
    Date.now() < renderDeadline &&
    document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p").length === 0
  ) {
    await sleep(50);
  }
  await sleep(450);
  const priorNoticeDocument =
    typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
  priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
  await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
  // executeCommandById does not always await the editorCallback promise: wait
  // until the run has started (isTranslating) or already produced a map entry.
  const startWait = Date.now() + 2500;
  while (
    Date.now() < startWait &&
    !plugin.readingView.isTranslating &&
    plugin.readingView.mapSize === 0 &&
    document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-tr]").length === 0
  ) {
    await sleep(20);
  }
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && plugin.readingView.isTranslating) {
    await sleep(50);
  }
  if (input.settleAllTranslated) {
    // Success cells: the on-demand fallback fills rendered blocks whose text
    // differs from the plan key (callout list items, inline math, footnotes).
    const settleDeadline = Date.now() + 5000;
    while (
      Date.now() < settleDeadline &&
      document.querySelectorAll(
        ".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]:not([data-dualtran-tr])"
      ).length > 0
    ) {
      await sleep(50);
    }
  }
  await sleep(150);
  const blocks = Array.from(
    document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]")
  ).map((el) => ({
    source: el.textContent || "",
    translated: el.dataset.dualtranTr || null,
  }));
  const keyedBlocks = Array.from(
    document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-key]")
  ).map((el) => ({
    tag: el.tagName.toLowerCase(),
    className: typeof el.className === "string" ? el.className : "",
    source: el.textContent || "",
    translated: el.dataset.dualtranTr || null,
  }));
  const tableCells = Array.from(
    document.querySelectorAll(
      ".workspace-leaf.mod-active .markdown-preview-view th[data-dualtran-key], .workspace-leaf.mod-active .markdown-preview-view td[data-dualtran-key]"
    )
  ).map((el) => ({
    tag: el.tagName.toLowerCase(),
    source: el.textContent || "",
    translated: el.dataset.dualtranTr || null,
  }));
  const calloutBlocks = Array.from(
    document.querySelectorAll(
      ".workspace-leaf.mod-active .markdown-preview-view .callout-content p[data-dualtran-key], .workspace-leaf.mod-active .markdown-preview-view .callout-content li[data-dualtran-key]"
    )
  ).map((el) => ({
    tag: el.tagName.toLowerCase(),
    source: el.textContent || "",
    translated: el.dataset.dualtranTr || null,
  }));
  const mapEntries = Array.from(plugin.readingView.map.entries()).map(([key, value]) => ({ key, value }));
  const mapSize = plugin.readingView.mapSize;
  const lastGoogleStats = plugin.bridge.lastGoogleStats ? { ...plugin.bridge.lastGoogleStats } : null;
  const fallbacksBlocked = plugin.readingView.fallbacksBlocked === true;
  const cacheDirty = plugin.readingCache.dirty === true;
  let cache = null;
  try {
    cache = JSON.parse(await window.app.vault.adapter.read(cachePath));
  } catch {
    cache = null;
  }
  const sourceUnchanged = sourceBefore === (await window.app.vault.read(file));
  const viewMode = leaf.view.getMode ? leaf.view.getMode() : null;
  const noticeDocument =
    typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
  const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map((node) => node.textContent || "");
  const doneNotice = plugin.t("noticeReadingDone", { COUNT: 987654 }).replace("987654", "");
  const noticeErrorMarker = plugin.t("noticeError", { ERROR: "__NEVER__" }).split("__NEVER__")[0].trim();
  const noticePartialMarker = plugin.t("noticePartial", { FAILED: 987654 }).replace("987654", "");
  let restoredCount = 0;
  if (!input.keepActive) {
    await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
    await sleep(300);
    restoredCount = document.querySelectorAll("[data-dualtran-tr]").length;
  }
  return {
    blocks,
    keyedBlocks,
    tableCells,
    calloutBlocks,
    mapEntries,
    mapSize,
    lastGoogleStats,
    fallbacksBlocked,
    cacheDirty,
    cache,
    sourceUnchanged,
    restoredCount,
    cacheSizeAfterReset,
    viewMode,
    notices,
    doneNotice,
    noticeErrorMarker,
    noticePartialMarker,
  };
}

async function runMatrix() {
  const spec = JSON.parse(fs.readFileSync(MATRIX_PATH, "utf8"));
  assert(Array.isArray(spec.cells) && spec.cells.length === 17, "matrix.json must define 17 cells");
  assert(
    spec.cells.map((cell) => cell.row).join(",") ===
      Array.from({ length: 17 }, (_value, index) => index + 1).join(","),
    "matrix cells must be rows 1..17"
  );
  for (const cell of spec.cells) {
    assert(typeof cell.structure === "string" && cell.structure.length > 0, `matrix cell missing structure: ${cell.id}`);
  }
  const matrixIds = new Set(spec.cells.map((cell) => cell.id));
  assert(Array.isArray(spec.quick) && spec.quick.length === 4, "matrix.json must declare a 4-cell quick subset");
  for (const id of spec.quick) assert(matrixIds.has(id), `quick subset references unknown cell ${id}`);

  const args = process.argv.slice(2);
  const quick = args.includes("--quick") || process.env.DT_MATRIX_QUICK === "1";
  const onlyIds = args.filter((arg) => !arg.startsWith("--"));
  let selected = spec.cells;
  if (quick) selected = spec.cells.filter((cell) => spec.quick.includes(cell.id));
  if (onlyIds.length > 0) selected = spec.cells.filter((cell) => onlyIds.includes(cell.id));
  assert(selected.length > 0, `no matrix cells selected (args: ${args.join(" ")})`);
  for (const cell of selected) {
    assert(typeof CELLS[cell.id] === "function", `matrix cell has no implementation: ${cell.id}`);
  }

  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const bin = await ensureObsidian();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dualtran-obsidian-matrix-"));
  seedVault(base);
  const mock = await startAiMock();
  const proxy = await startMitmProxy();
  const { child, log } = await launchObsidian(bin, base, proxy.url);
  const poisoned = JSON.parse(fs.readFileSync(POISONED_CACHE, "utf8"));

  let browser;
  try {
    await waitForEndpoint(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
    const context = browser.contexts()[0];
    const pages = context.pages();
    assert(pages.length > 0, "Obsidian opened no window");
    const page = pages[0];

    const deadline = Date.now() + 60000;
    for (;;) {
      const state = await page.evaluate(() => ({
        loaded: !!(window.app && window.app.plugins && window.app.plugins.plugins["dualtran-translate"]),
        trust:
          Array.from(document.querySelectorAll(".modal button")).find((button) =>
            /trust|enable/i.test(button.textContent || "")
          )?.textContent || null,
      }));
      if (state.loaded) break;
      if (state.trust) {
        await page
          .getByRole("button", { name: new RegExp(state.trust.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") })
          .first()
          .click();
        await sleep(1500);
        continue;
      }
      if (Date.now() > deadline) throw new Error("the plugin never loaded (no trust prompt, no plugin)");
      await sleep(500);
    }
    await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.firstRunDone = true;
      plugin.settings.reviewPromptDone = true;
      plugin.settings.successCount = 0;
      plugin.settings.readingCopyButton = true;
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
      });
      await plugin.saveSettings();
    });
    await page.keyboard.press("Escape").catch(() => {});
    // Warm up Electron's network stack through the proxy before the cells: the
    // first proxied requestUrl call on a cold runner can exceed core's 15 s timeout.
    const warmupLogStart = proxy.log.length;
    await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await Promise.race([
        plugin.bridge.translateTexts(["Warmup sentence."]).catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 20000)),
      ]);
    });
    const warmupDeadline = Date.now() + 25000;
    while (Date.now() < warmupDeadline && proxy.log.length === warmupLogStart) {
      await sleep(100);
    }
    await sleep(300);

    const ctx = { page, proxy, mock, poisoned, spec };
    const results = [];
    for (const cell of selected) {
      const started = Date.now();
      proxy.setBehavior({
        delayMs: 0,
        rejectAbove: 0,
        rejectAll: false,
        rejectConnect: false,
        verbatim: false,
        rejectRequests: [],
      });
      try {
        const evidence = await CELLS[cell.id](ctx);
        const result = { id: cell.id, row: cell.row, ok: true, ms: Date.now() - started, ...evidence };
        results.push(result);
        fs.writeFileSync(path.join(ARTIFACTS, `${cell.id}.json`), JSON.stringify(result, null, 2));
        console.log(`[matrix] PASS row ${cell.row} ${cell.id} (${result.ms}ms)`);
      } catch (error) {
        const failure = {
          id: cell.id,
          row: cell.row,
          ok: false,
          ms: Date.now() - started,
          error: error instanceof Error ? error.stack || error.message : String(error),
        };
        fs.writeFileSync(path.join(ARTIFACTS, `${cell.id}.json`), JSON.stringify(failure, null, 2));
        console.error(`[matrix] FAIL row ${cell.row} ${cell.id}: ${failure.error}`);
        throw error;
      }
    }
    fs.writeFileSync(
      path.join(ARTIFACTS, "summary.json"),
      JSON.stringify({ quick, selected: selected.map((cell) => cell.id), results }, null, 2)
    );
    console.log(`\nMatrix E2E: ${selected.length}/${spec.cells.length} cell(s) passed (${quick ? "quick subset" : "full matrix"})`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    child.kill("SIGTERM");
    await sleep(1500);
    if (!child.killed) child.kill("SIGKILL");
    fs.writeFileSync(path.join(ARTIFACTS, "obsidian.log"), log.join("").slice(-20000));
    await mock.close();
    await proxy.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** Cell implementations. Each returns evidence saved under e2e-artifacts/matrix/. */
const CELLS = {
  // 1. Google reading, zh-CN, mixed B, clean, verbatim batch.
  async "google-reading-zhcn-mixed-clean"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
    });
    const log = proxy.log.slice(logStart);
    assert(run.cacheSizeAfterReset === 0, `cache was not reset: ${JSON.stringify(run)}`);
    assert(run.mapSize === 2, `expected 2 English translations in the map, got ${run.mapSize}: ${JSON.stringify({ viewMode: run.viewMode, notices: run.notices, blocks: run.blocks, stats: run.lastGoogleStats, log })}`);
    assert(
      !run.mapEntries.some((entry) => normalize(entry.value) === normalize(ZH_FOX)),
      `Chinese source leaked into the reading map: ${JSON.stringify(run.mapEntries)}`
    );
    const translated = run.blocks.filter((block) => block.translated !== null);
    assert(translated.length >= 2, `expected translated DOM blocks, got ${JSON.stringify(run.blocks)}`);
    for (const block of translated) {
      assert(
        normalize(block.translated) !== normalize(block.source),
        `semantic oracle: block translation repeats its source: ${JSON.stringify(block)}`
      );
    }
    assert(run.sourceUnchanged, "mixed reading run modified the source note");
    assert(run.restoredCount === 0, "mixed reading restore left attributes");
    assert(run.cache && run.cache.version === 2, `reading cache version is not 2: ${JSON.stringify(run.cache)}`);
    assert(!cacheHasVerbatim(run.cache, MIXED_SOURCES), `cache holds a verbatim value: ${JSON.stringify(run.cache)}`);
    assert(
      log.length >= 4 && log[0].items === 3 && log[0].status === 200 && log[0].tl === "zh-CN",
      `wire pattern did not start with the 3-unit verbatim batch: ${JSON.stringify(log)}`
    );
    assert(
      log.slice(1).every((entry) => entry.items === 1),
      `verbatim batch fallback was not unit by unit: ${JSON.stringify(log)}`
    );
    return { log, mapSize: run.mapSize, blocks: run.blocks, cache: run.cache };
  },

  // 2. Google whole-note, zh-CN, bilingual loopback (a plugin-produced *.bilingual.md translated again).
  async "google-whole-zhcn-bilingual-loopback"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(250);
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
        outputFolder: "",
        addBacklink: false,
      });
      await plugin.saveSettings();
      const sourceFile = window.app.vault.getAbstractFileByPath("matrix-loopback.md");
      const sourceBefore = await window.app.vault.read(sourceFile);
      await plugin.translateNoteToCopy(sourceBefore, sourceFile, {
        mode: "bilingual",
        targetLanguage: "zh-CN",
        translateFileName: false,
        addBacklink: false,
      });
      const firstFile = window.app.vault.getAbstractFileByPath("matrix-loopback.bilingual.md");
      const firstContent = firstFile ? await window.app.vault.read(firstFile) : "";
      await plugin.translateNoteToCopy(firstContent, firstFile, {
        mode: "bilingual",
        targetLanguage: "zh-CN",
        translateFileName: false,
        addBacklink: false,
      });
      const secondFile = window.app.vault.getAbstractFileByPath("matrix-loopback.bilingual.bilingual.md");
      const secondContent = secondFile ? await window.app.vault.read(secondFile) : "";
      const firstUnchanged = firstFile ? (await window.app.vault.read(firstFile)) === firstContent : false;
      const sourceUnchanged = sourceBefore === (await window.app.vault.read(sourceFile));
      let cache = null;
      try {
        cache = JSON.parse(
          await window.app.vault.adapter.read(
            `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`
          )
        );
      } catch {
        cache = null;
      }
      return {
        firstExists: !!firstFile,
        secondExists: !!secondFile,
        firstContent,
        secondContent,
        sourceUnchanged,
        firstUnchanged,
        cache,
      };
    });
    const log = proxy.log.slice(logStart);
    assert(run.firstExists, "first whole-note output was not created");
    assert(run.secondExists, "loopback output (bilingual.bilingual.md) was not created");
    assert(run.sourceUnchanged && run.firstUnchanged, "whole-note loopback modified a source file");
    assert(run.firstContent.includes(EN_FOX), "first bilingual output lost the English source");
    assert(run.firstContent.includes("译文"), "first bilingual output has no English translation");
    assert(run.firstContent.includes(ZH_FOX), "first bilingual output lost the Chinese paragraph");
    assert(run.secondContent.includes("译文"), "loopback output has no English translation");
    assert(run.secondContent.includes(ZH_FOX), "loopback output lost the Chinese paragraph");
    assert(
      !run.secondContent.includes(`${EN_FOX}\n\n${EN_FOX}`),
      "loopback output repeated the English source as its own translation"
    );
    assert(!cacheHasVerbatim(run.cache, [EN_FOX, ZH_FOX]), `loopback cache is poisoned: ${JSON.stringify(run.cache)}`);
    assert(
      log.some((entry) => entry.items === 2) && log.some((entry) => entry.items === 4),
      `expected 2-unit and 4-unit batches in the loopback wire log: ${JSON.stringify(log)}`
    );
    return { log, first: run.firstContent.slice(0, 400), second: run.secondContent.slice(0, 500) };
  },

  // 3. Google reading, zh-TW, variant script conversion (电话 -> 電話).
  async "google-reading-zhtw-variant"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-variant.md",
      target: "zh-TW",
      engine: "google",
      resetCache: true,
    });
    const log = proxy.log.slice(logStart);
    assert(log.length >= 1, "variant reading run sent no request");
    assert(
      log[0].items === 2 && log[0].tl === "zh-TW" && log[0].status === 200,
      `expected one 2-unit zh-TW request, got ${JSON.stringify(log)}`
    );
    const values = run.mapEntries.map((entry) => entry.value);
    assert(values.includes("電話"), `電話 conversion missing from map: ${JSON.stringify(values)}`);
    assert(values.includes("我的電話壞了。"), `我的電話壞了。 conversion missing from map: ${JSON.stringify(values)}`);
    assert(run.mapSize === 2, `expected 2 variant conversions, got ${run.mapSize}`);
    assert(
      !values.some((value) => normalize(value) === normalize("电话") || normalize(value) === normalize("我的电话坏了。")),
      `map kept the Simplified source: ${JSON.stringify(values)}`
    );
    assert(run.sourceUnchanged, "variant reading run modified the source note");
    assert(run.cache && run.cache.version === 2, `variant cache version is not 2: ${JSON.stringify(run.cache)}`);
    assert(!cacheHasVerbatim(run.cache, VARIANT_SOURCES), "variant cache holds a verbatim source value");
    return { log, mapSize: run.mapSize, values };
  },

  // 4. Google reading, zh-CN, mixed B with a real v1 poisoned cache.
  async "google-reading-zhcn-mixed-poisoned-v1"({ page, proxy, poisoned }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed.md",
      target: "zh-CN",
      engine: "google",
      cacheResetRaw: JSON.stringify(poisoned.payload),
    });
    const log = proxy.log.slice(logStart);
    assert(run.cacheSizeAfterReset === 0, `v1 poisoned cache was not discarded on load: size=${run.cacheSizeAfterReset}`);
    assert(run.mapSize === 2, `poisoned-cache run did not retranslate the 2 English units: ${run.mapSize}`);
    assert(
      log.length === 0 || (log[0].items === 3 && log[0].tl === "zh-CN"),
      `unexpected poisoned-cache wire pattern: ${JSON.stringify(log)}`
    );
    const translated = run.blocks.filter((block) => block.translated !== null);
    assert(translated.length >= 2, "poisoned-cache run left no translated DOM blocks");
    for (const block of translated) {
      assert(
        normalize(block.translated) !== normalize(block.source),
        `poisoned-cache run surfaced a verbatim block: ${JSON.stringify(block)}`
      );
    }
    assert(run.sourceUnchanged && run.restoredCount === 0, "poisoned-cache run left state behind");
    assert(run.cache && run.cache.version === 2, `poisoned-cache run persisted version ${run.cache?.version}`);
    assert(!cacheHasVerbatim(run.cache, MIXED_SOURCES), `poisoned-cache run persisted a verbatim value: ${JSON.stringify(run.cache)}`);
    assert(
      Object.keys(run.cache.entries || {}).length === 2,
      `expected exactly 2 clean persisted entries, got ${JSON.stringify(run.cache.entries)}`
    );
    return { log, cacheSizeAfterReset: run.cacheSizeAfterReset, cache: run.cache };
  },

  // 5. Google reading, en, mixed zh+en: Chinese translated, English passthrough.
  async "google-reading-en-mixed"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed-en-target.md",
      target: "en",
      engine: "google",
      resetCache: true,
    });
    const log = proxy.log.slice(logStart);
    assert(log.length >= 2 && log[0].items === 2 && log[0].tl === "en", `expected a 2-unit en batch, got ${JSON.stringify(log)}`);
    assert(run.mapSize === 1, `expected only the Chinese paragraph translated, map size ${run.mapSize}: ${JSON.stringify(run.mapEntries)}`);
    const value = run.mapEntries[0]?.value || "";
    assert(normalize(value) !== normalize(ZH_FOX), `Chinese paragraph came back verbatim: ${JSON.stringify(value)}`);
    assert(/[A-Za-z]/.test(value), `Chinese paragraph not translated to Latin target text: ${JSON.stringify(value)}`);
    const translated = run.blocks.filter((block) => block.translated !== null);
    assert(translated.length >= 1, "no rendered translation for the Chinese paragraph");
    for (const block of translated) {
      assert(
        normalize(block.translated) !== normalize(block.source),
        `semantic oracle: block repeats its source: ${JSON.stringify(block)}`
      );
    }
    assert(
      !run.blocks.some((block) => block.translated !== null && normalize(block.translated) === normalize(EN_FOX)),
      "English paragraph was surfaced as its own translation instead of passing through"
    );
    assert(run.sourceUnchanged && run.restoredCount === 0, "en-target reading run left state");
    assert(run.cache && run.cache.version === 2, `en-target cache version is not 2`);
    assert(!cacheHasVerbatim(run.cache, [ZH_FOX, EN_FOX]), `en-target cache holds a verbatim value: ${JSON.stringify(run.cache)}`);
    return { log, mapSize: run.mapSize, value };
  },

  // 6. Google batch, zh-CN, folder with mixed B + bilingual D + sampled MultiLang-100 notes.
  async "google-batch-zhcn-folder-mixed-bilingual"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const samples = readSampleFiles();
    const sampleSources = samples.map((sample) => {
      const seededName = sample.name === "季度报告摘要.bilingual.md" ? "季度报告摘要-回环.md" : sample.name;
      return `matrix-folder/${seededName}`;
    });
    const expectedSources = ["matrix-folder/mixed.md", "matrix-folder/bilingual.md", ...sampleSources];
    const expectedOutputs = expectedSources.map((source) => source.replace(/\.md$/i, ".bilingual.md"));
    const logStart = proxy.log.length;
    const run = await page.evaluate(
      async ({ expectedOutputs }) => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const plugin = window.app.plugins.plugins["dualtran-translate"];
        await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
        await sleep(200);
        Object.assign(plugin.settings, {
          engine: "google",
          sourceLanguage: "auto",
          targetLanguage: "zh-CN",
          glossary: [],
          batchConcurrency: 2,
          outputFolder: "",
          addBacklink: false,
        });
        await plugin.saveSettings();
        const sources = window.app.vault
          .getMarkdownFiles()
          .map((file) => file.path)
          .filter((path) => path.startsWith("matrix-folder/"))
          .filter((path) => !path.endsWith(".bilingual.md") && !/ \(\d+\)\.md$/.test(path));
        const before = {};
        for (const path of sources) {
          const file = window.app.vault.getAbstractFileByPath(path);
          if (file) before[path] = await window.app.vault.read(file);
        }
        await plugin.startBatch({
          folder: "matrix-folder",
          recursive: false,
          mode: "bilingual",
          targetLanguage: "zh-CN",
          skipExisting: true,
          limit: 20,
        });
        const contents = {};
        for (const output of expectedOutputs) {
          const file = window.app.vault.getAbstractFileByPath(output);
          contents[output] = file ? await window.app.vault.read(file) : null;
        }
        let sourcesUnchanged = true;
        for (const [path, text] of Object.entries(before)) {
          const file = window.app.vault.getAbstractFileByPath(path);
          if (!file || (await window.app.vault.read(file)) !== text) sourcesUnchanged = false;
        }
        return {
          contents,
          sourcesUnchanged,
          sourceCount: sources.length,
          batchRunning: plugin.batchRunning,
          batchState: !!plugin.batchState,
        };
      },
      { expectedOutputs }
    );
    const log = proxy.log.slice(logStart);
    for (const output of expectedOutputs) {
      assert(run.contents[output] !== null, `batch did not create ${output}`);
    }
    assert(run.sourcesUnchanged, "batch modified a source note");
    assert(run.sourceCount === expectedSources.length, `batch folder source count differs: ${run.sourceCount}`);
    assert(!run.batchRunning && !run.batchState, "batch state was not cleared after a successful run");
    assert(run.contents["matrix-folder/mixed.bilingual.md"].includes("译文"), "batch mixed output has no translation");
    assert(
      run.contents["matrix-folder/mixed.bilingual.md"].includes(FOLDER_MIXED_SOURCES[2]),
      "batch mixed output lost the Chinese paragraph"
    );
    assert(run.contents["matrix-folder/bilingual.bilingual.md"].includes("译文"), "batch bilingual output has no translation");
    assert(
      run.contents["matrix-folder/bilingual.bilingual.md"].includes(FOLDER_BILINGUAL_ZH),
      "batch bilingual output lost the Chinese paragraph"
    );
    const sampleOutput = run.contents["matrix-folder/52-pl-terms.bilingual.md"];
    assert(sampleOutput.includes("译文"), "batch failed to translate the sampled MultiLang-100 note");
    assert(log.length >= expectedOutputs.length, `batch sent too few requests: ${log.length}`);
    return { log, outputs: expectedOutputs, sampleFiles: samples.map((sample) => sample.name) };
  },

  // 7. Google selection replace, zh-CN, mixed note (selection inside a mixed note).
  async "google-selection-replace-zhcn-mixed"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const run = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("matrix-selection.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      view.editor.focus();
      const activeDeadline = Date.now() + 3000;
      while (
        Date.now() < activeDeadline &&
        window.app.workspace.activeEditor?.file?.path !== "matrix-selection.md"
      ) {
        await sleep(50);
      }
      view.editor.focus();
      const fox = view.editor.getLine(1);
      view.editor.setSelection({ line: 1, ch: 0 }, { line: 1, ch: fox.length });
      await sleep(100);
      await window.app.commands.executeCommandById("dualtran-translate:translate-selection-replace");
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !view.editor.getValue().includes("译文")) {
        await sleep(100);
      }
      await sleep(100);
      return { before, value: view.editor.getValue(), source: file.path };
    });
    const log = proxy.log.slice(logStart);
    assert(run.value.includes("译文"), `selection replace did not translate the selection: ${JSON.stringify(run.value)}`);
    const lines = run.value.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    assert(lines[0] === "Keep this line.", `selection replace changed the untouched first line: ${JSON.stringify(lines)}`);
    assert(lines[1] === "译文", `selection replace produced the wrong translated line: ${JSON.stringify(lines)}`);
    assert(lines[2] === SELECTION_ZH, `selection replace changed the Chinese line: ${JSON.stringify(lines)}`);
    assert(log.length === 1 && log[0].items === 1 && log[0].tl === "zh-CN", `selection replace wire pattern changed: ${JSON.stringify(log)}`);
    return { log, lines };
  },

  // 8. Google reading, zh-CN, B mixed long note with verbatim batch echo + injected 429 shrink.
  async "google-reading-zhcn-mixed-verbatim-429"({ page, proxy }) {
    const logStart = proxy.log.length;
    // Chunk 1: 20 units (16 EN + 4 ZH) echoed verbatim then retried unit by unit
    // (1 + 20 requests). Chunk 2: the 2-unit EN batch hits an injected 429
    // (request #22) and shrinks to 1 + 1.
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [logStart + 22] });
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed-long.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
    });
    const log = proxy.log.slice(logStart);
    assert(run.mapSize === 18, `expected 18 English translations, got map size ${run.mapSize}`);
    assert(run.lastGoogleStats, "missing bridge stats after the 429 run");
    assert(
      run.lastGoogleStats.failedUnits === 0 && run.lastGoogleStats.retryableFailures === 1 && run.lastGoogleStats.retries === 2,
      `429 shrink stats unexpected: ${JSON.stringify(run.lastGoogleStats)}`
    );
    assert(log.length >= 5 && log[0].items === 20 && log[0].status === 200, `chunk1 was not a 20-unit echo: ${JSON.stringify(log.slice(0, 4))}`);
    const failedIndex = log.findIndex((entry) => entry.status === 429);
    assert(failedIndex > 0, `no injected 429 request was observed: ${JSON.stringify(log.map((e) => [e.items, e.status]))}`);
    assert(log[failedIndex].items === 2, `429 did not hit the 2-unit tail chunk: ${JSON.stringify(log[failedIndex])}`);
    assert(
      log.slice(failedIndex + 1).every((entry) => entry.items === 1 && entry.status === 200),
      `shrink retry did not run as two 1-unit requests: ${JSON.stringify(log.slice(failedIndex))}`
    );
    assert(run.sourceUnchanged && run.restoredCount === 0, "long mixed run left state behind");
    assert(run.cache && run.cache.version === 2, `long mixed cache version is not 2: ${JSON.stringify(run.cache)}`);
    assert(!cacheHasVerbatim(run.cache, LONG_NOTE_PARTS), "long mixed cache holds a verbatim value");
    const translated = run.blocks.filter((block) => block.translated !== null);
    for (const block of translated) {
      assert(
        normalize(block.translated) !== normalize(block.source),
        `long mixed run surfaced a verbatim DOM block: ${JSON.stringify(block)}`
      );
    }
    return { log: log.map((entry) => ({ items: entry.items, status: entry.status })), stats: run.lastGoogleStats, mapSize: run.mapSize };
  },

  // 9. AI mock reading, zh-CN, mixed B: one packed request carries all 3 units.
  async "ai-reading-zhcn-mixed"({ page, proxy, mock }) {
    proxy.setBehavior({ verbatim: false, rejectAbove: 0, rejectRequests: [] });
    mock.clear();
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed.md",
      target: "zh-CN",
      engine: "ai",
      aiOrigin: mock.origin,
      resetCache: true,
    });
    const googleLog = proxy.log.slice(logStart);
    const chatRequests = mock.requests.filter((entry) => entry.url.startsWith("/v1/chat/completions"));
    assert(googleLog.length === 0, `AI path touched Google: ${JSON.stringify(googleLog)}`);
    assert(chatRequests.length === 1, `expected ONE packed AI request, got ${chatRequests.length}`);
    const userMessages = chatRequests.map((entry) => {
      const messages = Array.isArray(entry.body?.messages) ? entry.body.messages : [];
      return String(messages[messages.length - 1]?.content || "");
    });
    assert(
      userMessages.every((unit) => /^<译泽\s+id="[^"]+">[\s\S]*<\/译泽>(\n<译泽\s+id="[^"]+">[\s\S]*<\/译泽>)*$/.test(unit)),
      `AI request did not carry the <译泽> XML units: ${JSON.stringify(userMessages)}`
    );
    const units = userMessages.flatMap((message) =>
      [...message.matchAll(/<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g)].map((match) => match[2])
    );
    const unitIds = userMessages.flatMap((message) =>
      [...message.matchAll(/<译泽\s+id="([^"]+)">/g)].map((match) => match[1])
    );
    assert(units.length === 3, `packed request must carry the 3 blocks: ${JSON.stringify(userMessages)}`);
    assert(new Set(unitIds).size === unitIds.length, `packed request repeated a unit id: ${JSON.stringify(unitIds)}`);
    assert(
      JSON.stringify([...units].sort()) === JSON.stringify([...MIXED_SOURCES].sort()),
      `AI request did not carry the 3 blocks: ${JSON.stringify(units)}`
    );
    assert(run.mapSize === 3, `AI reading map is incomplete: ${run.mapSize}`);
    const sourceSet = new Set(MIXED_SOURCES.map(normalize));
    for (const entry of run.mapEntries) {
      assert(!sourceSet.has(normalize(entry.value)), `AI map holds a verbatim source: ${JSON.stringify(entry)}`);
    }
    assert(run.sourceUnchanged && run.restoredCount === 0, "AI reading run left state behind");
    assert(run.cache && run.cache.version === 2, `AI reading cache version is not 2: ${JSON.stringify(run.cache)}`);
    assert(!cacheHasVerbatim(run.cache, MIXED_SOURCES), `AI reading cache holds a verbatim value: ${JSON.stringify(run.cache)}`);
    return { chatRequests: chatRequests.length, mapSize: run.mapSize, cache: run.cache };
  },

  // 10. Google copy, zh-CN, mixed B: copied translation != source and equals the DOM attribute.
  async "google-copy-zhcn-mixed"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [] });
    const logStart = proxy.log.length;
    const reading = await page.evaluate(translateReadingInPage, {
      note: "matrix-mixed.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
      keepActive: true,
    });
    assert(reading.mapSize === 2, `copy cell reading map is incomplete: ${reading.mapSize}`);
    const requestsAfterReading = proxy.log.length;
    const copy = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.readingCopyButton = true;
      await plugin.saveSettings();
      plugin.refreshReadingCopy();
      const blocks = Array.from(
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]")
      );
      const block = blocks.find((el) => (el.textContent || "").trim() === "DualTran Test") || blocks[0];
      if (!block) return { found: false };
      const expected = block.dataset.dualtranTr || "";
      const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      let copied = null;
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text) => { copied = text; } },
        });
      } catch {
        /* fall through to execCommand */
      }
      const originalExec = document.execCommand.bind(document);
      try {
        document.execCommand = (command) => {
          if (command === "copy") {
            const active = document.activeElement;
            if (active && "value" in active) copied = String(active.value);
            return true;
          }
          return originalExec(command);
        };
      } catch {
        /* native path */
      }
      block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await sleep(80);
      const button = document.querySelector(".dualtran-reading-copy.is-visible");
      if (button) button.click();
      await sleep(150);
      const hiddenAfterClick = !document.querySelector(".dualtran-reading-copy.is-visible");
      try {
        if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
        else delete navigator.clipboard;
      } catch {
        /* leave the stub in place */
      }
      let readBack = null;
      try {
        readBack = (await navigator.clipboard?.readText?.()) ?? null;
      } catch {
        /* clipboard readback unavailable */
      }
      return { found: true, expected, copied: copied ?? readBack, hiddenAfterClick, source: (block.textContent || "").trim() };
    });
    assert(copy.found, "copy cell found no translated block");
    assert(copy.copied === copy.expected, `copy button copied the wrong text: ${JSON.stringify(copy)}`);
    assert(normalize(copy.copied) !== normalize("DualTran Test"), `copy cell copied the source verbatim: ${JSON.stringify(copy)}`);
    assert(copy.hiddenAfterClick, "copy button did not hide after copying");
    assert(proxy.log.length === requestsAfterReading, `copy triggered ${proxy.log.length - requestsAfterReading} extra request(s)`);
    const cleanup = await page.evaluate(async () => {
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      return document.querySelectorAll("[data-dualtran-tr]").length;
    });
    assert(cleanup === 0, `copy cell restore left ${cleanup} attribute(s)`);
    return {
      copied: copy.copied,
      expected: copy.expected,
      requestsDuringCopy: proxy.log.length - requestsAfterReading,
      readingRequests: requestsAfterReading - logStart,
    };
  },

  // 11. Structure × reading × zh-CN × clean: callout with blank `>` and `>   ` lines.
  async "google-reading-callout-blank-zhcn-clean"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [], rejectAll: false, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-callout-blank.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
      settleAllTranslated: true,
    });
    const log = proxy.log.slice(logStart);
    assert(log.length > 0, "callout-blank cell sent no request");
    assert(log.every((entry) => entry.blanks === 0), `a blank unit entered a request: ${JSON.stringify(log)}`);
    assert(
      log[0].items === 6 && log[0].status === 200 && log[0].tl === "zh-CN",
      `callout-blank first request must carry the 6 non-blank units: ${JSON.stringify(log)}`
    );
    assert(run.mapSize >= 6, `callout-blank map is incomplete: ${run.mapSize}`);
    assert(run.calloutBlocks.length >= 4, `callout-blank callout body missing: ${JSON.stringify(run.calloutBlocks)}`);
    for (const block of run.calloutBlocks) {
      assert(block.translated, `callout body block untranslated: ${JSON.stringify(block)}`);
      assert(
        normalize(block.translated) !== normalize(block.source),
        `callout body translation repeats source: ${JSON.stringify(block)}`
      );
    }
    assertEveryKeyedBlockTranslated(run, "callout-blank");
    assert(run.sourceUnchanged, "callout-blank modified the source note");
    assert(run.restoredCount === 0, "callout-blank restore left attributes");
    assert(run.cache && run.cache.version === 2, "callout-blank cache version is not 2");
    assertQuietNotices(run, "callout-blank");
    return { log, mapSize: run.mapSize, calloutBlocks: run.calloutBlocks, keyedBlocks: run.keyedBlocks };
  },

  // 12. Structure × reading × zh-CN × all-failed (rejectAll 429): DUAA-102 D2 / DUAA-103.
  async "google-reading-callout-blank-zhcn-all-failed"({ page, proxy }) {
    proxy.setBehavior({ verbatim: false, rejectAbove: 0, rejectRequests: [], rejectAll: true, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-callout-blank-all-failed.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
    });
    const settleLogLength = proxy.log.length;
    await sleep(1200);
    assert(
      proxy.log.length === settleLogLength,
      `callout-blank all-failed issued ${proxy.log.length - settleLogLength} per-block request(s) after settle`
    );
    const log = proxy.log.slice(logStart);
    await assertAllFailedRun(run, log, proxy, "callout-blank all-failed");
    assert(run.cacheDirty === false, "all-failed run dirtied the reading cache");
    assert(cacheEntryCount(run.cache) === 0, `all-failed run persisted cache entries: ${JSON.stringify(run.cache)}`);
    assert(run.sourceUnchanged, "all-failed run modified the source note");
    assert(run.restoredCount === 0, "all-failed restore left attributes");
    return { log, mapSize: run.mapSize, notices: run.notices, fallbacksBlocked: run.fallbacksBlocked, cache: run.cache };
  },

  // 13. Frozen user note GuideTest/01-table-callout.md × reading × deterministic mock.
  async "google-reading-guide-01-mock"({ page, proxy }) {
    const sha = crypto.createHash("sha256").update(fs.readFileSync(GUIDE_01_PATH)).digest("hex");
    assert(sha === GUIDE_01_SHA256, `frozen guide-01 sha drifted: ${sha}`);
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [], rejectAll: false, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "guide-01.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
      settleAllTranslated: true,
    });
    const log = proxy.log.slice(logStart);
    assert(log.length >= 2, `guide-01 sent too few requests: ${JSON.stringify(log)}`);
    assert(log.every((entry) => entry.blanks === 0), `guide-01 blank unit entered a request: ${JSON.stringify(log)}`);
    assert(
      log.some((entry) => entry.items === 20 && entry.status === 200),
      `guide-01 chunk 1 must carry 20 non-blank units: ${JSON.stringify(log)}`
    );
    assert(
      log.some((entry) => entry.items === 12 && entry.status === 200),
      `guide-01 chunk 2 must carry 12 non-blank units (one blank filtered): ${JSON.stringify(log)}`
    );
    assert(run.tableCells.length === 15, `guide-01 rendered ${run.tableCells.length} keyed table cells, expected 15`);
    for (const cell of run.tableCells) {
      assert(cell.translated, `guide-01 table cell untranslated: ${JSON.stringify(cell)}`);
      assert(
        normalize(cell.translated) !== normalize(cell.source),
        `guide-01 table cell translation repeats source: ${JSON.stringify(cell)}`
      );
    }
    assert(run.calloutBlocks.length >= 4, `guide-01 callout blocks missing: ${JSON.stringify(run.calloutBlocks)}`);
    for (const block of run.calloutBlocks) {
      assert(block.translated, `guide-01 callout block untranslated: ${JSON.stringify(block)}`);
    }
    assertEveryKeyedBlockTranslated(run, "guide-01");
    assert(run.sourceUnchanged, "guide-01 modified the source note");
    assert(run.restoredCount === 0, "guide-01 restore left attributes");
    assert(run.cache && run.cache.version === 2, "guide-01 cache version is not 2");
    assert(
      !cacheHasVerbatim(run.cache, run.keyedBlocks.map((block) => block.source)),
      `guide-01 cache holds a verbatim value: ${JSON.stringify(run.cache)}`
    );
    assertQuietNotices(run, "guide-01");
    return { log, mapSize: run.mapSize, tableCells: run.tableCells, calloutBlocks: run.calloutBlocks, blocks: run.blocks };
  },

  // 14. Frozen GuideTest/01 × reading × all-failed (rejectAll 429).
  async "google-reading-guide-01-all-failed"({ page, proxy }) {
    proxy.setBehavior({ verbatim: false, rejectAbove: 0, rejectRequests: [], rejectAll: true, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "guide-01-fail.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
    });
    const settleLogLength = proxy.log.length;
    await sleep(1200);
    assert(
      proxy.log.length === settleLogLength,
      `guide-01 all-failed issued ${proxy.log.length - settleLogLength} per-block request(s) after settle`
    );
    const log = proxy.log.slice(logStart);
    await assertAllFailedRun(run, log, proxy, "guide-01 all-failed");
    assert(run.cacheDirty === false, "guide-01 all-failed dirtied the reading cache");
    assert(cacheEntryCount(run.cache) === 0, `guide-01 all-failed persisted cache entries: ${JSON.stringify(run.cache)}`);
    assert(run.sourceUnchanged, "guide-01 all-failed modified the source note");
    assert(run.restoredCount === 0, "guide-01 all-failed restore left attributes");
    return { log, mapSize: run.mapSize, notices: run.notices, fallbacksBlocked: run.fallbacksBlocked, cache: run.cache };
  },

  // 15. Structure × reading × zh-CN: inline math paragraph + display math block.
  async "google-reading-inline-math-zhcn"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [], rejectAll: false, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-inline-math.md",
      target: "zh-CN",
      engine: "google",
      resetCache: true,
      settleAllTranslated: true,
    });
    const log = proxy.log.slice(logStart);
    assert(log.length >= 1 && log.every((entry) => entry.blanks === 0), `inline-math wire log unexpected: ${JSON.stringify(log)}`);
    assert(
      log[0].items === 3 && log[0].status === 200 && log[0].tl === "zh-CN",
      `inline-math first request must carry the 3 plan units: ${JSON.stringify(log)}`
    );
    const inlineBlock = run.blocks.find((block) => block.source.includes("lives inside a sentence"));
    assert(inlineBlock && inlineBlock.translated, `inline-math paragraph untranslated: ${JSON.stringify(run.blocks)}`);
    assert(
      normalize(inlineBlock.translated) !== normalize(inlineBlock.source),
      `inline-math translation repeats source: ${JSON.stringify(inlineBlock)}`
    );
    const closingBlock = run.blocks.find((block) => block.source.includes("Normal closing paragraph"));
    assert(closingBlock && closingBlock.translated, `inline-math closing paragraph untranslated: ${JSON.stringify(run.blocks)}`);
    assertEveryKeyedBlockTranslated(run, "inline-math");
    assert(run.mapSize >= 3, `inline-math map is incomplete: ${run.mapSize}`);
    assert(run.sourceUnchanged, "inline-math modified the source note");
    assert(run.restoredCount === 0, "inline-math restore left attributes");
    assertQuietNotices(run, "inline-math");
    return { log, mapSize: run.mapSize, blocks: run.blocks };
  },

  // 16. Structure × whole-note × zh-CN: blank `>` line inside a blockquote.
  async "google-whole-blank-quote-zhcn"({ page, proxy }) {
    proxy.setBehavior({ verbatim: true, rejectAbove: 0, rejectRequests: [], rejectAll: false, rejectConnect: false });
    const logStart = proxy.log.length;
    const run = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(250);
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
        outputFolder: "",
        addBacklink: false,
      });
      await plugin.saveSettings();
      const sourceFile = window.app.vault.getAbstractFileByPath("matrix-blank-quote.md");
      const sourceBefore = await window.app.vault.read(sourceFile);
      await plugin.translateNoteToCopy(sourceBefore, sourceFile, {
        mode: "bilingual",
        targetLanguage: "zh-CN",
        translateFileName: false,
        addBacklink: false,
      });
      const outFile = window.app.vault.getAbstractFileByPath("matrix-blank-quote.bilingual.md");
      const content = outFile ? await window.app.vault.read(outFile) : null;
      const sourceAfter = await window.app.vault.read(sourceFile);
      let cache = null;
      try {
        cache = JSON.parse(
          await window.app.vault.adapter.read(
            `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`
          )
        );
      } catch {
        cache = null;
      }
      return {
        exists: !!outFile,
        content,
        sourceUnchanged: sourceBefore === sourceAfter,
        cache,
      };
    });
    const log = proxy.log.slice(logStart);
    assert(run.exists && typeof run.content === "string", "blank-quote whole-note output missing");
    assert(run.sourceUnchanged, "blank-quote whole-note modified the source file");
    assert(log.length >= 1, "blank-quote whole-note sent no request");
    assert(log.every((entry) => entry.blanks === 0), `blank-quote blank unit entered a request: ${JSON.stringify(log)}`);
    assert(
      log[0].items === 5 && log[0].status === 200 && log[0].tl === "zh-CN",
      `blank-quote whole-note must send the 5 non-blank units: ${JSON.stringify(log)}`
    );
    const translationCount = (run.content.match(/译文/g) || []).length;
    assert(translationCount >= 5, `blank-quote output has ${translationCount} translations, expected >=5`);
    const blankQuoteLines = run.content.split("\n").filter((line) => line.trim() === ">").length;
    assert(blankQuoteLines === 1, `blank-quote output fabricated a translation for the empty '>' line (${blankQuoteLines} blank quote lines)`);
    return { log, translationCount, blankQuoteLines, content: run.content.slice(0, 600) };
  },

  // 17. AI packing split (plan 177): a note above the 6144-char fallback budget
  // must go out in two requests (34 + 11 units) with unique ids, a complete map
  // and no verbatim cache entries.
  async "ai-reading-pack-split"({ page, proxy, mock }) {
    proxy.setBehavior({ verbatim: false, rejectAbove: 0, rejectRequests: [] });
    mock.clear();
    const logStart = proxy.log.length;
    const run = await page.evaluate(translateReadingInPage, {
      note: "matrix-pack-split.md",
      target: "zh-CN",
      engine: "ai",
      aiOrigin: mock.origin,
      resetCache: true,
    });
    const googleLog = proxy.log.slice(logStart);
    const chatRequests = mock.requests.filter((entry) => entry.url.startsWith("/v1/chat/completions"));
    assert(googleLog.length === 0, `AI pack split touched Google: ${JSON.stringify(googleLog)}`);
    assert(
      chatRequests.length === 2,
      `a note above the 6144-char fallback budget must split into 2 requests, got ${chatRequests.length}`
    );
    const ids = [];
    const perRequest = [];
    for (const entry of chatRequests) {
      const messages = Array.isArray(entry.body?.messages) ? entry.body.messages : [];
      const user = String(messages[messages.length - 1]?.content || "");
      const found = [...user.matchAll(/<译泽\s+id="([^"]+)">[\s\S]*?<\/译泽>/g)].map((match) => match[1]);
      assert(found.length > 0, `packed request carried no unit: ${JSON.stringify(user.slice(0, 120))}`);
      assert(
        user.length <= 6144 + 200,
        `packed request exceeded the fallback budget: ${user.length} chars for ${found.length} units`
      );
      perRequest.push(found.length);
      ids.push(...found);
    }
    assert(
      perRequest.every((count) => count < PACKED_SPLIT_BLOCK_COUNT),
      `one request carried the whole note: ${JSON.stringify(perRequest)}`
    );
    assert(
      ids.length === PACKED_SPLIT_BLOCK_COUNT && new Set(ids).size === PACKED_SPLIT_BLOCK_COUNT,
      `unit ids across packs are not unique/complete: ${JSON.stringify({ total: ids.length, perRequest })}`
    );
    assert(run.mapSize === PACKED_SPLIT_BLOCK_COUNT, `AI split reading map is incomplete: ${run.mapSize}`);
    const sources = PACKED_SPLIT_NOTE.split("\n\n");
    const sourceSet = new Set(sources.map(normalize));
    for (const entry of run.mapEntries) {
      assert(!sourceSet.has(normalize(entry.value)), `AI split map holds a verbatim source: ${JSON.stringify(entry)}`);
    }
    assert(run.cache && run.cache.version === 2, `AI split cache version is not 2: ${JSON.stringify(run.cache)}`);
    assert(!cacheHasVerbatim(run.cache, sources), `AI split cache holds a verbatim value: ${JSON.stringify(run.cache)}`);
    assert(run.sourceUnchanged && run.restoredCount === 0, "AI split reading run left state behind");
    return { chatRequests: chatRequests.length, perRequest, mapSize: run.mapSize };
  },
};

runMatrix().catch((error) => {
  console.error("Obsidian matrix E2E failed:", error);
  process.exit(1);
});
