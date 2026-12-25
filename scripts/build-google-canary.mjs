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

/**
 * The vendored core imports every AI SDK provider at module load, but the
 * canary only calls translateGoogle(). Bundling those packages (ai + zod +
 * 13 @ai-sdk providers) made the artifact 3.4 MB — and the home-node uplink is
 * ~9 KB/s (a 6-minute upload per run). Stubbing them keeps the real Google
 * path byte-identical and shrinks the bundle to a few hundred KB. A future
 * core import of a new AI SDK symbol fails the esbuild build loudly.
 */
const AI_SDK_STUBS = {
  "@ai-sdk/openai": ["createOpenAI"],
  "@ai-sdk/anthropic": ["createAnthropic"],
  "@ai-sdk/google": ["createGoogleGenerativeAI"],
  "@ai-sdk/deepseek": ["createDeepSeek"],
  "@ai-sdk/xai": ["createXai"],
  "@ai-sdk/azure": ["createAzure"],
  "@ai-sdk/mistral": ["createMistral"],
  "@ai-sdk/cohere": ["createCohere"],
  "@ai-sdk/togetherai": ["createTogetherAI"],
  "@ai-sdk/groq": ["createGroq"],
  "@ai-sdk/perplexity": ["createPerplexity"],
  "@ai-sdk/deepinfra": ["createDeepInfra"],
  "@ai-sdk/openai-compatible": ["createOpenAICompatible"],
  ai: ["streamText"],
  "common-tags": ["oneLine"],
};
const aiSdkStubPlugin = {
  name: "ai-sdk-stub",
  setup(build) {
    build.onResolve({ filter: /^(@ai-sdk\/[a-z-]+|ai|common-tags)$/ }, (args) => {
      if (!(args.path in AI_SDK_STUBS)) return null;
      return { path: args.path, namespace: "ai-sdk-stub" };
    });
    build.onLoad({ filter: /.*/, namespace: "ai-sdk-stub" }, (args) => {
      const names = AI_SDK_STUBS[args.path];
      const contents = names
        .map(
          (name) =>
            `export function ${name}() { throw new Error(${JSON.stringify(
              `DualTran Google canary: the AI path (${args.path}) is not bundled`
            )}); }`
        )
        .join("\n");
      return { contents, loader: "js" };
    });
  },
};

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
  minify: true,
  outfile: out,
  banner: { js: banner },
  plugins: [aiSdkStubPlugin],
  logLevel: "warning",
  metafile: true,
});

if (result.errors.length > 0) {
  for (const error of result.errors) console.error(error);
  process.exit(1);
}

// The AI SDK must not be bundled: the canary never calls it and the home-node
// uplink is too slow for a multi-MB upload.
const inputs = Object.keys(result.metafile.inputs);
const leaked = inputs.filter(
  (name) =>
    !name.startsWith("ai-sdk-stub:") &&
    /(@ai-sdk\/|node_modules\/(ai|zod)\/)/.test(name.replace(/\\/g, "/"))
);
if (leaked.length > 0) {
  console.error(`[canary-build] AI SDK code leaked into the bundle: ${leaked.slice(0, 5).join(", ")}`);
  process.exit(1);
}

// Syntax-check the bundle with the local Node before it leaves the VPS.
execFileSync(process.execPath, ["--check", out], { stdio: "inherit" });
const bytes = fs.statSync(out).size;
console.log(`[canary-build] ${out} (${bytes} B) plugin=${version} commit=${commit || "unknown"} builtAt=${builtAt}`);
