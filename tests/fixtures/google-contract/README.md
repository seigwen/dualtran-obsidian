# Recorded Google contract fixtures

Each `*.json` file in this directory is one recorded response from Google's
`translate_a/t` batch endpoint (`client=dict-chrome-ex`, POST form body with a
single `q`) used by `@dualtran/core`, plus the request summary (`method`, `url`,
`params`, `units`, exact `q`, form `body`) and capture metadata (`captured.at`,
node, egress, note). `tests/integration/googleContract.test.ts` replays them
through the real vendored core; an unrecorded request fails with
`contract gap: <signature>` instead of falling back to a universal mock.

`formatVersion` is `2` (batch transport). The v1 files were legacy
`translate_a/single?client=gtx` GET responses; they are superseded because the
plugin switched to the Chrome-compatible batch endpoint on 2026-12-29 (the
home-node exit answered 429 on `client=gtx` while `client=dict-chrome-ex`
answered 200 for the same text and IP).

## Provenance

- Recorder: `scripts/record-google-contract.mjs` (runs only on the home node
  `WIN-V2O520NNITN`, residential egress `http://127.0.0.1:7892`; VPS/CI replay
  offline only). Each run is capped at 12 requests with a ≥5 s gap; use
  `--only <id>` or `--ids a,b,c` to split a larger fixture set.
- Normal capture session: 2026-12-29T02:29Z–02:30Z, two runs of 8 fixtures
  each (the 16 normal fixtures), serial requests with a 5 s gap. Every normal
  response is stored byte-for-byte as returned (`response.body`).
- `http-429-probe.json`: response body from a real HTTP 429 returned by
  `translate.googleapis.com/translate_a/single` (client=gtx) after the
  endpoint's rate limiter engaged (Google's "automated queries" HTML page,
  captured 2026-12-25T09:33:14.715Z, request q `Hello again`). The response body
  is unchanged; the request summary was updated to the batch endpoint shape
  because the 429 status/body shape is endpoint-independent and `@dualtran/core`
  only consumes `status`, `statusText` and the anti-bot body text. No new 429
  was triggered on `translate_a/t` on purpose — that would rate-limit the
  endpoint real users depend on.
- `http-503-probe.json`: real Google frontend HTTP 503 error page
  (`Error 503 (Service Unavailable)!!1` HTML). During the 2026-12-25 legacy
  capture window `translate_a/single` itself did not return 503: normal probes
  returned 200 and after its rate limiter engaged it returned 429;
  malformed/other client requests returned 400/403. Because `@dualtran/core`
  discards error bodies and only consumes `status` + `statusText`, this real
  Google 503 page (captured from a real Google response quoted in
  `googlecolab/google-colab-cli#292`, 2026-11-27T04:49:02Z, Content-Length 1459)
  records the 503 error shape. The fixture's `captured.note` states this
  explicitly; nothing was fabricated.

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

## Response shape

With one `q` per request, `sl=auto` responses are
`[[translatedJoined, detected]]`; an explicit `sl` would be
`[translatedJoined]`. `translatedJoined` keeps the `\n\n\n` separators between
the units carried by the single `q`, exactly as the plugin's bridge splits them.
