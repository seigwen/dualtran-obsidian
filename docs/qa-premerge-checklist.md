# QA pre-merge checklist — Obsidian Google batch

Fixed checks the QA gate runs before merging a PR that touches the Google
translation path, and before a release that ships such a change. The three
gate questions are in
[`tests/README.md#qa-three-questions`](../tests/README.md#qa-three-questions);
this page is the repeated, Obsidian-specific part of the gate.

Path in scope: `src/bridge.ts`, `src/googleBatch.ts`, `src/readingCore.ts`,
`src/readingMode.ts` (cache), `src/markdown.ts` / `src/glossary.ts` (protection
tokens), `src/noteTranslation.ts`, `e2e/mitm-proxy.mjs`, or any change to a row
in [`docs/external-assumptions.md`](external-assumptions.md).

Offline replay first (CI runs it too):

```bash
npx vitest run tests/integration/googleContract.test.ts
```

Every manual real-endpoint probe runs on the home node `WIN-V2O520NNITN`
(`ssh dual-home`; its Google egress is a local accelerator proxy with a shared
exit IP) — never in CI. Space calls out (≥5 s apart); bursts trip the
endpoint's 429 rate limiter and poison the next probe. Record date, node and
the evidence file in the verdict comment.

Sole exception — the automated canary driver (`scripts/google-canary-daily.sh`).
When the home-node exit answers HTTP 429, the driver archives the blocked
home-node evidence to `history/<name>-home-node-429.json` and runs the **same
bundle once** on the VPS with direct egress (`--no-proxy --ipv4`); that evidence
names the VPS in `node`/`hostname` and records `egress: "direct"`. Only the 429
circuit-breaker signature triggers this — assertion failures, drift and missing
evidence never do. Manual QA probes still prefer the home node. Details:
`scripts/google-canary.README.md`.

<a id="check-1-mixed-3-units"></a>
## 1. Mixed-language 3-unit real-machine probe

Input (the DUAA-86 incident note; source `auto`, target `zh-CN`):

1. `DualTran Test`
2. `The quick brown fox jumps over the lazy dog.`
3. `敏捷的棕色狐狸跳过了懒狗。`

Required assertions:

- the first batch request carries **all 3 units** (`sl=auto&tl=zh-CN`) — no
  local target-language prefilter — and gets HTTP 200 with the batch echoed
  verbatim;
- the plugin retries unit by unit: 4 requests in total (1 batch + 3 single-unit
  retries);
- the two English units come back translated (≠ source, CJK output); the
  Chinese unit is `passthrough: true`;
- no verbatim value reaches `cache.json` (version 2) and `cacheHits = 0` from a
  clean start; pure-English and English + short-Chinese notes still translate.

Evidence:

- Offline: `tests/fixtures/google-contract/mixed-three-units-zh-cn.json`,
  `tests/fixtures/google-contract/mixed-two-units-en-zh-zh-cn.json`,
  `tests/fixtures/google-contract/loopback-four-units-zh-cn.json`,
  `tests/fixtures/google-contract/zh-cn-two-units-zh-cn.json` plus the
  `tests/fixtures/google-contract/unit-single-*.json` replay fixtures;
  `tests/integration/googleContract.test.ts` (`Google mixed-language batch
  contract (DUAA-86)`); e2e scenario 7h in `e2e/run.mjs` (artifact
  `e2e-artifacts/google-mixed-verbatim.json`).
- Real machine: bundle the branch's `src/bridge.ts` (as the DUAA-90 gate probe
  did) and call `translateTexts` on the 3 units from the home node; save the
  request log, per-unit results and cache verdict to the task's evidence
  directory. Automated canary: `scripts/google-canary.mjs` (built by
  `scripts/build-google-canary.mjs`, driven by `scripts/google-canary-daily.sh`;
  see `scripts/google-canary.README.md`) runs the same probes through
  `ReadingTranslator` + `ReadingCache` daily via cron `17 1 * * *` (01:17 UTC /
  09:17 Asia/Shanghai) against `origin/main`, writing
  `/root/DualTran-manage/evidence/google-canary/<YYYY-MM-DD>.json`. Cite the
  daily evidence in the verdict comment; for a release gate (or an independent QA
  check) run the driver manually per the README's *Manual run* section and cite
  that evidence file too.

<a id="check-2-poisoned-v1-cache"></a>
## 2. v1 poisoned cache — 3 entries

Input: `tests/fixtures/poisoned-v1-cache.json` (payload from the DUAA-86
home-node probe, `capturedAt` 2026-12-23T09:16:00Z, three v1 entries
`j-n90f0s`, `1e-1da2w8`, `j-b3uhfv` whose values repeat the source text).

Required assertions:

- `ReadingCache.load()` discards the whole v1 file (`size === 0`);
- translating the mixed note after the reset gives `cacheHits === 0` and a map
  with only the two real translations — no old verbatim value resurfaces;
- `flush()` writes `version: 2` and no entry value equals any source unit.

Evidence: `tests/integration/googleContract.test.ts` (`discards a real v1
poisoned cache wholesale, then flushes clean v2`);
`tests/unit/readingMode.test.ts` (`discards cache files written by the previous
cache version`); e2e matrix cell 4 `google-reading-zhcn-mixed-poisoned-v1`
(`e2e/matrix.mjs`, asserts `cacheSizeAfterReset === 0`, `mapSize === 2`,
`cache.version === 2`, no verbatim value). On a real vault, seed only the test
vault's `cache.json` with the fixture payload — never the user's vault.

<a id="check-3-variant-conversion"></a>
## 3. Hans/Hant variant conversion must issue a request

Inputs (target `zh-TW`): `电话`, `我的电话坏了。`
Inputs (target `zh-CN`): `電話`, `我的電話壞了。`

Required assertions:

- both directions actually reach `translate_a/single` — request log length ≥ 1,
  never 0 requests and never a local passthrough;
- results are converted (`電話` / `我的電話壞了。` and `电话` / `我的电话坏了。`),
  `passthrough` is false, and the cache holds no verbatim value;
- also probe short common-character pairs (`电脑`/`電腦`, `身体`/`身體`,
  `飞机`/`飛機`). A local marker-character list is not evidence — it silently
  drops common variants (the DUAA-87/DAA-89 regression).

Evidence: `tests/fixtures/google-contract/variant-simplified-to-zh-tw.json`,
`tests/fixtures/google-contract/variant-traditional-to-zh-cn.json`;
`tests/integration/googleContract.test.ts`
(`Google contract — variant conversion (DUAA-87)`); e2e matrix cell 3
`google-reading-zhtw-variant` (`e2e/matrix.mjs`, asserts a request was sent and
`mapSize === 2`).

<a id="verdict-record"></a>
## Verdict record

```text
PR: #<n> head <sha> — <verdict>
1. Mixed-language 3-unit probe: <pass/fail> — evidence <file> (date, node)
2. v1 poisoned cache (3 entries): <pass/fail> — evidence <file>
3. Hans/Hant variant conversion: <pass/fail> — evidence <file>
Three questions (tests/README.md#qa-three-questions): answered above
```
