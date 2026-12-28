#!/usr/bin/env node
/**
 * scripts/build-uj-home.mjs — bundle the user-journey home-node runner
 * (e2e/uj/home-node-uj.mjs) into one self-contained CommonJS file.
 *
 * The home node has no repo checkout; node-task.sh copies a single script and
 * runs it with `node scripts/<name>-<tag>.js`. The bundle carries the scenarios,
 * the clean-vault factory, the frozen fixture corpus (GuideTest + BatchTest),
 * the deterministic Google mock and its TLS certificate, so the run on the
 * host is the same code the Linux smoke lane exercises.
 *
 *   node scripts/build-uj-home.mjs [--out .cache/uj-home.cjs] [--commit <sha>]
 *
 * Run on the VPS (or CI) from a clean checkout of the commit under test.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE_GUIDE_TEST = path.join(ROOT, "tests", "fixtures", "user-notes", "GuideTest");

function readArg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

const out = path.resolve(readArg("--out", path.join(ROOT, ".cache", "uj-home.cjs")));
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

function fixtureMap() {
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

function mitmCert() {
  const cache = path.join(ROOT, ".cache");
  fs.mkdirSync(cache, { recursive: true });
  const keyFile = path.join(cache, "mitm-key.pem");
  const certFile = path.join(cache, "mitm-cert.pem");
  if (!fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        keyFile,
        "-out",
        certFile,
        "-days",
        "2",
        "-subj",
        "/CN=translate.googleapis.com",
        "-addext",
        "subjectAltName=DNS:translate.googleapis.com",
      ],
      { stdio: "ignore" }
    );
  }
  return { key: fs.readFileSync(keyFile, "utf8"), cert: fs.readFileSync(certFile, "utf8") };
}

const fixtures = fixtureMap();
const cert = mitmCert();

const embedded = `
globalThis.__UJ_FIXTURES__ = ${JSON.stringify(fixtures)};
globalThis.__UJ_MITM_CERT__ = ${JSON.stringify(cert)};
`;

const banner = `/*
DualTran for Obsidian — user-journey home-node bundle
plugin v${version} · commit ${commit || "unknown"} · built ${builtAt}
Carries e2e/uj/* (scenarios, clean vault factory, deterministic Google mock)
and tests/fixtures/user-notes/GuideTest. Requires playwright-core on the node.
*/
globalThis.__UJ_HOME_BUILD__ = ${JSON.stringify({ commit, builtAt, pluginVersion: version })};
${embedded}`;

const result = await esbuild.build({
  entryPoints: [path.join(ROOT, "e2e", "uj", "home-node-uj.mjs")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  minify: true,
  outfile: out,
  banner: { js: banner },
  external: ["playwright-core"],
  logLevel: "warning",
  metafile: true,
});

if (result.errors.length > 0) {
  for (const error of result.errors) console.error(error);
  process.exit(1);
}
const bytes = fs.statSync(out).size;
console.log(`[uj-home-bundle] ${out} (${(bytes / 1024).toFixed(1)} KB)`);
console.log(`[uj-home-bundle] fixtures: ${Object.keys(fixtures).length} files, commit ${commit || "unknown"}, plugin ${version}`);
