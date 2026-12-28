/**
 * e2e/uj/engine.mjs — scenario runner shared by the Linux smoke runner and the
 * bundled home-node runner. Only the OS-specific boot()/stop() driver differs.
 */
import fs from "node:fs";
import path from "node:path";
import { createAcceptanceVault, installPluginFiles, assertCleanVaultState, sha256File, PLUGIN_ID } from "./vault-factory.mjs";
import { SCENARIOS, J0, warmup } from "./scenarios.mjs";
import { applyPluginSettings, sleep, sha256 } from "./harness.mjs";

function makeContext({ page, pages, proxy, aiMock, evidenceDir, vaultPath, buildDir, screenshots }) {
  const ctx = {
    page,
    pages: () => pages(),
    proxy,
    aiMock,
    evidenceDir,
    vaultPath,
    buildDir,
    screenshots,
    shot: async (name, targetPage) => {
      if (!evidenceDir) return null;
      const file = path.join(evidenceDir, `${name}.png`);
      fs.mkdirSync(evidenceDir, { recursive: true });
      await (targetPage || page).screenshot({ path: file });
      screenshots.push(file);
      return file;
    },
  };
  return ctx;
}

async function recordScenario(results, scenario, ctx, extra = {}) {
  const started = Date.now();
  try {
    const evidence = (await scenario.run(ctx)) || {};
    const result = {
      id: scenario.id,
      guide: scenario.guide,
      title: scenario.title,
      ok: true,
      ms: Date.now() - started,
      evidence,
      ...extra,
    };
    results.push(result);
    console.log(`[uj] PASS ${scenario.id} ${scenario.title} (${result.ms}ms)`);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    let failureShot = null;
    try {
      failureShot = await ctx.shot(`fail-${scenario.id}`);
    } catch {
      /* keep the original error */
    }
    const result = {
      id: scenario.id,
      guide: scenario.guide,
      title: scenario.title,
      ok: false,
      ms: Date.now() - started,
      error: error instanceof Error ? error.stack || error.message : message,
      failureShot,
      ...extra,
    };
    results.push(result);
    console.error(`[uj] FAIL ${scenario.id} ${scenario.title}: ${message}`);
    return result;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

/**
 * Run selected scenarios.
 *
 * boot({ vaultPath, expectPlugin }) → { page, pages(), stop() }
 * stop() inside boot result tears down only this run's Obsidian instance.
 */
export async function runSuite({
  boot,
  selected,
  evidenceDir,
  buildDir,
  proxy,
  aiMock,
  longParagraphs = 1000,
  envInfo = {},
  stopOnError = false,
  vaultPaths = {},
}) {
  const results = [];
  fs.mkdirSync(evidenceDir, { recursive: true });
  // Evidence dir is per-run: drop stale files from a reused directory so a
  // previous run's failure screenshot or phase JSON cannot be read as this run.
  for (const entry of fs.readdirSync(evidenceDir)) {
    fs.rmSync(path.join(evidenceDir, entry), { recursive: true, force: true });
  }
  const ids = selected.map((scenario) => scenario.id);
  const build = {
    mainJs: sha256File(path.join(buildDir, "main.js")),
    manifestJson: sha256File(path.join(buildDir, "manifest.json")),
    stylesCss: sha256File(path.join(buildDir, "styles.css")),
    manifest: JSON.parse(fs.readFileSync(path.join(buildDir, "manifest.json"), "utf8")),
  };

  if (ids.includes("J0")) {
    // Build the clean vault outside the evidence directory so screenshots and
    // JSON never pollute the vault tree (or use the dedicated path the
    // home-node driver insists on).
    const vaultDir = vaultPaths.j0 || path.join(path.dirname(path.dirname(evidenceDir)), "j0-vault", "DualTran-Acceptance");
    createAcceptanceVault({ vaultPath: vaultDir, mode: "clean", buildDir, longParagraphs });
    const cleanProblems = assertCleanVaultState(vaultDir, { pluginFilesExpected: false });
    if (cleanProblems.length > 0) throw new Error(`J0 clean vault factory problem: ${cleanProblems.join("; ")}`);

    const phaseAShots = [];
    let session = await boot({ vaultPath: vaultDir, expectPlugin: false, proxyUrl: proxy.remoteUrl });
    let ctx = makeContext({ page: session.page, pages: session.pages, proxy, aiMock, evidenceDir, vaultPath: vaultDir, buildDir, screenshots: phaseAShots });
    const phaseA = await recordScenario(results, { id: "J0", guide: "J0", title: "clean install — restricted mode, enable, first run (phase A)", run: J0.phaseA }, ctx, {
      phase: "A",
      vault: vaultDir,
      vaultFiles: createCleanManifest(vaultDir),
    });
    await session.stop();

    installPluginFiles(vaultDir, buildDir);
    const phaseBShots = [];
    session = await boot({ vaultPath: vaultDir, expectPlugin: true, proxyUrl: proxy.remoteUrl, keepFirstRun: true });
    ctx = makeContext({ page: session.page, pages: session.pages, proxy, aiMock, evidenceDir, vaultPath: vaultDir, buildDir, screenshots: phaseBShots });
    const phaseB = await recordScenario(results, { id: "J0", guide: "J0", title: "clean install — first run, defaults, empty AI state (phase B)", run: J0.phaseB }, ctx, {
      phase: "B",
      vault: vaultDir,
    });
    await session.stop();
    if (phaseA.ok && phaseB.ok) {
      for (let index = results.length - 1; index >= 0; index -= 1) {
        if (results[index].id === "J0") results.splice(index, 1);
      }
      results.push({
        id: "J0",
        guide: "J0",
        title: "clean install (restricted mode → enable → first run → empty state)",
        ok: true,
        ms: phaseA.ms + phaseB.ms,
        evidence: { phaseA: phaseA.evidence, phaseB: phaseB.evidence },
        screenshots: [...phaseAShots, ...phaseBShots],
      });
    }
    if (stopOnError && (!phaseA.ok || !phaseB.ok)) {
      writeSummary(evidenceDir, { results, build, envInfo, selected: ids });
      return { ok: false, results };
    }
  }

  const rest = selected.filter((scenario) => scenario.id !== "J0");
  if (rest.length > 0) {
    const vaultDir = vaultPaths.main || path.join(path.dirname(path.dirname(evidenceDir)), "main-vault", "DualTran-Acceptance");
    createAcceptanceVault({ vaultPath: vaultDir, mode: "enabled", buildDir, longParagraphs });
    const problems = assertCleanVaultState(vaultDir, { pluginFilesExpected: true });
    if (problems.length > 0) throw new Error(`main vault factory problem: ${problems.join("; ")}`);
    const screenshots = [];
    const session = await boot({ vaultPath: vaultDir, expectPlugin: true, proxyUrl: proxy.remoteUrl });
    const ctx = makeContext({ page: session.page, pages: session.pages, proxy, aiMock, evidenceDir, vaultPath: vaultDir, buildDir, screenshots });
    try {
      await warmup(ctx);
      for (const scenario of rest) {
        const result = await recordScenario(results, scenario, ctx);
        if (stopOnError && !result.ok) break;
      }
    } finally {
      await session.stop();
      writeSummary(evidenceDir, { results, build, envInfo, selected: ids, screenshots });
    }
  } else {
    writeSummary(evidenceDir, { results, build, envInfo, selected: ids });
  }

  const ok = results.length > 0 && results.every((result) => result.ok);
  return { ok, results };
}

function createCleanManifest(vaultDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".obsidian") || entry.name === ".trash") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push({ path: path.relative(vaultDir, full).split(path.sep).join("/"), sha256: sha256File(full) });
    }
  };
  walk(vaultDir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function writeSummary(evidenceDir, summary) {
  writeJson(path.join(evidenceDir, "summary.json"), {
    ranAt: new Date().toISOString(),
    ...summary,
    results: summary.results.map((result) => ({
      id: result.id,
      guide: result.guide,
      title: result.title,
      ok: result.ok,
      ms: result.ms,
      phase: result.phase,
      error: result.error,
      screenshots: result.screenshots || [],
    })),
  });
  for (const result of summary.results) {
    writeJson(path.join(evidenceDir, `${result.id}${result.phase ? `-${result.phase}` : ""}.json`), result);
  }
}

export function selectScenarios({ smoke = false, only = "" } = {}) {
  let selected = SCENARIOS;
  if (smoke) selected = selected.filter((scenario) => scenario.smoke);
  if (only) {
    const wanted = new Set(only.split(",").map((id) => id.trim()).filter(Boolean));
    selected = SCENARIOS.filter((scenario) => wanted.has(scenario.id));
  }
  return selected;
}
