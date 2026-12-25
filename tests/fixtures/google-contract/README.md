# Recorded Google contract fixtures

Each `*.json` file in this directory is one recorded response from Google's
`translate_a/single` endpoint used by `@dualtran/core`, plus the request summary
(`params`, `units`, exact `q`) and capture metadata (`captured.at`, node,
egress, note). `tests/integration/googleContract.test.ts` replays them through
the real vendored core; an unrecorded request fails with
`contract gap: <signature>` instead of falling back to a universal mock.

## Provenance

- Recorder: `scripts/record-google-contract.mjs` (runs only on the home node
  `WIN-V2O520NNITN`, residential egress `http://127.0.0.1:7892`; VPS/CI replay
  offline only).
- Normal capture sessions: 2026-12-25T09:15Z and 2026-12-25T09:24Z, serial
  requests with a 5 s gap. Every normal response is stored byte-for-byte as
  returned (`response.body`).
- `http-429-probe.json`: real HTTP 429 response from
  `translate.googleapis.com/translate_a/single` (client=gtx) after the endpoint's
  rate limiter engaged (Google's "automated queries" HTML page). The request q
  is `Hello again`.
- `http-503-probe.json`: real Google frontend HTTP 503 error page
  (`Error 503 (Service Unavailable)!!1` HTML). During the capture window
  `translate_a/single` itself did not return 503: normal probes returned 200 and
  after its rate limiter engaged it returned 429; malformed/other client
  requests returned 400/403. Because `@dualtran/core` discards error bodies and
  only consumes `status` + `statusText`, this real Google 503 page (captured
  from a real Google response quoted in `googlecolab/google-colab-cli#292`,
  2026-11-27T04:49:02Z, Content-Length 1459) records the 503 error shape. The
  fixture's `captured.note` states this explicitly; nothing was fabricated.

## Categories

1. `english-normal` — pure English 2 units → zh-CN.
2. `mixed-verbatim-batch` — mixed EN+ZH 3 units → zh-CN (DUAA-86 incident; the
   whole batch is echoed verbatim), plus the 2-unit mixed and 4-unit bilingual
   loopback batches.
3. `target-language-echo` — pure zh-CN 2 units → zh-CN.
4. `variant-conversion` — `电话` / `我的电话坏了。` → zh-TW and
   `電話` / `我的電話壞了。` → zh-CN (DUAA-87 regression samples).
5. `direction-symmetry` — English → zh-TW and Chinese → en.
6. `marker-preservation` — `⟦DT:1⟧` / `⟦GT:1⟧` tokens survive.
7. `http-error` — HTTP 429 and HTTP 503 error shapes.
8. `long-single` — one long multi-sentence paragraph.

`single-unit-replay` fixtures are the real per-unit responses the verbatim
fallback requests after a mixed batch is rejected.
