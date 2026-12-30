# QA pre-merge and release checklist — Obsidian

Fixed checks the QA gate runs before merging a PR that touches the Google
translation path, and before a release that ships such a change. The six gate
questions are in
[`tests/README.md#qa-three-questions`](../tests/README.md#qa-three-questions);
this page is the repeated, Obsidian-specific part of the gate. The release
candidate must also pass the [UJ lane](#user-journey-acceptance); the diff gate
does not replace it.

Path in scope: `src/bridge.ts`, `src/googleBatch.ts`, `src/readingCore.ts`,
`src/readingMode.ts` (cache), `src/markdown.ts` / `src/glossary.ts` (protection
tokens), `src/noteTranslation.ts`, `src/aiBatch.ts` / `src/aiProtocol.ts` (AI
packing, §6), `e2e/mitm-proxy.mjs`, or any change to a row in
[`docs/external-assumptions.md`](external-assumptions.md) /
[`docs/ai-translation-assumptions.md`](ai-translation-assumptions.md).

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

<a id="egress-governance"></a>
## 0. Egress governance — real Google is a shared scarce resource (171 W11)

Every real-Google participant — QA manual probes, Engineer probes, the contract
recorder, the canary and a user's manual test window — shares the same exit IP
and must follow these rules:

- **One operator at a time.** Check
  `/root/DualTran-manage/evidence/google-egress-lock.json` (`holder`,
  `startedAt`, `expiresAt`; TTL 30 min) before any real request. Acquire it
  with `scripts/google-egress-lock.mjs` (or write the same fields), release it
  when done, and never start while another holder's lock is unexpired.
- **No bursts.** Manual calls ≥10 s apart. The contract recorder defaults to
  one request; `--with-error-probes` / `--error-burst` stay disabled unless an
  explicit `--maintenance-window` is passed. Never run error probes during a
  user test window or while the user is testing the GuideTest vault.
- **HTTP 429 / timeout = inconclusive, never PASS.** Do not loop-retry and do
  not read a rate-limited run as a product result; stop on the first 429,
  record `inconclusive` plus the reschedule, and rerun after the exit cools
  down. Every evidence file names the date, node and whether the exit was
  rate-limited.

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

- both directions actually reach `translate_a/t` (client=dict-chrome-ex) —
  request log length ≥ 1, never 0 requests and never a local passthrough;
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

<a id="check-4-blank-units"></a>
## 4. Blank / empty units and structure notes (DUAA-101 / 171 W7–W9)

Input: the frozen user note `tests/fixtures/user-notes/01-table-callout.md`
(sha256 `6b3af138e851c31b7ea7fc3f7f9b5260f06a38b8ab91697fb1465f50dc8dae69`,
33 units, one blank `>` line inside a callout) — never a developer prose
fixture.

Required assertions:

- every request log entry has `blanks === 0` (a blank or whitespace-only unit is
  resolved locally as explicit passthrough, never sent to the endpoint);
- every visible non-empty block is translated or carried by a translated
  container; all 15 table cells receive `data-dualtran-tr`; translated text ≠
  source (passthrough explicit); `restore` leaves zero `data-dualtran-tr`
  attributes;
- all-failed run on the same note (proxy `rejectAll: true` / real HTTP 429):
  the error notice contains `HTTP 429`, **no** success notice
  (`translated 0 paragraphs`), `mapSize === 0`, no cache write, and **zero**
  per-block fallback requests after the run (`fallbacksBlocked === true`).

Evidence: `tests/unit/blankUnits.test.ts`,
`tests/unit/readingFailureNotice.test.ts`,
`tests/unit/readingUnmatchedFallback.test.ts`,
`tests/unit/mockFidelity.test.ts`; e2e scenarios 7d2 / 7d3 / 7g2 in
`e2e/run.mjs`; matrix cells `google-reading-callout-blank-zhcn-clean`,
`google-reading-callout-blank-zhcn-all-failed`, `google-reading-guide-01-mock`,
`google-reading-guide-01-all-failed`, `google-reading-inline-math-zhcn`,
`google-whole-blank-quote-zhcn` (`e2e/matrix.mjs`, added by 171 T1); real probe
2026-12-25 (`/root/DualTran-manage/evidence/duaa101-qa-recheck/`).

<a id="user-journey-acceptance"></a>
## 5. User-journey acceptance (UJ) — release-candidate gate (172 / DUAA-109)

The 165 guide is the user-visible specification. UJ starts from a clean install
and follows that guide through the real host; unit tests, recorded contracts,
the e2e matrix and a green PR prove code-path behaviour, not this journey. The
independent fresh-eyes report for this gate is
`/root/DualTran-manage/173-duaa109-uj-walkthrough.md`.

### Release decision

- **J0, J1 and J17 are hard gates for 0.16.1.** All three must be `PASS`
  before the release is accepted or announced. `FAIL`, `NOT RUN`,
  `INCONCLUSIVE`, a missing assertion or missing evidence blocks acceptance.
  A dev build or Linux-only smoke run cannot satisfy J17.
- **Every J2–J16 scenario must have a 165 expectation, an assertion and
  evidence.** Name the guide entry, expected copy/behaviour, oracle and evidence
  file in the run summary. A screenshot or a scenario container alone is not a
  behavioural assertion. A `FAIL` needs its screenshot/log, reason and linked
  issue; it must not be rewritten as `PASS` by a later unrelated green run.
- QA also performs a **60–90 minute fresh-eyes walkthrough** without using the
  diff as a script. Record first-use friction, visual problems and guide drift
  even when automated assertions pass. The release record links its conclusion
  and every unpassed or uncovered item.

### Journey / guide mapping

| UJ id | 165 guide expectation that must be asserted |
|---|---|
| J0 | Clean installation: Restricted Mode, enable, first-run copy/choice, persisted settings and empty provider/model/endpoint state |
| J1 | Entry discoverability: ribbon/menu, command palette by host state, settings-tab path and exact labels |
| J2 | Settings and language: dropdowns, defaults, endpoint preservation, reasoning and UI/target languages |
| J3 / T1 | Selection insert-below, loading, source preservation, undo and no-selection negative |
| J4 / T2 | Selection replacement, exact editor result, undo and no-selection negative |
| J5 / T3 | Read-only result, clipboard readback, close and unchanged source |
| J6 / T4 | Selection bubble timing/entry, result, copy/close and no file write |
| J7 / T5 | Whole-note output modes, collision numbering, frontmatter backlink, structure protection and source hash |
| J8 / T6 | Reading translate/restore, incremental rendering, cache-hit second run, zero residue and wrong-mode negative |
| J9 / T7 | Every table cell and callout body; title/code/math protection and blank-unit behaviour |
| J10 / T8 | Exact paragraph/table clipboard Markdown, zero new requests and toggle behaviour |
| J11 / T9 | Cancellation/re-entry: requests and counts freeze, no output/residue and unchanged source |
| J12 / T10 | Batch success/skip/failure isolation, empty/over-limit state, real restart/resume and no duplicate output |
| J13 / T11 | Glossary import/export/protection; consistency check is read-only, with false-positive and true-mismatch oracles |
| J14 / T12 | Empty/current/stale/missing/unreadable states and read-only stale checks |
| J15S / T13 | Provider/model/reasoning settings, refresh, connection result, readable errors and restart persistence |
| J15L / T14 | 1,000-paragraph first paint, map/completeness, bottom block after scrolling, cache, restore and source hash |
| J16 | Failure/degradation: 429, partial failure, offline, controlled timeout, cancel/re-entry; reason is loud and invariants hold |
| J17 | Release assets, plugin/tag/guide versions, command/settings tables and clean installation of the tested artifacts |

`J15S` and `J15L` are deliberate gate aliases: plan 172 compressed T11–T14 into
three numbers. T13 is `J15S`, T14 is `J15L`; T14 must never disappear or be
relabeled as J5. Evidence may use the guide's T ids, but the summary must carry
these aliases.

### Clean acceptance lane and host record

- The vault basename is exactly **`DualTran-Acceptance`**, with a dedicated
  profile/workspace. Manual fresh-eyes uses
  `C:\Users\Administrator\Documents\DualTran-Acceptance`; an automated factory
  may use another controlled root with the same basename.
- Each run starts from recorded clean state: no carried `data.json` or
  `cache.json`; J0 starts in Restricted Mode and records the initial community
  plugin configuration. Never use the user's `DualTran-Empty`, a shared UI-test
  vault, or a reset script that can delete another vault. Save the initial and
  final state and prove that user notes/settings were unchanged.
- Release evidence comes from the real home node `WIN-V2O520NNITN`. Record the
  Windows/node name, **Obsidian host version** (1.16.2 for the 0.16.1 lane),
  host and plugin UI languages, plugin version, profile, vault, commit and tag.
  Linux Obsidian 1.14.5 under xvfb is a smoke lane, not sole release evidence.
- Install exactly `main.js`, `manifest.json` and `styles.css` from the candidate
  under test. For J17, first double-build the exact merge commit, install that
  candidate and record all three sha256 values. After the tag workflow publishes
  the release, download its assets and compare their digests with those tested
  values; also require `manifest.json.version` = `package.json.version` = tag
  = guide version, with the same version key in `versions.json` mapped to the
  intended `minAppVersion`. Only matching candidate **and** downloaded release
  assets make J17 `PASS`.

### Evidence directory and minimum record

Archive each release run verbatim under:

```text
/root/DualTran-manage/evidence/uj/<YYYY-MM-DD>-<full-commit-sha>/
  summary.json                 # gate verdict + every scenario, including not-run/inconclusive
  evidence-manifest.json       # relative path + sha256 for every archived file
  home-node/                   # runner summary.json, per-scenario JSON, PNGs and logs
  release-assets/              # tag, asset metadata, downloaded files and sha256 comparison
  fresh-eyes/                  # walkthrough report, screenshots and friction/defect list
```

Additional `linux-smoke/` and `red/` directories may be retained, but neither
replaces the home-node or release-assets evidence. `summary.json` names every
J0–J17/J15S/J15L row, its 165 expectation, result, assertion and evidence path;
it also carries the commit/tag, guide version + sha256, host/Obsidian versions,
vault/profile and all three artifact hashes. Keep raw failed outputs when a
later corrected run passes.

For all scenarios, assert semantics as well as structure: translation differs
from source unless passthrough is explicit, no `⟦DT:`/`⟦GT:` token leaks, and
source hashes stay unchanged except for the guide's intended edit operations.
Failed runs have a reason, no success/zero-paragraph notice, no cache pollution
and no post-failure fallback; partial failures explain the retained-original
count. New UJ assertions need a clean negative control or baseline RED proof.

Real Google remains a separate low-rate probe under
[egress governance](#egress-governance). HTTP 429 or a real timeout is
`INCONCLUSIVE`, never a real-service `PASS`; stop and reschedule. A deterministic
mock may prove failure presentation, but not real-Google success. A delayed
response that eventually succeeds is a slow-response result, not timeout
coverage; J16 timeout requires a controlled timeout oracle.

<a id="ai-packing"></a>
## 6. AI request packing (plan 177)

Fixed checks for a PR that touches `src/aiBatch.ts`, the AI message shape
(`src/aiProtocol.ts` `AI_MULTI_UNIT_INSTRUCTION` / `parseAiBlockList` /
`resolveAiBlocks`) or `src/bridge.ts` `translateTextsAi`:

- `npx vitest run tests/unit/aiBatch.test.ts tests/unit/aiProtocol.test.ts tests/unit/bridge.test.ts`
  — budget table (4096 → 6144, 8192 → 12288, cap 20000), frozen
  `04-long-200.md` pack counts (16 fallback / 5 at the cap), a short note in one
  request, split at the budget boundary, one missing-id retry, no retry on a
  refusal or transport failure, `Cancelled` for the rest after an abort.
- `xvfb-run -a npm run e2e:matrix ai-reading-zhcn-mixed ai-reading-pack-split`
  — cell 9 asserts ONE packed request with 3 `<译泽 id>` units; cell 17 asserts a
  45-paragraph note splits into 2 requests (34 + 11 units) with unique ids and a
  complete map.
- Real model (VPS → local `ollama` cloud, `reasoning_effort: none`): rerun
  `/root/DualTran-manage/evidence/177-ai-batch/ai-pack-probe.mjs` (8 units × 10 samples) and
  record compliance plus any missing block. A missing block is expected
  occasionally (seen 2026-12-30: unclosed last block `dt-7` in 1/10 samples) and
  the single-unit retry must recover it. Update
  [`docs/ai-translation-assumptions.md`](ai-translation-assumptions.md) A-01
  `Last verified` with the probe date.

<a id="verdict-record"></a>
## Verdict record

```text
PR: #<n> head <sha> — <verdict>
1. Mixed-language 3-unit probe: <pass/fail> — evidence <file> (date, node)
2. v1 poisoned cache (3 entries): <pass/fail> — evidence <file>
3. Hans/Hant variant conversion: <pass/fail> — evidence <file>
4. Blank / empty units + structure note: <pass/fail/inconclusive> — evidence <file>
Six questions (tests/README.md#qa-three-questions): <verdict comment answering Q1–Q6>
6. Guide operation / entry / copy: <yes — guide section + UJ id + clean-lane evidence | no / n/a>
UJ release gate: <pass/fail/not-run> — evidence <directory>; J0/J1/J17 <pass/fail/not-run>
Egress: lock <holder|none>; 429 observed <yes|no>; inconclusive rule applied <yes|no|n-a>
```
