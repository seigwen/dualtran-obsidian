/**
 * e2e/uj/home-node-uj.mjs — Windows home-node driver for the user-journey
 * acceptance lane (DUAA-111 / plan 172).
 *
 * The Linux runner (e2e/uj/run-uj.mjs) is the smoke lane. The release-gate
 * evidence comes from the real host: Obsidian 1.16.2 on WIN-V2O520NNITN,
 * driven over CDP on a dedicated profile + dedicated `DualTran-Acceptance`
 * vault. This file is bundled by scripts/build-uj-home.mjs into one CJS file
 * (fixtures + mitm certificate embedded) and executed through node-task.sh.
 *
 * Config (optional JSON, defaults below):
 *   C:/DualTran-node/incoming/duaa111-uj-config.json
 *   { obsidianExe, obsidianVersion, profile, vaultRoot, buildDir, port,
 *     scenarios, longParagraphs }
 *
 * Evidence directory: $DUALTRAN_OUT (node-task.sh sets it to C:/DualTran-node/out/<tag>).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright-core";
import { startMitmProxy } from "../mitm-proxy.mjs";
import { runSuite, selectScenarios } from "./engine.mjs";
import { startAiMock } from "./ai-mock.mjs";
import { ACCEPTANCE_VAULT_NAME, writeUtf8NoBom } from "./vault-factory.mjs";

const CONFIG_PATH = "C:/DualTran-node/incoming/duaa111-uj-config.json";
const AGENT = "C:/DualTran-node/agent/DualTranSessionAgent.exe";

const DEFAULTS = {
  obsidianExe: "C:/DualTran-node/test/Obsidian-1.16.2-full/Obsidian.exe",
  obsidianVersion: "1.16.2",
  // Dedicated profile + vault root: never touches the user's DualTran-Empty,
  // the shared UI-test vault, or a parallel QA walkthrough vault.
  profile: "C:/DualTran-node/test/obsidian-uj-profile",
  vaultRoot: "C:/DualTran-node/test/uj-acceptance",
  buildDir: "C:/DualTran-node/incoming/duaa111-uj-build",
  port: 9225,
  // null → every `smoke: true` scenario in e2e/uj/scenarios.mjs
  scenarios: null,
  longParagraphs: 1000,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readConfig() {
  const config = { ...DEFAULTS };
  if (fs.existsSync(CONFIG_PATH)) {
    Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")));
    console.log(`[uj-home] config: ${CONFIG_PATH}`);
  }
  for (const [envKey, key] of [
    ["UJ_OBSIDIAN_EXE", "obsidianExe"],
    ["UJ_PROFILE", "profile"],
    ["UJ_VAULT_ROOT", "vaultRoot"],
    ["UJ_BUILD_DIR", "buildDir"],
  ]) {
    if (process.env[envKey]) config[key] = process.env[envKey];
  }
  if (process.env.UJ_PORT) config.port = Number(process.env.UJ_PORT);
  if (process.env.UJ_SCENARIOS) {
    config.scenarios = process.env.UJ_SCENARIOS.split(",").map((id) => id.trim()).filter(Boolean);
  }
  return config;
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function ps(command) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], {
    encoding: "utf8",
  });
}

function profileToken(profile) {
  return path.basename(String(profile).replace(/\\/g, "/"));
}

/** Kill only the Obsidian processes launched with our dedicated profile. */
function killOurObsidian(profile) {
  const token = profileToken(profile);
  try {
    ps(
      `Get-CimInstance Win32_Process -Filter "Name='Obsidian.exe'" | Where-Object { $_.CommandLine -like '*${token}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    );
  } catch {
    /* nothing to kill */
  }
}

/** Keep the newest N `run-<stamp>` vault roots so the node disk stays bounded. */
function pruneOldRuns(root, keep = 3) {
  try {
    const dirs = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^run-\d{8}T\d{6}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    for (const name of dirs.slice(0, Math.max(0, dirs.length - keep))) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    }
  } catch {
    /* best effort */
  }
}

function countOurObsidian(profile) {
  const token = profileToken(profile);
  try {
    const out = ps(
      `@(Get-CimInstance Win32_Process -Filter "Name='Obsidian.exe'" | Where-Object { $_.CommandLine -like '*${token}*' }).Count`
    );
    return Number(String(out).trim()) || 0;
  } catch {
    return 0;
  }
}

/** Point the dedicated profile's vault registry at the vault for this boot. */
function writeProfileRegistry(profile, vaultPath) {
  fs.mkdirSync(profile, { recursive: true });
  const vaultId = crypto.createHash("sha256").update(vaultPath).digest("hex").slice(0, 16);
  const registry = {
    vaults: { [vaultId]: { path: vaultPath, ts: Date.now(), open: true } },
  };
  const file = path.join(profile, "obsidian.json");
  writeUtf8NoBom(file, JSON.stringify(registry));
  return file;
}

async function waitForEndpoint(url, timeoutMs = 90000) {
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

async function waitFor(fn, { timeout = 30000, interval = 300, label = "condition" } = {}) {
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

/** Sync on purpose: ctx.pages() in the shared engine iterates the result. */
function allPages(browser) {
  return browser.contexts().flatMap((context) => context.pages());
}

/** Click a modal button on whichever page owns a modal matching the regex. */
async function clickModalButton(browser, labelRegex) {
  for (const page of await allPages(browser)) {
    const clicked = await page
      .evaluate((source) => {
        const re = new RegExp(source, "i");
        const modals = Array.from(document.querySelectorAll(".modal, .modal-container"));
        for (const modal of modals) {
          const button = Array.from(modal.querySelectorAll("button")).find(
            (node) =>
              re.test((node.textContent || "").trim()) &&
              !node.disabled &&
              !node.classList.contains("mod-loading")
          );
          if (button) {
            button.click();
            return (button.textContent || "").trim();
          }
        }
        return null;
      }, labelRegex.source)
      .catch(() => null);
    if (clicked) return clicked;
  }
  return null;
}

/**
 * Obsidian 1.16 vault-trust prompt ("你是否信任这个仓库的作者？").
 *
 * Clicking its enable button starts `plugins.setEnable(true)` and the button
 * gets `mod-loading` until plugin loading finishes. Clicking it again re-runs
 * the handler (which opens Settings), so callers wait while `loading` is true.
 */
async function trustDialogState(browser) {
  for (const page of await allPages(browser)) {
    const state = await page
      .evaluate(() => {
        const modal = Array.from(document.querySelectorAll(".modal")).find(
          (node) =>
            node.classList.contains("mod-trust-folder") ||
            /信任仓库作者|Trust author/i.test(node.innerText || "")
        );
        if (!modal) return null;
        const button = Array.from(modal.querySelectorAll("button")).find((node) =>
          /信任仓库作者|信任并启用|Trust author|enable plugins|启用插件/i.test((node.textContent || "").trim())
        );
        return {
          label: button ? (button.textContent || "").trim() : null,
          loading: !button || button.disabled || button.classList.contains("mod-loading"),
        };
      })
      .catch(() => null);
    if (state) return state;
  }
  return null;
}

/** Close any stray modal that is not a first-run prompt (what's-new, release notes…). */
async function dismissStrayModals(browser) {
  for (const page of await allPages(browser)) {
    await page
      .evaluate(() => {
        const modals = Array.from(document.querySelectorAll(".modal"));
        for (const modal of modals) {
          // Structural guard: the first-run prompt owns DOM markers, so this
          // check does not depend on the host/UI copy or on load timing.
          if (
            modal.classList.contains("dualtran-first-run") ||
            modal.querySelector(".dualtran-first-run, .dualtran-first-run-later")
          ) continue;
          const close = modal.querySelector(".modal-close-button");
          if (close) close.click();
        }
      })
      .catch(() => {});
  }
}

async function pluginLoaded(browser) {
  for (const page of await allPages(browser)) {
    const loaded = await page
      .evaluate(() => !!(window.app?.plugins?.plugins?.["dualtran-translate"]))
      .catch(() => false);
    if (loaded) return true;
  }
  return false;
}

/** Is there a settings window open (Obsidian opens settings as its own CDP page)? */
async function settingsPage(browser) {
  for (const page of await allPages(browser)) {
    const isSettings = await page
      .evaluate(() => !!document.querySelector(".vertical-tab-nav-item, .vertical-tab-content"))
      .catch(() => false);
    if (isSettings) return page;
  }
  return null;
}

/**
 * Bring a freshly-opened vault with community-plugins.json to "DualTran loaded":
 *   1. Obsidian 1.16 asks "open in safe mode?" for a vault with plugins.
 *   2. Turning community plugins back on may show a trust prompt.
 *   3. If the plugin id is still not enabled, toggle its community row.
 */
async function ensurePluginEnabled(browser, mainPage) {
  const deadline = Date.now() + 90000;
  let trustClicks = 0;
  let safeClicks = 0;
  let settingsClicks = 0;
  let rowToggles = 0;
  // Obsidian 1.16 finishes plugin startup (and shows the vault-trust dialog)
  // asynchronously after `window.app` exists. Opening Settings before that
  // dialog appears creates a focused popout window; the plugin's first-run
  // modal (opened from onLayoutReady) then attaches to the popout and is
  // destroyed when closeSettingsWindows() closes it (DUAA-120). Wait for the
  // vault's own prompt before falling back to Settings.
  const vaultHasCommunityPlugins = await mainPage
    .evaluate(() => window.app.vault.adapter.exists(".obsidian/community-plugins.json"))
    .catch(() => false);
  const trustWaitUntil = vaultHasCommunityPlugins ? Date.now() + 15000 : 0;
  while (Date.now() < deadline) {
    if (await pluginLoaded(browser)) return true;
    // 1) Obsidian 1.16 trust dialog vs. safe-mode prompt.
    // The trust dialog ("你是否信任这个仓库的作者？") has BOTH buttons:
    // 「在安全模式中打开该仓库」 and 「信任仓库作者并启用插件」. Match trust
    // FIRST, otherwise the safe-mode regex clicks the wrong button and the
    // plugin never loads. A safe-mode-only prompt (no trust button) still falls
    // through to the second match.
    const trust = await trustDialogState(browser);
    if (trust) {
      if (!trust.loading) {
        const clicked = await clickModalButton(browser, /信任仓库作者|信任并启用|Trust author|enable plugins|启用插件/i);
        if (clicked) trustClicks += 1;
      }
      await sleep(600);
      continue;
    }
    const safe = await clickModalButton(browser, /在安全模式中打开|Open vault in safe mode/i);
    if (safe) {
      safeClicks += 1;
      await sleep(1500);
      continue;
    }
    if (Date.now() < trustWaitUntil && !(await settingsPage(browser))) {
      await sleep(300);
      continue;
    }
    const generic = await clickModalButton(browser, /信任仓库作者|Trust author|信任|enable plugins|启用插件/i);
    if (generic) {
      trustClicks += 1;
      await sleep(1200);
      continue;
    }
    await dismissStrayModals(browser);
    // 2) turn community plugins on through the settings page
    let settings = await settingsPage(browser);
    if (!settings) {
      await mainPage
        .evaluate(() => {
          try {
            window.app.setting.open();
          } catch {
            /* older builds open through the command */
          }
        })
        .catch(() => {});
      await sleep(800);
      settings = await settingsPage(browser);
    }
    if (settings && settingsClicks < 6) {
      const clickedTab = await settings
        .evaluate(() => {
          const tab = Array.from(document.querySelectorAll(".vertical-tab-nav-item")).find((el) =>
            /Community plugins|第三方插件/i.test(el.textContent || "")
          );
          if (!tab) return false;
          tab.click();
          return true;
        })
        .catch(() => false);
      if (clickedTab) {
        await sleep(600);
        const clickedOff = await settings
          .evaluate(() => {
            const re = /退出受限模式|退出安全模式|关闭安全模式|Turn off restricted mode|Turn off safe mode/i;
            const button = Array.from(document.querySelectorAll(".vertical-tab-content button")).find((node) =>
              re.test((node.textContent || "").trim())
            );
            if (!button) return false;
            button.click();
            return true;
          })
          .catch(() => false);
        settingsClicks += 1;
        if (clickedOff) {
          await sleep(1500);
          continue;
        }
        if (rowToggles < 3) {
          const toggled = await settings
            .evaluate(() => {
              const row = document.querySelector('.setting-item[data-plugin-id="dualtran-translate"]');
              const box = row?.querySelector(".checkbox-container");
              if (!box) return false;
              const on = box.classList.contains("is-enabled") || box.classList.contains("is-active");
              if (!on) box.click();
              return true;
            })
            .catch(() => false);
          rowToggles += 1;
          if (toggled) {
            await sleep(1500);
            continue;
          }
        }
      }
    }
    await sleep(1000);
  }
  if (await pluginLoaded(browser)) return true;
  throw new Error(
    `DualTran plugin never loaded (safeClicks=${safeClicks} trustClicks=${trustClicks} settingsClicks=${settingsClicks} rowToggles=${rowToggles})`
  );
}

async function closeSettingsWindows(browser, mainPage) {
  await mainPage
    .evaluate(() => {
      try {
        window.app.setting.close();
      } catch {
        /* ignore */
      }
    })
    .catch(() => {});
  await sleep(300);
  for (const page of await allPages(browser)) {
    if (page === mainPage) continue;
    const isSettings = await page
      .evaluate(() => !!document.querySelector(".vertical-tab-nav-item"))
      .catch(() => false);
    if (isSettings) await page.close().catch(() => {});
  }
}

async function launchObsidian({ config, vaultPath, proxyUrl, expectPlugin, keepFirstRun }) {
  writeProfileRegistry(config.profile, vaultPath);
  killOurObsidian(config.profile);
  await waitFor(async () => countOurObsidian(config.profile) === 0, { timeout: 15000, label: "previous Obsidian to exit" });

  const args = [
    `--user-data-dir=${config.profile}`,
    `--remote-debugging-port=${config.port}`,
    "--proxy-server=" + proxyUrl,
    "--ignore-certificate-errors",
    vaultPath,
  ];
  const command = `LAUNCH ${config.obsidianExe} ${args.join(" ")}`;
  const launched = execFileSync(AGENT, ["--client", command], { encoding: "utf8" });
  console.log(`[uj-home] launched: ${launched.trim()}`);

  await waitForEndpoint(`http://127.0.0.1:${config.port}/json/version`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${config.port}`);
  let page = null;
  await waitFor(
    async () => {
      for (const candidate of await allPages(browser)) {
        if (await candidate.evaluate(() => typeof app !== "undefined").catch(() => false)) {
          page = candidate;
          return true;
        }
      }
      return false;
    },
    { timeout: 60000, interval: 400, label: "Obsidian main page" }
  );

  const guard = await page.evaluate(() => ({
    vault: window.app?.vault?.getName?.() ?? null,
    base: window.app?.vault?.adapter?.getBasePath?.() ?? null,
  }));
  if (guard.vault !== ACCEPTANCE_VAULT_NAME) {
    throw new Error(`opened wrong vault: ${JSON.stringify(guard)}`);
  }
  console.log(`[uj-home] vault: ${guard.base}`);

  if (expectPlugin) {
    await ensurePluginEnabled(browser, page);
    await closeSettingsWindows(browser, page);
  } else {
    await sleep(1500);
  }

  if (!keepFirstRun) {
    // Dismiss a launch-time first-run modal without choosing.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const modalOpen = await page.evaluate(() => !!document.querySelector(".modal")).catch(() => false);
      if (!modalOpen) break;
      await page.evaluate(() => document.querySelector(".modal .modal-close-button")?.click()).catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(400);
    }
  }
  await sleep(600);

  return {
    page,
    pages: () => allPages(browser),
    stop: async () => {
      killOurObsidian(config.profile);
      try {
        await browser.close();
      } catch {
        /* browser already gone */
      }
      await waitFor(async () => countOurObsidian(config.profile) === 0, {
        timeout: 15000,
        label: "Obsidian to stop",
      });
      await sleep(500);
    },
  };
}

async function main() {
  const config = readConfig();
  // No explicit scenario list → the smoke set from scenarios.mjs (single source
  // of truth; T10 became smoke with the DUAA-116 guide drift fixes).
  const selected = config.scenarios && config.scenarios.length
    ? selectScenarios({ only: config.scenarios.join(",") })
    : selectScenarios({ smoke: true });
  if (selected.length === 0) {
    console.error("[uj-home] no scenario selected");
    process.exit(2);
  }
  const evidenceDir = process.env.DUALTRAN_OUT || "C:/DualTran-node/out/uj-home";
  fs.mkdirSync(evidenceDir, { recursive: true });
  for (const name of ["main.js", "manifest.json", "styles.css"]) {
    const file = path.join(config.buildDir, name);
    if (!fs.existsSync(file)) throw new Error(`missing build artifact ${file}`);
  }
  const buildShas = {
    mainJs: sha256File(path.join(config.buildDir, "main.js")),
    manifestJson: sha256File(path.join(config.buildDir, "manifest.json")),
    stylesCss: sha256File(path.join(config.buildDir, "styles.css")),
  };
  console.log(`[uj-home] evidence: ${evidenceDir}`);
  console.log(`[uj-home] build: main.js ${buildShas.mainJs.slice(0, 12)} manifest ${buildShas.manifestJson.slice(0, 12)}`);
  console.log(`[uj-home] scenarios: ${selected.map((scenario) => scenario.id).join(", ")}`);

  // Obsidian 1.16 remembers "community plugins enabled" per vault path
  // (profile localStorage key `enable-plugin-<sha256(path)[:16]>`). Reusing the
  // same vault path across runs made J0 phase A start with Restricted Mode
  // already off — a false "clean install". A fresh path per run restores the
  // real first-open state (restricted mode on, trust prompt/button present).
  const runStamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);
  const runVaultRoot = path.join(config.vaultRoot, `run-${runStamp}`);
  pruneOldRuns(config.vaultRoot, 3);
  console.log(`[uj-home] vault root: ${runVaultRoot}`);

  const proxy = await startMitmProxy();
  proxy.remoteUrl = proxy.url;
  const aiMock = await startAiMock();
  try {
    const result = await runSuite({
      boot: (opts) =>
        launchObsidian({
          config,
          vaultPath: opts.vaultPath,
          proxyUrl: proxy.remoteUrl,
          expectPlugin: opts.expectPlugin,
          keepFirstRun: opts.keepFirstRun,
        }),
      selected,
      evidenceDir,
      buildDir: config.buildDir,
      proxy,
      aiMock,
      longParagraphs: config.longParagraphs,
      vaultPaths: {
        j0: path.join(runVaultRoot, "j0-vault", ACCEPTANCE_VAULT_NAME),
        main: path.join(runVaultRoot, "main-vault", ACCEPTANCE_VAULT_NAME),
      },
      envInfo: {
        platform: "win32",
        host: "WIN-V2O520NNITN",
        obsidianVersion: config.obsidianVersion,
        obsidianExe: config.obsidianExe,
        profile: config.profile,
        vaultRoot: runVaultRoot,
        node: process.version,
        scenarioIds: selected.map((scenario) => scenario.id),
        build: buildShas,
      },
      stopOnError: false,
    });
    const summary = JSON.parse(fs.readFileSync(path.join(evidenceDir, "summary.json"), "utf8"));
    console.log(`\nUser-Journey E2E (home node): ${summary.results.filter((r) => r.ok).length}/${summary.results.length} result(s) passed`);
    console.log(`[uj-home] summary: ${path.join(evidenceDir, "summary.json")}`);
    killOurObsidian(config.profile);
    process.exit(result.ok ? 0 : 1);
  } finally {
    await aiMock.close();
    await proxy.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
