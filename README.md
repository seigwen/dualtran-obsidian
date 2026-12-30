# DualTran for Obsidian

**双语对照，在 Obsidian 里读外文笔记。** 选中一段，译文插在原文下面——原文不丢，随时对照。
默认用 Google 翻译，装好即用；也可以接自己的 AI Key（OpenAI、DeepSeek、通义、Moonshot、
OpenRouter、本地 Ollama 等）。设置页的服务商与模型都是下拉列表，内置一批常用服务商，
其余来自 [models.dev](https://models.dev) 目录（200+ 服务商），也可以手填自定义模型。

**开源（插件代码 MIT；内置 `@dualtran/core` 为 MPL-2.0）**：代码可审计、可自行构建，AI 引擎可指向任意 OpenAI 兼容端点——无账号、无统计、无厂商锁定。源码：https://github.com/seigwen/dualtran-obsidian

## 三个使用场景

1. **读英文论文 / 文档**：用「阅读模式」把整篇译文逐段放在原文下面，滚动到哪翻到哪，原文件不动。
2. **做一份可交付的译稿**：用「整篇翻译为副本」选上下对照、仅译文或并排分屏，先看字符数和费用，再生成安全副本。
3. **整理旧库**：用「批量翻译文件夹」一次处理最多 20 篇，跳过已有译文；源笔记改动后，过期检查会告诉你哪些副本需要重做。

## 界面语言 / Languages

界面提供 **38 种语言**（与浏览器扩展同一套 `locales/<code>/messages.json`）：
af ar ca cs da de el en es fa fi fr he hi hr hu is it ja ko lv nl no pl pt_BR pt_PT ro ru sl
sr sv th tr ug uk vi zh_CN zh_TW。默认跟随 Obsidian 自己的界面语言（读 `localStorage.language`
→ `moment.locale()`），也可以在设置里单独指定并持久化。

```bash
npm run i18n:sync    # 补齐所有语言（复用扩展译文，其余机译）
npm run i18n:check   # 缺键 / 空值 / 丢失占位符 / 中文残留 → 失败
```

`zh_CN` / `zh_TW` 手写、不参与机译；`npm run verify` 会跑 `i18n:check`，语言掉队即构建失败。

## 安装

1. Obsidian → 设置 → 第三方插件 → 关闭「安全模式」
2. 浏览 → 搜索 **DualTran** → 安装 → 启用
3. 或者直接打开：https://community.obsidian.md/plugins/dualtran-translate

## 用法

| 命令 | 作用 |
|---|---|
| `Translate selection (insert below)` | 选中文本 → 译文插在下面（对照，推荐） |
| `Translate selection (replace)` | 选中文本 → 直接替换成译文 |
| `Translate selection (view only)` | 选中文本 → 弹窗查看译文，不改文档 |
| `Translate note to a copy…` | 整篇翻译为副本：上下对照 / 仅译文 / 并排分屏 |
| `Translate this note (reading view)` | 阅读模式：整篇逐段译文显示在原文下方（不改文件） |
| `Restore original (reading view)` | 阅读模式：移除所有译文，恢复原文显示 |
| `Translate folder…` | 批量翻译文件夹：最多 20 篇，可预估费用、跳过已有译文、断点续跑 |
| `Resume last batch` | 继续上次未完成的批量 |
| `Check glossary consistency` | 检查当前双语副本里的术语是否按术语表翻译 |
| `Check stale translations` | 检查译文副本是否因源笔记修改而过期 |

整篇翻译会先解析 Markdown：frontmatter、代码块、公式、双链、嵌入、链接、标签、表格分隔行都不会被翻译或破坏；原文一个字都不改；同名文件自动编号，**永不覆盖**。中文界面首次启用会询问是否把目标语言改为简体中文。

阅读模式（0.6）用 Obsidian 的 `data-*` 属性 + CSS `::after` 渲染，兼容阅读视图的虚拟滚动：点命令或右下角浮动按钮，整篇译文逐段出现在原文下方；表格按单元格在原文下方显示译文并保留表格结构；callout 正文也翻译且标题保持原文（0.14）；滚动到新段落自动补上；`还原本篇` 一键清除。0.13 起 AI 翻译完成一段就显示一段，Google 长文按 20 个文本单元分批显示；0.16 起 Google 批次遇到 429/5xx 会指数退避并以 10 个单元缩小重试一次，仍失败则保留原文继续后续批次，增量刷新合并到每帧一次以免长文卡顿。AI 请求按模型的输出上限自动打包：短笔记整篇一条请求，长笔记按预算分包；回复被截断或漏段时只补发缺失的段落。译文只存在于内存属性，不写入笔记；悬停已翻译段落可点右上角复制按钮（0.11，默认开启，桌面端），悬停表格可复制整张 Markdown 表格译文（0.12），都不需要重新请求。

在 设置 → DualTran 里：

- **Copy translation button**（默认开启，桌面端）：悬停已翻译段落或表格显示复制按钮；关闭后两者都不显示，也不监听悬停。
- **Target language** 下拉选目标语言（默认 `en`；中文界面首次启用会自动询问改成 `zh-CN`）。
- **AI provider / AI model** 下拉：先列内置服务商，再接 models.dev 目录里的全部服务商；
  Provider 切换后会自动挑一个合适的模型，选 `自定义…` 可手填目录里没有的模型 id。
- **AI reasoning effort**：推理强度，默认 `Lowest`（模型允许的最低档，翻译更快）；
  选 `Provider default` 则不下发推理参数；只有模型声明了推理档位时才会出现更多选项。
- **整篇翻译**：默认输出（上下对照 / 仅译文 / 并排分屏）、是否翻译文件名、是否添加原文回链。
- **阅读模式**：译文样式（左侧强调线 / 引用块 / 弱化 / 虚线下划线）、是否显示右下角浮动翻译按钮、是否显示划词浮标（默认关，仅桌面）。
- **术语表**：每行 `原文=译文`，导入/导出 `.txt`；AI 与 Google 都会强制使用指定译法。
- **批量翻译**：每批篇数（最多 20）、并行篇数（1–3）、是否跳过已有译文。
- **译文目录**：与原文同目录（默认）或 `译文/` 子目录；只影响新输出，已有文件不迁移。
- **译文过期**：翻译时记录源文件指纹，源笔记改过后打开会提示；`检查译文过期` 列出所有过期/输出缺失条目。
- **测试连接**：用当前设置发一次短请求，确认 Key/端点可用。
- 翻译期间右上角会有带转圈和「取消」按钮的进行中提示，完成后自动消失。
- **AI base URL** 留空即用该服务商的默认端点（输入框里的占位符就是实际会用的地址）。
- 目录列表每天在后台自动刷新一次（缓存在本机；离线时继续用上次的列表，不会阻塞翻译）。
- **AI API key** 只存本机；若库通过 Obsidian Sync/iCloud 同步，`data.json` 会一起上云，介意请用单独 Key 或自建端点。

## 与其它插件对比（截至 2026-12 的公开资料）

| | DualTran | Interlinear | Translate | 沉浸式翻译插件 |
|---|---|---|---|---|
| 阅读模式逐段对照 | ✅ | ✅ | ❌ | ❌ |
| 选中查看 / 插入 / 替换 | ✅ | 部分 | ✅ | ✅ |
| 整篇安全副本（3 种输出） | ✅ | ❌ | ❌ | ❌ |
| 库级术语表 + 一致性检查 | ✅ | ❌ | ❌ | ❌ |
| 批量文件夹 + 费用预估 + 续跑 | ✅ | ❌ | ❌ | ❌ |
| BYOK（20+ 服务商 / 任意兼容端点） | ✅ | 4 LLM + 2 MT | 部分 | ❌（依赖自有 SDK/登录） |
| Google 免费默认 | ✅ | ✅ | ✅ | ✅ |
| 38 语言界面 | ✅ | ❌ | 部分 | 部分 |
| 结构保护 / 永不覆盖 | ✅ | ❌ | 部分 | ❌ |
| 译文过期提示 | ✅ | ❌ | ❌ | ❌ |
| 无账号 / 无遥测 | ✅ | ✅ | ✅ | ❌ |

说明：Interlinear 只做阅读模式且无术语表；Translate 等头部插件已停更于 2024；沉浸式插件依赖的 SDK 登录路径在 2026 年反复失效（论坛 #121952）。对比只列公开能力，不评价翻译质量。

## 从其它插件迁移

1. 先在旧插件里导出/记下目标语言、快捷键与自定义术语。
2. 停用旧插件，安装 DualTran；首次打开会询问目标语言（中文界面推荐 `zh-CN`）。
3. **从 Translate**：命令一一对应——选中替换/插入、选中查看、整篇副本；建议在 Obsidian 快捷键里给「翻译选中并插入」绑 `Ctrl+Shift+T`（插件不默认占用快捷键）。
4. **从 Interlinear**：DualTran 的阅读模式是「原文下方逐段译文」，用命令或右下角浮动按钮开启；伪元素译文不可选中，悬停段落/表格用复制按钮，需要文件级副本时用「整篇翻译为副本」。
5. **从沉浸式翻译插件**：把原来的 API Key 填进 DualTran 的 AI provider（或直接用 Google 免费默认）；不需要登录任何 DualTran 账号。
6. **术语**：把旧插件的术语整理成 `原文=译文`，粘进设置 → 术语表，或导入 `.txt`；整篇/批量/划词都会强制使用。
7. 旧译文副本不会自动迁移；先在小文件夹里用「批量翻译文件夹」试 2–3 篇，再扩大。

## 浏览器里也想用？

同一套引擎也有浏览器扩展，支持 Chrome / Firefox / Edge：
https://github.com/seigwen/DualTran-extension

---


Translate selections and whole notes inside Obsidian with **Google** or your
own AI model (BYOK, 20+ providers) — powered by `@dualtran/core`, the engine
extracted from the [DualTran browser extension](https://github.com/seigwen/DualTran-extension).

## Commands

- **Translate selection (replace)** — replaces the selection with the translation.
- **Translate selection (insert below)** — keeps the original and inserts the
  translation right below it.
- **Translate selection (view only)** — shows the translation in a dialog without
  touching the note.
- **Translate note to a copy…** — opens the whole-note dialog: bilingual
  (original + translation), translation-only, or split view. The source note is
  never modified; frontmatter, code, math, wikilinks, embeds, links, tags and
  table separators are protected; existing files are never overwritten.
- **Translate this note (reading view)** — translates the whole note in place,
  paragraph by paragraph (and table cell by table cell), under the original. It
  writes `data-*` attributes and uses CSS `::after`, so it survives reading-view
  virtual scrolling; the source file is never modified. Since 0.16, Google
  batches that hit HTTP 429/5xx back off exponentially and retry once as
  10-unit batches; units that still fail keep their source text and later
  batches continue. Partial updates are coalesced to one DOM apply per frame,
  and blocks recycled by reading-view virtual scrolling re-apply their
  translations.
- **Restore original (reading view)** — removes every translation attribute.
- **Translate folder…** — batch translates up to 20 notes, with a cost preflight,
  skip-existing, failure isolation, and a resumable queue.
- **Resume last batch** — continues `DualTran/batch-state.json` after a restart.
- **Check glossary consistency** — scans the current `.bilingual.md` copy and
  lists paragraphs where a glossary term is missing.
- **Check stale translations** — lists translated copies whose source changed
  (or whose output is missing) using `DualTran/index.json`.
- **Copy translation** (on by default) — hover any translated block in reading
  view and click the small copy button; it copies the exact translation with no
  new request. Hovering a translated table offers a table-level copy of the
  translated Markdown. Desktop only.
- **Callout body translation** — paragraphs and lists inside callouts translate
  in place; the callout title, icon and color stay unchanged.
- **Reading selection bubble** (off by default) — select text in reading view on
  desktop, click the small button, then read/copy the translation without
  leaving the note.
- **Translation folder** — keep copies next to the source or under `译文/`.

The glossary is stored in `data.json` as `source=target` lines; AI and Google
both protect terms with `⟦GT:n⟧` tokens, so the target term is exact and never
translated away by the engine.

## Comparison (public capabilities, Dec 2026)

DualTran combines reading-view bilingual, select/insert/replace, safe whole-note copies, library glossary, folder batch, stale markers and BYOK. Interlinear is reading-only and has no glossary; the older top plugins have been unmaintained since 2024; the immersive plugin's SDK/login path keeps breaking. See the Chinese table above for the full matrix.

## Migrating

- **From Translate:** the commands map 1:1 (replace, insert, view, whole note). Bind `Ctrl+Shift+T` to "Translate selection (insert below)" yourself; DualTran does not take a shortcut by default.
- **From Interlinear:** use the reading-view command or the floating button. Pseudo-element translations are not selectable — hover a translated block or table and use the copy button, or use "Translate note to a copy…" when you need a file-level copy.
- **From the immersive plugin:** paste the same API key into DualTran's AI provider, or use the free Google default. No DualTran account is required.
- **Glossary:** paste `source=target` lines into Settings → Glossary, or import a `.txt`; reading, whole-note and batch all enforce it.
- Existing translated copies are not migrated; start with two or three notes in "Translate folder…" before a larger run.

The e2e run drives the real Obsidian app and finishes with a language switch
(settings dropdown path → German settings labels, German command names).

## Development

```bash
node scripts/sync-core.mjs   # builds + vendors @dualtran/core (CORE_REPO env to override)
npm install                  # installs devDeps + the vendored tarball
npm test                     # unit + integration suites
npm run build                # produces main.js (production, minified)
npm run verify               # test + build + dist guards (manifest/versions/size/node-refs)
```

`npm run dev` builds with inline source maps and watches (`main.js`).

## Architecture

- `src/bridge.ts` — host-agnostic translation logic (Google batch via
  `core.translateGoogle`, AI via `core.streamChat`); fully dependency-injected.
- `src/coreAdapter.ts` — the only module that imports the vendored core.
- `src/editorOps.ts` — pure editor-insertion helpers (Obsidian `Editor`-shaped).
- `src/readingCore.ts` — Obsidian-free reading-view cache + whole-note translator.
- `src/readingMode.ts` — reading-view post-processor, map and restore.
- `src/glossary.ts` — `source=target` parsing, term protection and prompt.
- `src/batch.ts` — batch selection/state; `src/ui/batchModal.ts` owns the dialog.
- `src/translationIndex.ts` — `DualTran/index.json` source hashes / stale checks.
- `src/ui/selectionBubble.ts` — opt-in reading-view selection popover.
- `src/settings.ts` — settings shape, defaults and sanitization.
- `src/main.ts` — plugin wiring: commands, settings tab, `requestUrl`-based
  fetch adapter (no CORS on desktop or mobile).

## Releasing

1. Bump `manifest.json` + `package.json` + `versions.json` (minAppVersion map).
2. `npm run verify` green — it runs `npm run lint` first, which reproduces the
   community directory's automated review (ESLint `eslint-plugin-obsidianmd`).
3. Commit and push, then push a tag **without a `v` prefix**, matching the
   manifest version exactly. The `Release` workflow builds from that tag and
   publishes `main.js`, `manifest.json` and `styles.css` together with build
   provenance attestations — never upload assets by hand: the directory rebuilds
   the tagged source and byte-compares it against the released `main.js`, so the
   build must come from CI (the banner carries no timestamp for that reason).
4. Trigger "Check for new releases" in community.obsidian.md (async scan), or
   use "Review branch" there to pre-scan a branch before tagging.

Plugin CSS ships as `styles.css` — the directory rejects plugins that inject a
`<style>` element at runtime.

## License

MIT — the bundled `@dualtran/core` portion is MPL-2.0.

## E2E

`npm run e2e` launches the pinned Obsidian build (downloaded once into `.cache/`) with a throwaway vault, loads the freshly built plugin and drives it over CDP: command registration, Google translation (answered through a local HTTPS interceptor, because `requestUrl` runs in Electron's main process), AI request body against a local mock, the loading notice + spinner, and a 401 that must leave the note untouched. Linux needs `xvfb-run -a npm run e2e`.
