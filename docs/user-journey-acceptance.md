# User-Journey Acceptance (UJ) — Obsidian

Source of truth: `/root/DualTran-manage/172-obsidian-user-journey-acceptance-v4.md`
(plan 172, DUAA-109) and the 165 user guide
(`docs/guides/165-obsidian-user-guide-0.16.html`, the 2026-12-30 revision,
byte-identical to the manual test script; re-copy it when the guide changes).
The guide is the specification: if the guide and the shipped plugin disagree,
that is a defect (fix the plugin or fix the guide — either way the diff must be
deliberate and reviewed). `scripts/check-guide-drift.mjs --guide <path>` checks
any other revision without editing the snapshot.

This lane exists because unit tests, the recorded Google contract and the e2e
matrix all test **code paths**, while users test **"open the app, follow the
guide, see what happens"** from a clean install. UJ automates that second view.

## 1. Principles

1. **Guide as spec** — commands, menu items, setting labels, first-run copy and
   the plugin version come from the guide and are compared with the shipped
   locale JSON, `manifest.json` and `registerCommands()`.
2. **Clean environment** — every run starts from a freshly built
   `DualTran-Acceptance` vault (no `data.json`, no `cache.json`, BOM-free
   `community-plugins.json`, Restricted Mode start for J0). The factory refuses
   any path whose basename is not `DualTran-Acceptance` and always refuses
   `DualTran-Empty`.
3. **Real host** — release-gate evidence runs on Obsidian **1.16.2** on the home
   node (`WIN-V2O520NNITN`); Linux 1.14.5 under xvfb is the smoke lane.
4. **Discoverability oracle** — ribbon icon + menu, command palette (empty /
   `DualTran` search, editor vs reading mode), settings tab path, reading-view
   floating button, selection bubble are asserted for existence, visibility,
   exact labels and triggerability.
5. **Deterministic provider** — the Google endpoint is answered by the
   in-repo mitm mock (`e2e/mitm-proxy.mjs`, exact `译文` replies + controllable
   429 / delay / network-down / verbatim modes); AI calls use the local
   `e2e/uj/ai-mock.mjs`. **Real Google never runs in the regular UJ lane** —
   it is a separate, low-rate manual/QA check under the egress lock.
6. **Escape → scenario** — every user-reported defect must land as a UJ
   scenario (fixed input, copy/screenshot assertion, registry entry) before the
   issue can close.

## 2. J0–J17 checklist

| Journey | Guide | Automated scenario (e2e/uj) | Key assertions |
|---|---|---|---|
| J0 全新安装 | guide §2 | `J0` (phase A+B) | clean vault has no plugin/data/cache; Restricted Mode button exists → leaving it succeeds; plugin loads on 2nd boot; defaults (`engine=google`, `target=en`, `aiProvider=""`, `aiModel=""`, `aiBaseUrl=""`, `reasoning=__lowest__`); zh host shows the first-run modal with exact title/body/3 buttons; choosing 稍后 creates `data.json` with `firstRunSkips=1`; empty AI state (disabled placeholder option, enabled picker, model/reasoning disabled, `https://` placeholder, `settingReasoningDescNone`); a real setting change persists. |
| J1 入口可发现性 | guide §1/§7.1 | `J1` | ribbon icon exists, is visible, has an SVG with the `languages` glyph, and its position is recorded as host-defined (the guide no longer promises 最上方); ribbon menu lists the exact default 8 items in order per `openRibbonMenu()` (+ `阅读模式：还原本篇` while a reading translation is active, + `继续上次批量` when a batch state exists) and its 设置 opens the DualTran settings pane; palette with the editor focused returns all 10 commands; palette in reading view returns exactly the 6 non-editor commands; the empty-input palette is recorded (host-state dependent — never a fixed count); no `DualTran: settings` command; exactly 10 `dualtran-translate:*` commands registered. |
| J2 设置与语言 | guide §7.2 | `J2` / `T13` | all 21 guide setting labels present; defaults (engine/source/target/UI language); provider list = disabled placeholder + one alphabetical list (no divider) + `自定义…` last; choosing a provider enables model/reasoning and autofills endpoint; custom model row appears for 自定义…; a user-typed base URL survives provider switches; UI language switch changes labels + command names and restores; `data.json` persisted; no `cache.json` from settings only. |
| J3–J8 (T1–T6) | guide T1–T6 | `T1`–`T6` | T1/T2 insert-below/replace exact editor text; T3 read-only modal + copy + no file change; T4 selection bubble (aria/title, panel copy/close, source unchanged, request sent); T5 whole-note 3 modes, ` (2)` numbering, frontmatter backlink, source unchanged; T6 reading translate/restore, second run cache hit with 0 requests, wrong-mode negative. |
| J9–J12 (T7–T10) | guide T7–T10 | `T7`–`T10` | T7 every table cell translated + callout body translated, callout title stays source; T8 paragraph + table copy buttons (exact Markdown readback, 0 requests), toggle hides/shows; T9 cancel reading + whole-note → cancel notice, no follow-up requests, no file written, restore 0 residue; T10 batch folder, skip-existing second run, resume negative, and the pre-disabled empty (`共 0 篇 · 0 字符 · 费用未知`) / over-limit (`找到 21 篇，本次上限 20 篇；请分批。`) states: 开始翻译 disabled, clicking it produces no notice and no file. |
| J13–J15 (T11–T13) | guide T11–T13 | `T11`–`T13` | T11 glossary protection/export/import + consistency check read-only; T12 stale notice + `check-stale-translations`; T13 provider/model dropdowns, test connection against the local AI mock, persistence. |
| J5/T14 长文 | guide T14 | `T14` | 1,000-paragraph reading translation, first screen + scroll to bottom, restore leaves 0 attributes, source unchanged. |
| J16 失败与降级 | guide 负向检查 | `J16` | fixed process-unique note `J16-All-Failed.md`; asserts early that the proxy saw the J16 HTTP 429 request(s) (a memo hit cannot masquerade as an all-failed run); all-failed 429 is loud (`HTTP 429` error notice), no 「已翻译 0 段」 success notice, map empty, `fallbacksBlocked`, no per-block fallback requests, no cache entries, restore leaves 0 residue, source unchanged. |
| J17 发布物与版本 | guide 标题/§7.1 | `scripts/check-guide-drift.mjs` + release record | guide version == `manifest.json` == `package.json`; provenance date/version/commit matches the header badge and manifest; command table ↔ `registerCommands()` ↔ locale names; declared command count == registered count; palette counts by host state (editor-focused 10 / reading 6); ribbon position is host-defined + ribbon menu contract ↔ `openRibbonMenu()`; settings labels ↔ locale; ribbon tooltip/menu label; first-run copy; T10 empty/over-limit inline copy + pre-disabled Start; §4 `$vault` path mapped to `DualTran-Acceptance` (never `DualTran-Empty`); release assets sha256 == tag build (manual, QA release record). |

`J0`, `J1`, `J2` and `J17` (drift) are blocking: any failure blocks the release
candidate. All other scenarios must pass or carry a recorded failure with
screenshot + reason.

What is **not** automated on purpose: "does the entry look obvious at first
glance", copy tone, and visual polish — those stay with the QA fresh-eyes
walkthrough (task DUAA-110 / plan 172 §3.1 principle 5).

## 3. Running

### 3.1 Linux smoke lane (Obsidian 1.14.5 under xvfb)

```bash
npm run build                                   # main.js / manifest.json / styles.css
xvfb-run -a node e2e/uj/run-uj.mjs --smoke      # J0, J2, J1, T1, T3, T5, T6, T7, T13
xvfb-run -a node e2e/uj/run-uj.mjs --only J1,T6 # single scenarios
xvfb-run -a node e2e/uj/run-uj.mjs              # every scenario (adds T2,T4,T8..T12,T14,J16)
```

`npm run e2e` runs `e2e/run.mjs`, `e2e/matrix.mjs --quick` and the UJ smoke set,
so CI exercises the smoke lane on every push/PR. Each run creates its own
Obsidian HOME and its own `DualTran-Acceptance` vaults under
`e2e-artifacts/uj/vaults/<run>/`; default evidence goes to
`e2e-artifacts/uj/run-<UTC timestamp>/` (override with `--evidence <dir>`).

### 3.2 Home-node lane (Obsidian 1.16.2, `WIN-V2O520NNITN`)

The home node has no repo checkout, so the runner is bundled into one CJS file:

```bash
# 1. build the plugin under test + the runner bundle
npm run build
node scripts/build-uj-home.mjs                 # -> .cache/uj-home.cjs (fixtures + mock cert embedded)

# 2. stage the plugin build (zip keeps the ~9 KB/s uplink bearable)
python3 -c "import zipfile;z=zipfile.ZipFile('.cache/uj-build.zip','w',zipfile.ZIP_DEFLATED);[z.write(n,n) for n in ['main.js','manifest.json','styles.css']];z.close()"
N=/root/DualTran-manage/scripts/home-node/node-task.sh
$N push .cache/uj-build.zip C:/DualTran-node/incoming/duaa111-uj-build.zip
$N ssh '
  $stage="C:/DualTran-node/incoming/duaa111-uj-build"
  if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $stage | Out-Null
  Expand-Archive -Path C:/DualTran-node/incoming/duaa111-uj-build.zip -DestinationPath $stage -Force
  Get-FileHash "$stage/main.js" -Algorithm SHA256'
# compare with sha256sum main.js locally; abort on mismatch

# 3. run (node-task.sh copies the bundle to scripts/uj-home-<tag>.js and runs it)
$N run .cache/uj-home.cjs uj-home
$N pullout "$($N tag)"                         # -> $TMPDIR/node-out/<tag>/
```

Runner defaults (`C:/DualTran-node/incoming/duaa111-uj-config.json` can
override any of them; env `UJ_SCENARIOS`, `UJ_VAULT_ROOT`, `UJ_BUILD_DIR`,
`UJ_PROFILE`, `UJ_PORT` also work):

- Obsidian: `C:/DualTran-node/test/Obsidian-1.16.2-full/Obsidian.exe`
- profile: `C:/DualTran-node/test/obsidian-uj-profile` (dedicated; its
  `obsidian.json` registry is rewritten for each boot)
- vault root: `C:/DualTran-node/test/uj-acceptance/run-<UTC stamp>/<j0-vault|main-vault>/DualTran-Acceptance`
  — a fresh path per run. Obsidian 1.16 stores "community plugins enabled"
  per vault path in the profile (`localStorage` key
  `enable-plugin-<sha256(path)[:16]>`), so reusing a path makes J0 phase A
  start with Restricted Mode already off — a false "clean install". The
  runner keeps the newest 3 `run-*` roots.
- build artifacts: `C:/DualTran-node/incoming/duaa111-uj-build`
- CDP port: `9225`
- default scenarios: every `smoke: true` scenario in `e2e/uj/scenarios.mjs`
  (`J0 J2 J1 T1 T3 T5 T6 T7 T10 T13` as of DUAA-116; `UJ_SCENARIOS` or the
  config file overrides the list)

The runner launches Obsidian through `DualTranSessionAgent.exe --client
"LAUNCH …"`, drives it over CDP with `playwright-core` (already installed in
`C:/DualTran-node/node_modules`), and stops only processes whose command line
contains the dedicated profile name. On Obsidian 1.16.2 a vault with
`community-plugins.json` first shows the trust dialog 「你是否信任这个仓库的作者？」
with 「在安全模式中打开该仓库」 and 「信任仓库作者并启用插件」; the runner clicks
the trust button (not safe mode), so DualTran loads and the first-run modal
appears. If the plugin id is still not enabled, it turns community plugins on
in Settings → Community plugins and toggles the DualTran row. It never
touches `DualTran-Empty`, the shared UI-test vault, or a parallel QA
walkthrough vault (`Documents/DualTran-Acceptance`).

### 3.3 Guide drift

```bash
node scripts/check-guide-drift.mjs                       # docs/guides/165-obsidian-user-guide-0.16.html
node scripts/check-guide-drift.mjs --guide /path/other.html
node scripts/check-guide-drift.mjs --json
```

Exit 0 = guide matches `manifest.json`/`package.json` version, plugin id,
verification provenance (header 核对 date == footer 核对来源 date, footer
version == manifest, pre-UJ commit `6f737f9` gone), command table
(↔ `registerCommands()` ↔ `locales/zh_CN` + `locales/en` names), declared
command counts, palette counts by host state (editor-focused 10 / reading 6;
empty input is host-state dependent, never a fixed count), settings labels,
ribbon tooltip/menu label, ribbon position wording (host-defined, not
最上方) and the ribbon menu contract ↔ `openRibbonMenu()`, first-run copy,
T10 empty/over-limit inline copy + pre-disabled Start (↔ `batchModal.ts` and
locale templates), and §4 `$vault` / `DualTran-Acceptance` vault mapping.
Any mismatch prints `FAIL …` and exits 1. The check is part of
`npm run verify`, so CI fails on drift. A guide that cannot be parsed (missing
section) also fails — silently skipping checks is the failure mode this script
exists to prevent.

## 4. Evidence layout

```
/root/DualTran-manage/evidence/duaa111/                     (VPS archive for DUAA-111)
  guide-drift/            negative controls + outputs
  uj-linux/               full Linux run (summary.json + screenshots)
  uj-home/                home-node run (summary.json + screenshots)
  red/                    RED proofs (reverted product behaviour)

<evidence dir>/           written by the runner itself
  summary.json            ranAt, results[{id,guide,title,ok,ms,phase,error,screenshots}],
                          build {mainJs, manifestJson, stylesCss, manifest}, envInfo
  J0-A.json J0-B.json ... per-result detail incl. evidence payload
  *.png                   screenshots (j0-…, j1-…, t5-…, fail-<ID>.png)
```

Naming: one directory per run; `summary.json` + per-scenario JSON + PNGs are
copied verbatim into the VPS evidence archive. Every summary records the
sha256 of the three build artifacts that were installed into the acceptance
vault — evidence is only valid for that exact build. `envInfo` records host,
Obsidian version, profile, vault root, scenario ids and build hashes.

## 5. Division of labour with the existing suites

| Layer | Runs | Answers |
|---|---|---|
| Unit tests (`tests/unit`, `npm test`) | vitest, CI `verify` | pure logic: note pipeline, protection tokens, settings, reading core, glossary, review, i18n keys |
| Recorded contract + invariants (170) | vitest integration, CI `verify` | real core against recorded Google fixtures; I1–I10 completeness/failure oracles |
| E2E + matrix (`e2e/run.mjs`, `e2e/matrix.mjs`) | real Obsidian 1.14.5, CI `e2e` | code paths, DOM attributes, structure corpus cells, failure modes with the mitm proxy |
| **UJ** (`e2e/uj/*`) | Linux smoke + home node 1.16.2 | the guide as a script: J0 clean install, J1 discoverability, J2 settings, T1–T14 user-visible journeys, exact copy, source unchanged, request counts, screenshots |
| Guide drift (`scripts/check-guide-drift.mjs`) | CI `verify` | guide ↔ manifest ↔ commands ↔ locale consistency |
| Fresh-eyes walkthrough (QA) | manual on home node | subjective first-use friction, visual quality, guide wording |

Rule of thumb: if the claim is about a function → unit test; if it is about a
request/response contract or a structure corpus → recorded contract / matrix;
if it is "a user following the guide in a clean vault would see X" → UJ. A UJ
failure is not fixed by adding a unit test alone.

## 6. Failure semantics

- A scenario fails on any thrown assertion; the runner writes `fail-<ID>.png`
  and the stack into the per-scenario JSON, prints `FAIL <ID>`, and the process
  exits non-zero. `summary.json` still lists every scenario (a later scenario
  is never attributed to the earlier failure).
- `summary.json` is the single source of truth: `results.every(ok)` and
  `results.length > 0`.
- A flaky-looking failure is **not** re-run into green: capture the failure
  screenshot, decide product vs harness, fix or file an issue.
- Provider errors (real Google 429/offline) are never part of the regular lane;
  the mock's 429/network-down modes are deterministic and explicitly asserted.
- Drift check: exit 1 with `FAIL …` lines; `--json` gives the same data for
  tooling. Negative controls live in
  `/root/DualTran-manage/evidence/duaa111/guide-drift/` (version, command
  rename, missing command row, setting label, ribbon tooltip).

## 7. Adding a scenario

1. Add the journey to `e2e/uj/scenarios.mjs` (use `harness.mjs` helpers; expected
   copy via `t(locale, key)` from the shipped locale JSON, never from the
   plugin's own `t()`).
2. Register it in `SCENARIOS` and mark `smoke: true` only if it is
   deterministic and fast enough for CI.
3. Use a fresh vault or unique fixture text when a scenario must prove a
   network request — the vendored core memoizes completed requests
   (`translationsInProgress`) process-wide, so identical text can resolve with
   zero requests in a later scenario. J16 uses the fixed, paragraph-unique
   `J16-All-Failed.md` fixture (`J16_ALL_FAILED_NOTE` in
   `e2e/uj/vault-factory.mjs`, guarded by
   `tests/unit/ujAcceptanceFixtures.test.ts`) and asserts early that the proxy
   actually received its HTTP 429 request(s).
4. Run Linux `--only <ID>` and the full suite; run the home-node bundle for the
   release-gate evidence; attach screenshots and `summary.json` to the PR.
