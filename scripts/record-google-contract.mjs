#!/usr/bin/env node
/**
 * Record the real Google translate_a/t client=dict-chrome-ex contract fixtures
 * (W1 / DUAA-96; batch transport switch 2026-12).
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
 *   --gap <ms>        delay between normal requests (default 5000, minimum 5000)
 *   --only <id>       record a single normal fixture (no error probes)
 *   --ids <a,b,c>     record only the listed normal fixture ids
 *   --with-error-probes  opt-in: probe the HTTP 429/503 error shapes. Off by
 *                     default; requires an explicit --maintenance-window. The
 *                     script refuses to run with a non-zero exit when the flag
 *                     is given without --maintenance-window (egress governance,
 *                     171 W11).
 *   --error-burst <n> max burst attempts per error status (default 1; > 1
 *                     requires --maintenance-window)
 *   --maintenance-window  explicit approval for error probes / bursts
 *   --dry-run         print the planned request budget (≤ 12), the gap (≥ 5 s)
 *                     and the burst/lock state; send nothing
 *   --lock-file <p>   egress lock file (default
 *                     /root/DualTran-manage/evidence/google-egress-lock.json)
 *   --holder <name>   operator name for the lock check (default contract-recorder)
 *   --max-requests <n> global request cap (default and hard cap 12)
 *
 * Egress governance (171 W11 / DUAA-107): a run checks the shared
 * google-egress-lock.json first, sends at most 12 requests, keeps a ≥5 s gap,
 * never bursts unless --maintenance-window was passed explicitly, and stops on
 * the first HTTP 429 recording `blocked`.
 *
 * The script never touches the user's vault.
 *
 * NOTE: node-task.sh run copies the script as `<stem>-<tag>.js` (CommonJS), so
 * this file loads node builtins with dynamic import() and has no top-level
 * ESM-only syntax. That lets the same file run as `.mjs` on Linux or as a
 * copied `.js` on the Windows node.
 */
const ENDPOINT = "https://translate.googleapis.com/translate_a/t";
const CLIENT = "dict-chrome-ex";
const NODE_LABEL = "WIN-V2O520NNITN (Windows 10, ssh dual-home)";
const DEFAULT_LOCK_FILE = "/root/DualTran-manage/evidence/google-egress-lock.json";
const MAX_REQUESTS_HARD_CAP = 12;
const MIN_GAP_MS = 5000;

let fs;
let os;
let path;
let spawnSync;
let curlBin;
let outDir;
let proxy;
let gapMs;
let only;
let ids;
let withErrorProbes;
let errorBurst;
let maintenanceWindow;
let dryRun;
let maxRequests;
let lockFile;
let holder;
let requestsSent;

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

function curlPost(tl, q, proxyUrl) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dt-contract-"));
  const headersFile = path.join(tmp, "headers.txt");
  const bodyFile = path.join(tmp, "body.txt");
  const argv = [
    "-sS",
    "--compressed",
    "-D",
    headersFile,
    "-o",
    bodyFile,
    "-X",
    "POST",
    "-H",
    "Content-Type: application/x-www-form-urlencoded",
    "--data-raw",
    buildBody(q),
  ];
  if (proxyUrl) argv.push("-x", proxyUrl);
  argv.push(buildUrl(tl));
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

function buildUrl(tl) {
  return `${ENDPOINT}?client=${CLIENT}&sl=auto&tl=${encodeURIComponent(tl)}`;
}

function buildBody(q) {
  return new URLSearchParams({ q }).toString();
}

function writeFixture(fixture) {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${fixture.id}.json`);
  fs.writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  console.log(`[contract] wrote ${file} (HTTP ${fixture.response.status}, ${fixture.response.body.length} B)`);
}

function makeFixture(id, category, description, tl, units, response, note) {
  const q = units.join("\n\n\n");
  return {
    formatVersion: 2,
    id,
    category,
    description,
    request: {
      method: "POST",
      url: ENDPOINT,
      params: { client: CLIENT, sl: "auto", tl },
      units,
      q,
      body: buildBody(q),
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

function recordBlocked(info) {
  const file = path.join(outDir, "record-blocked.json");
  const payload = {
    blocked: true,
    at: new Date().toISOString(),
    node: NODE_LABEL,
    egress: proxy || "direct",
    requestsSent,
    ...info,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(
    `[contract] blocked: ${info.reason || `HTTP ${info.status}`} — stopped, no retry/burst (recorded ${file})`
  );
}

function egressLockStatus() {
  const lockPath = path.resolve(lockFile);
  try {
    const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const expires = Date.parse(String(lock.expiresAt || ""));
    const active = Number.isFinite(expires) && expires > Date.now();
    return { path: lockPath, exists: true, active, lock };
  } catch {
    return { path: lockPath, exists: false, active: false, lock: null };
  }
}

async function captureErrorProbe(probe, startAt) {
  for (let attempt = 1; attempt <= errorBurst; attempt += 1) {
    if (requestsSent >= maxRequests) {
      console.log(`[contract] request cap ${maxRequests} reached before error probe ${probe.status}`);
      return { captured: false, blocked: false, capped: true };
    }
    requestsSent += 1;
    const q = `${probe.q.replace(/\.$/, "")} ${startAt}-${attempt}.`;
    const response = curlPost(probe.tl, q, proxy);
    if (response.status === probe.status) {
      writeFixture(
        makeFixture(
          probe.id,
          probe.category,
          `Real HTTP ${probe.status} response from translate_a/t (captured by a low-rate error probe).`,
          probe.tl,
          [q],
          response,
          `Captured on error probe attempt ${attempt}.`
        )
      );
      if (response.status === 429) {
        recordBlocked({
          status: 429,
          probe: probe.id,
          reason: `HTTP 429 captured by error probe ${probe.id}`,
        });
        return { captured: true, blocked: true };
      }
      return { captured: true, blocked: false };
    }
    if (response.status === 429) {
      recordBlocked({
        status: 429,
        probe: probe.id,
        reason: `unexpected HTTP 429 while probing HTTP ${probe.status}`,
      });
      return { captured: false, blocked: true };
    }
    console.log(`[contract] error probe ${probe.status} attempt ${attempt}: HTTP ${response.status}`);
    if (attempt < errorBurst) await sleep(150);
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
  only = arg("--only", "");
  ids = arg("--ids", "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  withErrorProbes = process.argv.includes("--with-error-probes");
  maintenanceWindow = process.argv.includes("--maintenance-window");
  dryRun = process.argv.includes("--dry-run");
  errorBurst = Number(arg("--error-burst", "1"));
  if (!Number.isFinite(errorBurst) || errorBurst < 1) errorBurst = 1;
  errorBurst = Math.min(MAX_REQUESTS_HARD_CAP, Math.floor(errorBurst));
  maxRequests = Number(arg("--max-requests", String(MAX_REQUESTS_HARD_CAP)));
  if (!Number.isFinite(maxRequests) || maxRequests < 1) maxRequests = MAX_REQUESTS_HARD_CAP;
  maxRequests = Math.min(MAX_REQUESTS_HARD_CAP, Math.floor(maxRequests));
  gapMs = Number(arg("--gap", "5000"));
  if (!Number.isFinite(gapMs)) gapMs = 5000;
  gapMs = Math.max(MIN_GAP_MS, gapMs);
  lockFile = arg("--lock-file", process.env.DUALTRAN_EGRESS_LOCK || DEFAULT_LOCK_FILE);
  holder = arg("--holder", "contract-recorder");

  // Egress governance (171 W11): burst / error probes need an explicit
  // maintenance window. Refuse with a non-zero exit — even for --dry-run.
  if ((withErrorProbes || errorBurst > 1) && !maintenanceWindow) {
    console.error(
      "[contract] refused: --with-error-probes / --error-burst > 1 require an explicit --maintenance-window (egress governance, 171 W11). No request was sent."
    );
    process.exit(2);
  }

  const normalCases = NORMAL_CASES.filter(
    (item) => (!only || item.id === only) && (ids.length === 0 || ids.includes(item.id))
  );
  if (only && normalCases.length === 0) {
    console.error(`[contract] unknown --only id: ${only}`);
    process.exit(2);
  }
  if (ids.length > 0 && normalCases.length === 0) {
    console.error(`[contract] unknown --ids entry: ${ids.join(",")}`);
    process.exit(2);
  }
  const probeBudget = !only && withErrorProbes && maintenanceWindow ? ERROR_PROBES.length * errorBurst : 0;
  const plannedNormal = Math.min(normalCases.length, maxRequests);
  const plannedTotal = Math.min(maxRequests, plannedNormal + probeBudget);

  console.log(`[contract] out=${outDir} node=${NODE_LABEL} proxy=${proxy || "(direct)"} gap=${gapMs}ms`);
  if (dryRun) {
    console.log(`[contract] dry-run: will send at most ${plannedTotal} request(s) (global cap ${maxRequests}, hard cap ${MAX_REQUESTS_HARD_CAP}), gap ${gapMs} ms (>= ${MIN_GAP_MS} ms)`);
    console.log(
      `[contract] dry-run: normal cases ${normalCases.length} -> ${plannedNormal} planned, ${normalCases.length - plannedNormal} skipped by the request cap`
    );
    console.log(
      `[contract] dry-run: burst probes ${probeBudget > 0 ? "ENABLED via --maintenance-window" : "disabled (default --error-burst 1); --with-error-probes requires --maintenance-window"}`
    );
    const lockStatus = egressLockStatus();
    console.log(
      `[contract] dry-run: egress lock ${
        lockStatus.exists
          ? lockStatus.active
            ? `HELD by ${lockStatus.lock.holder} until ${lockStatus.lock.expiresAt}`
            : "present but expired/free"
          : "absent (free)"
      } (${lockStatus.path}); no request sent`
    );
    return;
  }

  const lockStatus = egressLockStatus();
  if (lockStatus.exists && lockStatus.active && lockStatus.lock.holder !== holder) {
    console.error(
      `[contract] refused: egress lock is held by ${lockStatus.lock.holder} until ${lockStatus.lock.expiresAt} (${lockStatus.path}). Wait for release (scripts/google-egress-lock.mjs); no request was sent.`
    );
    process.exit(2);
  }
  console.log(
    `[contract] egress lock ${
      lockStatus.exists ? (lockStatus.active ? `active (${lockStatus.lock.holder})` : "expired/free") : "absent (free)"
    } path=${lockStatus.path} holder=${holder}`
  );

  requestsSent = 0;
  let blocked = false;
  const capturedAt = new Date().toISOString();
  for (let caseIndex = 0; caseIndex < normalCases.length; caseIndex += 1) {
    const item = normalCases[caseIndex];
    if (requestsSent >= maxRequests) {
      console.log(
        `[contract] request cap ${maxRequests} reached; skipped ${normalCases.length - caseIndex} normal case(s)`
      );
      break;
    }
    requestsSent += 1;
    const response = curlPost(item.tl, item.units.join("\n\n\n"), proxy);
    if (response.status === 429) {
      recordBlocked({
        status: 429,
        case: item.id,
        reason: `HTTP 429 on normal fixture ${item.id}`,
      });
      blocked = true;
      break;
    }
    if (response.status !== 200) {
      throw new Error(`normal fixture ${item.id} returned HTTP ${response.status} — aborting`);
    }
    writeFixture(makeFixture(item.id, item.category, item.description, item.tl, item.units, response, item.description));
    if (caseIndex < normalCases.length - 1 && requestsSent < maxRequests) await sleep(gapMs);
  }
  if (blocked) {
    console.log("[contract] stopped on the first HTTP 429 (no retry, no burst)");
    process.exit(1);
  }
  if (only || !withErrorProbes || !maintenanceWindow) {
    console.log(`[contract] done (normal fixtures only; ${requestsSent} request(s), cap ${maxRequests})`);
    return;
  }
  // Error shapes last: these probes deliberately wait for the endpoint's own
  // rate limiter. Normal fixtures above are already written before this phase.
  let stopProbes = false;
  for (const probe of ERROR_PROBES) {
    if (stopProbes) break;
    if (requestsSent >= maxRequests) {
      console.log(`[contract] request cap ${maxRequests} reached; skipped remaining error probe(s)`);
      break;
    }
    try {
      const outcome = await captureErrorProbe(probe, capturedAt);
      if (outcome.blocked) stopProbes = true;
      if (outcome.capped) break;
    } catch (error) {
      console.error(`[contract] ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!stopProbes && requestsSent < maxRequests) await sleep(5000);
  }
  console.log(`[contract] done (${requestsSent} request(s), cap ${maxRequests})`);
}

main().catch((error) => {
  console.error("[contract] failed:", error);
  process.exit(1);
});
