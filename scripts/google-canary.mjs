/**
 * DualTran Google real-service canary (170 W4 / DUAA-99).
 *
 * Runs on the home node (residential egress) only. The script drives the real
 * built bridge (`src/bridge.ts` + vendored core + `ReadingTranslator`/`ReadingCache`)
 * against translate.googleapis.com and checks the three W4 probes:
 *
 *   1. mixed 3 units -> zh-CN: ONE batch request echoed verbatim, then 3
 *      unit-by-unit requests (4 total); EN units translated, ZH unit is a
 *      passthrough, and no verbatim value reaches the reading cache;
 *   2. 电话 -> zh-TW and 電話 -> zh-CN: both really reach the endpoint and
 *      convert the script (never a zero-request local passthrough);
 *   3. pure English 2 units -> zh-CN: translated.
 *
 * Live responses are compared with the recorded contract fixtures under
 * tests/fixtures/google-contract/ (inlined into the bundle at build time).
 * Any mismatch is flagged as `drift` — never silently accepted.
 *
 * The VPS never runs the live mode. Offline tests replay recorded fixtures
 * through `runCanary({ fetchImpl, sleep })`.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBridge } from "../src/bridge";
import { coreNamespace } from "../src/coreAdapter";
import { ReadingCache, ReadingTranslator, hashText, normalizePlain, plainText } from "../src/readingCore";
import manifest from "../manifest.json";
import mixedThreeFixture from "../tests/fixtures/google-contract/mixed-three-units-zh-cn.json";
import unitDualtranFixture from "../tests/fixtures/google-contract/unit-single-dualtran-test-zh-cn.json";
import unitEnFoxFixture from "../tests/fixtures/google-contract/unit-single-en-fox-zh-cn.json";
import unitZhFoxFixture from "../tests/fixtures/google-contract/unit-single-zh-fox-zh-cn.json";
import variantSimpFixture from "../tests/fixtures/google-contract/variant-simplified-to-zh-tw.json";
import variantTradFixture from "../tests/fixtures/google-contract/variant-traditional-to-zh-cn.json";
import enTwoFixture from "../tests/fixtures/google-contract/en-two-units-zh-cn.json";

export const NODE_LABEL = "WIN-V2O520NNITN (Windows 10, ssh dual-home)";
export const DEFAULT_PROXY = "http://127.0.0.1:7892";
export const DEFAULT_REQUEST_GAP_MS = 4000;
export const DEFAULT_PROBE_GAP_MS = 5000;

const MIXED_FIXTURES = [mixedThreeFixture, unitDualtranFixture, unitEnFoxFixture, unitZhFoxFixture];
const VARIANT_FIXTURES = [variantSimpFixture, variantTradFixture];
const ENGLISH_FIXTURES = [enTwoFixture];
const CONTRACT_FIXTURES = [...MIXED_FIXTURES, ...VARIANT_FIXTURES, ...ENGLISH_FIXTURES];

const sleepDefault = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readArg(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
}

/** YYYY-MM-DD in Asia/Shanghai (UTC+8, no DST). */
export function beijingDate(date = new Date()) {
  return new Date(date.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

/** Raw "key response summary" of a translate_a/t batch body. */
export function summarizeGoogleResponse(body) {
  const text = typeof body === "string" ? body : "";
  const empty = { parsed: false, detected: null, text: "", units: [], bodyBytes: text.length };
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return empty;
    const texts = [];
    let detected = null;
    for (const item of parsed) {
      if (Array.isArray(item)) {
        if (detected === null && typeof item[1] === "string" && item[1]) detected = item[1];
        texts.push(typeof item[0] === "string" ? item[0] : "");
      } else if (typeof item === "string") {
        texts.push(item);
      } else if (item === null || item === undefined) {
        texts.push("");
      } else {
        texts.push(String(item));
      }
    }
    if (texts.length === 0) return empty;
    const full = texts.join("\n\n\n");
    return {
      parsed: true,
      detected,
      text: full,
      units: full.split("\n\n\n"),
      bodyBytes: text.length,
    };
  } catch {
    return empty;
  }
}

/** What a recorded fixture says a healthy live request should look like. */
export function fixtureExpectation(fixture) {
  const summary = summarizeGoogleResponse(fixture.response.body);
  const units = fixture.request.units;
  const outputs = summary.units.length === units.length ? summary.units : null;
  return {
    id: fixture.id,
    sl: fixture.request.params.sl,
    tl: fixture.request.params.tl,
    units,
    q: fixture.request.q,
    status: fixture.response.status,
    detected: summary.detected,
    outputs,
    verbatim: outputs ? units.every((unit, index) => normalizePlain(unit) === normalizePlain(outputs[index])) : false,
  };
}

/** Differences between a recorded contract expectation and one live call. */
export function compareWithContract(expected, live) {
  const details = [];
  if (live.status !== expected.status) {
    details.push(`status: recorded ${expected.status}, live ${live.status}`);
  }
  if (!live.parsed) {
    details.push("response is not a translate_a/t JSON array");
    return details;
  }
  if (expected.detected && live.detected !== expected.detected) {
    details.push(`detected language: recorded ${expected.detected}, live ${live.detected}`);
  }
  if (Boolean(live.verbatim) !== Boolean(expected.verbatim)) {
    details.push(`verbatim echo: recorded ${expected.verbatim}, live ${live.verbatim}`);
  }
  if (expected.outputs && live.outputs.length !== expected.outputs.length) {
    details.push(`unit count: recorded ${expected.outputs.length}, live ${live.outputs.length}`);
  } else if (expected.outputs) {
    expected.outputs.forEach((text, index) => {
      if (normalizePlain(text) !== normalizePlain(live.outputs[index])) {
        details.push(`unit ${index} text: recorded "${text}", live "${live.outputs[index]}"`);
      }
    });
  }
  return details;
}

/** Distinctive CJK characters the recorded conversion introduces. */
export function scriptMarkers(source, recorded) {
  const sourceChars = new Set(source);
  return Array.from(new Set(recorded.split(""))).filter(
    (ch) => /[\u4e00-\u9fff]/.test(ch) && !sourceChars.has(ch)
  );
}

export function parseRequestSummary(url, init) {
  const parsed = new URL(url);
  const bodyQ = init?.body ? new URLSearchParams(String(init.body)).getAll("q") : [];
  const q = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") ?? "";
  return {
    host: parsed.host,
    pathname: parsed.pathname,
    sl: parsed.searchParams.get("sl") ?? "",
    tl: parsed.searchParams.get("tl") ?? "",
    q,
    units: q.split("\n\n\n"),
  };
}

/**
 * FetchLike adapter backed by curl. Obsidian's `requestUrl` bypasses CORS and
 * goes through the host network; on the home node curl.exe through the local
 * proxy (127.0.0.1:7892) is the equivalent residential egress.
 */
export function createCurlFetch({
  proxy = "",
  curlBin = process.platform === "win32" ? "curl.exe" : "curl",
  timeoutMs = 45000,
  ipv4 = false,
} = {}) {
  return async (url, init) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dt-canary-"));
    const headersFile = path.join(tmp, "headers.txt");
    const bodyFile = path.join(tmp, "body.txt");
    try {
      const argv = [
        "-sS",
        "--compressed",
        "--max-time",
        String(Math.max(1, Math.round(timeoutMs / 1000))),
        "-D",
        headersFile,
        "-o",
        bodyFile,
      ];
      if (proxy) argv.push("-x", proxy);
      if (ipv4) argv.push("-4");
      const method = String(init?.method || "GET").toUpperCase();
      if (method !== "GET") argv.push("-X", method);
      const requestHeaders = init?.headers;
      if (requestHeaders) {
        const entries =
          typeof Headers !== "undefined" && requestHeaders instanceof Headers
            ? Array.from(requestHeaders.entries())
            : Object.entries(requestHeaders);
        for (const [key, value] of entries) {
          argv.push("-H", `${key}: ${value}`);
        }
      }
      if (typeof init?.body === "string") argv.push("--data-raw", init.body);
      argv.push(url);
      const run = spawnSync(curlBin, argv, { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
      if (run.error) throw run.error;
      if (run.status !== 0) {
        throw new Error(`curl exit ${run.status}: ${String(run.stderr || "").trim().slice(0, 200)}`);
      }
      const headerRaw = fs.readFileSync(headersFile, "utf8").replace(/\r\n/g, "\n");
      const blocks = headerRaw
        .split("\n\n")
        .filter((block) => /^HTTP\//.test(block.trim()));
      const lastBlock = blocks[blocks.length - 1] || "";
      const lines = lastBlock.split("\n").filter(Boolean);
      const statusLine = lines.shift() || "";
      const match = statusLine.match(/^HTTP\/\S+\s+(\d{3})\s*(.*)$/);
      if (!match) throw new Error(`unparsable status line: ${JSON.stringify(statusLine)}`);
      const headers = {};
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const status = Number(match[1]);
      const body = fs.readFileSync(bodyFile, "utf8");
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: match[2].trim(),
        text: async () => body,
        json: async () => JSON.parse(body),
      };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

/**
 * Wrap a FetchLike so every translate request is logged with its raw response
 * summary. Requests are serial and spaced by `requestGapMs` (the plugin itself
 * fires them back to back; the canary is deliberately gentler on the free
 * endpoint's rate limiter).
 *
 * Rate-limit circuit breaker: on the first HTTP 429 the breaker trips and every
 * later request of the run is short-circuited locally (recorded with
 * `shortCircuited: true`, never sent). The bridge's own bounded 429 shrink-retry
 * would otherwise turn one rate-limited probe into 3 hits; a blocked day then
 * costs exactly one real request ("失败不重试轰炸"). Clear the breaker only by
 * starting a new process on another day.
 */
export function createRecordingFetch(
  innerFetch,
  calls,
  { requestGapMs = 0, sleep = sleepDefault, circuitBreaker = true } = {}
) {
  let trippedAt = null;
  return async (url, init) => {
    const summary = parseRequestSummary(url, init);
    const baseEntry = {
      seq: calls.length + 1,
      tl: summary.tl,
      sl: summary.sl,
      unitCount: summary.units.length,
      units: summary.units,
      qLength: summary.q.length,
    };
    if (circuitBreaker && trippedAt !== null) {
      calls.push({
        ...baseEntry,
        status: 429,
        ok: false,
        durationMs: 0,
        parsed: false,
        detected: null,
        verbatim: false,
        outputs: [],
        bodyBytes: 0,
        shortCircuited: true,
        error: `canary circuit breaker: HTTP 429 at request ${trippedAt}; request not sent`,
      });
      return {
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        text: async () => "",
        json: async () => {
          throw new Error("canary circuit breaker: no response body");
        },
      };
    }
    if (calls.length > 0 && requestGapMs > 0) await sleep(requestGapMs);
    const started = Date.now();
    let response;
    try {
      response = await innerFetch(url, init);
    } catch (error) {
      calls.push({
        ...baseEntry,
        status: 0,
        ok: false,
        durationMs: Date.now() - started,
        parsed: false,
        detected: null,
        verbatim: false,
        outputs: [],
        bodyBytes: 0,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
    if (circuitBreaker && response.status === 429 && trippedAt === null) {
      trippedAt = calls.length + 1;
    }
    const body = await response.text();
    const summaryBody = summarizeGoogleResponse(body);
    const verbatim =
      summaryBody.units.length > 0 &&
      summaryBody.units.length === summary.units.length &&
      summary.units.every((unit, index) => normalizePlain(unit) === normalizePlain(summaryBody.units[index]));
    calls.push({
      ...baseEntry,
      status: response.status,
      ok: response.ok,
      durationMs: Date.now() - started,
      parsed: summaryBody.parsed,
      detected: summaryBody.detected,
      verbatim,
      outputs: summaryBody.units,
      bodyBytes: summaryBody.bodyBytes,
      bodyPreview: summaryBody.parsed ? undefined : body.slice(0, 200),
    });
    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };
}

function assertion(assertions, name, ok, detail = "") {
  assertions.push({ name, ok: Boolean(ok), detail: String(detail) });
}

function callSummary(calls) {
  return calls
    .map(
      (call) =>
        `${call.unitCount}u@${call.tl}:${call.status}${call.verbatim ? ":echo" : ""}${call.error ? `:${call.error}` : ""}`
    )
    .join(" -> ");
}

function driftForCalls(fixtures, calls) {
  const expected = fixtures.map(fixtureExpectation);
  const details = [];
  if (calls.length !== expected.length) {
    details.push(
      `request sequence differs from the recorded contract: expected ${expected.length} request(s), live ${calls.length}`
    );
  }
  for (let index = 0; index < Math.min(calls.length, expected.length); index += 1) {
    details.push(...compareWithContract(expected[index], calls[index]));
  }
  return details;
}

/** Probe 1 — mixed 3 units -> zh-CN through ReadingTranslator + ReadingCache. */
async function probeMixed(ctx) {
  const assertions = [];
  const fixture = mixedThreeFixture;
  const units = fixture.request.units.slice();
  const tl = fixture.request.params.tl;
  ctx.settings.targetLanguage = tl;
  const source = units.join("\n\n");
  const cachePath = "canary-cache.json";
  const store = new Map();
  const adapter = {
    exists: async (file) => store.has(file),
    read: async (file) => store.get(file),
    write: async (file, data) => {
      store.set(file, data);
    },
  };
  const cache = new ReadingCache(adapter, cachePath);
  await cache.load();
  const translator = new ReadingTranslator({
    translateTexts: (texts, options) => ctx.bridge.translateTexts(texts, { ...(options || {}), glossary: [] }),
    targetLanguage: () => ctx.settings.targetLanguage,
    cache,
  });

  const before = ctx.calls.length;
  let result = null;
  let error = null;
  try {
    result = await translator.translate(source);
  } catch (caught) {
    error = caught;
  }
  await cache.flush();
  const calls = ctx.calls.slice(before);

  assertion(assertions, "probe completes without throwing", !error, error ? String(error.stack || error) : "");
  assertion(
    assertions,
    "4 requests in order: 1 mixed batch + 3 unit-by-unit",
    calls.length === 4,
    `live ${calls.length}: ${callSummary(calls)}`
  );
  const first = calls[0];
  assertion(
    assertions,
    "request 1 carries all 3 mixed units (tl=zh-CN)",
    Boolean(first) && first.tl === tl && first.unitCount === 3 &&
      first.units.every((unit, index) => normalizePlain(unit) === normalizePlain(units[index])),
    first ? `tl=${first.tl} units=${first.unitCount}` : "no request"
  );
  assertion(
    assertions,
    "request 1 echoes the whole mixed batch verbatim (detected zh-CN)",
    Boolean(first) && first.verbatim === true && first.detected === fixtureExpectation(fixture).detected,
    first ? `verbatim=${first.verbatim} detected=${first.detected}` : "no request"
  );
  const singleCalls = calls.slice(1, 4);
  assertion(
    assertions,
    "requests 2-4 are the 3 units one at a time, in order",
    singleCalls.length === 3 &&
      singleCalls.every(
        (call, index) =>
          call.unitCount === 1 && normalizePlain(call.units[0]) === normalizePlain(units[index])
      ),
    singleCalls.map((call) => `${call.unitCount}u:${(call.units[0] || "").slice(0, 24)}`).join(" | ")
  );
  const enTranslated = singleCalls.length === 3 && singleCalls.slice(0, 2).every((call) => call && call.parsed && !call.verbatim);
  assertion(
    assertions,
    "EN units translated (single-unit reply != source)",
    enTranslated,
    singleCalls
      .slice(0, 2)
      .map((call) => (call ? `${(call.units[0] || "").slice(0, 24)} => ${(call.outputs[0] || "").slice(0, 24)}` : "missing"))
      .join(" | ")
  );
  const zhCall = singleCalls[2];
  assertion(
    assertions,
    "ZH unit is a passthrough (echoed, not a translation)",
    Boolean(zhCall) && zhCall.parsed === true && zhCall.verbatim === true,
    zhCall ? `output="${(zhCall.outputs[0] || "").slice(0, 24)}" verbatim=${zhCall.verbatim}` : "missing"
  );

  const map = result ? result.map : new Map();
  const mapKey = (text) => hashText(normalizePlain(plainText(text)));
  const enMapOk = units.slice(0, 2).every((text) => {
    const translated = map.get(mapKey(text));
    return Boolean(translated) && normalizePlain(translated) !== normalizePlain(text);
  });
  assertion(
    assertions,
    "reading map shows 2 translated paragraphs and excludes the ZH paragraph",
    Boolean(result) && map.size === 2 && enMapOk && !map.has(mapKey(units[2])),
    result ? `map.size=${map.size} cacheHits=${result.cacheHits}` : "no result"
  );
  assertion(
    assertions,
    "reading cache had no hits and stores no verbatim value",
    Boolean(result) && result.cacheHits === 0 && (() => {
      if (!store.has(cachePath)) return false;
      const persisted = JSON.parse(store.get(cachePath));
      if (!persisted || persisted.version !== 2) return false;
      const entries = persisted.entries || {};
      const keys = units.map((text) => hashText(`${tl}\n${text}`));
      const enCached = keys.slice(0, 2).every(
        (key, index) =>
          typeof entries[key] === "string" &&
          normalizePlain(entries[key]) !== normalizePlain(units[index])
      );
      const zhAbsent = entries[keys[2]] === undefined;
      const noneVerbatim = Object.values(entries).every(
        (value) => !units.some((unit) => normalizePlain(unit) === normalizePlain(String(value)))
      );
      return enCached && zhAbsent && noneVerbatim && Object.keys(entries).length === 2;
    })(),
    store.has(cachePath) ? `cache=${store.get(cachePath)}` : "cache not written"
  );
  const driftDetails = driftForCalls(MIXED_FIXTURES, calls);

  return {
    id: "mixed-three-units-zh-cn",
    name: "Probe 1 — mixed 3 units -> zh-CN (batch echo + unit retry, no verbatim cache)",
    passed: assertions.every((entry) => entry.ok),
    drift: driftDetails.length > 0,
    driftDetails,
    requests: calls.length,
    assertions,
    calls,
    outcome: result
      ? { mapSize: map.size, cacheHits: result.cacheHits, translated: result.translated, failed: result.failed }
      : null,
    error: error ? String(error.stack || error) : null,
  };
}

/** Probe 2 — 电话 -> zh-TW and 電話 -> zh-CN must reach the endpoint and convert. */
async function probeVariant(ctx) {
  const assertions = [];
  const cases = [variantSimpFixture, variantTradFixture];
  const before = ctx.calls.length;
  const outcomes = [];
  let error = null;
  for (const fixture of cases) {
    const units = fixture.request.units.slice();
    const tl = fixture.request.params.tl;
    ctx.settings.targetLanguage = tl;
    const start = ctx.calls.length;
    let results = null;
    try {
      results = await ctx.bridge.translateTexts(units, { glossary: [] });
    } catch (caught) {
      error = caught;
    }
    const calls = ctx.calls.slice(start);
    const recorded = fixtureExpectation(fixture);
    outcomes.push({ fixture, units, tl, results, calls, recorded });
  }
  const calls = ctx.calls.slice(before);

  assertion(assertions, "probe completes without throwing", !error, error ? String(error.stack || error) : "");
  assertion(
    assertions,
    "both conversions issue exactly 1 request (2 units each, correct tl)",
    outcomes.every(
      (entry) =>
        entry.calls.length === 1 &&
        entry.calls[0].unitCount === 2 &&
        entry.calls[0].tl === entry.tl
    ),
    outcomes.map((entry) => `${entry.tl}: ${entry.calls.length} req`).join(" | ")
  );
  assertion(
    assertions,
    "all 4 units return ok, non-passthrough results that differ from the source",
    outcomes.every(
      (entry) =>
        Array.isArray(entry.results) &&
        entry.results.length === 2 &&
        entry.results.every(
          (result, index) =>
            result.ok === true &&
            !result.passthrough &&
            normalizePlain(result.text) !== normalizePlain(entry.units[index])
        )
    ),
    outcomes
      .map((entry) => (entry.results || []).map((result) => result.text).join(" / "))
      .join(" | ")
  );
  assertion(
    assertions,
    "converted text carries the requested script variant",
    outcomes.every((entry) =>
      Array.isArray(entry.results) &&
      entry.results.length === 2 &&
      entry.results.every((result, index) => {
        const markers = scriptMarkers(entry.units[index], entry.recorded.outputs ? entry.recorded.outputs[index] : "");
        return markers.length > 0 && markers.some((marker) => result.text.includes(marker));
      })
    ),
    outcomes
      .map((entry) => `${entry.tl}: ${(entry.results || []).map((result) => result.text).join(" / ")}`)
      .join(" | ")
  );
  const driftDetails = driftForCalls(VARIANT_FIXTURES, calls);

  return {
    id: "variant-conversion",
    name: "Probe 2 — 电话 -> zh-TW and 電話 -> zh-CN (requests issued, script converted)",
    passed: assertions.every((entry) => entry.ok),
    drift: driftDetails.length > 0,
    driftDetails,
    requests: calls.length,
    assertions,
    calls,
    outcome: outcomes.map((entry) => ({
      tl: entry.tl,
      results: (entry.results || []).map((result) => ({
        ok: result.ok,
        passthrough: Boolean(result.passthrough),
        text: result.text,
      })),
    })),
    error: error ? String(error.stack || error) : null,
  };
}

/** Probe 3 — pure English 2 units -> zh-CN. */
async function probeEnglish(ctx) {
  const assertions = [];
  const fixture = enTwoFixture;
  const units = fixture.request.units.slice();
  const tl = fixture.request.params.tl;
  ctx.settings.targetLanguage = tl;
  const before = ctx.calls.length;
  let results = null;
  let error = null;
  try {
    results = await ctx.bridge.translateTexts(units, { glossary: [] });
  } catch (caught) {
    error = caught;
  }
  const calls = ctx.calls.slice(before);

  assertion(assertions, "probe completes without throwing", !error, error ? String(error.stack || error) : "");
  assertion(
    assertions,
    "exactly 1 request with the 2 English units (tl=zh-CN)",
    calls.length === 1 && calls[0].unitCount === 2 && calls[0].tl === tl,
    `live ${calls.length}: ${callSummary(calls)}`
  );
  assertion(
    assertions,
    "both units translated (ok, non-passthrough, != source, CJK present)",
    Array.isArray(results) &&
      results.length === 2 &&
      results.every(
        (result, index) =>
          result.ok === true &&
          !result.passthrough &&
          normalizePlain(result.text) !== normalizePlain(units[index]) &&
          /[\u4e00-\u9fff]/.test(result.text)
      ),
    (results || []).map((result) => result.text).join(" / ")
  );
  const driftDetails = driftForCalls(ENGLISH_FIXTURES, calls);

  return {
    id: "english-two-units-zh-cn",
    name: "Probe 3 — pure English 2 units -> zh-CN",
    passed: assertions.every((entry) => entry.ok),
    drift: driftDetails.length > 0,
    driftDetails,
    requests: calls.length,
    assertions,
    calls,
    outcome: (results || []).map((result) => ({
      ok: result.ok,
      passthrough: Boolean(result.passthrough),
      text: result.text,
    })),
    error: error ? String(error.stack || error) : null,
  };
}

/**
 * Run the three probes serially against `fetchImpl` (curl by default) and
 * return the evidence document. Never retries a failed probe.
 */
export async function runCanary({
  fetchImpl,
  sleep = sleepDefault,
  now = () => new Date(),
  proxy = "",
  ipv4 = false,
  commit = "",
  builtAt = "",
  nodeLabel = NODE_LABEL,
  requestGapMs = DEFAULT_REQUEST_GAP_MS,
  probeGapMs = DEFAULT_PROBE_GAP_MS,
} = {}) {
  const liveFetch = fetchImpl || createCurlFetch({ proxy, ipv4 });
  const calls = [];
  const recordingFetch = createRecordingFetch(liveFetch, calls, { requestGapMs, sleep });
  const settings = {
    engine: "google",
    sourceLanguage: "auto",
    targetLanguage: "zh-CN",
    aiProvider: "",
    aiModel: "",
    aiBaseUrl: "",
    aiReasoningDepth: "lowest",
    glossary: [],
  };
  const bridge = createBridge({
    core: coreNamespace,
    fetchImpl: recordingFetch,
    getSettings: () => settings,
    googleRetry: { sleep },
  });
  const ctx = { bridge, settings, calls };

  const startedAt = Date.now();
  const runProbe = async (fn) => {
    const started = Date.now();
    let result;
    try {
      result = await fn(ctx);
    } catch (error) {
      result = {
        id: "unknown",
        name: "probe crashed",
        passed: false,
        drift: true,
        driftDetails: [String(error && error.stack ? error.stack : error)],
        requests: 0,
        assertions: [{ name: "probe did not throw", ok: false, detail: String(error) }],
        calls: [],
        outcome: null,
        error: String(error && error.stack ? error.stack : error),
      };
    }
    result.durationMs = Date.now() - started;
    return result;
  };

  const probes = [];
  probes.push(await runProbe(probeMixed));
  await sleep(probeGapMs);
  probes.push(await runProbe(probeVariant));
  await sleep(probeGapMs);
  probes.push(await runProbe(probeEnglish));
  for (const probe of probes) {
    probe.networkRequests = probe.calls.filter((call) => !call.shortCircuited).length;
  }
  const totalDurationMs = Date.now() - startedAt;

  const passed = probes.every((probe) => probe.passed === true);
  const drift = probes.some((probe) => probe.drift === true);
  const fetchedAt = now();
  const recordedDates = CONTRACT_FIXTURES.map((fixture) => fixture.captured && fixture.captured.at).filter(Boolean).sort();
  return {
    formatVersion: 1,
    kind: "dualtran-google-canary",
    date: beijingDate(fetchedAt),
    fetchedAt: fetchedAt.toISOString(),
    node: nodeLabel,
    hostname: os.hostname(),
    egress: proxy || "direct",
    build: {
      pluginVersion: manifest.version,
      commit,
      builtAt,
      nodeVersion: process.version,
    },
    contract: {
      dir: "tests/fixtures/google-contract",
      fixtures: CONTRACT_FIXTURES.map((fixture) => fixture.id),
      recordedAt: recordedDates.length > 0 ? recordedDates[0] : null,
      recordedThrough: recordedDates.length > 0 ? recordedDates[recordedDates.length - 1] : null,
      drift,
    },
    config: { requestGapMs, probeGapMs, serial: true, retries: 0, circuitBreakerOn429: true },
    overall: {
      passed,
      drift,
      probesPassed: probes.filter((probe) => probe.passed).length,
      probesTotal: probes.length,
      networkRequests: calls.filter((call) => !call.shortCircuited).length,
    },
    totalDurationMs,
    probes,
  };
}

/** Write the evidence JSON atomically (tmp + rename). */
export function writeEvidence(outPath, doc) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const payload = `${JSON.stringify(doc, null, 2)}\n`;
  const tmp = `${outPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, payload, "utf8");
  fs.renameSync(tmp, outPath);
  return outPath;
}

/** CLI entry for the esbuild bundle (`scripts/build-google-canary.mjs`). */
export async function main(argv = process.argv.slice(2)) {
  const baked = (globalThis.__DUALTRAN_CANARY_BUILD__ || {});
  const proxy = argv.includes("--no-proxy")
    ? ""
    : readArg(
        argv,
        "--proxy",
        process.env.DUALTRAN_CANARY_PROXY ?? (process.platform === "win32" ? DEFAULT_PROXY : "")
      );
  const ipv4 = argv.includes("--ipv4") || process.env.DUALTRAN_CANARY_IPV4 === "1";
  const outPath =
    readArg(argv, "--out", "") ||
    (process.env.DUALTRAN_OUT
      ? path.join(process.env.DUALTRAN_OUT, "google-canary.json")
      : path.resolve("google-canary.json"));
  const commit = readArg(argv, "--commit", process.env.DUALTRAN_CANARY_COMMIT || baked.commit || "");
  const nodeLabel = readArg(argv, "--node-label", process.env.DUALTRAN_CANARY_NODE_LABEL || NODE_LABEL);
  const requestGapMs = Number(
    readArg(argv, "--request-gap", String(process.env.DUALTRAN_CANARY_REQUEST_GAP_MS || DEFAULT_REQUEST_GAP_MS))
  );
  const probeGapMs = Number(
    readArg(argv, "--probe-gap", String(process.env.DUALTRAN_CANARY_PROBE_GAP_MS || DEFAULT_PROBE_GAP_MS))
  );
  let doc;
  try {
    doc = await runCanary({
      proxy,
      ipv4,
      commit,
      builtAt: baked.builtAt || "",
      nodeLabel,
      requestGapMs,
      probeGapMs,
    });
  } catch (error) {
    const at = new Date();
    doc = {
      formatVersion: 1,
      kind: "dualtran-google-canary",
      date: beijingDate(at),
      fetchedAt: at.toISOString(),
      node: nodeLabel,
      hostname: os.hostname(),
      egress: proxy || "direct",
      build: { pluginVersion: manifest.version, commit, builtAt: baked.builtAt || "", nodeVersion: process.version },
      overall: { passed: false, drift: false, probesPassed: 0, probesTotal: 3 },
      probes: [],
      error: String(error && error.stack ? error.stack : error),
    };
  }
  writeEvidence(outPath, doc);
  for (const probe of doc.probes) {
    console.log(
      `[canary] ${probe.id} ${probe.passed ? "PASS" : "FAIL"} requests=${probe.requests} drift=${probe.drift} ${probe.durationMs}ms`
    );
    for (const item of probe.assertions) {
      if (!item.ok) console.log(`[canary]   FAILED: ${item.name} — ${item.detail}`);
      else console.log(`[canary]   ok: ${item.name}`);
    }
    for (const detail of probe.driftDetails) console.log(`[canary]   drift: ${detail}`);
  }
  console.log(
    `[canary] overall ${doc.overall.passed ? "PASS" : "FAIL"} drift=${doc.overall.drift} (${doc.overall.probesPassed}/${doc.overall.probesTotal}) -> ${outPath}`
  );
  process.exitCode = doc.overall.passed ? 0 : 1;
  return doc;
}
