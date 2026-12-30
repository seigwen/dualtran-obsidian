/**
 * run.mjs — Obsidian plugin E2E in the real Obsidian desktop app.
 *
 * Launches the pinned Obsidian build (see install.mjs) with a throwaway HOME and
 * vault, loads the freshly built plugin, then drives it over CDP:
 *   • commands are registered by the plugin
 *   • Google translation replaces the selection (request intercepted over CDP)
 *   • AI translation hits a local OpenAI-compatible mock with the right body
 *   • a slow request shows the loading notice, and it disappears afterwards
 *   • a 401 leaves the note untouched and reports the error
 *
 * Linux needs a display: `xvfb-run -a npm run e2e`.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ensureObsidian } from "./install.mjs";
import { startMitmProxy } from "./mitm-proxy.mjs";
import { buildModelsDevFixture, E2E_FRESH_PROVIDER, E2E_STALE_PROVIDER } from "./models-dev-fixture.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const ARTIFACTS = path.join(ROOT, "e2e-artifacts");
const PLUGIN_ID = "dualtran-translate";
const DEBUG_PORT = Number(process.env.DT_OBSIDIAN_PORT || 9333);

const V05_NOTE = [
  "---",
  "title: V05 note",
  "description: A fixture",
  "tags: [test]",
  "---",
  "",
  "# Heading",
  "",
  "Hello world with `code` and [[Wiki]].",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "| A | B |",
  "| --- | --- |",
  "| 1 | 2 |",
  "",
].join("\n");

const READING_TABLE = [
  "| Term | Meaning |",
  "| --- | --- |",
  "| attention | focus |",
  "| token | unit |",
].join("\n");

const READING_NOTE = [
  "# Reading fixture",
  "",
  READING_TABLE,
  "",
  ...Array.from({ length: 30 }, (_, index) => `Paragraph ${index} has a unique sentence for the scroll test.`),
  "",
].join("\n\n");

const GOOGLE_FALLBACK_NOTE = Array.from(
  { length: 40 },
  (_, index) => `Fallback paragraph ${index} has a unique sentence for the rate limit test.`
).join("\n\n");

const PERF_NOTE = Array.from(
  { length: 1000 },
  (_, index) => `Perf paragraph ${index} has a unique sentence for the thousand block reading test.`
).join("\n\n");

const PERF_CANCEL_NOTE = Array.from(
  { length: 1000 },
  (_, index) => `Cancel paragraph ${index} has a unique sentence for the thousand block cancel test.`
).join("\n\n");

// A note above the 6144-char AI packing budget (plan 177): under the fallback
// budget the bridge splits it into two requests (35 + 5 blocks), which keeps a
// mid-run window for the incremental / cancel / re-entry scenarios — Obsidian's
// requestUrl buffers each response, so one packed request would arrive whole.
const PACKED_BLOCK_COUNT = 40;
const PACKED_LONG_NOTE = Array.from(
  { length: PACKED_BLOCK_COUNT },
  (_, index) =>
    `Packed paragraph ${index + 1} keeps a unique sentence so a mis-mapped block would be visible, and pads the note past the packing budget.`
).join("\n\n");

const REENTRANT_NOTE = PACKED_LONG_NOTE;

// DUAA-86 mixed-language fixture: two English paragraphs plus one zh-CN
// paragraph. A real Google batch detects the whole q as zh-CN and echoes it.
const MIXED_SOURCES = [
  "DualTran Test",
  "The quick brown fox jumps over the lazy dog.",
  "敏捷的棕色狐狸跳过了懒狗。",
];
const MIXED_NOTE = `${MIXED_SOURCES.join("\n\n")}\n`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startMock() {
  const requests = [];
  let ai = { status: 200, delayMs: 0, content: "译文", echoTokens: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* keep raw */
      }
      requests.push({ url: req.url, body, headers: req.headers });
      if (req.url.startsWith("/v1/chat/completions")) {
        if (ai.delayMs) await sleep(ai.delayMs);
        if (ai.status !== 200) {
          res.writeHead(ai.status, { "content-type": "application/json", "access-control-allow-origin": "*" });
          res.end(JSON.stringify({ error: { message: "mock 401 unauthorized" } }));
          return;
        }
        // The plugin consumes the AI SDK stream, not a JSON body: answer as SSE.
        const lastUser = Array.isArray(body?.messages)
          ? String(body.messages[body.messages.length - 1]?.content || "")
          : "";
        // The plugin sends one <译泽 id="…">…</译泽> block per unit (packed into
        // one request since plan 177) and reads the translations back out of the
        // same blocks: answer every requested block in that shape.
        const unitBlocks = [];
        const unitRe = /<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g;
        let unitMatch;
        while ((unitMatch = unitRe.exec(lastUser)) !== null) {
          const tokens = (unitMatch[2].match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
          const translated = ai.echoTokens && tokens ? `译文 ${tokens}` : ai.content;
          unitBlocks.push(`<译泽 id="${unitMatch[1]}">${translated}</译泽>`);
        }
        const content = unitBlocks.length > 0 ? unitBlocks.join("\n") : ai.content;
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        // The AI SDK needs a chunk carrying finish_reason before [DONE],
        // otherwise it throws "Response stream ended without a finish reason".
        res.write(
          `data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ id: "e2e", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    setAi: (next) => (ai = { ...ai, ...next }),
    clear: () => (requests.length = 0),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function seedVault(base) {
  const vault = path.join(base, "vault");
  const pluginDir = path.join(vault, ".obsidian", "plugins", PLUGIN_ID);
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(vault, "note.md"), "Hello world, this is a test note.\n", "utf8");
  fs.writeFileSync(path.join(vault, "v05-note.md"), V05_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v06-reading.md"), READING_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v07-incremental.md"), PACKED_LONG_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v08-callout.md"), [
      "# Callout fixture",
      "",
      "> [!note] Summary",
      "> First callout paragraph.",
      ">",
      "> Second callout paragraph.",
      ">",
      "> - First callout bullet.",
      "> - Second callout bullet.",
      "",
      "Normal paragraph outside.",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(vault, "v08-formula.md"), [
      "# Formula fixture",
      "",
      "The inline formula $E = mc^2$ lives inside a sentence and must still be translated.",
      "",
      "Normal closing paragraph.",
      "",
    ].join("\n"), "utf8");
  fs.writeFileSync(path.join(vault, "v07-cancel.md"), PACKED_LONG_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v09-google-429.md"), GOOGLE_FALLBACK_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v09-google-fail.md"), "Failure fixture paragraph one.\n", "utf8");
  fs.writeFileSync(
    path.join(vault, "v11-partial-fail.md"),
    "Partial failure paragraph one.\n\nPartial failure paragraph two.\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(vault, "v11-structured-fail.md"),
    [
      "# Structured failure fixture",
      "",
      "> [!note] Summary",
      "> Structured failure paragraph one.",
      ">",
      "> Structured failure paragraph two.",
      ">",
      "> - Structured failure bullet one.",
      "> - Structured failure bullet two.",
      "",
      "Structured failure outside paragraph.",
      "",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(path.join(vault, "v09-perf.md"), PERF_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v09-perf-cancel.md"), PERF_CANCEL_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v09-reentrant.md"), REENTRANT_NOTE, "utf8");
  fs.writeFileSync(path.join(vault, "v10-mixed.md"), MIXED_NOTE, "utf8");
  fs.writeFileSync(path.join(pluginDir, "main.js"), fs.readFileSync(path.join(ROOT, "main.js")));
  fs.writeFileSync(path.join(pluginDir, "manifest.json"), fs.readFileSync(path.join(ROOT, "manifest.json")));
  // Obsidian loads the plugin's styles.css from its folder; the e2e asserts the
  // spinner animation comes from there (plan 101).
  fs.writeFileSync(path.join(pluginDir, "styles.css"), fs.readFileSync(path.join(ROOT, "styles.css")));
  fs.writeFileSync(
    path.join(vault, ".obsidian", "community-plugins.json"),
    JSON.stringify([PLUGIN_ID]),
    "utf8"
  );
  fs.writeFileSync(
    path.join(vault, ".obsidian", "app.json"),
    JSON.stringify({ legacyEditor: false }),
    "utf8"
  );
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
      // The interceptor presents a self-signed cert; only the E2E trusts it.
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

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  fs.rmSync(ARTIFACTS, { recursive: true, force: true });
  fs.mkdirSync(ARTIFACTS, { recursive: true });

  const bin = await ensureObsidian();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dualtran-obsidian-e2e-"));
  seedVault(base);
  const mock = await startMock();
  const proxy = await startMitmProxy();
  const { child, log } = await launchObsidian(bin, base, proxy.url);

  let browser;
  try {
    await waitForEndpoint(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
    const context = browser.contexts()[0];
    const pages = context.pages();
    assert(pages.length > 0, "Obsidian opened no window");
    const page = pages[0];

    // The first open of a vault with community plugins may ask for trust. It
    // appears asynchronously, so poll: click it when present, bail out as soon
    // as the plugin is live (some builds skip the prompt entirely).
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
        await page.getByRole("button", { name: new RegExp(state.trust.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") }).first().click();
        await sleep(1500);
        continue;
      }
      if (Date.now() > deadline) throw new Error("the plugin never loaded (no trust prompt, no plugin)");
      await sleep(500);
    }

    // 1) commands registered
    const commands = await page.evaluate(() => Object.keys(window.app.commands.commands));
    const pluginCommands = commands.filter((id) => id.startsWith("dualtran-translate:"));
    assert(pluginCommands.length === 10, `expected 10 plugin commands, got ${pluginCommands.join(", ")}`);
    fs.writeFileSync(path.join(ARTIFACTS, "commands.json"), JSON.stringify(pluginCommands, null, 2));
    // Keep the review prompt out of the functional scenarios; it has its own probe below.
    await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.reviewPromptDone = true;
      plugin.settings.successCount = 0;
      await plugin.saveSettings();
    });

    // Warm up Electron's network stack through the proxy before the timed
    // assertions: the first proxied requestUrl call can take longer than the
    // core's 15 s timeout on a cold start (seen on the Linux runner).
    const warmup = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const started = Date.now();
      let outcome = null;
      try {
        outcome = await Promise.race([
          plugin.bridge.translateTexts(["Warmup sentence."]),
          new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 20000)),
        ]);
      } catch (error) {
        outcome = String(error);
      }
      return { ms: Date.now() - started, outcome };
    });
    fs.writeFileSync(path.join(ARTIFACTS, "warmup.json"), JSON.stringify(warmup, null, 2));

    // 1b) the whole-note command opens the v0.5 dialog (wiring smoke)
    const modalProbe = await page.evaluate(async () => {
      const file = window.app.vault.getAbstractFileByPath("v05-note.md");
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      leaf.view.editor.focus();
      await window.app.commands.executeCommandById("dualtran-translate:translate-note");
      await new Promise((resolve) => setTimeout(resolve, 500));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      let directError = null;
      try {
        plugin.translateNote(leaf.view.editor, window.app.vault.getAbstractFileByPath("v05-note.md"));
      } catch (error) {
        directError = String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      return {
        active: window.app.workspace.activeEditor?.file?.path || null,
        viewType: leaf.view.getViewType(),
        mode: leaf.view.getMode ? leaf.view.getMode() : null,
        valueLength: leaf.view.editor ? leaf.view.editor.getValue().length : -1,
        modalCount: document.querySelectorAll(".modal-container, .modal").length,
        fn: String(plugin.translateNote).slice(0, 300),
        directError,
      };
    });
    let modalText = null;
    for (const candidate of browser.contexts()[0].pages()) {
      const texts = await candidate
        .evaluate(() => Array.from(document.querySelectorAll(".modal")).map((node) => node.textContent))
        .catch(() => []);
      const match = texts.find((text) => text.includes("Translate note to a copy"));
      if (match) {
        modalText = match;
        break;
      }
    }
    assert(
      typeof modalText === "string" && modalText.includes("Translate note to a copy"),
      `the whole-note command must open its dialog, got ${JSON.stringify({ modalText, modalProbe, pages: browser.contexts()[0].pages().length })}`
    );
    await page.keyboard.press("Escape");
    await sleep(300);

    // 2) Google translation replaces the selection
    const googleResult = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.engine = "google";
      plugin.settings.targetLanguage = "zh-CN";
      await plugin.saveSettings();
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(window.app.vault.getAbstractFileByPath("note.md"));
      // editorCallback commands only fire when a Markdown editor is focused;
      // wait for the workspace to make this leaf the active editor.
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      view.editor.focus();
      const activeDeadline = Date.now() + 3000;
      while (
        Date.now() < activeDeadline &&
        window.app.workspace.activeEditor?.file?.path !== "note.md"
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      view.editor.focus();
      view.editor.setSelection({ line: 0, ch: 0 }, { line: 0, ch: 11 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await window.app.commands.executeCommandById("dualtran-translate:translate-selection-replace");
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !view.editor.getValue().includes("译文")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return view.editor.getValue();
    });
    assert(googleResult.includes("译文"), `Google path did not replace the selection: ${googleResult}`);
    await page.screenshot({ path: path.join(ARTIFACTS, "google-translate.png") });

    // 3) AI translation reaches the mock with the configured model
    mock.clear();
    const aiResult = await page.evaluate(
      async (origin) => {
        const plugin = window.app.plugins.plugins["dualtran-translate"];
        Object.assign(plugin.settings, {
          engine: "ai",
          targetLanguage: "zh-CN",
          aiProvider: "openai",
          aiApiKey: "test-key",
          aiModel: "gpt-5",
          aiBaseUrl: origin + "/v1",
          aiReasoningDepth: "high",
        });
        await plugin.saveSettings();
        const leaf = window.app.workspace.getLeaf(true);
        await leaf.openFile(window.app.vault.getAbstractFileByPath("note.md"));
        window.app.workspace.setActiveLeaf(leaf, { focus: true });
        const view = leaf.view;
        view.editor.focus();
        view.editor.setValue("AI request body check\n");
        view.editor.setSelection({ line: 0, ch: 0 }, { line: 0, ch: 20 });
        await window.app.commands.executeCommandById("dualtran-translate:translate-selection-replace");
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline && !view.editor.getValue().includes("译文")) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { value: view.editor.getValue(), settings: { ...plugin.settings } };
      },
      mock.origin
    );
    assert(
      String(aiResult.value).includes("译文"),
      `AI path did not replace the selection: ${aiResult.value} (settings: ${JSON.stringify(aiResult.settings)})`
    );
    // The command resolves after the stream ends, but give the server a moment.
    const requestDeadline = Date.now() + 3000;
    while (Date.now() < requestDeadline && !mock.requests.some((e) => e.url.startsWith("/v1/chat/completions"))) {
      await sleep(100);
    }
    const call = mock.requests.find((entry) => entry.url.startsWith("/v1/chat/completions"));
    assert(
      call,
      `the AI request never reached the mock endpoint (seen: ${JSON.stringify(mock.requests.map((r) => r.url))})`
    );
    assert(call.body.model === "gpt-5", `wrong model on the wire: ${call.body.model}`);
    assert(call.body.reasoning_effort === "high", `wrong reasoning on the wire: ${call.body.reasoning_effort}`);
    fs.writeFileSync(path.join(ARTIFACTS, "ai-requests.json"), JSON.stringify(mock.requests, null, 2));
    await page.screenshot({ path: path.join(ARTIFACTS, "ai-translate.png") });

    // 4) a slow request shows the loading notice and clears it afterwards
    mock.setAi({ delayMs: 1200 });
    const loading = await page.evaluate(async () => {
      // Active leaf may not be our note after the previous scenario; reopen it.
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(window.app.vault.getAbstractFileByPath("note.md"));
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      view.editor.focus();
      view.editor.setValue("Hello world, this is a test note.\n");
      view.editor.setSelection({ line: 0, ch: 0 }, { line: 0, ch: 11 });
      // Command dispatch is covered above; here the point is the loading notice,
      // so call the same method the command delegates to.
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const pending = plugin.translateSelection(view.editor, "replace");
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Obsidian 1.14 mounts the Notice in the window it was created for, which
      // is not always the document Playwright attached to; assert on the notice
      // object itself and on the rendered spinner inside it.
      const notice = plugin.loadingNotice;
      const el = notice && (notice.messageEl || notice.noticeEl);
      const spinner = el ? el.querySelector(".dualtran-spinner") : null;
      const during = {
        hasNotice: !!notice,
        text: el ? (el.textContent || "").trim() : "",
        hasSpinner: !!spinner,
        display: spinner ? getComputedStyle(spinner).display : null,
        width: spinner ? getComputedStyle(spinner).width : null,
        // Proves styles.css (and not inlined JS) is what styles the spinner:
        // the animation name only exists in that file.
        animation: spinner ? getComputedStyle(spinner).animationName : null,
      };
      await pending;
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { during, after: plugin.loadingNotice ? "still-set" : "cleared" };
    });
    assert(loading.during.hasNotice, "no loading notice was created");
    assert(loading.during.hasSpinner, "the loading notice has no spinner element");
    assert(loading.during.display !== "none", `the spinner is not displayed: ${loading.during.display}`);
    assert(
      loading.during.animation === "dualtran-spin",
      `styles.css was not applied to the spinner (animationName=${loading.during.animation})`
    );
    assert(
      loading.during.text.length > 0,
      "the loading notice had no text"
    );
    assert(loading.after === "cleared", "the loading notice was not cleared after the request");
    await page.screenshot({ path: path.join(ARTIFACTS, "loading.png") });

    // 5) a failing endpoint reports the error and leaves the note alone
    mock.setAi({ status: 401, delayMs: 0 });
    const failure = await page.evaluate(async () => {
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(window.app.vault.getAbstractFileByPath("note.md"));
      window.app.workspace.setActiveLeaf(leaf, { focus: true });
      const view = leaf.view;
      view.editor.focus();
      const original = "Keep me unchanged, please.\n";
      view.editor.setValue(original);
      view.editor.setSelection({ line: 0, ch: 0 }, { line: 0, ch: 5 });
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await plugin.translateSelection(view.editor, "replace");
      await new Promise((resolve) => setTimeout(resolve, 300));
      // The UI swallows the error into a Notice; the transport must still reject,
      // which is the part that can actually regress silently.
      let transportError = null;
      try {
        await plugin.bridge.translateBlocks(["Hello world"]);
      } catch (error) {
        transportError = String(error && error.message ? error.message : error);
      }
      return {
        text: view.editor.getValue(),
        loadingCleared: !plugin.loadingNotice,
        transportError,
      };
    });
    assert(failure.text === "Keep me unchanged, please.\n", "a failed translation modified the note");
    assert(
      /401|unauthorized/i.test(failure.transportError || ""),
      `the transport did not surface the 401: ${failure.transportError}`
    );
    assert(failure.loadingCleared, "the loading notice stayed after a failure");
    await page.screenshot({ path: path.join(ARTIFACTS, "error-path.png") });

    // 6) the language switch really re-renders the plugin, not just a dictionary
    const de = JSON.parse(fs.readFileSync(path.join(ROOT, "locales", "de", "messages.json"), "utf8"));
    const i18n = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      // What the settings dropdown does: persist, rebuild, re-register commands.
      plugin.settings.uiLang = "de";
      await plugin.saveSettings();
      plugin.applyLanguage();
      plugin.registerCommands();
      // Render our settings tab into a detached container: the modal itself is
      // Obsidian's chrome, what matters here is the labels the plugin produces.
      const tabs = (window.app.setting && window.app.setting.pluginTabs) || [];
      const tab = tabs.find(
        (entry) =>
          entry.id === "dualtran-translate" ||
          (entry.manifest && entry.manifest.id === "dualtran-translate") ||
          (entry.plugin && entry.plugin.manifest && entry.plugin.manifest.id === "dualtran-translate")
      );
      if (!tab) {
        return {
          names: [],
          descs: [],
          commands: {},
          leaks: [],
          code: plugin.locale,
          debug: { tabs: tabs.length, ids: tabs.map((entry) => entry.id || null) },
        };
      }
      tab.containerEl = createDiv();
      tab.display();
      const names = Array.from(tab.containerEl.querySelectorAll(".setting-item-name")).map((node) =>
        node.textContent.trim()
      );
      const descs = Array.from(tab.containerEl.querySelectorAll(".setting-item-description")).map((node) =>
        node.textContent.trim()
      );
      const commands = Object.fromEntries(
        Object.entries(window.app.commands.commands)
          .filter(([id]) => id.startsWith("dualtran-translate:"))
          .map(([id, command]) => [id, command.name])
      );
      const leaks = names.filter((name) => /^[a-z][A-Za-z]*$/.test(name));
      const glossaryRow = !!tab.containerEl.querySelector(
        ".setting-item.dualtran-glossary-setting .dualtran-glossary-input"
      );
      const debug = {
        settingRows: document.querySelectorAll(".setting-item").length,
        sample: Array.from(document.querySelectorAll(".setting-item")).slice(0, 3).map((node) => ({
          text: node.textContent.trim().slice(0, 40),
          parent: node.parentElement ? node.parentElement.className : null,
          nameNodes: node.querySelectorAll(".setting-item-name").length,
        })),
        modals: document.querySelectorAll(".modal-container, .modal").length,
        tabs: Array.from(document.querySelectorAll(".vertical-tab-nav-item")).map((node) => node.textContent.trim()),
        bodyHint: (document.querySelector(".modal-container, .modal") || document.body).className,
      };
      return { names, descs, commands, leaks, code: plugin.locale, glossaryRow, debug };
    });
    assert(i18n.code === "de", `the plugin translator must switch to German, got "${i18n.code}"`);
    if (i18n.names.length === 0) throw new Error(`settings modal empty: ${JSON.stringify(i18n.debug)}`);
    assert(i18n.names.includes(de.settingLanguage.message), `settings must be German, got ${i18n.names.join(" | ")}`);
    assert(i18n.names.includes(de.settingEngine.message), `engine setting must be German, got ${i18n.names.join(" | ")}`);
    assert(i18n.names.includes(de.settingTarget.message), `target setting must be German, got ${i18n.names.join(" | ")}`);
    assert(i18n.descs.includes(de.settingEngineDesc.message), `settings description must be German, got ${i18n.descs.join(" | ")}`);
    assert(i18n.leaks.length === 0, `untranslated setting names: ${i18n.leaks.join(", ")}`);
    assert(i18n.glossaryRow, "glossary setting row must carry the explicit .dualtran-glossary-setting class");
    const replaceName = i18n.commands["dualtran-translate:translate-selection-replace"];
    // Obsidian prefixes the plugin name; the localised part is the suffix.
    assert(
      typeof replaceName === "string" && replaceName.endsWith(de.cmdTranslateReplace.message),
      `command names must follow the locale, got "${replaceName}"`
    );
    await page.screenshot({ path: path.join(ARTIFACTS, "i18n-de.png") });

    // Back to auto so a later scenario is not stuck in German.
    await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.uiLang = "";
      await plugin.saveSettings();
      plugin.applyLanguage();
      plugin.registerCommands();
    });

    // 6b) catalogue auto-refresh: a stale device cache (25 h old) is refreshed
    // in the background when the plugin loads — the settings pane has no
    // refresh row or button any more — and a fresh cache is not fetched again
    // (24 h TTL). A failing models.dev keeps the cached catalogue.
    {
      const until = async (fn, timeoutMs = 15000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const value = await fn();
          if (value) return value;
          if (Date.now() > deadline) return null;
          await sleep(150);
        }
      };
      const reloadPlugin = async () => {
        await page.evaluate(async (id) => {
          const plugins = window.app.plugins;
          await plugins.disablePlugin(id);
          await plugins.enablePluginAndSave(id);
        }, PLUGIN_ID);
        return until(() => page.evaluate((id) => !!window.app.plugins.plugins[id], PLUGIN_ID));
      };
      // What opening the settings pane reads: adopt the store snapshot, render
      // the pane into a detached container, then read the provider values.
      const providerValues = () =>
        page.evaluate(async (id) => {
          const plugin = window.app.plugins.plugins[id];
          if (!plugin) return null;
          const tabs = (window.app.setting && window.app.setting.pluginTabs) || [];
          const tab = tabs.find(
            (entry) =>
              entry.id === id ||
              (entry.manifest && entry.manifest.id === id) ||
              (entry.plugin && entry.plugin.manifest && entry.plugin.manifest.id === id)
          );
          if (!tab) return null;
          await plugin.ensureCatalog();
          tab.containerEl = createDiv();
          tab.display();
          const provider = Array.from(tab.containerEl.querySelectorAll("select")).find((select) =>
            Array.from(select.options).some(
              (option) => option.value === "e2e-fresh" || option.value === "e2e-stale" || option.value === "openai"
            )
          );
          return provider ? Array.from(provider.options).map((option) => option.value) : [];
        }, PLUGIN_ID);

      const staleCatalogue = buildModelsDevFixture();
      delete staleCatalogue[E2E_FRESH_PROVIDER.id];
      staleCatalogue[E2E_STALE_PROVIDER.id] = E2E_STALE_PROVIDER;
      const seed = (data) =>
        page.evaluate(
          ({ key, entry }) => window.app.saveLocalStorage(key, entry),
          { key: "dualtran:modelsdev:v1", entry: { data, ts: Date.now() - 25 * 60 * 60 * 1000 } }
        );

      const requestsBefore = proxy.modelsDevRequests.length;
      await seed(staleCatalogue);
      await reloadPlugin();
      const refreshed = await until(async () => {
        if (proxy.modelsDevRequests.length <= requestsBefore) return null;
        const values = await providerValues();
        return values && values.includes(E2E_FRESH_PROVIDER.id) && !values.includes(E2E_STALE_PROVIDER.id) ? values : null;
      });
      assert(refreshed, "stale catalogue cache was not refreshed in the background (or the stale entry survived)");
      assert(
        proxy.modelsDevRequests.length === requestsBefore + 1,
        `expected exactly one models.dev fetch after the stale load, got ${proxy.modelsDevRequests.length - requestsBefore}`
      );
      await page.screenshot({ path: path.join(ARTIFACTS, "catalogue-auto-refresh.png") });

      // Negative control: the freshly written cache (24 h TTL) is not fetched again.
      const requestsAfterRefresh = proxy.modelsDevRequests.length;
      await reloadPlugin();
      await sleep(2500);
      assert(
        proxy.modelsDevRequests.length === requestsAfterRefresh,
        "a fresh catalogue cache was fetched again (24 h TTL ignored)"
      );

      // A failing models.dev keeps the cached catalogue instead of dropping it.
      proxy.setBehavior({ modelsDevStatus: 503 });
      const requestsBeforeFailure = proxy.modelsDevRequests.length;
      await seed(staleCatalogue);
      await reloadPlugin();
      await until(() => proxy.modelsDevRequests.length > requestsBeforeFailure);
      const keptValues = await until(async () => {
        const values = await providerValues();
        return values && values.includes(E2E_STALE_PROVIDER.id) ? values : null;
      });
      assert(keptValues, "a failed catalogue refresh dropped the cached provider list");
      proxy.setBehavior({ modelsDevStatus: 200 });
      // Leave the following scenarios on a healthy catalogue.
      await reloadPlugin();
    }

    // 5) v0.5 whole-note copy: source untouched, structure preserved, never overwrite
    mock.setAi({ status: 200, echoTokens: true });
    mock.clear();
    const v05 = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v05-note.md");
      const before = await window.app.vault.read(file);
      const options = {
        mode: "bilingual",
        targetLanguage: "zh-CN",
        translateFileName: false,
        addBacklink: true,
      };
      await plugin.translateNoteToCopy(before, file, options);
      const after = await window.app.vault.read(file);
      const outFile = window.app.vault.getAbstractFileByPath("v05-note.bilingual.md");
      const first = outFile ? await window.app.vault.read(outFile) : "";
      await plugin.translateNoteToCopy(before, file, options);
      const secondExists = !!window.app.vault.getAbstractFileByPath("v05-note.bilingual (2).md");
      const notices = Array.from(document.querySelectorAll(".notice")).map((node) => node.textContent);
      const files = window.app.vault.getFiles().map((entry) => entry.path);
      const debug = {
        provider: plugin.settings.aiProvider,
        base: plugin.settings.aiBaseUrl,
        chars: plugin.estimateForNote(before).chars,
        loading: plugin.loadingNotice ? plugin.loadingNotice.messageEl.textContent : null,
      };
      try {
        debug.direct = await plugin.bridge.translateTexts(["Hello"], { preservePlaceholders: true });
      } catch (error) {
        debug.directError = String(error);
      }
      return { before, after, first, secondExists, notices, files, debug };
    }, mock.origin);
    assert(v05.before === v05.after, "the source note must be byte-identical after translation");
    assert(v05.first.includes("译文"), `the copy must contain a translation: ${JSON.stringify({ notices: v05.notices, files: v05.files, debug: v05.debug, first: v05.first.slice(0, 200) })}`);
    assert(v05.first.includes("`code`"), "inline code must survive");
    assert(v05.first.includes("[[Wiki]]"), "wikilink must survive");
    assert(v05.first.includes("const x = 1;"), "fenced code must survive");
    assert(v05.first.includes("| A | B |"), "table header must survive");
    assert(v05.first.includes("tags: [test]"), "frontmatter tags must survive");
    assert(v05.secondExists, "a second run must create a numbered copy, never overwrite");
    const v05Chat = mock.requests.filter((entry) => entry.url.startsWith("/v1/chat/completions"));
    const v05PackedCounts = v05Chat.map((entry) => {
      const messages = Array.isArray(entry.body?.messages) ? entry.body.messages : [];
      return (String(messages[messages.length - 1]?.content || "").match(/<译泽\s+id="/g) || []).length;
    });
    assert(
      v05Chat.length === 3 && v05PackedCounts.filter((count) => count > 1).length === 2,
      `each whole-note AI translation must be ONE packed request (2 packed + 1 direct): ${JSON.stringify(v05PackedCounts)}`
    );
    fs.writeFileSync(path.join(ARTIFACTS, "v05-note-output.md"), v05.first);
    await page.screenshot({ path: path.join(ARTIFACTS, "v05-note.png") });

    // 7) reading view: virtual-scroll-safe ::after rendering, cache, restore
    mock.clear();
    const reading = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const file = window.app.vault.getAbstractFileByPath("v06-reading.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 900));
      const mode = leaf.view.getMode ? leaf.view.getMode() : null;
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 12000;
      const selector = ".markdown-preview-view [data-dualtran-tr]";
      while (Date.now() < deadline && document.querySelectorAll(selector).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // Incremental rendering can expose a paragraph before the table/cache
      // pass finishes; the table assertions below require the final map.
      const finishDeadline = Date.now() + 20000;
      while (Date.now() < finishDeadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const visible = Array.from(document.querySelectorAll(selector));
      const first = visible[0];
      const after = await window.app.vault.read(file);
      return {
        mode,
        count: visible.length,
        texts: visible.map((el) => el.dataset.dualtranTr),
        css: first ? getComputedStyle(first, "::after").content : null,
        sourceUnchanged: before === after,
        active: plugin.readingView.isActive,
        table: {
          count: document.querySelectorAll(".markdown-preview-view table").length,
          cells: document.querySelectorAll(".markdown-preview-view table th, .markdown-preview-view table td").length,
          translated: document.querySelectorAll(".markdown-preview-view table th[data-dualtran-tr], .markdown-preview-view table td[data-dualtran-tr]").length,
          headers: Array.from(document.querySelectorAll(".markdown-preview-view table th")).map((el) => el.textContent || ""),
          texts: Array.from(document.querySelectorAll(".markdown-preview-view table th[data-dualtran-tr], .markdown-preview-view table td[data-dualtran-tr]")).map((el) => el.dataset.dualtranTr || ""),
        },
        debug: {
          keys: document.querySelectorAll("[data-dualtran-key]").length,
          sections: document.querySelectorAll(".markdown-preview-view .markdown-preview-section").length,
          paragraphs: document.querySelectorAll(".markdown-preview-view .el-p").length,
          sample: Array.from(document.querySelectorAll(".markdown-preview-view .el-p"))
            .slice(0, 3)
            .map((el) => ({
              cls: el.className,
              text: (el.textContent || "").slice(0, 40),
              key: el.dataset.dualtranKey || null,
              tr: el.dataset.dualtranTr || null,
            })),
          notices: Array.from(document.querySelectorAll(".notice")).map((node) => node.textContent),
        },
      };
    });
    assert(reading.mode === "preview", `the reading-view fixture must open in preview mode, got ${reading.mode}`);
    assert(reading.count > 0, `reading view produced no translated blocks: ${JSON.stringify(reading)}`);
    assert(reading.texts.some((text) => String(text).includes("译文")), `reading translation missing: ${JSON.stringify(reading)}`);
    assert(reading.sourceUnchanged, "reading-view translation must never modify the source note");
    assert(reading.active, "reading view must stay active after translation");
    assert(reading.table.count === 1, `reading view table missing: ${JSON.stringify(reading.table)}`);
    assert(reading.table.cells >= 6, `reading view table cells missing: ${JSON.stringify(reading.table)}`);
    assert(reading.table.translated === reading.table.cells, `table cells not translated: ${JSON.stringify(reading.table)}`);
    assert(reading.table.headers.includes("Term") && reading.table.headers.includes("Meaning"), `table header structure changed: ${JSON.stringify(reading.table)}`);
    const tableView = await page.evaluate(async () => {
      const scroller =
        document.querySelector(".workspace-leaf.mod-active .markdown-preview-view") ||
        document.querySelector(".markdown-preview-view");
      const table = scroller ? scroller.querySelector("table") : null;
      if (!scroller || !table) return { found: false };
      const scrollerRect = scroller.getBoundingClientRect();
      const tableRect = table.getBoundingClientRect();
      scroller.scrollTop += tableRect.top - scrollerRect.top - 80;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const cells = Array.from(table.querySelectorAll("th, td"));
      return {
        found: true,
        rect: table.getBoundingClientRect().toJSON(),
        rows: table.querySelectorAll("tr").length,
        translated: cells.filter((cell) => cell.dataset.dualtranTr).length,
        firstCellAfter: cells[0] ? getComputedStyle(cells[0], "::after").content : null,
      };
    });
    assert(tableView.found && tableView.rows >= 3, `table did not render for visual check: ${JSON.stringify(tableView)}`);
    assert(tableView.translated === reading.table.cells, `table visual check lost translations: ${JSON.stringify(tableView)}`);
    await page.screenshot({ path: path.join(ARTIFACTS, "reading-table.png") });
    fs.writeFileSync(path.join(ARTIFACTS, "reading-table.json"), JSON.stringify(tableView, null, 2));
    const firstCalls = mock.requests.length;
    assert(firstCalls > 0, "the first reading-view run did not reach the mock");

    const scrolled = await page.evaluate(async () => {
      const scroller =
        document.querySelector(".workspace-leaf.mod-active .markdown-preview-view") ||
        document.querySelector(".markdown-preview-view");
      if (!scroller) return { count: 0, scrollTop: 0, scrollHeight: 0 };
      scroller.scrollTop = scroller.scrollHeight;
      await new Promise((resolve) => setTimeout(resolve, 900));
      return {
        count: document.querySelectorAll(".markdown-preview-view [data-dualtran-tr]").length,
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
      };
    });
    assert(scrolled.scrollTop > 0, `reading view did not scroll: ${JSON.stringify(scrolled)}`);
    assert(scrolled.count > 0, `virtual scroll lost every translation: ${JSON.stringify(scrolled)}`);

    const second = await page.evaluate(async () => {
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && document.querySelectorAll(".markdown-preview-view [data-dualtran-tr]").length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return document.querySelectorAll(".markdown-preview-view [data-dualtran-tr]").length;
    });
    assert(second > 0, "the second reading-view run rendered nothing");
    assert(
      mock.requests.length === firstCalls,
      `reading-view cache missed: ${mock.requests.length - firstCalls} extra request(s) on the second run`
    );

    // 7b) copy button: hover a translated block, copy the exact attribute,
    // send no request, ignore table cells, and obey the setting.
    const copyRequestsBefore = mock.requests.length;
    const copy = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const block =
        document.querySelector(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]") ||
        document.querySelector(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-tr]") ||
        document.querySelector(".markdown-preview-view [data-dualtran-tr]");
      if (!block) return { found: false };
      const expected = block.dataset.dualtranTr || "";
      const descriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      let copied = null;
      let stub = false;
      let stubError = null;
      try {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText: async (text) => { copied = text; } },
        });
        stub = true;
      } catch (error) {
        stubError = String(error);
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
        /* use the native clipboard path */
      }
      block.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      const button = document.querySelector(".dualtran-reading-copy.is-visible");
      if (button) button.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const hiddenAfterClick = !document.querySelector(".dualtran-reading-copy.is-visible");
      let paragraphReadBack = null;
      try {
        paragraphReadBack = (await navigator.clipboard?.readText?.()) ?? null;
      } catch {
        /* readback is optional when the clipboard is not readable */
      }

      const scroller = document.querySelector(".workspace-leaf.mod-active .markdown-preview-view");
      if (scroller) {
        scroller.scrollTop = 0;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      const table = scroller ? scroller.querySelector("table") : null;
      const tableCells = table ? Array.from(table.querySelectorAll("th, td")) : [];
      const tableTranslated = tableCells.filter((cell) => !!cell.dataset.dualtranTr).length;
      const expectedTableLabel = plugin.t("btnCopyTable");
      const cell = table ? table.querySelector("td[data-dualtran-tr]") : null;
      if (cell) cell.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      const tableButton = document.querySelector(".dualtran-reading-copy.is-visible");
      const tableButtonLabel = tableButton ? tableButton.getAttribute("aria-label") : null;
      const tableButtonRect = tableButton ? tableButton.getBoundingClientRect().toJSON() : null;
      if (tableButton) tableButton.click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const tableButtonHidden = !document.querySelector(".dualtran-reading-copy.is-visible");
      let tableReadBack = null;
      try {
        tableReadBack = (await navigator.clipboard?.readText?.()) ?? null;
      } catch {
        /* readback is optional when the clipboard is not readable */
      }

      plugin.settings.readingCopyButton = false;
      await plugin.saveSettings();
      plugin.refreshReadingCopy();
      const offBlock =
        document.querySelector(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]") || block;
      if (offBlock?.isConnected) offBlock.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 80));
      const offButton = !!document.querySelector(".dualtran-reading-copy.is-visible");
      plugin.settings.readingCopyButton = true;
      await plugin.saveSettings();
      plugin.refreshReadingCopy();

      try {
        if (descriptor) Object.defineProperty(navigator, "clipboard", descriptor);
        else delete navigator.clipboard;
      } catch {
        /* leave the test stub in place if the property is not configurable */
      }
      let readBack = null;
      try {
        readBack = (await navigator.clipboard?.readText?.()) ?? null;
      } catch {
        /* the copy path may not expose a readable clipboard */
      }
      return {
        found: true,
        expected,
        copied: copied ?? paragraphReadBack,
        paragraphReadBack,
        button: !!button,
        hiddenAfterClick,
        tableButton: !!tableButton,
        tableButtonLabel,
        tableButtonRect,
        tableButtonHidden,
        tableReadBack,
        tableRows: table ? table.rows.length : 0,
        tableCells: tableCells.length,
        tableTranslated,
        tableExpectedLabel: expectedTableLabel,
        offButton,
        stub,
        stubError,
        readBack,
      };
    });
    assert(copy.found, `copy-button fixture block missing: ${JSON.stringify(copy)}`);
    assert(copy.button, `copy button did not appear: ${JSON.stringify(copy)}`);
    assert(copy.copied === copy.expected, `copy button copied the wrong text: ${JSON.stringify(copy)}`);
    assert(copy.hiddenAfterClick, `copy button did not hide after copying: ${JSON.stringify(copy)}`);
    assert(copy.tableButton, `table copy button did not appear: ${JSON.stringify(copy)}`);
    assert(copy.tableButtonLabel === copy.tableExpectedLabel, `table button label mismatch: ${JSON.stringify(copy)}`);
    assert(copy.tableButtonHidden, `table copy button did not hide after copying: ${JSON.stringify(copy)}`);
    assert(copy.tableRows > 0 && copy.tableCells > 0 && copy.tableTranslated > 0, `table fixture incomplete: ${JSON.stringify(copy)}`);
    assert(
      typeof copy.tableReadBack === "string" &&
        copy.tableReadBack.split("\n").length === copy.tableRows + 1 &&
        /\| --- \|/.test(copy.tableReadBack),
      `table clipboard output is not a translated Markdown table: ${JSON.stringify(copy)}`
    );
    assert(!copy.offButton, `copy button ignored the disabled setting: ${JSON.stringify(copy)}`);
    assert(
      mock.requests.length === copyRequestsBefore,
      `copy button sent ${mock.requests.length - copyRequestsBefore} request(s)`
    );
    fs.writeFileSync(path.join(ARTIFACTS, "reading-copy.json"), JSON.stringify(copy, null, 2));
    await page.screenshot({ path: path.join(ARTIFACTS, "reading-view.png") });

    const restored = await page.evaluate(async () => {
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      return {
        translations: document.querySelectorAll("[data-dualtran-tr]").length,
        keys: document.querySelectorAll("[data-dualtran-key]").length,
        left: Array.from(document.querySelectorAll("[data-dualtran-tr]")).map((el) => ({
          tag: el.tagName,
          cls: el.className,
          key: el.dataset.dualtranKey || null,
          text: (el.textContent || "").slice(0, 40),
        })),
      };
    });
    assert(restored.translations === 0, `restore left ${restored.translations} translation attribute(s): ${JSON.stringify(restored.left)}`);
    fs.writeFileSync(path.join(ARTIFACTS, "reading-view.json"), JSON.stringify({ reading, scrolled, second, restored }, null, 2));
    await page.screenshot({ path: path.join(ARTIFACTS, "reading-view-restored.png") });

    // 7c) incremental rendering: the first paragraph is visible before the
    // last paragraph finishes. This needs a slow AI mock; a fast response
    // cannot distinguish incremental from all-at-once.
    mock.clear();
    mock.setAi({ status: 200, delayMs: 220, echoTokens: false });
    const incremental = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v07-incremental.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 700));
      const selector = ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]";
      const priorNoticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const started = Date.now();
      let firstCount = 0;
      let firstAt = null;
      while (Date.now() - started < 8000) {
        const count = document.querySelectorAll(selector).length;
        if (count > 0) {
          firstCount = count;
          firstAt = Date.now() - started;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      // The reading view virtualizes the 40-paragraph fixture, so DOM counts
      // only cover mounted blocks: track the whole-note map size for progress.
      const firstMap = plugin.readingView.mapSize;
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const finalCount = document.querySelectorAll(selector).length;
      return {
        firstCount,
        firstAt,
        firstMap,
        finalCount,
        finalMap: plugin.readingView.mapSize,
        total: document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p").length,
        sourceUnchanged: before === (await window.app.vault.read(file)),
      };
    }, mock.origin);
    assert(incremental.firstCount > 0, `incremental reading showed nothing before completion: ${JSON.stringify(incremental)}`);
    assert(
      incremental.finalMap > incremental.firstMap,
      `incremental reading only appeared at completion: ${JSON.stringify(incremental)}`
    );
    assert(
      incremental.finalMap === PACKED_BLOCK_COUNT,
      `incremental reading missed paragraphs: ${JSON.stringify(incremental)}`
    );
    assert(incremental.sourceUnchanged, "incremental reading modified the source note");
    fs.writeFileSync(path.join(ARTIFACTS, "incremental-reading.json"), JSON.stringify(incremental, null, 2));

    // 7d) callout content translation: body paragraphs only; title stays source
    mock.setAi({ status: 200, delayMs: 0, echoTokens: false });
    const callout = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const file = window.app.vault.getAbstractFileByPath("v08-callout.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 800));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const content = document.querySelector(".callout-content");
      const body = content ? Array.from(content.querySelectorAll("p, li")) : [];
      return {
        callout: !!document.querySelector(".callout"),
        content: !!content,
        body: body.map((el) => ({ text: (el.textContent || "").trim(), tr: el.dataset.dualtranTr || null })),
        translated: body.filter((el) => !!el.dataset.dualtranTr).length,
        title: document.querySelector(".callout-title")?.textContent || "",
        titleTranslated: !!document.querySelector(".callout-title[data-dualtran-tr]"),
        sourceUnchanged: before === (await window.app.vault.read(file)),
        active: plugin.readingView.isActive,
      };
    });
    assert(callout.callout && callout.content, `callout fixture missing: ${JSON.stringify(callout)}`);
    assert(callout.translated >= 2, `callout body was not translated: ${JSON.stringify(callout)}`);
    assert(callout.body.length >= 4, `callout list is missing: ${JSON.stringify(callout)}`);
    assert(callout.body.every((item) => item.tr), `callout body has untranslated paragraphs: ${JSON.stringify(callout)}`);
    assert(callout.title.includes("Summary") && !callout.titleTranslated, `callout title must stay source: ${JSON.stringify(callout)}`);
    assert(callout.sourceUnchanged, "callout translation modified the source note");
    fs.writeFileSync(path.join(ARTIFACTS, "callout.json"), JSON.stringify(callout, null, 2));
    await page.screenshot({ path: path.join(ARTIFACTS, "callout.png") });

    // 7d2) Google callout batch with blank `>` lines (DUAA-102): the blank
    // quote lines of v08-callout.md must never enter the Google batch. The
    // proxy now keeps blank pieces blank like real Google, so an unfiltered
    // batch would truncate at the first blank line and drop every later block.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0 });
    const calloutGoogleLogStart = proxy.log.length;
    const calloutGoogle = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      // 7d cached these units under the same target language; clear the cache
      // so this Google run really hits the proxy.
      plugin.readingCache.entries.clear();
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v08-callout.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .callout-content li").length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const readState = () => {
        const content = document.querySelector(".workspace-leaf.mod-active .callout-content");
        const body = content ? Array.from(content.querySelectorAll("p, li")) : [];
        const outside = Array.from(
          document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p")
        ).find((el) => (el.textContent || "").includes("Normal paragraph outside."));
        return {
          body: body.map((el) => ({ text: (el.textContent || "").trim(), tr: el.dataset.dualtranTr || null })),
          outside: outside
            ? { text: (outside.textContent || "").trim(), tr: outside.dataset.dualtranTr || null }
            : null,
          mapSize: plugin.readingView.mapSize,
        };
      };
      // Callout list items are filled by the on-demand fallback after the map settles.
      const settleDeadline = Date.now() + 5000;
      let snapshot = readState();
      while (
        Date.now() < settleDeadline &&
        (snapshot.body.some((item) => !item.tr) || !snapshot.outside || !snapshot.outside.tr)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        snapshot = readState();
      }
      const sourceUnchanged = before === (await window.app.vault.read(file));
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        ...snapshot,
        sourceUnchanged,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
        active: plugin.readingView.isActive,
      };
    });
    const calloutGoogleLog = proxy.log.slice(calloutGoogleLogStart);
    const calloutGoogleSummary = { calloutGoogleLog, ...calloutGoogle };
    fs.writeFileSync(
      path.join(ARTIFACTS, "callout-google.json"),
      JSON.stringify(calloutGoogleSummary, null, 2)
    );
    assert(
      calloutGoogle.body.length >= 4 && calloutGoogle.outside,
      `Google callout fixture missing blocks: ${JSON.stringify(calloutGoogleSummary)}`
    );
    for (const block of [...calloutGoogle.body, calloutGoogle.outside]) {
      assert(
        block.tr,
        `Google callout run left a block after the blank line untranslated: ${JSON.stringify(calloutGoogleSummary)}`
      );
      assert(
        block.tr !== block.text,
        `Google callout run surfaced the source as a translation: ${JSON.stringify(block)}`
      );
    }
    assert(
      calloutGoogleLog.length > 0 && calloutGoogleLog.every((entry) => entry.blanks === 0),
      `a blank unit entered a Google batch: ${JSON.stringify(calloutGoogleSummary)}`
    );
    assert(
      calloutGoogleLog[0].items === 6,
      `Google callout batch must carry only the 6 non-blank units: ${JSON.stringify(calloutGoogleSummary)}`
    );
    assert(calloutGoogle.sourceUnchanged, "Google callout translation modified the source note");
    assert(calloutGoogle.restoredCount === 0, "Google callout restore left translation attributes");

    // 7d3) inline math paragraph (DUAA-102): Obsidian renders $E = mc^2$ as
    // MathJax glyphs, so the rendered text no longer matches the whole-note map
    // key. After a successful run the block must still get its translation via
    // the on-demand fallback instead of staying in the source language.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0 });
    const formulaLogStart = proxy.log.length;
    const formula = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v08-formula.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p").length < 2
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 15000;
      let sawTranslating = false;
      while (Date.now() < deadline) {
        if (plugin.readingView.isTranslating) sawTranslating = true;
        else if (sawTranslating) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const readFormula = () =>
        Array.from(document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p")).find(
          (el) => (el.textContent || "").includes("lives inside a sentence")
        );
      const settleDeadline = Date.now() + 5000;
      while (Date.now() < settleDeadline && !(readFormula() || {}).dataset?.dualtranTr) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const paragraph = readFormula();
      const result = {
        found: !!paragraph,
        text: paragraph ? (paragraph.textContent || "").trim() : null,
        tr: paragraph ? paragraph.dataset.dualtranTr || null : null,
        mapSize: plugin.readingView.mapSize,
        sourceUnchanged: before === (await window.app.vault.read(file)),
      };
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        ...result,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
      };
    });
    const formulaLog = proxy.log.slice(formulaLogStart);
    const formulaSummary = { formulaLog, ...formula };
    fs.writeFileSync(path.join(ARTIFACTS, "formula-inline-math.json"), JSON.stringify(formulaSummary, null, 2));
    assert(formula.found, `inline math fixture did not render: ${JSON.stringify(formulaSummary)}`);
    assert(
      formula.tr && formula.tr !== formula.text,
      `inline math paragraph stayed untranslated after a successful run: ${JSON.stringify(formulaSummary)}`
    );
    // 3 plan segments + the rendered-key entry added by the on-demand fallback.
    assert(formula.mapSize === 4, `inline math map is incomplete: ${JSON.stringify(formulaSummary)}`);
    assert(
      formulaLog.length === 2 && formulaLog[0].items === 3 && formulaLog[1].items === 1,
      `inline math wire pattern changed: ${JSON.stringify(formulaSummary)}`
    );
    assert(formula.sourceUnchanged, "inline math translation modified the source note");
    assert(formula.restoredCount === 0, "inline math restore left attributes");

    // 7e) cancel mid-run: no further partial apply, map growth or DOM scan
    // after the abort, and reading-restore leaves zero translation attributes.
    mock.clear();
    mock.setAi({ status: 200, delayMs: 250, echoTokens: false });
    const cancel = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      // Leave the callout scenario's active map before opening a new note:
      // an active view would translate the new blocks on demand and hide the
      // mid-run state this scenario needs.
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v07-cancel.md");
      const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
      let cacheBeforeRun = null;
      try {
        cacheBeforeRun = await window.app.vault.adapter.read(cachePath);
      } catch {
        cacheBeforeRun = null;
      }
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 700));
      const selector = ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]";
      const priorNoticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const started = Date.now();
      while (Date.now() - started < 6000 && document.querySelectorAll(selector).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const firstCount = document.querySelectorAll(selector).length;
      const noticeEl = plugin.loadingNotice?.messageEl || plugin.loadingNotice?.noticeEl || null;
      const cancelButton = noticeEl ? noticeEl.querySelector(".dualtran-notice-cancel") : null;
      if (cancelButton) cancelButton.click();
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const translatingAtSettle = plugin.readingView.isTranslating;
      const settledCount = document.querySelectorAll(selector).length;
      const settledMap = plugin.readingView.mapSize;
      const statsAtSettle = plugin.readingView.renderStats;
      await new Promise((resolve) => setTimeout(resolve, 900));
      const laterCount = document.querySelectorAll(selector).length;
      const laterMap = plugin.readingView.mapSize;
      const statsLater = plugin.readingView.renderStats;
      const noticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map((node) => node.textContent || "");
      const cancelledNotice = plugin.t("noticeCancelled");
      const doneNotice = plugin.t("noticeReadingDone", { COUNT: 0 });
      let cacheAfterRun = null;
      try {
        cacheAfterRun = await window.app.vault.adapter.read(cachePath);
      } catch {
        cacheAfterRun = null;
      }
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        firstCount,
        hadCancelButton: !!cancelButton,
        translatingAtSettle,
        settledCount,
        settledMap,
        laterCount,
        laterMap,
        statsAtSettle,
        statsLater,
        notices,
        cancelledNotice,
        doneNotice,
        cacheBeforeRun,
        cacheAfterRun,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
        activeAfterRestore: plugin.readingView.isActive,
        mapSizeAfterRestore: plugin.readingView.mapSize,
      };
    }, mock.origin);
    assert(cancel.firstCount > 0, `cancel fixture never showed a first translation: ${JSON.stringify(cancel)}`);
    assert(cancel.hadCancelButton, `loading notice has no cancel button: ${JSON.stringify(cancel)}`);
    assert(!cancel.translatingAtSettle, "reading run was still translating after cancel");
    assert(
      cancel.laterCount === cancel.settledCount,
      `cancel applied more translations afterwards: ${JSON.stringify(cancel)}`
    );
    assert(cancel.laterMap === cancel.settledMap, `cancel grew the map afterwards: ${JSON.stringify(cancel)}`);
    assert(
      cancel.statsLater.domScans === cancel.statsAtSettle.domScans,
      `cancel triggered another DOM scan afterwards: ${JSON.stringify(cancel)}`
    );
    assert(
      cancel.notices.some((text) => text.includes(cancel.cancelledNotice)),
      `cancel did not show noticeCancelled: ${JSON.stringify(cancel)}`
    );
    assert(
      !cancel.notices.some((text) => text.includes(cancel.doneNotice)),
      `cancel still showed the success notice: ${JSON.stringify(cancel)}`
    );
    assert(
      cancel.cacheAfterRun === cancel.cacheBeforeRun,
      `cancel wrote a partial cache update: ${JSON.stringify({ before: cancel.cacheBeforeRun, after: cancel.cacheAfterRun })}`
    );
    assert(cancel.restoredCount === 0, `restore after cancel left ${cancel.restoredCount} attribute(s)`);
    assert(
      !cancel.activeAfterRestore && cancel.mapSizeAfterRestore === 0,
      "restore after cancel kept state"
    );
    fs.writeFileSync(path.join(ARTIFACTS, "reading-cancel.json"), JSON.stringify(cancel, null, 2));

    // 7h) mixed-language Google batch: the proxy now models Google's verbatim
    // batch echo (DUAA-86). Every mounted translation must differ from its
    // source, the Chinese paragraph must pass through (not cached), and the
    // persisted cache must stay v2 with no verbatim value.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, verbatim: true, rejectRequests: [] });
    const mixedLogStart = proxy.log.length;
    const mixedRun = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, {
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "zh-CN",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v10-mixed.md");
      const sourceBefore = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]").length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const startWait = Date.now() + 2500;
      while (
        Date.now() < startWait &&
        !plugin.readingView.isTranslating &&
        plugin.readingView.mapSize === 0 &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view [data-dualtran-tr]").length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      const blocks = Array.from(
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]")
      ).map((el) => ({
        source: el.textContent || "",
        translated: el.dataset.dualtranTr || null,
      }));
      const mapSize = plugin.readingView.mapSize;
      const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
      let cache = null;
      try {
        cache = JSON.parse(await window.app.vault.adapter.read(cachePath));
      } catch {
        cache = null;
      }
      const sourceUnchanged = sourceBefore === (await window.app.vault.read(file));
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        blocks,
        mapSize,
        cache,
        sourceUnchanged,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
      };
    });
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, verbatim: false, rejectRequests: [] });
    const mixedLog = proxy.log.slice(mixedLogStart);
    const mixedSummary = { mixedLog, ...mixedRun, cache: undefined };
    fs.writeFileSync(path.join(ARTIFACTS, "google-mixed-verbatim.json"), JSON.stringify({ mixedLog, ...mixedRun }, null, 2));
    const normalize = (value) => String(value || "").replace(/\s+/g, " ").trim();
    const translatedBlocks = mixedRun.blocks.filter((block) => block.translated !== null);
    assert(
      translatedBlocks.length >= 2,
      `mixed-language run did not translate the English blocks: ${JSON.stringify(mixedSummary)}`
    );
    for (const block of translatedBlocks) {
      assert(
        normalize(block.translated) !== normalize(block.source),
        `semantic oracle: mounted translation repeats its source verbatim: ${JSON.stringify(block)}`
      );
    }
    assert(
      !mixedRun.blocks.some(
        (block) => block.translated !== null && normalize(block.translated) === normalize(MIXED_SOURCES[2])
      ),
      `mixed-language run surfaced the Chinese source as a translation: ${JSON.stringify(mixedSummary)}`
    );
    assert(
      mixedRun.mapSize === 2,
      `mixed-language map should contain only the two English translations: ${JSON.stringify(mixedSummary)}`
    );
    assert(mixedRun.sourceUnchanged, "mixed-language reading run modified the source note");
    assert(mixedRun.restoredCount === 0, "mixed-language restore left translation attributes");
    assert(
      mixedRun.cache && mixedRun.cache.version === 2,
      `mixed-language run did not keep the reading cache at v2: ${JSON.stringify(mixedRun.cache)}`
    );
    for (const [key, value] of Object.entries(mixedRun.cache.entries || {})) {
      for (const source of MIXED_SOURCES) {
        assert(
          normalize(value) !== normalize(source),
          `mixed-language cache entry ${key} holds a verbatim source value: ${JSON.stringify(value)}`
        );
      }
    }
    assert(
      mixedLog.length >= 4 && mixedLog[0].items === 3 && mixedLog[0].status === 200,
      `mixed-language wire pattern did not start with the verbatim 3-unit batch: ${JSON.stringify(mixedLog)}`
    );
    assert(
      mixedLog.slice(1).every((entry) => entry.items === 1),
      `mixed-language fallback was not unit by unit: ${JSON.stringify(mixedLog)}`
    );

    // 7e2) re-trigger mid-run: the superseded run must stop issuing batches and
    // never overwrite the new run's loading state; the new run finishes with the
    // correct map/DOM and restore leaves no attributes.
    mock.clear();
    mock.setAi({ status: 200, delayMs: 220, echoTokens: false });
    const reentry = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
        glossary: [],
      });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v09-reentrant.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const selector = ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]";
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const started = Date.now();
      while (Date.now() - started < 8000 && document.querySelectorAll(selector).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return {
        firstCount: document.querySelectorAll(selector).length,
        sourceBefore: before,
      };
    }, mock.origin);
    assert(reentry.firstCount > 0, `re-entry fixture never showed a first translation: ${JSON.stringify(reentry)}`);
    const reentryRequestsBefore = mock.requests.length;
    const reentrySecond = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return { isTranslating: plugin.readingView.isTranslating, mapSize: plugin.readingView.mapSize };
    });
    const reentryRequestsAtSettle = mock.requests.length;
    await sleep(1600);
    const reentryRequestsAfterWait = mock.requests.length;
    const reentryFinal = await page.evaluate(async (sourceBefore) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const file = window.app.vault.getAbstractFileByPath("v09-reentrant.md");
      const blocks = Array.from(
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]")
      );
      const translated = blocks.filter((el) => !!el.dataset.dualtranTr);
      const notices = Array.from(document.querySelectorAll(".notice")).map((node) => node.textContent || "");
      const summary = {
        mapSize: plugin.readingView.mapSize,
        blocks: blocks.length,
        translated: translated.length,
        allTranslated: translated.every((el) => (el.dataset.dualtranTr || "").includes("译文")),
        loadingNotice: !!plugin.loadingNotice,
        cancelledNoticeShown: notices.some((text) => text.includes(plugin.t("noticeCancelled"))),
        sourceUnchanged: sourceBefore === (await window.app.vault.read(file)),
      };
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        ...summary,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
        activeAfterRestore: plugin.readingView.isActive,
        mapSizeAfterRestore: plugin.readingView.mapSize,
      };
    }, reentry.sourceBefore);
    const reentrySummary = {
      firstCount: reentry.firstCount,
      ...reentrySecond,
      ...reentryFinal,
      requestsBeforeSecond: reentryRequestsBefore,
      requestsAtSettle: reentryRequestsAtSettle,
      requestsAfterWait: reentryRequestsAfterWait,
      requestsAfterSecond: reentryRequestsAtSettle - reentryRequestsBefore,
    };
    fs.writeFileSync(path.join(ARTIFACTS, "reading-reentry.json"), JSON.stringify(reentrySummary, null, 2));
    assert(!reentrySecond.isTranslating, `re-entry run stayed in flight: ${JSON.stringify(reentrySummary)}`);
    assert(reentrySecond.mapSize === PACKED_BLOCK_COUNT, `re-entry map is incomplete: ${JSON.stringify(reentrySummary)}`);
    assert(
      reentryFinal.blocks > 0 &&
        reentryFinal.blocks === reentryFinal.translated &&
        reentryFinal.allTranslated,
      `re-entry DOM is incomplete: ${JSON.stringify(reentrySummary)}`
    );
    assert(!reentryFinal.loadingNotice, `re-entry left the loading notice visible: ${JSON.stringify(reentrySummary)}`);
    assert(
      !reentryFinal.cancelledNoticeShown,
      `re-entry showed a cancelled notice for the superseded run: ${JSON.stringify(reentrySummary)}`
    );
    assert(reentryFinal.sourceUnchanged, "re-entry modified the source note");
    assert(
      reentrySummary.requestsAfterSecond <= 8,
      `superseded run kept issuing requests: ${JSON.stringify(reentrySummary)}`
    );
    assert(
      reentryRequestsAfterWait === reentryRequestsAtSettle,
      `more requests were sent after the re-entry run settled: ${JSON.stringify(reentrySummary)}`
    );
    assert(
      reentryFinal.restoredCount === 0 &&
        !reentryFinal.activeAfterRestore &&
        reentryFinal.mapSizeAfterRestore === 0,
      `re-entry restore left state: ${JSON.stringify(reentrySummary)}`
    );

    // 7f) 1,000-block reading fixture: correctness gate + measured baseline
    // (first block latency, total time, DOM scan count). The slow proxy timing
    // scenario only runs with DT_PERF=1; CI never asserts frame-rate style
    // timings.
    const slowPerf = process.env.DT_PERF === "1";
    proxy.setBehavior({ delayMs: slowPerf ? 40 : 0, rejectAbove: 0 });
    const perfLogStart = proxy.log.length;
    const perf = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, { engine: "google", targetLanguage: "zh-CN", glossary: [] });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v09-perf.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]").length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
      const renderedKeys = document.querySelectorAll(
        ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]"
      ).length;
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const started = Date.now();
      let firstAt = null;
      let firstCount = 0;
      while (Date.now() - started < 20000) {
        const count = document.querySelectorAll(
          ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]"
        ).length;
        if (count > 0) {
          firstAt = Date.now() - started;
          firstCount = count;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const totalMs = Date.now() - started;
      const mapSize = plugin.readingView.mapSize;
      const renderStats = plugin.readingView.renderStats;
      const lastGoogleStats = plugin.bridge.lastGoogleStats;
      const mountedMissing = Array.from(
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]")
      )
        .filter((el) => !el.dataset.dualtranTr)
        .map((el) => ({ text: (el.textContent || "").slice(0, 56), key: el.dataset.dualtranKey || null }));
      const scroller = document.querySelector(".workspace-leaf.mod-active .markdown-preview-view");
      let lastText = null;
      let lastTranslated = null;
      let mapSizeAfterScroll = null;
      let scrollStats = null;
      if (scroller) {
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const last = Array.from(scroller.querySelectorAll(".el-p")).find((el) =>
          (el.textContent || "").startsWith("Perf paragraph 999 ")
        );
        lastText = last ? (last.textContent || "").slice(0, 48) : null;
        lastTranslated = last ? last.dataset.dualtranTr || null : null;
        mapSizeAfterScroll = plugin.readingView.mapSize;
        scrollStats = plugin.readingView.renderStats;
      }
      const sourceUnchanged = before === (await window.app.vault.read(file));
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        renderedKeys,
        firstAt,
        firstCount,
        totalMs,
        mapSize,
        renderStats,
        lastGoogleStats,
        mountedMissing,
        lastText,
        lastTranslated,
        mapSizeAfterScroll,
        scrollStats,
        sourceUnchanged,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
        active: plugin.readingView.isActive,
      };
    });
    const perfLog = proxy.log.slice(perfLogStart);
    const perfSummary = { slowPerf, perfLog, ...perf };
    fs.writeFileSync(path.join(ARTIFACTS, "reading-perf-1000.json"), JSON.stringify(perfSummary, null, 2));
    assert(perf.firstCount > 0, `1,000-block fixture never rendered a translation: ${JSON.stringify(perf)}`);
    assert(perf.mapSize === 1000, `1,000-block map is incomplete: ${JSON.stringify(perf)}`);
    assert(perf.sourceUnchanged, "1,000-block reading translation modified the source note");
    assert(
      perf.mountedMissing.length === 0,
      `1,000-block run left untranslated mounted blocks: ${JSON.stringify(perf.mountedMissing)}`
    );
    assert(
      perf.lastTranslated && perf.lastTranslated.includes("译文"),
      `last block was not translated after scrolling: ${JSON.stringify({ lastText: perf.lastText, lastTranslated: perf.lastTranslated })}`
    );
    assert(
      perf.renderStats.partialEvents >= 1000,
      `expected per-unit partial events, got ${JSON.stringify(perf.renderStats)}`
    );
    assert(
      perf.renderStats.domScans < perf.renderStats.partialEvents,
      `partial updates were not coalesced: ${JSON.stringify(perf.renderStats)}`
    );
    assert(
      perf.renderStats.domScans <= 200,
      `1,000-block run did too many DOM scans: ${JSON.stringify(perf.renderStats)}`
    );
    assert(perf.restoredCount === 0 && !perf.active, "reading-restore left translations on the 1,000-block fixture");
    if (slowPerf) {
      assert(
        perf.firstAt !== null && perf.firstAt < perf.totalMs,
        `slow 1,000-block run must show the first block before completion: ${JSON.stringify(perf)}`
      );
      // Optional slow cancel: restore mid-run on a fresh 1,000-block note.
      proxy.setBehavior({ delayMs: 40, rejectAbove: 0 });
      const slowLogStart = proxy.log.length;
      const slowCancel = await page.evaluate(async () => {
        const plugin = window.app.plugins.plugins["dualtran-translate"];
        await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
        await new Promise((resolve) => setTimeout(resolve, 300));
        const file = window.app.vault.getAbstractFileByPath("v09-perf-cancel.md");
        const before = await window.app.vault.read(file);
        const leaf = window.app.workspace.getLeaf(true);
        await leaf.openFile(file);
        await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
        const renderDeadline = Date.now() + 10000;
        while (
          Date.now() < renderDeadline &&
          document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]").length === 0
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        await new Promise((resolve) => setTimeout(resolve, 700));
        await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
        const started = Date.now();
        while (
          Date.now() - started < 10000 &&
          document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]").length === 0
        ) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const firstCount = document.querySelectorAll(
          ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]"
        ).length;
        await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && plugin.readingView.isTranslating) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const settled = {
          firstCount,
          isTranslating: plugin.readingView.isTranslating,
          translations: document.querySelectorAll("[data-dualtran-tr]").length,
          mapSize: plugin.readingView.mapSize,
          active: plugin.readingView.isActive,
          sourceUnchanged: before === (await window.app.vault.read(file)),
        };
        await new Promise((resolve) => setTimeout(resolve, 600));
        return {
          ...settled,
          laterTranslations: document.querySelectorAll("[data-dualtran-tr]").length,
          laterMapSize: plugin.readingView.mapSize,
        };
      });
      const requestsAtSettle = proxy.log.length - slowLogStart;
      await sleep(400);
      const requestsAfterWait = proxy.log.length - slowLogStart;
      const slowSummary = { ...slowCancel, requestsAtSettle, requestsAfterWait };
      fs.writeFileSync(path.join(ARTIFACTS, "reading-perf-1000-cancel.json"), JSON.stringify(slowSummary, null, 2));
      assert(
        slowCancel.firstCount > 0,
        `slow 1,000-block cancel fixture never translated a block: ${JSON.stringify(slowSummary)}`
      );
      assert(slowCancel.isTranslating === false, "slow 1,000-block run stayed in flight after restore");
      assert(
        slowCancel.translations === 0 && slowCancel.laterTranslations === 0,
        `restore left translation attributes: ${JSON.stringify(slowSummary)}`
      );
      assert(
        slowCancel.mapSize === 0 && slowCancel.laterMapSize === 0 && !slowCancel.active,
        `restore left state: ${JSON.stringify(slowSummary)}`
      );
      assert(slowCancel.sourceUnchanged, "slow 1,000-block cancel modified the source note");
      assert(
        requestsAtSettle > 0 && requestsAtSettle < 50,
        `cancel did not stop the 1,000-block run early: ${JSON.stringify(slowSummary)}`
      );
      assert(
        requestsAfterWait === requestsAtSettle,
        `more Google requests were sent after cancel settled: ${JSON.stringify(slowSummary)}`
      );
      proxy.setBehavior({ delayMs: 0, rejectAbove: 0 });
    }

    // 7g) Google 429 fallback: the proxy rejects payloads over 10 units, so
    // each 20-unit chunk must back off and retry as 10+10.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 10 });
    const fallbackLogStart = proxy.log.length;
    const fallback = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, { engine: "google", targetLanguage: "zh-CN", glossary: [] });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v09-google-429.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]").length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const started = Date.now();
      let firstAt = null;
      let firstCount = 0;
      while (Date.now() - started < 15000) {
        const count = document.querySelectorAll(
          ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]"
        ).length;
        if (count > 0) {
          firstAt = Date.now() - started;
          firstCount = count;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline && plugin.readingView.isTranslating) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const totalMs = Date.now() - started;
      const mapSize = plugin.readingView.mapSize;
      const lastGoogleStats = plugin.bridge.lastGoogleStats;
      const mountedKeys = document.querySelectorAll(
        ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]"
      ).length;
      const mountedTranslated = document.querySelectorAll(
        ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-tr]"
      ).length;
      const sourceUnchanged = before === (await window.app.vault.read(file));
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        firstAt,
        firstCount,
        totalMs,
        mapSize,
        lastGoogleStats,
        mountedKeys,
        mountedTranslated,
        sourceUnchanged,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
      };
    });
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0 });
    const fallbackLog = proxy.log.slice(fallbackLogStart);
    const fallbackSummary = { fallbackLog, ...fallback };
    fs.writeFileSync(path.join(ARTIFACTS, "google-429-fallback.json"), JSON.stringify(fallbackSummary, null, 2));
    assert(
      fallback.firstCount > 0,
      `Google 429 fallback never showed a translation: ${JSON.stringify(fallbackSummary)}`
    );
    assert(
      fallback.firstAt !== null && fallback.firstAt < fallback.totalMs,
      `first chunk must appear before completion: ${JSON.stringify(fallbackSummary)}`
    );
    assert(fallback.mapSize === 40, `Google 429 fallback map is incomplete: ${JSON.stringify(fallbackSummary)}`);
    assert(
      fallback.lastGoogleStats && fallback.lastGoogleStats.retries === 2 && fallback.lastGoogleStats.failedUnits === 0,
      `Google 429 stats missing: ${JSON.stringify(fallbackSummary)}`
    );
    assert(
      fallback.mountedKeys === fallback.mountedTranslated && fallback.mountedKeys > 0,
      `Google 429 fallback left untranslated blocks: ${JSON.stringify(fallbackSummary)}`
    );
    assert(fallback.sourceUnchanged, "Google 429 fallback modified the source note");
    assert(fallback.restoredCount === 0, "Google 429 fallback restore left attributes");
    assert(
      JSON.stringify(fallbackLog.map((entry) => entry.items)) === JSON.stringify([20, 10, 10, 20, 10, 10]) &&
        JSON.stringify(fallbackLog.map((entry) => entry.status)) === JSON.stringify([429, 200, 200, 429, 200, 200]),
      `Google 429 fallback wire pattern changed: ${JSON.stringify(fallbackLog)}`
    );

    // 7g2) Google all-failed batch (DUAA-102 D2): when every unit gets a 429 the
    // reading view must surface the engine error instead of a successful
    // "translated 0 paragraphs" notice.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: true });
    const failLogStart = proxy.log.length;
    const failureRun = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 300));
      Object.assign(plugin.settings, { engine: "google", targetLanguage: "zh-CN", glossary: [] });
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v09-google-fail.md");
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(
          ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]"
        ).length === 0
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      // executeCommandById does not await the async handler: wait until the run
      // has been observed in flight and then settles (it sleeps ~1 s on 429).
      const deadline = Date.now() + 30000;
      let sawTranslating = false;
      while (Date.now() < deadline) {
        if (plugin.readingView.isTranslating) sawTranslating = true;
        else if (sawTranslating) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      // Obsidian attaches Notice elements to activeWindow.document, which is
      // not always the page's `document` under the headless xvfb run.
      const noticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map(
        (node) => node.textContent || ""
      );
      const summary = {
        notices,
        mapSize: plugin.readingView.mapSize,
        lastGoogleStats: plugin.bridge.lastGoogleStats,
        doneNotice: plugin.t("noticeReadingDone", { COUNT: 0 }),
      };
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await new Promise((resolve) => setTimeout(resolve, 350));
      return {
        ...summary,
        restoredCount: document.querySelectorAll("[data-dualtran-tr]").length,
      };
    });
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: false });
    const failLog = proxy.log.slice(failLogStart);
    const failureSummary = { failLog, ...failureRun };
    fs.writeFileSync(
      path.join(ARTIFACTS, "google-all-failed.json"),
      JSON.stringify(failureSummary, null, 2)
    );
    assert(
      failureRun.notices.some((text) => text.includes("HTTP 429")),
      `all-failed Google run hid the engine error: ${JSON.stringify(failureSummary)}`
    );
    assert(
      !failureRun.notices.some((text) => text.includes(failureRun.doneNotice)),
      `all-failed Google run still showed the success notice: ${JSON.stringify(failureSummary)}`
    );
    assert(
      failureRun.mapSize === 0,
      `all-failed Google run put entries in the map: ${JSON.stringify(failureSummary)}`
    );
    assert(
      failLog.length === 2 && failLog.every((entry) => entry.status === 429 && entry.items === 1),
      `all-failed Google wire pattern changed: ${JSON.stringify(failureSummary)}`
    );
    assert(failureRun.restoredCount === 0, "all-failed Google restore left attributes");

    // 7g3) Structured all-failed note (171 W8 / DUAA-107): a callout note with
    // a blank `>` line under rejectAll must surface HTTP 429, suppress the
    // success notice, leave the map/cache empty and block per-block fallbacks.
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: true, rejectConnect: false, verbatim: false });
    const structuredFailLogStart = proxy.log.length;
    const structuredFail = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(300);
      Object.assign(plugin.settings, { engine: "google", sourceLanguage: "auto", targetLanguage: "zh-CN", glossary: [] });
      await plugin.saveSettings();
      const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
      await window.app.vault.adapter.write(cachePath, JSON.stringify({ version: 2, entries: {} }));
      plugin.readingCache.entries.clear();
      plugin.readingCache.dirty = false;
      await plugin.readingCache.load();
      const file = window.app.vault.getAbstractFileByPath("v11-structured-fail.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .callout-content li").length === 0
      ) {
        await sleep(50);
      }
      await sleep(250);
      const priorNoticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 30000;
      let sawTranslating = false;
      while (Date.now() < deadline) {
        if (plugin.readingView.isTranslating) sawTranslating = true;
        else if (sawTranslating) break;
        await sleep(50);
      }
      await sleep(250);
      const noticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map((node) => node.textContent || "");
      let cache = null;
      try {
        cache = JSON.parse(await window.app.vault.adapter.read(cachePath));
      } catch {
        cache = null;
      }
      const summary = {
        notices,
        doneNotice: plugin.t("noticeReadingDone", { COUNT: 0 }),
        mapSize: plugin.readingView.mapSize,
        fallbacksBlocked: plugin.readingView.fallbacksBlocked === true,
        cacheDirty: plugin.readingCache.dirty === true,
        cache,
        sourceUnchanged: before === (await window.app.vault.read(file)),
      };
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(350);
      return { ...summary, restoredCount: document.querySelectorAll("[data-dualtran-tr]").length };
    });
    const structuredLogAtSettle = proxy.log.length;
    await sleep(1200);
    assert(
      proxy.log.length === structuredLogAtSettle,
      `structured all-failed run issued ${proxy.log.length - structuredLogAtSettle} per-block request(s) after settle`
    );
    const structuredFailLog = proxy.log.slice(structuredFailLogStart);
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: false, rejectConnect: false });
    const structuredFailSummary = { structuredFailLog, ...structuredFail };
    fs.writeFileSync(
      path.join(ARTIFACTS, "google-structured-all-failed.json"),
      JSON.stringify(structuredFailSummary, null, 2)
    );
    assert(
      structuredFailLog.length > 0 &&
        structuredFailLog.every((entry) => entry.blanks === 0 && entry.status === 429),
      `structured all-failed wire pattern changed: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(
      structuredFail.notices.some((text) => text.includes("HTTP 429")),
      `structured all-failed hid HTTP 429: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(
      !structuredFail.notices.some((text) => text.includes(structuredFail.doneNotice)),
      `structured all-failed showed the success notice: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(structuredFail.mapSize === 0, `structured all-failed left map entries: ${JSON.stringify(structuredFailSummary)}`);
    assert(
      structuredFail.fallbacksBlocked === true,
      `structured all-failed did not block fallbacks: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(
      structuredFail.cacheDirty === false,
      `structured all-failed dirtied the reading cache: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(
      !structuredFail.cache || Object.keys(structuredFail.cache.entries || {}).length === 0,
      `structured all-failed persisted cache entries: ${JSON.stringify(structuredFailSummary)}`
    );
    assert(
      structuredFail.sourceUnchanged && structuredFail.restoredCount === 0,
      `structured all-failed left state behind: ${JSON.stringify(structuredFailSummary)}`
    );

    // 7g4) Network-down all-failed (171 W9): the proxy refuses the CONNECT
    // tunnel; the same I9 oracle applies (error notice with the reason, no
    // success notice, map 0, no cache write, no per-block fallbacks).
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: false, rejectConnect: true, verbatim: false });
    const netFailLogStart = proxy.log.length;
    const netFail = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(300);
      Object.assign(plugin.settings, { engine: "google", sourceLanguage: "auto", targetLanguage: "zh-CN", glossary: [] });
      await plugin.saveSettings();
      const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
      await window.app.vault.adapter.write(cachePath, JSON.stringify({ version: 2, entries: {} }));
      plugin.readingCache.entries.clear();
      plugin.readingCache.dirty = false;
      await plugin.readingCache.load();
      const file = window.app.vault.getAbstractFileByPath("v09-google-fail.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      const renderDeadline = Date.now() + 10000;
      while (
        Date.now() < renderDeadline &&
        document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]").length === 0
      ) {
        await sleep(50);
      }
      await sleep(250);
      const priorNoticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
      await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
      const deadline = Date.now() + 25000;
      let sawTranslating = false;
      while (Date.now() < deadline) {
        if (plugin.readingView.isTranslating) sawTranslating = true;
        else if (sawTranslating) break;
        await sleep(50);
      }
      await sleep(250);
      const noticeDocument =
        typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
      const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map((node) => node.textContent || "");
      let cache = null;
      try {
        cache = JSON.parse(await window.app.vault.adapter.read(cachePath));
      } catch {
        cache = null;
      }
      const summary = {
        notices,
        doneNotice: plugin.t("noticeReadingDone", { COUNT: 0 }),
        cancelledNotice: plugin.t("noticeCancelled"),
        mapSize: plugin.readingView.mapSize,
        fallbacksBlocked: plugin.readingView.fallbacksBlocked === true,
        cacheDirty: plugin.readingCache.dirty === true,
        cache,
        sourceUnchanged: before === (await window.app.vault.read(file)),
      };
      await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
      await sleep(350);
      return { ...summary, restoredCount: document.querySelectorAll("[data-dualtran-tr]").length };
    });
    const netLogAtSettle = proxy.log.length;
    await sleep(800);
    assert(
      proxy.log.length === netLogAtSettle,
      `network-down run issued ${proxy.log.length - netLogAtSettle} per-block request(s) after settle`
    );
    proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: false, rejectConnect: false });
    const netFailLog = proxy.log.slice(netFailLogStart);
    const netFailSummary = { netFailLog, ...netFail };
    fs.writeFileSync(path.join(ARTIFACTS, "google-network-down.json"), JSON.stringify(netFailSummary, null, 2));
    const netErrorNotices = netFail.notices.filter(
      (text) => text && !text.includes(netFail.cancelledNotice) && !text.includes(netFail.doneNotice)
    );
    assert(netErrorNotices.length >= 1, `network-down run showed no error notice: ${JSON.stringify(netFailSummary)}`);
    assert(
      !netFail.notices.some((text) => text.includes(netFail.doneNotice)),
      `network-down run showed the success notice: ${JSON.stringify(netFailSummary)}`
    );
    assert(netFail.mapSize === 0, `network-down run left map entries: ${JSON.stringify(netFailSummary)}`);
    assert(netFail.fallbacksBlocked === true, `network-down run did not block fallbacks: ${JSON.stringify(netFailSummary)}`);
    assert(netFail.cacheDirty === false, `network-down run dirtied the cache: ${JSON.stringify(netFailSummary)}`);
    assert(
      !netFail.cache || Object.keys(netFail.cache.entries || {}).length === 0,
      `network-down run persisted cache entries: ${JSON.stringify(netFailSummary)}`
    );
    assert(
      netFailLog.every((entry) => entry.blanks === 0),
      `network-down wire log carried a blank unit: ${JSON.stringify(netFailSummary)}`
    );
    assert(
      netFail.sourceUnchanged && netFail.restoredCount === 0,
      `network-down run left state behind: ${JSON.stringify(netFailSummary)}`
    );

    // 7g5) Partial failure (171 W8 I10): one unit translates, the other gets a
    // 429 -> noticeError + noticePartial with the failed count, translated
    // block != source, clean cache, no per-block fallbacks.
    {
      const partialLogStart = proxy.log.length;
      proxy.setBehavior({
        delayMs: 0,
        rejectAbove: 0,
        rejectAll: false,
        rejectConnect: false,
        verbatim: false,
        // request 1 = 2-unit batch -> 429; retry sub-batch 2 succeeds; retry
        // sub-batch 3 -> 429.
        rejectRequests: [partialLogStart + 1, partialLogStart + 3],
      });
      const partialFail = await page.evaluate(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const plugin = window.app.plugins.plugins["dualtran-translate"];
        await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
        await sleep(300);
        Object.assign(plugin.settings, { engine: "google", sourceLanguage: "auto", targetLanguage: "zh-CN", glossary: [] });
        await plugin.saveSettings();
        const cachePath = `${window.app.vault.configDir}/plugins/dualtran-translate/cache.json`;
        await window.app.vault.adapter.write(cachePath, JSON.stringify({ version: 2, entries: {} }));
        plugin.readingCache.entries.clear();
        plugin.readingCache.dirty = false;
        await plugin.readingCache.load();
        const file = window.app.vault.getAbstractFileByPath("v11-partial-fail.md");
        const before = await window.app.vault.read(file);
        const leaf = window.app.workspace.getLeaf(true);
        await leaf.openFile(file);
        await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
        const renderDeadline = Date.now() + 10000;
        while (
          Date.now() < renderDeadline &&
          document.querySelectorAll(
            ".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]"
          ).length < 2
        ) {
          await sleep(50);
        }
        await sleep(250);
        const priorNoticeDocument =
          typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
        priorNoticeDocument.querySelectorAll(".notice").forEach((node) => node.remove());
        await window.app.commands.executeCommandById("dualtran-translate:reading-translate");
        const deadline = Date.now() + 25000;
        let sawTranslating = false;
        while (Date.now() < deadline) {
          if (plugin.readingView.isTranslating) sawTranslating = true;
          else if (sawTranslating) break;
          await sleep(50);
        }
        await sleep(250);
        const noticeDocument =
          typeof activeWindow !== "undefined" && activeWindow.document ? activeWindow.document : document;
        const notices = Array.from(noticeDocument.querySelectorAll(".notice")).map((node) => node.textContent || "");
        const blocks = Array.from(
          document.querySelectorAll(".workspace-leaf.mod-active .markdown-preview-view .el-p[data-dualtran-key]")
        ).map((el) => ({ source: (el.textContent || "").trim(), translated: el.dataset.dualtranTr || null }));
        let cache = null;
        try {
          cache = JSON.parse(await window.app.vault.adapter.read(cachePath));
        } catch {
          cache = null;
        }
        const summary = {
          notices,
          doneNotice: plugin.t("noticeReadingDone", { COUNT: 0 }),
          partialNotice: plugin.t("noticePartial", { FAILED: 1 }),
          mapSize: plugin.readingView.mapSize,
          fallbacksBlocked: plugin.readingView.fallbacksBlocked === true,
          cacheDirty: plugin.readingCache.dirty === true,
          cache,
          blocks,
          sourceUnchanged: before === (await window.app.vault.read(file)),
        };
        await window.app.commands.executeCommandById("dualtran-translate:reading-restore");
        await sleep(350);
        return { ...summary, restoredCount: document.querySelectorAll("[data-dualtran-tr]").length };
      });
      const partialLogAtSettle = proxy.log.length;
      await sleep(1000);
      assert(
        proxy.log.length === partialLogAtSettle,
        `partial-failure run issued ${proxy.log.length - partialLogAtSettle} per-block request(s) after settle`
      );
      const partialLog = proxy.log.slice(partialLogStart);
      proxy.setBehavior({ delayMs: 0, rejectAbove: 0, rejectAll: false, rejectConnect: false, rejectRequests: [] });
      const partialSummary = { partialLog, ...partialFail };
      fs.writeFileSync(path.join(ARTIFACTS, "google-partial-failure.json"), JSON.stringify(partialSummary, null, 2));
      assert(
        JSON.stringify(partialLog.map((entry) => [entry.items, entry.status])) ===
          JSON.stringify([[2, 429], [1, 200], [1, 429]]),
        `partial-failure wire pattern changed: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialLog.every((entry) => entry.blanks === 0),
        `partial-failure wire log carried a blank unit: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialFail.notices.some((text) => text.includes("HTTP 429")),
        `partial failure hid the engine error: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialFail.notices.some((text) => text.includes(partialFail.partialNotice)),
        `partial failure missed noticePartial with FAILED=1: ${JSON.stringify(partialSummary)}`
      );
      assert(
        !partialFail.notices.some((text) => text.includes(partialFail.doneNotice)),
        `partial failure showed the plain success notice: ${JSON.stringify(partialSummary)}`
      );
      assert(partialFail.mapSize === 1, `partial-failure map should hold 1 translation: ${JSON.stringify(partialSummary)}`);
      const translatedBlocks = partialFail.blocks.filter((block) => block.translated !== null);
      assert(translatedBlocks.length === 1, `partial failure translated wrong block count: ${JSON.stringify(partialSummary)}`);
      assert(
        translatedBlocks[0].translated !== translatedBlocks[0].source,
        `partial failure surfaced a verbatim translation: ${JSON.stringify(partialSummary)}`
      );
      const partialSources = partialFail.blocks.map((block) => block.source);
      const cachedValues = partialFail.cache?.entries ? Object.values(partialFail.cache.entries) : [];
      assert(
        !cachedValues.some((value) => partialSources.some((source) => source && value === source)),
        `partial-failure cache holds a verbatim source: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialFail.fallbacksBlocked === true,
        `partial-failure run did not block fallbacks: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialFail.cacheDirty === false,
        `partial-failure run left the cache dirty: ${JSON.stringify(partialSummary)}`
      );
      assert(
        partialFail.sourceUnchanged && partialFail.restoredCount === 0,
        `partial-failure run left state behind: ${JSON.stringify(partialSummary)}`
      );
    }

    // 8) glossary protection reaches the real bridge (AI mock echoes the token)
    mock.setAi({ status: 200, echoTokens: true, delayMs: 0 });
    const glossary = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
        glossary: [{ source: "neural network", target: "神经网络" }],
      });
      await plugin.saveSettings();
      const [result] = await plugin.bridge.translateTexts(["A neural network."]);
      return { result, sent: result && result.text };
    }, mock.origin);
    assert(glossary.result?.ok, `glossary bridge translation failed: ${JSON.stringify(glossary)}`);
    assert(glossary.result.text.includes("神经网络"), `glossary target missing: ${JSON.stringify(glossary)}`);
    assert(!glossary.result.text.includes("⟦GT:"), `glossary token leaked: ${JSON.stringify(glossary)}`);

    // 9) folder batch: two notes, skip-existing on the second run, source untouched
    const batch = await page.evaluate(async (origin) => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      Object.assign(plugin.settings, {
        engine: "ai",
        targetLanguage: "zh-CN",
        aiProvider: "openai",
        aiApiKey: "test-key",
        aiModel: "gpt-5",
        aiBaseUrl: origin + "/v1",
        aiReasoningDepth: "high",
        glossary: [{ source: "world", target: "世界" }],
        batchConcurrency: 2,
      });
      await plugin.saveSettings();
      if (!window.app.vault.getAbstractFileByPath("batch")) await window.app.vault.createFolder("batch");
      const sources = {
        "batch/a.md": "Hello world from A.\n",
        "batch/b.md": "Hello world from B.\n",
      };
      for (const [path, text] of Object.entries(sources)) {
        const existing = window.app.vault.getAbstractFileByPath(path);
        if (existing) await window.app.vault.modify(existing, text);
        else await window.app.vault.create(path, text);
      }
      const beforeA = await window.app.vault.read(window.app.vault.getAbstractFileByPath("batch/a.md"));
      const beforeB = await window.app.vault.read(window.app.vault.getAbstractFileByPath("batch/b.md"));
      const options = {
        folder: "batch",
        recursive: false,
        mode: "bilingual",
        targetLanguage: "zh-CN",
        skipExisting: true,
        limit: 20,
      };
      await plugin.startBatch(options);
      const outA = window.app.vault.getAbstractFileByPath("batch/a.bilingual.md");
      const outB = window.app.vault.getAbstractFileByPath("batch/b.bilingual.md");
      const firstA = outA ? await window.app.vault.read(outA) : "";
      const firstB = outB ? await window.app.vault.read(outB) : "";
      const afterA = await window.app.vault.read(window.app.vault.getAbstractFileByPath("batch/a.md"));
      const afterB = await window.app.vault.read(window.app.vault.getAbstractFileByPath("batch/b.md"));
      await plugin.startBatch(options);
      return {
        beforeA,
        beforeB,
        afterA,
        afterB,
        firstA,
        firstB,
        secondAExists: !!window.app.vault.getAbstractFileByPath("batch/a.bilingual (2).md"),
        secondBExists: !!window.app.vault.getAbstractFileByPath("batch/b.bilingual (2).md"),
        stateCleared: !plugin.batchState,
        running: plugin.batchRunning,
      };
    }, mock.origin);
    assert(batch.beforeA === batch.afterA && batch.beforeB === batch.afterB, "batch modified a source note");
    assert(batch.firstA.includes("世界") && batch.firstB.includes("世界"), `batch outputs missing glossary target: ${JSON.stringify(batch)}`);
    assert(!batch.secondAExists && !batch.secondBExists, "batch overwrote or duplicated an existing output");
    assert(batch.stateCleared && !batch.running, `batch state was not cleared: ${JSON.stringify(batch)}`);

    // 10) reading selection bubble: opt-in, settled selection, panel, no edit
    const bubble = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.readingSelectionBubble = true;
      await plugin.saveSettings();
      const file = window.app.vault.getAbstractFileByPath("v06-reading.md");
      const before = await window.app.vault.read(file);
      const leaf = window.app.workspace.getLeaf(true);
      await leaf.openFile(file);
      await leaf.setViewState({ type: "markdown", state: { file: file.path, mode: "preview" } });
      await new Promise((resolve) => setTimeout(resolve, 800));
      const paragraph = document.querySelector(".markdown-preview-view .el-p");
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const button = document.querySelector(".dualtran-selection-bubble.is-visible");
      if (button) button.click();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !document.querySelector(".dualtran-selection-panel.is-visible")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      const panel = document.querySelector(".dualtran-selection-panel.is-visible");
      let text = panel ? panel.textContent : "";
      const answerDeadline = Date.now() + 5000;
      while (Date.now() < answerDeadline && !/译文|failed|失败/.test(text)) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        text = panel ? panel.textContent : "";
      }
      return {
        button: !!button,
        panel: !!panel,
        text,
        sourceUnchanged: before === (await window.app.vault.read(file)),
        after: await window.app.vault.read(file),
      };
    });
    assert(bubble.button, `selection bubble button did not appear: ${JSON.stringify(bubble)}`);
    assert(bubble.panel, `selection bubble panel did not open: ${JSON.stringify(bubble)}`);
    assert(bubble.text.includes("译文"), `selection bubble translation missing: ${JSON.stringify(bubble)}`);
    assert(bubble.sourceUnchanged, "selection bubble modified the source note");

    // 11) stale translation: change the source, then the index check reports it
    const stale = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      const file = window.app.vault.getAbstractFileByPath("v05-note.md");
      const before = await window.app.vault.read(file);
      await window.app.vault.modify(file, before + "\nChanged after translation.\n");
      const after = await window.app.vault.read(file);
      let checkError = null;
      try {
        await plugin.checkStaleTranslations();
      } catch (error) {
        checkError = String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return {
        sourceChanged: before !== after,
        sourceLength: after.length,
        checkError,
        modal: Array.from(document.querySelectorAll(".modal")).map((node) => node.textContent).join("\n"),
        notices: Array.from(document.querySelectorAll(".notice")).map((node) => node.textContent),
        indexSize: plugin.translationIndex ? plugin.translationIndex.size : -1,
        entries: plugin.translationIndex ? plugin.translationIndex.all() : [],
        entry: plugin.translationIndex ? plugin.translationIndex.get("v05-note.md") : null,
        outputExists: !!window.app.vault.getAbstractFileByPath("v05-note.bilingual.md"),
      };
    });
    let staleText = stale.modal + " " + stale.notices.join(" ");
    if (!/v05-note\.md|过期|stale/i.test(staleText)) {
      for (const candidate of browser.contexts()[0].pages()) {
        const text = await candidate
          .evaluate(() => Array.from(document.querySelectorAll(".modal, .notice")).map((node) => node.textContent).join(" "))
          .catch(() => "");
        staleText += " " + text;
      }
    }
    assert(
      /v05-note\.md|过期|stale/i.test(staleText),
      `stale check did not report the changed source: ${JSON.stringify(stale)}`
    );

    // 12) output folder: translated copies go under 译文/ when selected
    const outFolder = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.outputFolder = "译文";
      await plugin.saveSettings();
      const source = "# Folder test\n\nHello world.\n";
      const path = "v08-output.md";
      let file = window.app.vault.getAbstractFileByPath(path);
      if (!file) file = await window.app.vault.create(path, source);
      else await window.app.vault.modify(file, source);
      await plugin.translateNoteToCopy(source, file, {
        mode: "bilingual",
        targetLanguage: "zh-CN",
        translateFileName: false,
        addBacklink: false,
      });
      const output = window.app.vault.getAbstractFileByPath("译文/v08-output.bilingual.md");
      const root = window.app.vault.getAbstractFileByPath("v08-output.bilingual.md");
      const content = output ? await window.app.vault.read(output) : "";
      plugin.settings.outputFolder = "";
      await plugin.saveSettings();
      return { exists: !!output, rootExists: !!root, content };
    });
    assert(outFolder.exists, `output folder did not receive the translated copy: ${JSON.stringify(outFolder)}`);
    assert(!outFolder.rootExists, "translated copy also appeared in the source folder");
    assert(outFolder.content.includes("译文"), `translated copy is empty: ${JSON.stringify(outFolder)}`);

    // 13) review prompt: local threshold, shown in whichever window Obsidian uses
    const review = await page.evaluate(async () => {
      const plugin = window.app.plugins.plugins["dualtran-translate"];
      plugin.settings.reviewPromptDone = false;
      plugin.settings.reviewPromptedAt = 0;
      plugin.settings.successCount = 10;
      plugin.maybeShowReviewPrompt();
      await new Promise((resolve) => setTimeout(resolve, 400));
      return {
        shown: plugin.reviewPromptShowing,
        modal: Array.from(document.querySelectorAll(".modal")).map((node) => node.textContent).join("\n"),
      };
    });
    let reviewText = review.modal;
    for (const candidate of browser.contexts()[0].pages()) {
      const text = await candidate
        .evaluate(() => Array.from(document.querySelectorAll(".modal")).map((node) => node.textContent).join("\n"))
        .catch(() => "");
      reviewText += "\n" + text;
    }
    assert(review.shown || /DualTran|review|评价|评价/.test(reviewText), `review prompt did not open: ${JSON.stringify(review)}`);

    fs.writeFileSync(path.join(ARTIFACTS, "ok.txt"), "obsidian e2e passed\n");
    console.log("\nObsidian E2E: all checks passed");
  } finally {
    if (browser) await browser.close().catch(() => {});
    child.kill("SIGTERM");
    await sleep(1500);
    if (!child.killed) child.kill("SIGKILL");
    fs.writeFileSync(path.join(ARTIFACTS, "obsidian.log"), log.join("").slice(-20000));
    fs.writeFileSync(path.join(ARTIFACTS, "proxy-seen.json"), JSON.stringify(proxy.seen, null, 2));
    await mock.close();
    await proxy.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("Obsidian E2E failed:", error);
  try {
    fs.writeFileSync(path.join(ARTIFACTS, "error.txt"), String(error && error.stack ? error.stack : error));
  } catch {
    /* artifacts may not exist */
  }
  process.exit(1);
});
