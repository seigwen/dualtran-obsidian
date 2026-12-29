# External behaviour assumptions — Google `translate_a/t` batch transport

This is the register of third-party behaviours DualTran for Obsidian relies on
when the Google engine is selected. Each row is a belief about a service we do
not control, backed by a recorded response under
`tests/fixtures/google-contract/` (or, where noted, an e2e observation). CI
replays the recordings offline; a request signature with no fixture fails with
`contract gap: <signature>`.

## Transport switch (2026-12-29)

The plugin used the legacy `GET translate_a/single?client=gtx` transport until
0.16.0. On 2026-12-29 the home-node exit (`http://127.0.0.1:7892`) answered
HTTP 429 for that endpoint while the same exit answered 200 for the Chrome
extension's `POST translate_a/t?client=dict-chrome-ex` batch endpoint (probed
with the same single request and even with a Chrome User-Agent: `gtx` 429,
`dict-chrome-ex` 200). The Chrome extension had moved to the batch transport
in plan 126 (2dfd3af); the Obsidian plugin's vendored core predated it. The
plugin now uses the batch transport too, and every fixture in
`tests/fixtures/google-contract/` was re-recorded on the home node on
2026-12-29 (serial, 5 s gap; see its `README.md`). The response shape is now
`[[translatedJoined, detected], ...]` for `sl=auto` (or `[translatedJoined, ...]`
for an explicit `sl`); one request carries one `q` whose units are joined with
`\n\n\n`, the same separator the bridge still splits on.

Fixtures were captured on the home node `WIN-V2O520NNITN` (Windows 10,
`ssh dual-home`, residential egress via the local accelerator proxy) with
`scripts/record-google-contract.mjs`. Provenance, the eight fixture categories
and the capture notes are documented in `tests/fixtures/google-contract/README.md`.
`Last verified` is the UTC date from the fixture's `captured.at` metadata —
never the date this file was edited.

## Register

| ID | Assumption | Probe or fixture | Last verified | Owner path |
|---|---|---|---|---|
| G-01 | A batch request (`sl=auto`, units joined with `\n\n\n` in one `q`) is language-detected once for the whole batch. When the detected language equals the target language, the endpoint echoes the whole batch verbatim with HTTP 200. | `tests/fixtures/google-contract/mixed-three-units-zh-cn.json` (3-unit DUAA-86 incident), `tests/fixtures/google-contract/mixed-two-units-en-zh-zh-cn.json`, `tests/fixtures/google-contract/loopback-four-units-zh-cn.json`, `tests/fixtures/google-contract/zh-cn-two-units-zh-cn.json`; `tests/integration/googleContract.test.ts` (`Google mixed-language batch contract (DUAA-86)`); e2e scenario 7h in `e2e/run.mjs` with `verbatim: true` in `e2e/mitm-proxy.mjs` (artifact `e2e-artifacts/google-mixed-verbatim.json`) | 2026-12-29 | `src/bridge.ts` `translateTextsGoogle`; `src/googleBatch.ts` `isVerbatimBatch`; `src/readingCore.ts` `isVerbatimTranslation` / `READING_CACHE_VERSION` |
| G-02 | Single-unit auto-detect works: one unit per request with `sl=auto` is translated from that unit's own language. That is why a verbatim batch can be retried unit by unit. | `tests/fixtures/google-contract/unit-single-en-fox-zh-cn.json`, `tests/fixtures/google-contract/unit-single-dualtran-test-zh-cn.json`, `tests/fixtures/google-contract/unit-single-zh-fox-zh-cn.json`, `tests/fixtures/google-contract/unit-single-zh-weather-zh-cn.json`, `tests/fixtures/google-contract/unit-single-translated-en-fox-zh-cn.json`; `tests/integration/googleContract.test.ts` (mixed batch = 1 batch + 3 single-unit retries; only the Chinese unit is passthrough) | 2026-12-29 | `src/bridge.ts` per-unit retry; `src/googleBatch.ts` |
| G-03 | Variant-script conversion is done by the endpoint, not locally: `电话` / `我的电话坏了。` → zh-TW and `電話` / `我的電話壞了。` → zh-CN must be sent and converted. There is no local target-language prefilter (removed in DUAA-89). | `tests/fixtures/google-contract/variant-simplified-to-zh-tw.json`, `tests/fixtures/google-contract/variant-traditional-to-zh-cn.json`; `tests/integration/googleContract.test.ts` (`Google contract — variant conversion (DUAA-87)`); e2e matrix cell 3 `google-reading-zhtw-variant` (`e2e/matrix.mjs`) | 2026-12-29 | `src/bridge.ts` `translateTextsGoogle`; `e2e/matrix.mjs` |
| G-04 | Payloads above 10 units return HTTP 429 (e2e observation); the plugin must back off and split a 20-unit chunk into 10+10. | `tests/fixtures/google-contract/http-429-probe.json` (real 429 body, captured on the legacy `translate_a/single` endpoint during the 2026-12-25 probe burst; request summary adapted to the batch endpoint); e2e scenario 7g in `e2e/run.mjs` (`rejectAbove: 10`, artifact `e2e-artifacts/google-429-fallback.json`); `tests/integration/googleContract.test.ts` (`http-429-probe replays as a retryable failure, never a success`) | 2026-12-25 | `src/googleBatch.ts` (backoff / split); `src/bridge.ts` |
| G-05 | Protection tokens `⟦DT:n⟧` / `⟦GT:n⟧` survive the endpoint unchanged inside translated text. | `tests/fixtures/google-contract/markers-single-zh-cn.json`; `tests/integration/googleContract.test.ts` (`preserves ⟦DT:n⟧ / ⟦GT:n⟧ protection tokens verbatim`); e2e glossary protection scenario 8 in `e2e/run.mjs` | 2026-12-29 | `src/markdown.ts`; `src/glossary.ts`; `src/bridge.ts` |
| G-06 | The response shape is the translate_a/t JSON array: one item per `q` (with one `q` carrying all units, the item's text still holds the `\n\n\n` separators); `sl=auto` items are `[translated, detected]`, explicit-`sl` items are plain strings; HTTP errors travel as `status` / `statusText` with opaque HTML bodies (429 / 503). | Normal fixtures `tests/fixtures/google-contract/en-two-units-zh-cn.json`, `long-single-zh-cn.json`, `en-two-units-zh-tw.json`, `zh-two-units-en.json`; `tests/integration/googleContract.test.ts` (fixture set, `http-429-probe.json` / `http-503-probe.json`); `tests/integration/googleVerbatimCore.test.ts`; `tests/integration/coreAdapter.test.ts` | 2026-12-29 | `vendor/dualtran-core.tgz` (Google request/response parser) via `src/coreAdapter.ts`; `src/bridge.ts` |
| G-07 | A blank `>` line inside a callout parses to an empty translation unit. Google echoes a blank piece as blank; the bridge must resolve blank / whitespace-only units locally (`{ok:true, text:"", passthrough:true}`), never send them to the endpoint and keep result indices aligned. The batch parser returns aligned items (no legacy five-newline split), so the transport no longer truncates after a blank piece. | `tests/unit/blankUnits.test.ts`; `tests/unit/mockFidelity.test.ts`; `tests/integration/userNotesReplay.test.ts`; e2e 7d2 / 7d3 in `e2e/run.mjs` (`blanks === 0`); real probe 2026-12-25T10:31:51Z on `GuideTest/01-table-callout.md` (sha256 `6b3af138e851c31b7ea7fc3f7f9b5260f06a38b8ab91697fb1465f50dc8dae69`), `/root/DualTran-manage/evidence/duaa101-qa-recheck/real-google-01.json` | 2026-12-25 | `src/bridge.ts` `translateTexts`; `src/markdown.ts` quote parser; `src/readingMode.ts` |
| G-08 | Whole-batch / total failure shape and error semantics: HTTP 429 (or timeout / network failure) on every unit is a retryable failure. A run with any failed unit must not present a success notice — the reading view surfaces the reason (`HTTP 429`), keeps `map.size === 0`, writes no cache and blocks per-block fallback requests (`fallbacksBlocked`); a partial failure shows `noticePartial`. | `tests/fixtures/google-contract/http-429-probe.json` (real 429, captured 2026-12-25T09:33:14.715Z); e2e 7g / 7g2 in `e2e/run.mjs` (artifacts `google-429-fallback.json`, `google-all-failed.json`); `tests/unit/readingFailureNotice.test.ts`; `tests/unit/readingUnmatchedFallback.test.ts` | 2026-12-25 | `src/readingMode.ts` `ReadingView`; `src/bridge.ts` `lastGoogleStats`; `src/googleBatch.ts` |

### Notes

- **G-04 provenance.** The ">10 units" threshold is the e2e model: the mitm proxy
  returns 429 for payloads over 10 units (`rejectAbove: 10`) so the 20 → 10 → 10
  split is exercised. The recorded `http-429-probe.json` response body is a real
  429 shape observed after the legacy endpoint's rate limiter engaged during a
  probe burst (`captured.note`); the request summary was adapted to the batch
  endpoint (the 429 status/body shape is endpoint-independent and core only
  reads status/statusText + the anti-bot body text). Treat the 429 shape as
  recorded; treat the exact trigger as unverified.
- **503 provenance.** `http-503-probe.json` is a real Google frontend 503 page
  (2026-11-27, quoted in `googlecolab/google-colab-cli#292`), not a translate
  endpoint response; core only reads `status` / `statusText`. It is not counted
  in the G-06 `Last verified` date. Replace it with a live capture when a real
  503 is observed (canary, DUAA-99).
- **Canary records (W4).** The daily real-service canary lives in
  `scripts/google-canary.mjs` (+ `scripts/build-google-canary.mjs`,
  `scripts/google-canary-daily.sh`, `scripts/google-canary.README.md`). It
  replays these fixture expectations against live `translate_a/t` from the home
  node (and, when the home-node accelerator exit answers HTTP 429, once from the
  VPS with direct egress `--no-proxy --ipv4` — both files are kept) and writes
  evidence to `/root/DualTran-manage/evidence/google-canary/<YYYY-MM-DD>.json`;
  any live response that differs from the recordings above is flagged as
  `drift`. From 0.16.1 the release record must cite the release-date canary
  result and state whether these recordings were updated.
- **Post-switch live evidence (2026-12-29).** The batch-transport build passed
  the 3/3 canary on the home node through the same shared exit:
  `/root/DualTran-manage/evidence/google-canary/2026-12-29-batch-fix.json`
  (`overall.passed=true`, `drift=false`, `egress=http://127.0.0.1:7892`,
  `requests=[4,2,1]`). The daily 01:17 UTC run that morning had taken the VPS
  direct fallback because the home-node exit still returned 429 on the legacy
  `translate_a/single` endpoint (`history/2026-12-29-home-node-429.json`).
- **G-07 provenance (171 W7–W9).** Found by the DUAA-101 real-Google probe
  (2026-12-25): on the user's `GuideTest/01-table-callout.md` the blank `>` line
  in the warning callout produced an empty unit, the 6-newline echo was split on
  five newlines by the legacy core, and every unit after it in that batch
  failed. The bridge still resolves blank / whitespace-only units locally and
  keeps result indices aligned; the batch transport no longer runs that
  cross-request split.
- **G-08 provenance (171 W8).** The all-failed path is covered by the real 429
  fixture plus e2e 7g2; a 429 or timeout is an environment signal, never a
  PASS — see the egress governance rules in
  [`docs/qa-premerge-checklist.md`](qa-premerge-checklist.md#egress-governance)
  (one operator at a time via the egress lock, no bursts, HTTP 429 / timeout =
  inconclusive).

### Capture timestamps (UTC, from each fixture's `captured.at`)

- **Batch transport re-capture (all normal fixtures + unit replays)**:
  2026-12-29T02:29:20Z–02:30:47Z on the home node via `http://127.0.0.1:7892`
  (two recorder runs of 8 requests each, 5 s gap; `--ids` split).
- **G-01**: `mixed-three-units-zh-cn` 2026-12-29T02:29:25Z,
  `mixed-two-units-en-zh-zh-cn` 2026-12-29T02:30:36Z,
  `loopback-four-units-zh-cn` 02:30:47Z, `zh-cn-two-units-zh-cn` 02:29:30Z.
- **G-02**: `unit-single-dualtran-test-zh-cn` 02:30:15Z,
  `unit-single-en-fox-zh-cn` 02:30:20Z, `unit-single-zh-fox-zh-cn` 02:30:25Z,
  `unit-single-zh-weather-zh-cn` 02:30:30Z,
  `unit-single-translated-en-fox-zh-cn` 02:30:41Z.
- **G-03**: `variant-simplified-to-zh-tw` 2026-12-29T02:29:35Z,
  `variant-traditional-to-zh-cn` 02:29:41Z.
- **G-04**: `http-429-probe` body 2026-12-25T09:33:14.715Z (legacy endpoint).
- **G-05**: `markers-single-zh-cn` 2026-12-29T02:29:59Z.
- **G-06**: `long-single-zh-cn` 2026-12-29T02:30:09Z,
  `en-two-units-zh-cn` 2026-12-29T02:29:20Z,
  `en-two-units-zh-tw` 02:29:47Z, `zh-two-units-en` 02:29:53Z.
- **G-07**: real probe `real-google-01.json` started 2026-12-25T10:31:51.555Z
  (VPS direct egress, Obsidian 1.14.5, `01-table-callout.md`); mock model
  updated to the batch reply shape.
- **G-08**: `http-429-probe` 2026-12-25T09:33:14.715Z; e2e 7g2 artifact
  `e2e-artifacts/google-all-failed.json` (no capture timestamp — test run).

## Rule — keeping the register honest

- **Any PR that touches one of these behaviours must update the matching
  recorded fixture or attach a canary record in the same PR. A PR without that
  record is sent back by the QA pre-merge gate.**
- Re-record only on the home node:
  `node scripts/record-google-contract.mjs` (residential egress, serial
  requests, ≥5 s gap, one request by default; `--with-error-probes` /
  `--error-burst` require `--maintenance-window`, stop on the first 429 and
  check the egress lock at
  `/root/DualTran-manage/evidence/google-egress-lock.json`). The recorder sends
  at most 12 requests per run; use `--only <id>` or `--ids a,b,c` to split a
  larger fixture set across runs. Never run error probes in a user test window
  or in parallel with other real-Google probes. Never hand-edit
  `response.body`; fixtures are raw responses.
- Replay stays offline in CI (`npx vitest run
  tests/integration/googleContract.test.ts`); an unrecorded signature fails as
  `contract gap: <signature>`. Do not replace a missing fixture with a
  hand-written universal mock.
- Update `Last verified` only when the fixture (or canary record) is actually
  re-captured, using its `captured.at` UTC date. Update the fixture path in the
  same commit if a fixture is renamed.
- The QA pre-merge gate applies the five questions in
  [`tests/README.md#qa-three-questions`](../tests/README.md#qa-three-questions)
  (Q4 failure-presentation oracle, Q5 structure / real input) and the fixed
  Google-batch checks plus egress governance rules in
  [`docs/qa-premerge-checklist.md`](qa-premerge-checklist.md).
