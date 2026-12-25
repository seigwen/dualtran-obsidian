#!/usr/bin/env node
/**
 * Bundle the Google canary into one self-contained CommonJS file for the home
 * node (W4 / DUAA-99).
 *
 * The home node has no repo checkout and no node_modules: node-task.sh copies a
 * single script and runs it with `node scripts/<name>-<tag>.js`. This bundle
 * carries the real bridge + vendored core + ReadingTranslator/ReadingCache and
 * the recorded contract fixtures, so the canary exercises the plugin's real
 * translation path, not a re-implementation.
 *
 *   node scripts/build-google-canary.mjs --out .cache/google-canary.cjs --commit <sha>
 *
 * Run on the VPS (or CI) from a clean checkout of the commit under test.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const out = path.resolve(readArg("--out", path.join(ROOT, ".cache", "google-canary.cjs")));
let commit = readArg("--commit", "");
if (!commit) {
  try {
    commit = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    commit = "";
  }
}
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).version;
const builtAt = new Date().toISOString();

const banner = `/*
DualTran for Obsidian — Google canary bundle
plugin v${version} · commit ${commit || "unknown"} · built ${builtAt}
Carries src/bridge.ts, the vendored @dualtran/core and tests/fixtures/google-contract.
*/
globalThis.__DUALTRAN_CANARY_BUILD__ = ${JSON.stringify({ commit, builtAt, pluginVersion: version })};`;

const entry = `import { main } from "./scripts/google-canary.mjs";
main();
`;

const result = await esbuild.build({
  stdin: {
    contents: entry,
    resolveDir: ROOT,
    sourcefile: "google-canary-entry.js",
    loader: "js",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: out,
  banner: { js: banner },
  logLevel: "warning",
  metafile: true,
});

if (result.errors.length > 0) {
  for (const error of result.errors) console.error(error);
  process.exit(1);
}

// Syntax-check the bundle with the local Node before it leaves the VPS.
execFileSync(process.execPath, ["--check", out], { stdio: "inherit" });
const bytes = fs.statSync(out).size;
console.log(`[canary-build] ${out} (${bytes} B) plugin=${version} commit=${commit || "unknown"} builtAt=${builtAt}`);
