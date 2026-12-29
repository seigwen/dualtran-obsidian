# Google real-service canary (170 W4 / DUAA-99)

A lightweight daily probe of the **real** Google `translate_a/t` batch endpoint
(`client=dict-chrome-ex`) through the plugin's own translation path. The live run executes on the home node
`WIN-V2O520NNITN` (`ssh dual-home`) via
`/root/DualTran-manage/scripts/home-node/node-task.sh`; the VPS builds the
bundle, ships one `.cjs`, pulls the result JSON, and alerts on failure.

The canary never touches the user's vault (`DualTran-Empty` or any other): it
only talks to `translate.googleapis.com` and writes one JSON file.

**Egress — home node first, one VPS fallback on 429.** The daily run goes to the
home node first. That box reaches Google only through a local accelerator proxy
(`127.0.0.1:7892`, a shared exit IP). When that exit answers HTTP 429, the
driver archives the blocked home-node evidence to
`history/<name>-home-node-429.json` and runs the **same bundle ONCE** on the VPS
with `--no-proxy --ipv4` (different IP, same real endpoint; the VPS IPv4
address is its own Google quota bucket). The evidence then names the VPS in
`node`/`hostname` and records `egress: "direct"`. Only the
429-circuit-breaker signature triggers this (`overall.networkRequests === 1` and
every recorded call `status: 429`); assertion failures, drift and missing
evidence never do. Set `GOOGLE_CANARY_NO_FALLBACK=1` to disable it. This also
corrects the plan's assumption that the VPS cannot reach Google: it can (verified
2026-12-25), and the home-node residential path is in practice the accelerator's
shared exit, not a residential IP.

## Files

| file | role |
|---|---|
| `scripts/google-canary.mjs` | The 3 probes + assertions + drift check + evidence writer. Imports the real `src/bridge.ts`, `src/coreAdapter.ts` (vendored core), `ReadingTranslator`/`ReadingCache` and the recorded fixtures. |
| `scripts/build-google-canary.mjs` | esbuild bundler: inlines the above into one self-contained CJS file (`node scripts/build-google-canary.mjs --out <file> --commit <sha>`). Stubs the AI SDK providers that the vendored core imports at load (the canary only calls `translateGoogle`), keeping the bundle ~212 KB instead of 3.4 MB — the home-node uplink is ~9 KB/s, so size is run time. |
| `scripts/google-canary-daily.sh` | VPS driver used by cron and manual/release runs: archive `origin/main` → build → `node-task.sh run` → pull JSON → one VPS direct fallback if the home-node exit is HTTP 429 → notify on fail/drift. |
| `tests/unit/googleCanaryReplay.test.ts` | Offline replay of the recorded fixtures through the same code (3/3 pass, 4+2+1 requests, zero drift). |
| `tests/unit/googleCanaryDrift.test.ts` | Offline proof that a changed contract is flagged (`drift`), and a changed mixed batch fails probe 1. |
| `tests/unit/googleCanaryDriver.test.ts` | Offline harness for the driver: fake node-task / bundle / notify prove the 429 fallback runs once, archives the blocked evidence and never triggers on a genuine failure. |
| `tests/unit/googleCanaryNodeLabel.test.ts` | The evidence `node` label comes from the runner (`--node-label`); `hostname` is never faked. |

## Probes (170 §3 W4)

Every probe is serial and asserts the plugin's real behaviour, not a mock.
Between probes the script waits `probeGapMs` (default 5 s); between requests it
waits `requestGapMs` (default 4 s) — the plugin itself fires them back to back,
the canary is deliberately gentler on the free endpoint's rate limiter.
There are **no retries**: a failed probe is recorded and reported, not re-run.

1. **`mixed-three-units-zh-cn`** — `DualTran Test` / `The quick brown fox jumps
   over the lazy dog.` / `敏捷的棕色狐狸跳过了懒狗。` → `zh-CN`, driven through
   `ReadingTranslator` + `ReadingCache` on a 3-paragraph note.
   Asserts: **4 requests** — 1 batch of 3 (echoed verbatim, detected `zh-CN`),
   then 3 unit-by-unit requests in order; both EN units translated (≠ source);
   the ZH unit is a passthrough; reading map has 2 entries and excludes the ZH
   paragraph; the persisted cache (v2) has 0 hits, 2 entries, neither verbatim,
   and no ZH entry (**no verbatim cache**).
2. **`variant-conversion`** — `电话` / `我的电话坏了。` → `zh-TW` and `電話` /
   `我的電話壞了。` → `zh-CN`. Asserts each conversion really issues **1
   request** (2 units, correct `tl`) and returns non-passthrough text carrying
   the requested script variant (never the old 0-request local passthrough).
3. **`english-two-units-zh-cn`** — `The quick brown fox jumps over the lazy
   dog.` / `Hello world from the contract recorder.` → `zh-CN`. Asserts
   exactly **1 request** and both units translated (CJK present, ≠ source).

## Evidence

Daily evidence: `/root/DualTran-manage/evidence/google-canary/<YYYY-MM-DD>.json`
(date in Asia/Shanghai; `fetchedAt` is UTC ISO). Shape:

- `node`, `hostname`, `egress`, `fetchedAt`, `date`, `totalDurationMs` — `node` is
  the runner label (default home node; the VPS fallback passes an explicit
  `--node-label` naming the VPS and the 429), `hostname` is always the real OS
  hostname, `egress` is the proxy URL or `direct`.
- `build`: `{ pluginVersion, commit, builtAt, nodeVersion }`
- `contract`: `{ dir, fixtures[], recordedAt, recordedThrough, drift }`
- `config`: `{ requestGapMs, probeGapMs, serial: true, retries: 0, circuitBreakerOn429: true }`
- `overall`: `{ passed, drift, probesPassed, probesTotal, networkRequests }`
- `probes[]`: `{ id, passed, drift, driftDetails[], requests, networkRequests,
  durationMs, assertions[{ name, ok, detail }], calls[{ seq, tl, sl, unitCount,
  units, status, detected, verbatim, outputs, bodyBytes, bodyPreview?,
  shortCircuited?, error? }], outcome }`
- `run-*.log` / `<date>.node.log`: stdout of the node-task run.
- `history/<name>-home-node-429.json`: the blocked home-node evidence when the
  driver took the VPS direct fallback.

**429 circuit breaker.** The first HTTP 429 trips a run-wide breaker: every
later request is recorded with `shortCircuited: true` and never sent, so the
bridge's own bounded 429 shrink-retry cannot turn a rate-limited day into a
burst. A blocked run therefore costs exactly **one** real request
(`overall.networkRequests: 1`) and fails all 3 probes with `status 429` in the
evidence. The breaker resets by process — i.e. the next day's run. When that is
the verdict, the driver makes one VPS direct run (see **Egress** above) rather
than alerting on a rate-limited accelerator exit.

Exit code of the bundle: `0` when all 3 probes pass, `1` otherwise. The VPS
driver turns `overall.passed=false` into a `notify.sh` alert titled
`❌ 告警-Google canary 失败` (plus the body's failed probe + failed assertion)
and `overall.drift=true` (with probes passing) into
`⚠️ 漂移-Google canary 契约漂移`. **Successful, drift-free runs stay silent.**

## Schedule (VPS cron)

Installed in root's crontab (`crontab -l`):

```
17 1 * * * /usr/bin/env bash -c 'cd /root/DualTran-hosts/dualtran-obsidian && git fetch origin -q && bash <(git show origin/main:scripts/google-canary-daily.sh)' >> /root/DualTran-manage/evidence/google-canary/cron.log 2>&1
```

- Runs daily at **01:17 UTC = 09:17 Asia/Shanghai**, against `origin/main`
  (never a working branch). The script reads itself from the git object, so no
  checkout is disturbed. Process substitution (not `| bash -s`) is required:
  `node-task.sh`'s ssh/scp would otherwise consume the rest of the script from
  stdin and the pull/alert steps would silently never run.
- It exports `origin/main` to a throwaway tree, symlinks `node_modules` from
  `/root/DualTran-hosts/dualtran-obsidian`, builds the bundle, runs
  `node-task.sh run` (lock-held, `NODE_TASK_WAIT=300`), pulls the JSON to
  `<date>.json`, and notifies on fail/drift.
- One run per day by construction; one node task at a time via
  `node-task.sh`'s flock; probes/requests are serial with the gaps above.

## Manual run (release gate / QA)

QA runs the canary independently before the 0.16.1 release and keeps the
evidence next to the daily file:

```bash
cd /root/DualTran-hosts/dualtran-obsidian
GOOGLE_CANARY_NAME="release-0.16.1-$(TZ=Asia/Shanghai date +%F)" \
GOOGLE_CANARY_TAG="google-canary-release-0.16.1" \
  bash -c 'git fetch origin -q && bash <(git show origin/main:scripts/google-canary-daily.sh)'
```

Override `GOOGLE_CANARY_EVIDENCE_DIR` to write somewhere else. Do not re-run on
failure — investigate first (the endpoint rate-limits fast); no auto-retry. If
the home-node exit is HTTP 429 the driver takes its single VPS direct fallback
automatically; set `GOOGLE_CANARY_NO_FALLBACK=1` to see the raw home-node
verdict instead.

## Contract drift rule (explicit, never silent)

The canary compares every live response with the recorded fixture it came from
(`tests/fixtures/google-contract/*.json`, imported at build time):
status, detected language, verbatim-echo flag, unit count and per-unit text.
Any mismatch is written to `driftDetails` and sets `drift=true` at the probe,
`contract.drift=true` and `overall.drift=true`; the VPS driver sends the drift
notification. Drift does not fail a probe whose semantic assertions still hold,
but it is **never** treated as clean.

Handling (manual, explicit):

1. Re-record the affected fixtures on the home node with
   `scripts/record-google-contract.mjs` (serial, 5 s gap — see
   `tests/fixtures/google-contract/README.md`).
2. Review the new bodies by hand (detected language, echo/translation shape,
   marker preservation; no fabricated or rate-limit bodies).
3. Update the assertions / fixtures in the same PR that ships them, and record
   the re-capture date in the fixture `captured.at` + README.
4. Re-run the canary (next day's cron or the manual release command above) and
   confirm `drift=false`.

Never edit fixture expectations or canary assertions to silence a drift without
a fresh recording; never commit a canary result with `drift=true` into that
release's release record.

## 0.16.1+ release gate

From **0.16.1** onward the release record (template:
`/root/DualTran-manage/templates/obsidian-release-record-template.md`) must
state, with hard facts:

1. **Real Google probe on the release date** — the canary evidence path and
   result, e.g.
   `/root/DualTran-manage/evidence/google-canary/2026-12-25.json` — 3/3 pass,
   drift=false, commit `<sha>`, plus the egress actually used
   (`node`/`hostname`/`egress`). If the VPS fallback ran, also cite the archived
   `history/<name>-home-node-429.json`.
2. **Recorded contract status** — updated or not, with the latest capture date
   (`tests/fixtures/google-contract/README.md` / `captured.at`), and whether the
   canary reported drift since the last recording.

If either item is missing or the canary failed/drifted, do **not** tag the
release until it is resolved (re-record + review + update assertions, then
re-run). QA independently executes the manual command above at the release
gate.

## Failure drill (verification of the alert path)

1. Build a bundle with the current canary but an older `src/` (e.g. `f46ae53`,
   before the verbatim-batch guard) — the current canary script + fixtures are
   overlaid on `git archive f46ae53`.
2. Run the VPS driver with `GOOGLE_CANARY_BUNDLE=<drill.cjs>`,
   `GOOGLE_CANARY_COMMIT=f46ae53`, `GOOGLE_CANARY_NAME=drill-f46ae53-<date>`,
   `GOOGLE_CANARY_TAG=google-canary-drill-<date>`. Probe 1 fails (verbatim batch
   accepted, 1 request) → failed JSON + `❌ 告警-Google canary 失败` email.
3. The drill writes under its own name/tag (normally
   `evidence/google-canary/drill/`), leaving the real daily evidence untouched;
   run the normal daily command afterwards to restore/confirm the green state.
