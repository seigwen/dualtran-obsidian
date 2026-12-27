#!/usr/bin/env node
/**
 * scripts/google-egress-lock.mjs — one-operator-at-a-time lock for real Google
 * egress (171 W11 P0 / DUAA-107).
 *
 * All real-Google participants (QA manual probes, Engineer probes, the contract
 * recorder, the canary and a user test window) share the home-node exit IP and
 * must coordinate through one lock file:
 *
 *   /root/DualTran-manage/evidence/google-egress-lock.json
 *
 * Shape: { holder, startedAt, expiresAt } with a 30 min default TTL.
 *
 * CLI:
 *   node scripts/google-egress-lock.mjs check   [--holder <name>] [--file <path>]
 *   node scripts/google-egress-lock.mjs acquire --holder <name> [--ttl-min 30] [--file <path>]
 *   node scripts/google-egress-lock.mjs release --holder <name> [--force] [--file <path>]
 *
 * Exit codes: check exits 0 when the lock is available to the holder (missing,
 * expired, or held by the same holder) and 1 when another holder's lock is
 * active; acquire exits 1 when another holder's lock is active; release exits 1
 * on a holder mismatch unless --force. Override the path with --file or
 * DUALTRAN_EGRESS_LOCK.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_LOCK_FILE = "/root/DualTran-manage/evidence/google-egress-lock.json";
export const DEFAULT_TTL_MIN = 30;

export function lockFilePath(override) {
  return path.resolve(override || process.env.DUALTRAN_EGRESS_LOCK || DEFAULT_LOCK_FILE);
}

export function readLock(file) {
  try {
    const raw = fs.readFileSync(lockFilePath(file), "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function lockState(lock, now = Date.now()) {
  if (!lock || typeof lock !== "object") return { state: "free", active: false, lock: null };
  const expires = Date.parse(String(lock.expiresAt || ""));
  if (!Number.isFinite(expires)) return { state: "invalid", active: false, lock };
  if (expires <= now) return { state: "expired", active: false, lock, expiresAt: lock.expiresAt };
  return { state: "held", active: true, lock, expiresAt: lock.expiresAt };
}

function writeAtomic(file, payload) {
  const target = lockFilePath(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, target);
}

/**
 * Check whether the lock is available to `holder` without mutating it.
 * `holder` omitted: available only when the lock is not actively held.
 */
export function checkLock({ file, holder, now = Date.now() } = {}) {
  const current = readLock(file);
  const status = lockState(current, now);
  if (!status.active) {
    return { ok: true, ...status, holder: holder || null };
  }
  const sameHolder = !!holder && current.holder === holder;
  return { ok: sameHolder, ...status, holder: holder || null };
}

/** Acquire the lock for `holder`; refuses when another holder is active. */
export function acquireLock({ file, holder, ttlMin = DEFAULT_TTL_MIN, now = Date.now() } = {}) {
  if (!holder || !String(holder).trim()) {
    return { ok: false, state: "invalid", reason: "holder is required" };
  }
  const current = readLock(file);
  const status = lockState(current, now);
  if (status.active && current.holder !== holder) {
    return {
      ok: false,
      state: "held",
      lock: current,
      reason: `egress lock held by ${current.holder} until ${current.expiresAt}`,
    };
  }
  const minutes = Number.isFinite(Number(ttlMin)) && Number(ttlMin) > 0 ? Number(ttlMin) : DEFAULT_TTL_MIN;
  const startedAtMs = now;
  const payload = {
    holder: String(holder),
    startedAt: new Date(startedAtMs).toISOString(),
    expiresAt: new Date(startedAtMs + minutes * 60 * 1000).toISOString(),
  };
  writeAtomic(file, payload);
  return { ok: true, state: "acquired", lock: payload };
}

/** Release `holder`'s lock; removes the file. Mismatch is refused unless forced. */
export function releaseLock({ file, holder, force = false, now = Date.now() } = {}) {
  const current = readLock(file);
  const status = lockState(current, now);
  if (!current) return { ok: true, state: "free", released: false };
  if (status.active && !force && !holder) {
    return { ok: false, state: "held", lock: current, reason: "holder is required to release an active lock" };
  }
  if (!force && holder && current.holder !== holder) {
    return {
      ok: false,
      state: "held",
      lock: current,
      reason: `egress lock is held by ${current.holder}, not ${holder}`,
    };
  }
  fs.rmSync(lockFilePath(file), { force: true });
  return { ok: true, state: "released", released: true, lock: current };
}

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}

function main() {
  const action = process.argv[2] || "check";
  const holder = arg("--holder", "");
  const file = arg("--file", "");
  const ttlMin = Number(arg("--ttl-min", String(DEFAULT_TTL_MIN)));
  const now = Date.now();
  let result;
  if (action === "acquire") result = acquireLock({ file: file || undefined, holder, ttlMin, now });
  else if (action === "release") result = releaseLock({ file: file || undefined, holder, force: process.argv.includes("--force"), now });
  else if (action === "check" || action === "status") result = checkLock({ file: file || undefined, holder, now });
  else {
    console.error(`[egress-lock] unknown action: ${action} (use check|acquire|release)`);
    process.exit(2);
  }
  console.log(JSON.stringify({ action, file: lockFilePath(file || undefined), ...result }));
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main();
}
