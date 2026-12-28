/**
 * e2e/uj/run-uj.mjs — Linux smoke runner for the user-journey acceptance lane.
 *
 * Drives the pinned Obsidian build (e2e/install.mjs) under xvfb with the
 * deterministic Google mock, exactly like e2e/run.mjs and e2e/matrix.mjs.
 * Linux is a smoke lane; the release-gate evidence comes from the home node
 * (Obsidian 1.16.2, e2e/uj/home-node-uj.mjs).
 *
 *   xvfb-run -a node e2e/uj/run-uj.mjs --smoke
 *   xvfb-run -a node e2e/uj/run-uj.mjs --only J1,T6
 *   xvfb-run -a node e2e/uj/run-uj.mjs            # every scenario
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { ensureObsidian } from "../install.mjs";
import { startMitmProxy } from "../mitm-proxy.mjs";
import { runSuite, selectScenarios } from "./engine.mjs";
import { startAiMock } from "./ai-mock.mjs";
import { waitFor } from "./harness.mjs";
import { writeVaultRegistry, ACCEPTANCE_VAULT_NAME } from "./vault-factory.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..", "..");
const DEBUG_PORT = Number(process.env.DT_UJ_PORT || 9337);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const args = { smoke: false, only: "", evidence: "", long: 1000, list: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--smoke") args.smoke = true;
    else if (argv[i] === "--only") args.only = argv[++i] || "";
    else if (argv[i] === "--evidence") args.evidence = argv[++i] || "";
    else if (argv[i] === "--long") args.long = Number(argv[++i] || 1000);
    else if (argv[i] === "--list") args.list = true;
  }
  return args;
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
    await sleep(400);
  }
  throw new Error(`timeout waiting for ${url}`);
}

async function launchObsidian({ bin, vaultPath, proxyUrl, expectPlugin, keepFirstRun }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "dualtran-uj-"));
  writeVaultRegistry(path.join(base, "home"), vaultPath);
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
        LANG: "zh_CN.UTF-8",
        LANGUAGE: "zh_CN",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const log = [];
  child.stdout.on("data", (chunk) => log.push(String(chunk)));
  child.stderr.on("data", (chunk) => log.push(String(chunk)));

  await waitForEndpoint(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
  const context = browser.contexts()[0];
  let page = null;
  await waitFor(
    async () => {
      for (const candidate of context.pages()) {
        if (await candidate.evaluate(() => typeof app !== "undefined").catch(() => false)) {
          page = candidate;
          return true;
        }
      }
      return false;
    },
    { timeout: 60000, interval: 400, label: "Obsidian main page" }
  );
  await page.evaluate((name) => {
    return window.app.vault && window.app.vault.getName() === name;
  }, ACCEPTANCE_VAULT_NAME).catch(() => false);

  if (expectPlugin) {
    await waitFor(
      async () => {
        const state = await page.evaluate(() => {
          const loaded = !!(window.app?.plugins?.plugins?.["dualtran-translate"]);
          const modal = document.querySelector(".modal");
          const button =
            modal &&
            Array.from(modal.querySelectorAll("button")).find((b) =>
              /trust|enable plugins|信任|启用插件/i.test(b.textContent || "")
            );
          return { loaded, trust: button ? (button.textContent || "").trim() : null };
        });
        if (state.loaded) return true;
        if (state.trust) {
          await page.evaluate((label) => {
            const button = Array.from(document.querySelectorAll(".modal button")).find(
              (b) => (b.textContent || "").trim() === label
            );
            button?.click();
          }, state.trust);
          await sleep(1500);
        }
        return false;
      },
      { timeout: 90000, interval: 500, label: "DualTran plugin to load" }
    );
  } else {
    await sleep(2000);
  }

  if (!keepFirstRun) {
    // Dismiss the first-run modal without choosing (no settings write).
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const modalOpen = await page.evaluate(() => !!document.querySelector(".modal"));
      if (!modalOpen) break;
      await page
        .evaluate(() => {
          const close = document.querySelector(".modal .modal-close-button");
          if (close) close.click();
        })
        .catch(() => {});
      await page.keyboard.press("Escape").catch(() => {});
      await sleep(400);
    }
  }
  await sleep(600);

  return {
    page,
    pages: () => context.pages(),
    log,
    stop: async () => {
      await browser.close().catch(() => {});
      child.kill("SIGTERM");
      await sleep(800);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      await sleep(300);
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const selected = selectScenarios({ smoke: args.smoke, only: args.only });
  if (selected.length === 0) {
    console.error("[uj] no scenario selected");
    process.exit(2);
  }
  if (args.list) {
    for (const scenario of selected) console.log(`${scenario.id}\t${scenario.title}${scenario.smoke ? " (smoke)" : ""}`);
    process.exit(0);
  }
  const buildDir = ROOT;
  const mainJs = path.join(buildDir, "main.js");
  if (!fs.existsSync(mainJs)) {
    console.error("[uj] main.js missing — run `npm run build` first");
    process.exit(2);
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const evidenceDir = path.resolve(args.evidence || path.join(ROOT, "e2e-artifacts", "uj", `run-${stamp}`));
  fs.mkdirSync(evidenceDir, { recursive: true });
  const bin = await ensureObsidian();
  const proxy = await startMitmProxy();
  proxy.remoteUrl = proxy.url;
  const aiMock = await startAiMock();
  // Evidence dir is <root>/e2e-artifacts/uj/run-x; keep vaults under <root>/e2e-artifacts/uj/vaults/<run>.
  const vaultBase = path.join(ROOT, "e2e-artifacts", "uj", "vaults", `run-${stamp}`);
  const buildShas = {
    mainJs: sha256File(mainJs),
    manifestJson: sha256File(path.join(buildDir, "manifest.json")),
    stylesCss: sha256File(path.join(buildDir, "styles.css")),
  };
  console.log(`[uj] evidence: ${evidenceDir}`);
  console.log(`[uj] build: main.js ${buildShas.mainJs.slice(0, 12)} manifest ${buildShas.manifestJson.slice(0, 12)}`);
  console.log(`[uj] scenarios: ${selected.map((scenario) => scenario.id).join(", ")}`);
  try {
    const result = await runSuite({
      boot: (opts) => launchObsidian({ bin, proxyUrl: proxy.remoteUrl, ...opts }),
      selected,
      evidenceDir,
      buildDir,
      proxy,
      aiMock,
      longParagraphs: args.long,
      vaultPaths: {
        j0: path.join(vaultBase, "j0-vault", ACCEPTANCE_VAULT_NAME),
        main: path.join(vaultBase, "main-vault", ACCEPTANCE_VAULT_NAME),
      },
      envInfo: {
        platform: "linux",
        obsidianVersion: process.env.OBSIDIAN_VERSION || "1.14.5",
        node: process.version,
        scenarioIds: selected.map((scenario) => scenario.id),
        build: buildShas,
      },
      stopOnError: args.smoke,
    });
    const summary = JSON.parse(fs.readFileSync(path.join(evidenceDir, "summary.json"), "utf8"));
    console.log(`\nUser-Journey E2E: ${summary.results.filter((r) => r.ok).length}/${summary.results.length} result(s) passed`);
    console.log(`[uj] summary: ${path.join(evidenceDir, "summary.json")}`);
    process.exit(result.ok ? 0 : 1);
  } finally {
    await aiMock.close();
    await proxy.close();
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
