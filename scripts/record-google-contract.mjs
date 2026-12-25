#!/usr/bin/env node
/**
 * Record the real Google translate_a/single contract fixtures (W1 / DUAA-96).
 *
 * Run this ONLY on the home node (residential egress). The VPS cannot reach
 * translate.googleapis.com and CI never records — it only replays the JSON
 * files under tests/fixtures/google-contract/.
 *
 *   node-task.sh run scripts/record-google-contract.mjs record-google-contract
 *   node-task.sh pullout <tag>   # then copy *.json into tests/fixtures/google-contract/
 *
 * Flags:
 *   --out <dir>       default: $DUALTRAN_OUT or tests/fixtures/google-contract
 *   --proxy <url>     default: http://127.0.0.1:7892 on the home node
 *   --gap <ms>        delay between normal requests (default 5000)
 *   --only <id>       record a single normal fixture (no error probes)
 *   --with-error-probes  opt-in: burst-probe the HTTP 429/503 error shapes.
 *                     Off by default so normal recordings never provoke the
 *                     endpoint's rate limiter (see README.md for the error
 *                     fixtures captured separately).
 *   --error-burst <n> max burst requests per error status (default 24)
 *
 * The response body is stored raw (byte-for-byte as the endpoint returned it).
 * The script never touches the user's vault.
 *
 * NOTE: node-task.sh run copies the script as `<stem>-<tag>.js` (CommonJS), so
 * this file loads node builtins with dynamic import() and has no top-level
 * ESM-only syntax. That lets the same file run as `.mjs` on Linux or as a
 * copied `.js` on the Windows node.
 */
const ENDPOINT = "https://translate.googleapis.com/translate_a/single";
const NODE_LABEL = "WIN-V2O520NNITN (Windows 10, ssh dual-home)";

let fs;
let os;
let path;
let spawnSync;
let curlBin;
let outDir;
let proxy;
let gapMs;
let only;
let withErrorProbes;
let errorBurst;

const NORMAL_CASES = [
  {
    id: "en-two-units-zh-cn",
    category: "english-normal",
    description: "Pure English 2 units -> zh-CN (ordinary translation).",
    tl: "zh-CN",
    units: ["The quick brown fox jumps over the lazy dog.", "Hello world from the contract recorder."],
  },
  {
    id: "mixed-three-units-zh-cn",
    category: "mixed-verbatim-batch",
    description: "Mixed EN+ZH 3 units -> zh-CN (whole batch echoed verbatim; DUAA-86 incident sample).",
    tl: "zh-CN",
    units: ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"],
  },
  {
    id: "zh-cn-two-units-zh-cn",
    category: "target-language-echo",
    description: "Pure zh-CN 2 units -> zh-CN (target-language batch echoed verbatim).",
    tl: "zh-CN",
    units: ["敏捷的棕色狐狸跳过了懒狗。", "今天的天气很好。"],
  },
  {
    id: "variant-simplified-to-zh-tw",
    category: "variant-conversion",
    description: "Simplified 电话 / 我的电话坏了。 -> zh-TW (variant conversion; DUAA-87 regression sample).",
    tl: "zh-TW",
    units: ["电话", "我的电话坏了。"],
  },
  {
    id: "variant-traditional-to-zh-cn",
    category: "variant-conversion",
    description: "Traditional 電話 / 我的電話壞了。 -> zh-CN (variant conversion; DUAA-87 regression sample).",
    tl: "zh-CN",
    units: ["電話", "我的電話壞了。"],
  },
  {
    id: "en-two-units-zh-tw",
    category: "direction-symmetry",
    description: "Pure English 2 units -> zh-TW (direction symmetry).",
    tl: "zh-TW",
    units: ["Good morning from the contract recorder.", "Please close the window."],
  },
  {
    id: "zh-two-units-en",
    category: "direction-symmetry",
    description: "Pure zh-CN 2 units -> en (direction symmetry).",
    tl: "en",
    units: ["今天的天气很好。", "请关闭窗户。"],
  },
  {
    id: "markers-single-zh-cn",
    category: "marker-preservation",
    description: "Single unit carrying ⟦DT:1⟧ and ⟦GT:1⟧ protection tokens -> zh-CN.",
    tl: "zh-CN",
    units: ["The quick brown fox ⟦DT:1⟧ jumps over the lazy dog ⟦GT:1⟧."],
  },
  {
    id: "long-single-zh-cn",
    category: "long-single",
    description: "Single long multi-sentence paragraph -> zh-CN.",
    tl: "zh-CN",
    units: [
      "Autumn arrived early this year. The leaves turned gold before the end of September, and the mornings grew cold enough for a coat. We walked along the river every evening, watching the mist rise from the water. By the time the first frost came, the whole valley had settled into a quiet, patient rhythm.",
    ],
  },
  // Single-unit responses the verbatim-batch fallback replays for the mixed
  // and pure-target-language fixtures above.
  {
    id: "unit-single-dualtran-test-zh-cn",
    category: "single-unit-replay",
    description: "Single-unit replay for 'DualTran Test' -> zh-CN.",
    tl: "zh-CN",
    units: ["DualTran Test"],
  },
  {
    id: "unit-single-en-fox-zh-cn",
    category: "single-unit-replay",
    description: "Single-unit replay for the English fox sentence -> zh-CN.",
    tl: "zh-CN",
    units: ["The quick brown fox jumps over the lazy dog."],
  },
  {
    id: "unit-single-zh-fox-zh-cn",
    category: "single-unit-replay",
    description: "Single-unit replay for the Chinese fox sentence -> zh-CN (target-language passthrough).",
    tl: "zh-CN",
    units: ["敏捷的棕色狐狸跳过了懒狗。"],
  },
  {
    id: "unit-single-zh-weather-zh-cn",
    category: "single-unit-replay",
    description: "Single-unit replay for 今天的天气很好。 -> zh-CN (target-language passthrough).",
    tl: "zh-CN",
    units: ["今天的天气很好。"],
  },
  // Two-unit mixed batch and 4-unit bilingual loopback batch: the bilingual
  // loop-back test builds a real `*.bilingual.md` via the plugin's own
  // buildOutput() and translates it again, so those exact q signatures must be
  // in the contract too.
  {
    id: "mixed-two-units-en-zh-zh-cn",
    category: "mixed-verbatim-batch",
    description: "Mixed EN+ZH 2 units -> zh-CN (whole batch echoed verbatim).",
    tl: "zh-CN",
    units: ["The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"],
  },
  {
    id: "unit-single-translated-en-fox-zh-cn",
    category: "single-unit-replay",
    description: "Single-unit replay for the translated English fox sentence -> zh-CN (target-language passthrough).",
    tl: "zh-CN",
    units: ["敏捷的棕色狐狸跳过了那只懒狗。"],
  },
  {
    id: "loopback-four-units-zh-cn",
    category: "mixed-verbatim-batch",
    description: "Plugin-produced bilingual loopback: 4 units (EN source, EN translation, ZH source x2) -> zh-CN (whole batch echoed verbatim).",
    tl: "zh-CN",
    units: [
      "The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了那只懒狗。",
      "敏捷的棕色狐狸跳过了懒狗。",
      "敏捷的棕色狐狸跳过了懒狗。",
    ],
  },
];

const ERROR_PROBES = [
  { status: 429, id: "http-429-probe", category: "http-error", tl: "zh-CN", q: "Google 429 contract probe." },
  { status: 503, id: "http-503-probe", category: "http-error", tl: "zh-CN", q: "Google 503 contract probe." },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function curlGet(url, proxyUrl) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dt-contract-"));
  const headersFile = path.join(tmp, "headers.txt");
  const bodyFile = path.join(tmp, "body.txt");
  const argv = ["-sS", "--compressed", "-D", headersFile, "-o", bodyFile];
  if (proxyUrl) argv.push("-x", proxyUrl);
  argv.push(url);
  const run = spawnSync(curlBin, argv, { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  try {
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`curl exit ${run.status}: ${run.stderr || ""}`);
    const headerRaw = fs.readFileSync(headersFile, "utf8");
    const body = fs.readFileSync(bodyFile, "utf8");
    const headerBlocks = headerRaw
      .replace(/\r\n/g, "\n")
      .split("\n\n")
      .filter((block) => /^HTTP\//.test(block.trim()));
    const lastBlock = headerBlocks[headerBlocks.length - 1] || "";
    const lines = lastBlock.split("\n").filter(Boolean);
    const statusLine = lines.shift() || "";
    const match = statusLine.match(/^HTTP\/\S+\s+(\d{3})\s*(.*)$/);
    if (!match) throw new Error(`unparsable status line: ${JSON.stringify(statusLine)}`);
    const headers = {};
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key === "content-type") headers[key] = value;
    }
    return { status: Number(match[1]), statusText: match[2].trim(), headers, body };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function buildUrl(tl, q) {
  return `${ENDPOINT}?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(q)}`;
}

function writeFixture(fixture) {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${fixture.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(`[contract] wrote ${file} (HTTP ${fixture.response.status}, ${fixture.response.body.length} B)`);
}

function makeFixture(id, category, description, tl, units, response, note) {
  return {
    formatVersion: 1,
    id,
    category,
    description,
    request: {
      method: "GET",
      url: ENDPOINT,
      params: { client: "gtx", sl: "auto", tl, dt: "t" },
      units,
      q: units.join("\n\n\n"),
    },
    response: {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
      body: response.body,
    },
    captured: {
      at: new Date().toISOString(),
      node: NODE_LABEL,
      egress: proxy || "direct",
      note,
    },
  };
}

async function captureErrorProbe(probe, startAt) {
  for (let attempt = 1; attempt <= errorBurst; attempt += 1) {
    const q = `${probe.q.replace(/\.$/, "")} ${startAt}-${attempt}.`;
    const response = curlGet(buildUrl(probe.tl, q), proxy);
    if (response.status === probe.status) {
      writeFixture(
        makeFixture(
          probe.id,
          probe.category,
          `Real HTTP ${probe.status} response from translate_a/single (captured by a low-rate error probe).`,
          probe.tl,
          [q],
          response,
          `Captured on burst attempt ${attempt}.`
        )
      );
      return response;
    }
    console.log(`[contract] error probe ${probe.status} attempt ${attempt}: HTTP ${response.status}`);
    await sleep(150);
  }
  throw new Error(`could not capture a real HTTP ${probe.status} response within ${errorBurst} attempts`);
}

async function main() {
  fs = await import("node:fs");
  os = await import("node:os");
  path = await import("node:path");
  ({ spawnSync } = await import("node:child_process"));
  curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  outDir = path.resolve(arg("--out", process.env.DUALTRAN_OUT || "tests/fixtures/google-contract"));
  proxy = arg("--proxy", process.platform === "win32" ? "http://127.0.0.1:7892" : "");
  gapMs = Number(arg("--gap", "5000"));
  only = arg("--only", "");
  withErrorProbes = process.argv.includes("--with-error-probes");
  errorBurst = Number(arg("--error-burst", "24"));

  console.log(`[contract] out=${outDir} node=${NODE_LABEL} proxy=${proxy || "(direct)"} gap=${gapMs}ms`);
  const capturedAt = new Date().toISOString();
  for (const item of NORMAL_CASES) {
    if (only && item.id !== only) continue;
    const response = curlGet(buildUrl(item.tl, item.units.join("\n\n\n")), proxy);
    if (response.status !== 200) {
      throw new Error(`normal fixture ${item.id} returned HTTP ${response.status} — aborting`);
    }
    writeFixture(makeFixture(item.id, item.category, item.description, item.tl, item.units, response, item.description));
    await sleep(gapMs);
  }
  if (only || !withErrorProbes) {
    console.log("[contract] done (normal fixtures only)");
    return;
  }
  // Error shapes last: these probes deliberately wait for the endpoint's own
  // rate limiter. Normal fixtures above are already written before this phase.
  for (const probe of ERROR_PROBES) {
    try {
      await captureErrorProbe(probe, capturedAt);
    } catch (error) {
      console.error(`[contract] ${error instanceof Error ? error.message : String(error)}`);
    }
    await sleep(5000);
  }
}

main().catch((error) => {
  console.error("[contract] failed:", error);
  process.exit(1);
});
