/**
 * 171 W11 P0 (DUAA-107) — real-service egress governance.
 *
 * Offline checks only: the egress lock state machine and the recorder's
 * dry-run / burst-refusal gates. No real Google request is ever made here.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireLock,
  checkLock,
  lockState,
  readLock,
  releaseLock,
} from "../../scripts/google-egress-lock.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const RECORDER = path.join(ROOT, "scripts", "record-google-contract.mjs");

let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "dualtran-egress-lock-"));
});

afterEach(() => {
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe("171 W11 — google-egress-lock state machine", () => {
  it("acquire writes holder/startedAt/expiresAt and blocks another holder", () => {
    const file = path.join(sandbox, "google-egress-lock.json");
    const now = Date.parse("2026-12-27T00:00:00.000Z");
    const acquired = acquireLock({ file, holder: "qa", ttlMin: 30, now });
    expect(acquired.ok).toBe(true);
    const lock = readLock(file);
    expect(lock).toMatchObject({
      holder: "qa",
      startedAt: "2026-12-27T00:00:00.000Z",
      expiresAt: "2026-12-27T00:30:00.000Z",
    });
    expect(checkLock({ file, holder: "qa", now: now + 1000 }).ok).toBe(true);
    expect(checkLock({ file, holder: "engineer", now: now + 1000 }).ok).toBe(false);
    const second = acquireLock({ file, holder: "engineer", ttlMin: 30, now: now + 1000 });
    expect(second.ok).toBe(false);
    expect(second.reason).toContain("held by qa");
    expect(readLock(file).holder).toBe("qa");
  });

  it("treats an expired lock as free and lets the next holder acquire it", () => {
    const file = path.join(sandbox, "google-egress-lock.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        holder: "old-operator",
        startedAt: "2026-12-25T00:00:00.000Z",
        expiresAt: "2026-12-25T00:30:00.000Z",
      })
    );
    const now = Date.parse("2026-12-27T00:00:00.000Z");
    expect(lockState(readLock(file), now).state).toBe("expired");
    expect(checkLock({ file, holder: "qa", now }).ok).toBe(true);
    const acquired = acquireLock({ file, holder: "qa", now });
    expect(acquired.ok).toBe(true);
    expect(readLock(file).holder).toBe("qa");
  });

  it("release refuses a holder mismatch unless forced, then removes the lock", () => {
    const file = path.join(sandbox, "google-egress-lock.json");
    const now = Date.parse("2026-12-27T00:00:00.000Z");
    acquireLock({ file, holder: "qa", now });
    const wrong = releaseLock({ file, holder: "engineer", now: now + 1000 });
    expect(wrong.ok).toBe(false);
    expect(readLock(file).holder).toBe("qa");
    const right = releaseLock({ file, holder: "qa", now: now + 1000 });
    expect(right.ok).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(checkLock({ file, holder: "engineer", now: now + 2000 }).ok).toBe(true);
  });

  it("the checker CLI exits 1 for another holder's active lock and 0 when free", () => {
    const file = path.join(sandbox, "google-egress-lock.json");
    const script = path.join(ROOT, "scripts", "google-egress-lock.mjs");
    const now = Date.now();
    acquireLock({ file, holder: "qa", now, ttlMin: 30 });
    const blocked = spawnSync(process.execPath, [script, "check", "--holder", "engineer", "--file", file], {
      encoding: "utf8",
    });
    expect(blocked.status).toBe(1);
    expect(blocked.stdout).toContain('"state":"held"');
    releaseLock({ file, holder: "qa", now });
    const free = spawnSync(process.execPath, [script, "check", "--holder", "engineer", "--file", file], {
      encoding: "utf8",
    });
    expect(free.status).toBe(0);
    expect(free.stdout).toContain('"state":"free"');
  });
});

describe("171 W11 — recorder dry-run and burst refusal", () => {
  it("dry-run prints the request budget (≤12), gap (≥5 s) and sends nothing", () => {
    const out = path.join(sandbox, "out");
    const run = spawnSync(
      process.execPath,
      [RECORDER, "--dry-run", "--out", out, "--lock-file", path.join(sandbox, "lock.json"), "--gap", "1"],
      { encoding: "utf8" }
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("dry-run");
    expect(run.stdout).toMatch(/at most 12 request\(s\)/);
    expect(run.stdout).toContain("gap 5000 ms (>= 5000 ms)");
    expect(run.stdout).toContain("disabled (default --error-burst 1)");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("refuses --with-error-probes without --maintenance-window with a non-zero exit", () => {
    const out = path.join(sandbox, "out");
    const run = spawnSync(
      process.execPath,
      [RECORDER, "--dry-run", "--with-error-probes", "--out", out, "--lock-file", path.join(sandbox, "lock.json")],
      { encoding: "utf8" }
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("refused");
    expect(run.stderr).toContain("--maintenance-window");
    expect(run.stdout).not.toContain("will send");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("refuses --error-burst > 1 without --maintenance-window", () => {
    const out = path.join(sandbox, "out");
    const run = spawnSync(
      process.execPath,
      [RECORDER, "--dry-run", "--error-burst", "24", "--out", out, "--lock-file", path.join(sandbox, "lock.json")],
      { encoding: "utf8" }
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--maintenance-window");
  });

  it("allows burst only in an explicit maintenance window and still caps the budget at 12", () => {
    const out = path.join(sandbox, "out");
    const run = spawnSync(
      process.execPath,
      [
        RECORDER,
        "--dry-run",
        "--with-error-probes",
        "--error-burst",
        "24",
        "--maintenance-window",
        "--out",
        out,
        "--lock-file",
        path.join(sandbox, "lock.json"),
      ],
      { encoding: "utf8" }
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("ENABLED via --maintenance-window");
    expect(run.stdout).toMatch(/at most 12 request\(s\)/);
    expect(fs.existsSync(out)).toBe(false);
  });

  it("a real run refuses when another holder's egress lock is active", () => {
    const file = path.join(sandbox, "lock.json");
    acquireLock({ file, holder: "qa", now: Date.now(), ttlMin: 30 });
    const run = spawnSync(
      process.execPath,
      [
        RECORDER,
        "--out",
        path.join(sandbox, "out"),
        "--lock-file",
        file,
        "--holder",
        "contract-recorder",
        "--proxy",
        "http://127.0.0.1:9",
      ],
      { encoding: "utf8" }
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("refused");
    expect(run.stderr).toContain("held by qa");
    expect(fs.existsSync(path.join(sandbox, "out"))).toBe(false);
  });
});
