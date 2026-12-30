/**
 * scripts/google-canary-daily.sh — VPS driver, offline harness.
 *
 * The home node reaches Google only through the user's local accelerator
 * (shared exit IP). When that exit is HTTP 429-blocked, the driver may run the
 * same bundle ONCE on the VPS with direct egress (a different IP, same real
 * endpoint) and keep both evidence files. These tests pin that contract with
 * a fake node-task, a fake bundle and a fake notify script — no network.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DRIVER = path.join(ROOT, "scripts", "google-canary-daily.sh");

let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "dualtran-canary-driver-"));
  fs.mkdirSync(path.join(sandbox, "evidence"));
  fs.mkdirSync(path.join(sandbox, "scratch"));
  fs.mkdirSync(path.join(sandbox, "remote"));
  fs.mkdirSync(path.join(sandbox, "notify"));
});

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

function writeExecutable(name: string, body: string): string {
  const file = path.join(sandbox, name);
  fs.writeFileSync(file, body, { encoding: "utf8", mode: 0o755 });
  return file;
}

function homeEvidence(mode: "rate-limited" | "ok" | "genuine-fail") {
  const base = {
    formatVersion: 1,
    kind: "dualtran-google-canary",
    date: "2026-12-25",
    fetchedAt: "2026-12-25T11:58:00.000Z",
    node: "WIN-V2O520NNITN (Windows 10, ssh dual-home)",
    hostname: "WIN-V2O520NNITN",
    egress: "http://127.0.0.1:7892",
    build: { pluginVersion: "0.16.0", commit: "testsha" },
  };

  if (mode === "ok") {
    return {
      ...base,
      overall: { passed: true, drift: false, probesPassed: 3, probesTotal: 3, networkRequests: 7 },
      probes: [
        {
          id: "mixed-three-units-zh-cn",
          passed: true,
          drift: false,
          driftDetails: [],
          requests: 4,
          assertions: [{ name: "4 requests in order", ok: true, detail: "" }],
          calls: [200, 200, 200, 200].map((status, index) => ({
            seq: index + 1,
            status,
            ok: true,
            shortCircuited: false,
          })),
        },
      ],
    };
  }

  if (mode === "genuine-fail") {
    return {
      ...base,
      overall: { passed: false, drift: false, probesPassed: 2, probesTotal: 3, networkRequests: 4 },
      probes: [
        {
          id: "mixed-three-units-zh-cn",
          passed: false,
          drift: false,
          driftDetails: [],
          requests: 1,
          assertions: [{ name: "4 requests in order", ok: false, detail: "live 1: 3u@zh-CN:200:echo" }],
          calls: [{ seq: 1, status: 200, ok: true, shortCircuited: false }],
        },
      ],
    };
  }

  // rate-limited: the 429 circuit breaker let exactly one request leave.
  return {
    ...base,
    overall: { passed: false, drift: true, probesPassed: 0, probesTotal: 3, networkRequests: 1 },
    probes: [
      {
        id: "mixed-three-units-zh-cn",
        passed: false,
        drift: true,
        driftDetails: ["status: recorded 200, live 429"],
        requests: 2,
        assertions: [{ name: "4 requests in order", ok: false, detail: "live 2" }],
        calls: [
          { seq: 1, status: 429, ok: false, shortCircuited: false },
          { seq: 2, status: 429, ok: false, shortCircuited: true },
        ],
      },
    ],
  };
}

const NODE_TASK = `#!/usr/bin/env bash
set -u
cmd="\${1:-}"
shift || true
case "$cmd" in
  run)
    cp "$FAKE_HOME_JSON" "$FAKE_REMOTE/google-canary.json"
    if [ -n "\${FAKE_BUNDLE_COPY:-}" ]; then cp "$1" "$FAKE_BUNDLE_COPY"; fi
    echo "[fake-node-task] run $*"
    exit "\${FAKE_HOME_RC:-1}"
    ;;
  pull)
    cp "$FAKE_REMOTE/google-canary.json" "$2"
    exit 0
    ;;
  *)
    echo "[fake-node-task] unexpected command: $cmd $*" >&2
    exit 2
    ;;
esac
`;

const FAKE_BUNDLE = `
const fs = require("fs");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : fallback;
};
const out = arg("--out", "google-canary.json");
const label = arg("--node-label", "DEFAULT-NODE-LABEL");
const noProxy = argv.includes("--no-proxy");
if (process.env.FAKE_BUNDLE_MARKER) {
  fs.writeFileSync(process.env.FAKE_BUNDLE_MARKER, JSON.stringify({ argv, label, noProxy }, null, 2));
}
const mode = process.env.FAKE_BUNDLE_MODE || "pass";
const passed = mode === "pass";
const doc = {
  formatVersion: 1,
  kind: "dualtran-google-canary",
  date: "2026-12-25",
  fetchedAt: "2026-12-25T12:30:00.000Z",
  node: label,
  hostname: "srv1850541",
  egress: noProxy ? "direct" : "http://127.0.0.1:7892",
  build: { pluginVersion: "0.16.0", commit: process.env.GOOGLE_CANARY_COMMIT || "testsha" },
  overall: { passed, drift: !passed, probesPassed: passed ? 3 : 0, probesTotal: 3, networkRequests: passed ? 7 : 1 },
  probes: passed
    ? [1, 2, 3].map((n) => ({
        id: "probe-" + n,
        passed: true,
        drift: false,
        driftDetails: [],
        requests: 1,
        assertions: [{ name: "fake assertion", ok: true, detail: "" }],
        calls: [{ seq: 1, status: 200, ok: true, shortCircuited: false }],
      }))
    : [
        {
          id: "probe-1",
          passed: false,
          drift: false,
          driftDetails: [],
          requests: 1,
          assertions: [{ name: "fake assertion", ok: false, detail: "fake failure" }],
          calls: [{ seq: 1, status: 200, ok: true, shortCircuited: false }],
        },
      ],
};
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\\n");
process.exit(passed ? 0 : 1);
`;

const NOTIFY = `#!/usr/bin/env bash
printf '%s\\n' "$1" > "$FAKE_NOTIFY_DIR/body.txt"
printf '%s\\n' "$2" >> "$FAKE_NOTIFY_DIR/meta.txt"
printf '%s\\n' "$3" >> "$FAKE_NOTIFY_DIR/meta.txt"
printf 'called\\n' >> "$FAKE_NOTIFY_DIR/calls.txt"
exit 0
`;

function runDriver(homeMode: "rate-limited" | "ok" | "genuine-fail", bundleMode: "pass" | "fail") {
  const homeJson = path.join(sandbox, `home-${homeMode}.json`);
  fs.writeFileSync(homeJson, `${JSON.stringify(homeEvidence(homeMode), null, 2)}\n`, "utf8");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TMPDIR: path.join(sandbox, "scratch"),
    GOOGLE_CANARY_BUNDLE: writeExecutable("fake-bundle.cjs", FAKE_BUNDLE),
    GOOGLE_CANARY_COMMIT: "testsha",
    GOOGLE_CANARY_NAME: "2026-12-25",
    GOOGLE_CANARY_TAG: "google-canary-test",
    GOOGLE_CANARY_EVIDENCE_DIR: path.join(sandbox, "evidence"),
    GOOGLE_CANARY_NOTIFY: writeExecutable("fake-notify.sh", NOTIFY),
    GOOGLE_CANARY_NODE_TASK: writeExecutable("fake-node-task.sh", NODE_TASK),
    FAKE_HOME_JSON: homeJson,
    FAKE_REMOTE: path.join(sandbox, "remote"),
    FAKE_HOME_RC: homeMode === "ok" ? "0" : "1",
    FAKE_BUNDLE_MARKER: path.join(sandbox, "bundle-marker.json"),
    FAKE_BUNDLE_MODE: bundleMode,
    FAKE_NOTIFY_DIR: path.join(sandbox, "notify"),
  };

  const result = spawnSync("bash", [DRIVER], { env, encoding: "utf8", timeout: 30000 });
  const evidenceDir = path.join(sandbox, "evidence");
  const finalPath = path.join(evidenceDir, "2026-12-25.json");
  const final = fs.existsSync(finalPath) ? JSON.parse(fs.readFileSync(finalPath, "utf8")) : null;
  const archivePath = path.join(evidenceDir, "history", "2026-12-25-home-node-429.json");
  const archived = fs.existsSync(archivePath) ? JSON.parse(fs.readFileSync(archivePath, "utf8")) : null;
  const markerPath = path.join(sandbox, "bundle-marker.json");
  const marker = fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, "utf8")) : null;
  const callsPath = path.join(sandbox, "notify", "calls.txt");
  const notifyCalls = fs.existsSync(callsPath)
    ? fs.readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).length
    : 0;
  const notifyMeta = fs.existsSync(path.join(sandbox, "notify", "meta.txt"))
    ? fs.readFileSync(path.join(sandbox, "notify", "meta.txt"), "utf8")
    : "";
  return { result, final, archived, marker, notifyCalls, notifyMeta, archivePath };
}

describe("google canary — daily driver egress fallback", () => {
  it("falls back to ONE VPS direct run when the home-node exit is HTTP 429, keeping both evidence files", () => {
    const run = runDriver("rate-limited", "pass");

    expect(run.result.status).toBe(0);
    expect(run.final.overall).toMatchObject({ passed: true, drift: false, probesPassed: 3, probesTotal: 3 });
    expect(run.final.hostname).toBe("srv1850541");
    expect(run.final.egress).toBe("direct");
    expect(run.final.node).toContain("VPS");
    expect(run.final.node).toContain("429");

    // The home-node run is archived, not overwritten.
    expect(run.archived).not.toBeNull();
    expect(run.archived.node).toBe("WIN-V2O520NNITN (Windows 10, ssh dual-home)");
    expect(run.archived.overall.passed).toBe(false);

    // The fallback really ran the bundle once, with --no-proxy/--ipv4 and an honest label.
    expect(run.marker).not.toBeNull();
    expect(run.marker.noProxy).toBe(true);
    expect(run.marker.argv).toContain("--ipv4");
    expect(run.marker.label).toContain("VPS");
    expect(run.marker.argv).toContain("--out");

    expect(run.notifyCalls).toBe(0);
    expect(run.result.stdout).toContain("running one VPS direct fallback");
  });

  it("alerts on failure when the VPS fallback also fails", () => {
    const run = runDriver("rate-limited", "fail");

    expect(run.result.status).toBe(1);
    expect(run.final.hostname).toBe("srv1850541");
    expect(run.final.overall.passed).toBe(false);
    expect(run.archived).not.toBeNull();
    expect(run.notifyCalls).toBe(1);
    expect(run.notifyMeta).toContain("Google canary 失败");
  });

  it("does not fall back when the home-node run is green", () => {
    const run = runDriver("ok", "pass");

    expect(run.result.status).toBe(0);
    expect(run.final.hostname).toBe("WIN-V2O520NNITN");
    expect(run.final.overall.passed).toBe(true);
    expect(run.marker).toBeNull();
    expect(fs.existsSync(run.archivePath)).toBe(false);
    expect(run.notifyCalls).toBe(0);
  });

  it("does not fall back on a genuine probe failure (no 429 circuit-breaker signature)", () => {
    const run = runDriver("genuine-fail", "pass");

    expect(run.result.status).toBe(1);
    expect(run.final.hostname).toBe("WIN-V2O520NNITN");
    expect(run.final.overall.passed).toBe(false);
    expect(run.marker).toBeNull();
    expect(fs.existsSync(run.archivePath)).toBe(false);
    expect(run.notifyCalls).toBe(1);
    expect(run.notifyMeta).toContain("Google canary 失败");
  });
});

function initFakeRepo(): string {
  const repo = path.join(sandbox, "repo");
  const bare = path.join(sandbox, "origin.git");
  fs.mkdirSync(path.join(repo, "vendor"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  // vendor/dualtran-core.tgz with the npm layout package/...
  const packRoot = path.join(sandbox, "pkg", "package");
  fs.mkdirSync(packRoot, { recursive: true });
  fs.writeFileSync(path.join(packRoot, "package.json"), '{"name":"dualtran","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(packRoot, "index.mjs"), 'export const CORE = "VENDORED-CORE-MARKER";\n');
  const tgz = path.join(repo, "vendor", "dualtran-core.tgz");
  const tarResult = spawnSync("tar", ["-czf", tgz, "-C", path.join(sandbox, "pkg"), "package"], {
    encoding: "utf8",
  });
  if (tarResult.status !== 0) throw new Error(tarResult.stderr);
  fs.writeFileSync(
    path.join(repo, "scripts", "build-google-canary.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { fileURLToPath } from "node:url";',
      "const here = path.dirname(fileURLToPath(import.meta.url));",
      'const out = process.argv[process.argv.indexOf("--out") + 1];',
      'const core = fs.readFileSync(path.join(here, "..", "node_modules", "dualtran", "index.mjs"), "utf8");',
      'fs.writeFileSync(out, "/* bundle */\\n" + core);',
      "",
    ].join("\n")
  );
  const git = (...args: string[]): string => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  fs.mkdirSync(bare);
  const bareInit = spawnSync("git", ["init", "-q", "--bare", bare], { encoding: "utf8" });
  if (bareInit.status !== 0) throw new Error(bareInit.stderr);
  git("remote", "add", "origin", bare);
  git("push", "-q", "origin", "main");

  // The shared install the driver must NOT trust: a stale core plus one real dependency.
  fs.mkdirSync(path.join(repo, "node_modules", "dualtran"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "node_modules", "dualtran", "index.mjs"),
    'export const CORE = "STALE-SHARED-CORE";\n'
  );
  fs.mkdirSync(path.join(repo, "node_modules", "other-pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "other-pkg", "index.js"), "module.exports = 1;\n");
  return repo;
}

describe("google canary — daily driver build uses the archive's vendored core", () => {
  it("bundles vendor/dualtran-core.tgz, never the mutable shared node_modules/dualtran", () => {
    const repo = initFakeRepo();
    const homeJson = path.join(sandbox, "home-ok.json");
    fs.writeFileSync(homeJson, `${JSON.stringify(homeEvidence("ok"), null, 2)}\n`, "utf8");
    const bundleCopy = path.join(sandbox, "bundle-seen.cjs");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TMPDIR: path.join(sandbox, "scratch"),
      GOOGLE_CANARY_REPO: repo,
      GOOGLE_CANARY_NAME: "2026-12-25",
      GOOGLE_CANARY_TAG: "google-canary-test",
      GOOGLE_CANARY_EVIDENCE_DIR: path.join(sandbox, "evidence"),
      GOOGLE_CANARY_NOTIFY: writeExecutable("fake-notify.sh", NOTIFY),
      GOOGLE_CANARY_NODE_TASK: writeExecutable("fake-node-task.sh", NODE_TASK),
      FAKE_HOME_JSON: homeJson,
      FAKE_REMOTE: path.join(sandbox, "remote"),
      FAKE_HOME_RC: "0",
      FAKE_BUNDLE_COPY: bundleCopy,
      FAKE_BUNDLE_MARKER: path.join(sandbox, "bundle-marker.json"),
      FAKE_NOTIFY_DIR: path.join(sandbox, "notify"),
    };
    const result = spawnSync("bash", [DRIVER], { env, encoding: "utf8", timeout: 30000 });
    expect(result.status).toBe(0);
    expect(fs.existsSync(bundleCopy)).toBe(true);
    const bundle = fs.readFileSync(bundleCopy, "utf8");
    expect(bundle).toContain("VENDORED-CORE-MARKER");
    expect(bundle).not.toContain("STALE-SHARED-CORE");
  });
});
