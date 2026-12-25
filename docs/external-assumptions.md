# External behaviour assumptions — Google `translate_a/single`

This is the register of third-party behaviours DualTran for Obsidian relies on
when the Google engine is selected. Each row is a belief about a service we do
not control, backed by a recorded response under
`tests/fixtures/google-contract/` (or, where noted, an e2e observation). CI
replays the recordings offline; a request signature with no fixture fails with
`contract gap: <signature>`.

Fixtures were captured on the home node `WIN-V2O520NNITN` (Windows 10,
`ssh dual-home`, residential egress) with `scripts/record-google-contract.mjs`.
Provenance, the eight fixture categories and the capture notes are documented
in `tests/fixtures/google-contract/README.md`. `Last verified` is the UTC date
from the fixture's `captured.at` metadata — never the date this file was
edited.

## Register

| ID | Assumption | Probe or fixture | Last verified | Owner path |
|---|---|---|---|---|
| G-01 | A batch request (`sl=auto`, units joined with `\n\n\n`) is language-detected once for the whole batch. When the detected language equals the target language, the endpoint echoes the whole batch verbatim with HTTP 200. | `tests/fixtures/google-contract/mixed-three-units-zh-cn.json` (3-unit DUAA-86 incident), `tests/fixtures/google-contract/mixed-two-units-en-zh-zh-cn.json`, `tests/fixtures/google-contract/loopback-four-units-zh-cn.json`, `tests/fixtures/google-contract/zh-cn-two-units-zh-cn.json`; `tests/integration/googleContract.test.ts` (`Google mixed-language batch contract (DUAA-86)`); e2e scenario 7h in `e2e/run.mjs` with `verbatim: true` in `e2e/mitm-proxy.mjs` (artifact `e2e-artifacts/google-mixed-verbatim.json`) | 2026-12-25 | `src/bridge.ts` `translateTextsGoogle`; `src/googleBatch.ts` `isVerbatimBatch`; `src/readingCore.ts` `isVerbatimTranslation` / `READING_CACHE_VERSION` |
| G-02 | Single-unit auto-detect works: one unit per request with `sl=auto` is translated from that unit's own language. That is why a verbatim batch can be retried unit by unit. | `tests/fixtures/google-contract/unit-single-en-fox-zh-cn.json`, `tests/fixtures/google-contract/unit-single-dualtran-test-zh-cn.json`, `tests/fixtures/google-contract/unit-single-zh-fox-zh-cn.json`, `tests/fixtures/google-contract/unit-single-zh-weather-zh-cn.json`, `tests/fixtures/google-contract/unit-single-translated-en-fox-zh-cn.json`; `tests/integration/googleContract.test.ts` (mixed batch = 1 batch + 3 single-unit retries; only the Chinese unit is passthrough) | 2026-12-25 | `src/bridge.ts` per-unit retry; `src/googleBatch.ts` |
| G-03 | Variant-script conversion is done by the endpoint, not locally: `电话` / `我的电话坏了。` → zh-TW and `電話` / `我的電話壞了。` → zh-CN must be sent and converted. There is no local target-language prefilter (removed in DUAA-89). | `tests/fixtures/google-contract/variant-simplified-to-zh-tw.json`, `tests/fixtures/google-contract/variant-traditional-to-zh-cn.json`; `tests/integration/googleContract.test.ts` (`Google contract — variant conversion (DUAA-87)`); e2e matrix cell 3 `google-reading-zhtw-variant` (`e2e/matrix.mjs`) | 2026-12-25 | `src/bridge.ts` `translateTextsGoogle`; `e2e/matrix.mjs` |
| G-04 | Payloads above 10 units return HTTP 429 (e2e observation); the plugin must back off and split a 20-unit chunk into 10+10. | `tests/fixtures/google-contract/http-429-probe.json` (real 429 body); e2e scenario 7g in `e2e/run.mjs` (`rejectAbove: 10`, artifact `e2e-artifacts/google-429-fallback.json`); `tests/integration/googleContract.test.ts` (`http-429-probe replays as a retryable failure, never a success`) | 2026-12-25 | `src/googleBatch.ts` (backoff / split); `src/bridge.ts` |
| G-05 | Protection tokens `⟦DT:n⟧` / `⟦GT:n⟧` survive the endpoint unchanged inside translated text. | `tests/fixtures/google-contract/markers-single-zh-cn.json`; `tests/integration/googleContract.test.ts` (`preserves ⟦DT:n⟧ / ⟦GT:n⟧ protection tokens verbatim`); e2e glossary protection scenario 8 in `e2e/run.mjs` | 2026-12-25 | `src/markdown.ts`; `src/glossary.ts`; `src/bridge.ts` |
| G-06 | The response shape is the gtx JSON array `[[[...]]]` consumed by `@dualtran/core`; HTTP errors travel as `status` / `statusText` with opaque HTML bodies (429 / 503). | Normal fixtures `tests/fixtures/google-contract/en-two-units-zh-cn.json`, `tests/fixtures/google-contract/long-single-zh-cn.json`, `tests/fixtures/google-contract/en-two-units-zh-tw.json`, `tests/fixtures/google-contract/zh-two-units-en.json`; `tests/integration/googleContract.test.ts` (fixture set, `tests/fixtures/google-contract/http-429-probe.json` / `tests/fixtures/google-contract/http-503-probe.json`); `tests/integration/googleVerbatimCore.test.ts` | 2026-12-25 | `vendor/dualtran-core.tgz` (Google request/response parser) via `src/coreAdapter.ts`; `src/bridge.ts` |

### Notes

- **G-04 provenance.** The ">10 units" threshold is the e2e model: the mitm proxy
  returns 429 for payloads over 10 units (`rejectAbove: 10`) so the 20 → 10 → 10
  split is exercised. The recorded
  `tests/fixtures/google-contract/http-429-probe.json` is a real 429 shape
  observed after the endpoint's rate limiter engaged during a probe burst
  (`captured.note`), not a measured unit-count quota. Treat the 429 shape as
  recorded; treat the exact trigger as unverified.
- **503 provenance.** `tests/fixtures/google-contract/http-503-probe.json` is a real Google frontend 503 page
  (2026-11-27, quoted in `googlecolab/google-colab-cli#292`), not a
  `translate_a/single` response; core only reads `status` / `statusText`. It is
  not counted in the G-06 `Last verified` date. Replace it with a live capture
  when a real 503 is observed (canary, DUAA-99).
- **Canary records (W4).** The daily real-service canary lives in
  `scripts/google-canary.mjs` (+ `scripts/build-google-canary.mjs`,
  `scripts/google-canary-daily.sh`, `scripts/google-canary.README.md`). It
  replays these fixture expectations against live `translate_a/single` from the
  home node (and, when the home-node accelerator exit answers HTTP 429, once
  from the VPS with direct egress — both files are kept) and writes evidence to
  `/root/DualTran-manage/evidence/google-canary/<YYYY-MM-DD>.json`; any live
  response that differs from the recordings above is flagged as `drift`. From
  0.16.1 the release record must cite the release-date canary result and state
  whether these recordings were updated.

### Capture timestamps (UTC, from each fixture's `captured.at`)

- **G-01**: `mixed-three-units-zh-cn` 2026-12-25T09:26:02.810Z,
  `mixed-two-units-en-zh-zh-cn` 09:24:37.469Z, `loopback-four-units-zh-cn`
  09:24:48.065Z, `zh-cn-two-units-zh-cn` 09:26:08.129Z.
- **G-02**: `unit-single-dualtran-test-zh-cn` 09:24:16.258Z,
  `unit-single-en-fox-zh-cn` 09:24:21.539Z, `unit-single-zh-fox-zh-cn`
  09:24:26.840Z, `unit-single-zh-weather-zh-cn` 09:24:32.180Z,
  `unit-single-translated-en-fox-zh-cn` 09:24:42.775Z.
- **G-03**: `variant-simplified-to-zh-tw` 09:26:13.932Z,
  `variant-traditional-to-zh-cn` 09:26:19.220Z.
- **G-04**: `http-429-probe` 09:33:14.715Z.
- **G-05**: `markers-single-zh-cn` 09:24:05.190Z.
- **G-06**: `long-single-zh-cn` 09:24:10.582Z, `en-two-units-zh-cn`
  09:25:57.414Z, `en-two-units-zh-tw` 09:26:25.920Z, `zh-two-units-en`
  09:26:31.198Z.

## Rule — keeping the register honest

- **Any PR that touches one of these behaviours must update the matching
  recorded fixture or attach a canary record in the same PR. A PR without that
  record is sent back by the QA pre-merge gate.**
- Re-record only on the home node:
  `node scripts/record-google-contract.mjs` (residential egress, serial
  requests, ≥5 s gap; `--with-error-probes` is opt-in and must never run in
  parallel with other real-Google probes). Never hand-edit `response.body`;
  fixtures are raw responses.
- Replay stays offline in CI (`npx vitest run
  tests/integration/googleContract.test.ts`); an unrecorded signature fails as
  `contract gap: <signature>`. Do not replace a missing fixture with a
  hand-written universal mock.
- Update `Last verified` only when the fixture (or canary record) is actually
  re-captured, using its `captured.at` UTC date. Update the fixture path in the
  same commit if a fixture is renamed.
- The QA pre-merge gate applies the three questions in
  [`tests/README.md#qa-three-questions`](../tests/README.md#qa-three-questions)
  and the fixed Google-batch checks in
  [`docs/qa-premerge-checklist.md`](qa-premerge-checklist.md).
