/**
 * e2e/uj/vault-factory.mjs — the clean acceptance vault for the user-journey
 * lane (DUAA-111 / plan 172 §3.3).
 *
 * One job: build / reset `DualTran-Acceptance` from a frozen corpus, with no
 * data.json and no cache.json, and refuse to touch any other vault. The
 * factory is plain Node so the Linux smoke runner and the bundled home-node
 * runner share byte-identical fixtures.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ACCEPTANCE_VAULT_NAME = "DualTran-Acceptance";
export const PLUGIN_ID = "dualtran-translate";

const HERE = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // Bundled to CommonJS for the home node: import.meta is empty, and the
    // certificate is injected via __UJ_MITM_CERT__ so CACHE is never needed.
    return process.cwd();
  }
})();
export const REPO_ROOT = path.resolve(HERE, "..", "..");
const FIXTURE_GUIDE_TEST = path.join(REPO_ROOT, "tests", "fixtures", "user-notes", "GuideTest");

export const T7_SAMPLE_NOTE = `# Sample Note

This paragraph explains how a bilingual reading view keeps the original text visible while the translation appears directly underneath each paragraph.

| Term | Meaning |
| --- | --- |
| Vault | The folder Obsidian opens as a workspace |
| Plugin | An add-on that extends the application |

> [!note] Keep the title
> Callout bodies are translated in place, while the callout title stays in the source language.

Second paragraph about glossary terms, batch translation and stale translation checks.
`;

export const DUALTRAN_TEST_NOTE = `# DualTran Test

The quick brown fox jumps over the lazy dog.

This second paragraph gives the reader another English sentence to translate.
`;

export const GLOSSARY_NOTE = `# Glossary Sample

A vault keeps all of your notes in one place, and the vault stays portable.
`;

export const PLAIN_PARAGRAPHS_NOTE = `The quick brown fox jumps over the lazy dog.

A reading view keeps the original paragraph visible while the translation appears underneath it.

The third paragraph closes the plain reading note.
`;

// J16 runs in the same Obsidian process after clean scenarios (e.g. T6) have
// already translated other notes. The vendored core memoizes completed Google
// request hashes process-wide, so the all-failed scenario needs text that has
// never been translated earlier in the process. Keep this note fixed, reviewable
// and paragraph-unique across the seeded corpus (tests/unit/ujAcceptanceFixtures.test.ts).
export const J16_ALL_FAILED_NOTE_PATH = "J16-All-Failed.md";

export const J16_ALL_FAILED_NOTE = `A rate-limited reading run must surface the provider error instead of pretending the passage was translated.

No cache entry may be written when every request in this probe note fails for the session.

The closing paragraph keeps this all-failed fixture distinct from every other journey note.
`;

export function longTestNote(paragraphs = 1000) {
  const lines = ["# Long Note 1000", ""];
  for (let i = 0; i < paragraphs; i += 1) {
    lines.push(
      `Paragraph ${i} of the long-note test explains why bilingual reading stays useful when a document contains many detailed sections, tables, callouts and footnotes.`
    );
    lines.push("");
  }
  return lines.join("\n");
}

export function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

/**
 * Absolute path guard. The acceptance vault is the only directory this module
 * ever deletes; anything else (including the user's DualTran-Empty or a
 * shared test vault) is rejected before a single file is touched.
 */
export function assertAcceptanceVaultPath(vaultPath) {
  if (!vaultPath || typeof vaultPath !== "string") throw new Error("vault path required");
  const resolved = path.resolve(vaultPath);
  const base = path.basename(resolved);
  if (base !== ACCEPTANCE_VAULT_NAME) {
    throw new Error(
      `refusing to use vault "${base}": the acceptance factory only touches ${ACCEPTANCE_VAULT_NAME}`
    );
  }
  if (/DualTran-Empty/i.test(resolved)) {
    throw new Error(`refusing path ${resolved}: DualTran-Empty is never part of the UJ lane`);
  }
  if (resolved === path.parse(resolved).root) throw new Error("refusing filesystem root as a vault");
  return resolved;
}

export function hasUtf8Bom(file) {
  const head = fs.readFileSync(file).subarray(0, 3);
  return head.length === 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
}

/** Write a text file as UTF-8 without BOM; Obsidian ignores BOM'd config JSON. */
export function writeUtf8NoBom(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  if (hasUtf8Bom(file)) throw new Error(`wrote a UTF-8 BOM to ${file}`);
  return file;
}

function writeNote(vaultPath, relative, content) {
  const full = path.join(vaultPath, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function readFixtureMap() {
  if (globalThis.__UJ_FIXTURES__ && typeof globalThis.__UJ_FIXTURES__ === "object") {
    return globalThis.__UJ_FIXTURES__;
  }
  if (!fs.existsSync(FIXTURE_GUIDE_TEST)) throw new Error(`missing fixture corpus: ${FIXTURE_GUIDE_TEST}`);
  const map = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else map[rel] = fs.readFileSync(full, "utf8");
    }
  };
  walk(FIXTURE_GUIDE_TEST, "");
  return map;
}

/** Seed the frozen user-guide corpus (never regenerate or edit it in place). */
export function seedNotes(vaultPath, { longParagraphs = 1000 } = {}) {
  assertAcceptanceVaultPath(vaultPath);
  const fixtures = readFixtureMap();
  writeNote(vaultPath, "DualTran-Test.md", DUALTRAN_TEST_NOTE);
  writeNote(vaultPath, "Sample-Table-Callout.md", T7_SAMPLE_NOTE);
  writeNote(vaultPath, "Glossary-Sample.md", GLOSSARY_NOTE);
  writeNote(vaultPath, "Plain-Paragraphs.md", PLAIN_PARAGRAPHS_NOTE);
  writeNote(vaultPath, J16_ALL_FAILED_NOTE_PATH, J16_ALL_FAILED_NOTE);
  if (longParagraphs > 0) writeNote(vaultPath, "LongTest-1000.md", longTestNote(longParagraphs));
  for (const [rel, content] of Object.entries(fixtures)) {
    writeNote(vaultPath, `GuideTest/${rel}`, content);
  }
  // The fixture's batch folder is under GuideTest/; T10 asks for BatchTest/ at
  // the vault root with 2-3 English notes. Copy two frozen ones there.
  fs.mkdirSync(path.join(vaultPath, "BatchTest"), { recursive: true });
  for (const name of ["01-morning-notes.md", "02-recipe-card.md"]) {
    if (fixtures[`BatchTest/${name}`]) writeNote(vaultPath, `BatchTest/${name}`, fixtures[`BatchTest/${name}`]);
  }
}

function resolveBuildDir(buildDir) {
  const root = path.resolve(buildDir || REPO_ROOT);
  for (const name of ["main.js", "manifest.json", "styles.css"]) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) {
      throw new Error(`missing build artifact ${file}; run "npm run build" before seeding a vault`);
    }
  }
  return root;
}

/**
 * Install the plugin files and enable the plugin id without a BOM.
 * Deliberately does NOT write data.json or cache.json: a fresh install is the
 * scenario setup for J0/J2 and a precondition for every other scenario.
 */
export function installPluginFiles(vaultPath, buildDir = REPO_ROOT) {
  const resolved = assertAcceptanceVaultPath(vaultPath);
  const root = resolveBuildDir(buildDir);
  const pluginDir = path.join(resolved, ".obsidian", "plugins", PLUGIN_ID);
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const name of ["main.js", "manifest.json", "styles.css"]) {
    fs.copyFileSync(path.join(root, name), path.join(pluginDir, name));
  }
  writeUtf8NoBom(
    path.join(resolved, ".obsidian", "community-plugins.json"),
    JSON.stringify([PLUGIN_ID])
  );
  return pluginDir;
}

export function pluginDataPath(vaultPath) {
  return path.join(assertAcceptanceVaultPath(vaultPath), ".obsidian", "plugins", PLUGIN_ID, "data.json");
}

export function pluginCachePath(vaultPath) {
  return path.join(assertAcceptanceVaultPath(vaultPath), ".obsidian", "plugins", PLUGIN_ID, "cache.json");
}

/**
 * Create (or reset) the acceptance vault.
 *
 * mode:
 *   - "clean":   no .obsidian/plugins at all (Restricted Mode; J0 phase 1)
 *   - "enabled": plugin files present, community-plugins.json = [id], no data/cache
 */
export function createAcceptanceVault({
  vaultPath,
  mode = "enabled",
  buildDir = REPO_ROOT,
  longParagraphs = 1000,
}) {
  const resolved = assertAcceptanceVaultPath(vaultPath);
  if (fs.existsSync(resolved)) fs.rmSync(resolved, { recursive: true, force: true });
  fs.mkdirSync(resolved, { recursive: true });
  seedNotes(resolved, { longParagraphs });
  if (mode === "enabled") installPluginFiles(resolved, buildDir);
  else if (mode !== "clean") throw new Error(`unknown vault mode: ${mode}`);

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".obsidian")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = path.relative(resolved, full).split(path.sep).join("/");
        files.push({ path: rel, sha256: sha256File(full), bytes: fs.statSync(full).size });
      }
    }
  };
  walk(resolved);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    vaultPath: resolved,
    mode,
    pluginInstalled: mode === "enabled",
    hasDataJson: fs.existsSync(pluginDataPath(resolved)),
    hasCacheJson: fs.existsSync(pluginCachePath(resolved)),
    files,
  };
}

/** Assert a freshly created vault has no plugin state and a BOM-free registry entry. */
export function assertCleanVaultState(vaultPath, { pluginFilesExpected = true } = {}) {
  const resolved = assertAcceptanceVaultPath(vaultPath);
  const problems = [];
  if (fs.existsSync(pluginDataPath(resolved))) problems.push("data.json exists in a fresh vault");
  if (fs.existsSync(pluginCachePath(resolved))) problems.push("cache.json exists in a fresh vault");
  const registry = path.join(resolved, ".obsidian", "community-plugins.json");
  if (pluginFilesExpected) {
    if (!fs.existsSync(registry)) problems.push("community-plugins.json missing");
    else if (hasUtf8Bom(registry)) problems.push("community-plugins.json has a UTF-8 BOM");
    else {
      const parsed = JSON.parse(fs.readFileSync(registry, "utf8"));
      if (!Array.isArray(parsed) || parsed[0] !== PLUGIN_ID) {
        problems.push(`community-plugins.json does not list ${PLUGIN_ID}: ${JSON.stringify(parsed)}`);
      }
    }
  } else if (fs.existsSync(registry)) {
    problems.push("clean-mode vault should not have community-plugins.json yet");
  }
  return problems;
}

/** Write the Linux e2e per-run Obsidian registry (UTF-8, no BOM). */
export function writeVaultRegistry(homeDir, vaultPath) {
  const resolved = assertAcceptanceVaultPath(vaultPath);
  const configDir = path.join(homeDir, ".config", "obsidian");
  fs.mkdirSync(configDir, { recursive: true });
  const vaultId = sha256(resolved).slice(0, 16);
  const registry = path.join(configDir, "obsidian.json");
  writeUtf8NoBom(
    registry,
    JSON.stringify({ vaults: { [vaultId]: { path: resolved, ts: Date.now(), open: true } } })
  );
  return registry;
}
