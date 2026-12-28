#!/usr/bin/env node
/**
 * check-guide-drift.mjs — does the user guide still describe the shipped plugin?
 *
 * The user journey acceptance lane (DUAA-111 / plan 172) treats the 165 guide as
 * the spec. This script parses the guide HTML and compares the things a user
 * actually types or clicks against the repository:
 *
 *   - version numbers   → manifest.json / package.json
 *   - plugin id         → manifest.json
 *   - command table     → src/main.ts registerCommands() ids and locale keys,
 *                         plus locales/zh_CN and locales/en command names
 *   - settings table    → locales/zh_CN and locales/en setting labels
 *   - menu entry        → ribbon tooltip and ribbon menu settings label
 *   - first-run modal   → locale title / body / three button labels
 *   - declared command count ("10 条插件命令") must equal the table and code
 *
 * Any mismatch is drift: exit 1 with one `FAIL ...` line per problem.
 *
 * Usage:
 *   node scripts/check-guide-drift.mjs [--guide <html>] [--repo <dir>] [--json]
 *
 * Default guide: docs/guides/165-obsidian-user-guide-0.16.html (a byte-identical
 * copy of /root/DualTran-manage/165-obsidian-user-guide-0.16.html, sha256
 * 2e72e465840e987ef05ef645f3411247977b09ae6e2b5608c3a777d3d1f2fb43).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO = path.join(HERE, "..");
const DEFAULT_GUIDE = path.join(DEFAULT_REPO, "docs", "guides", "165-obsidian-user-guide-0.16.html");

function decodeEntities(text) {
  return String(text)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function sectionBetween(html, startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  if (start === -1) return "";
  const end = html.indexOf(endMarker, start + startMarker.length);
  return html.slice(start, end === -1 ? undefined : end);
}

function tableRows(html) {
  const rows = [];
  const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let match;
  while ((match = rowRe.exec(html))) {
    const cells = [];
    const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g;
    let cell;
    while ((cell = cellRe.exec(match[1]))) cells.push(stripTags(cell[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

/**
 * Parse the guide HTML into the observable items the drift checks compare.
 * Throws an Error when a required section is missing — a guide we cannot
 * parse is drift too (silently skipping checks is the failure mode this
 * script exists to prevent).
 */
export function parseGuide(html) {
  const text = stripTags(String(html).replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<script[\s\S]*?<\/script>/g, " "));
  const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(String(html));
  const title = titleMatch ? stripTags(titleMatch[1]) : "";

  const versions = new Set();
  const addVersions = (source, label) => {
    const re = /\b(\d+\.\d+\.\d+)\b/g;
    let m;
    while ((m = re.exec(source))) versions.add(m[1]);
  };
  addVersions(title, "title");
  const applyVersion = /适用版本\s*(\d+\.\d+\.\d+)/.exec(text);
  if (applyVersion) versions.add(applyVersion[1]);
  const commandHeading = /7\.1[^\n]*?（(\d+\.\d+\.\d+)）/.exec(text);
  if (commandHeading) versions.add(commandHeading[1]);
  if (versions.size === 0) throw new Error("guide has no version number (title / 适用版本 / 7.1 heading)");

  const pluginIds = new Set();
  const idRe = /插件\s*id[：:]\s*(?:固定为\s*)?([a-z0-9][a-z0-9-]*)/g;
  // "插件 id 固定为 dualtran-translate" has no colon after id; match that form too.
  const idRe2 = /插件\s*id\s*固定为\s*([a-z0-9][a-z0-9-]*)/g;
  let m;
  while ((m = idRe.exec(text))) pluginIds.add(m[1]);
  while ((m = idRe2.exec(text))) pluginIds.add(m[1]);
  if (pluginIds.size === 0) throw new Error("guide has no plugin id line");

  const commandSection = sectionBetween(String(html), "7.1 十个命令对照表", "7.2 关键设置项表");
  if (!commandSection) throw new Error("guide has no 7.1 command table");
  const commandRows = tableRows(commandSection)
    .map((cells) => ({ number: cells[0], zh: cells[1], en: cells[2], role: cells[3] }))
    .filter((row) => /^\d+$/.test(row.number || ""));
  if (commandRows.length === 0) throw new Error("guide command table has no data rows");

  const settingsSection = sectionBetween(String(html), "7.2 关键设置项表", "7.3 链接");
  if (!settingsSection) throw new Error("guide has no 7.2 settings table");
  const settingsRows = tableRows(settingsSection)
    .map((cells) => {
      const label = cells[0] || "";
      const pair = label.split(" / ");
      return {
        raw: label,
        zh: pair[0],
        en: pair.length > 1 ? pair.slice(1).join(" / ") : null,
        defaultValue: cells[1] || "",
      };
    })
    .filter((row) => row.raw && !row.raw.startsWith("设置项"));

  const tooltips = [];
  const tooltipRe = /悬停提示「([^」]+)」/g;
  while ((m = tooltipRe.exec(text))) tooltips.push(m[1]);

  const settingsMenuMatch = /菜单最底部\s*([^\s，。；、]+)/.exec(text);
  const settingsMenu = settingsMenuMatch ? settingsMenuMatch[1] : null;

  const firstRunSectionRaw = sectionBetween(String(html), "首次启用会看到什么", "核心设置一览");
  const firstRunTitleMatch = /弹出「\s*<b>([^<]+)<\/b>\s*」/.exec(firstRunSectionRaw);
  const firstRunBodyMatch = /正文：「([\s\S]*?)」\s*<\/li>/.exec(firstRunSectionRaw);
  const firstRunButtons = Array.from(firstRunSectionRaw.matchAll(/<b>([^<]+)<\/b>/g))
    .map((match) => match[1].trim())
    .filter((label) => label && !label.includes("先选一下翻译方向"));

  const declaredCounts = [];
  for (const re of [/应能数出\s*(\d+)\s*条插件命令/g, /全部\s*(\d+)\s*条命令/g]) {
    while ((m = re.exec(text))) declaredCounts.push(Number(m[1]));
  }
  if (/十个命令/.test(text)) declaredCounts.push(10);

  return {
    title,
    versions: [...versions],
    pluginIds: [...pluginIds],
    commands: commandRows,
    settings: settingsRows,
    ribbonTooltips: [...new Set(tooltips)],
    settingsMenu,
    firstRun:
      firstRunTitleMatch && firstRunBodyMatch && firstRunButtons.length
        ? { title: firstRunTitleMatch[1], body: firstRunBodyMatch[1], buttons: firstRunButtons }
        : null,
    declaredCommandCounts: [...new Set(declaredCounts)],
  };
}

/** Parse the command ids + locale keys registered in registerCommands(). */
export function parseRegisteredCommands(mainTs) {
  const start = mainTs.indexOf("registerCommands(): void");
  if (start === -1) throw new Error("src/main.ts has no registerCommands(): void");
  const end = mainTs.indexOf("for (const command of commands)", start);
  const block = mainTs.slice(start, end === -1 ? start + 8000 : end);
  const commands = [];
  const re = /\{\s*id:\s*"([^"]+)",\s*name:\s*this\.t\("([^"]+)"\)/g;
  let m;
  while ((m = re.exec(block))) commands.push({ id: m[1], localeKey: m[2] });
  if (commands.length === 0) throw new Error("registerCommands() parse found no commands");
  return commands;
}

function loadLocale(repo, code) {
  const file = path.join(repo, "locales", code, "messages.json");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = typeof value === "string" ? value : value && typeof value === "object" ? value.message : "";
  }
  return out;
}

function valuesIndex(locale) {
  const index = new Map();
  for (const [key, value] of Object.entries(locale)) {
    if (!index.has(value)) index.set(value, []);
    index.get(value).push(key);
  }
  return index;
}

/**
 * Run every drift check. Returns { ok, problems, checks } — never throws for
 * drift, only for unreadable inputs.
 */
export function checkGuideDrift({ guidePath = DEFAULT_GUIDE, repo = DEFAULT_REPO } = {}) {
  const problems = [];
  const passes = [];
  const fail = (message) => problems.push(message);
  const pass = (message) => passes.push(message);

  const html = fs.readFileSync(guidePath, "utf8");
  const guide = parseGuide(html);
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "manifest.json"), "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
  const mainTs = fs.readFileSync(path.join(repo, "src", "main.ts"), "utf8");
  const zh = loadLocale(repo, "zh_CN");
  const en = loadLocale(repo, "en");
  const zhIndex = valuesIndex(zh);
  const enIndex = valuesIndex(en);

  // 1. Version
  for (const version of guide.versions) {
    if (version !== manifest.version) fail(`guide version ${version} != manifest.json version ${manifest.version}`);
    if (version !== pkg.version) fail(`guide version ${version} != package.json version ${pkg.version}`);
  }
  if (guide.versions.length > 1) fail(`guide has conflicting versions: ${guide.versions.join(", ")}`);
  if (problems.length === 0) pass(`version ${manifest.version} matches manifest.json, package.json and guide`);

  // 2. Plugin id
  for (const id of guide.pluginIds) {
    if (id !== manifest.id) fail(`guide plugin id ${id} != manifest.json id ${manifest.id}`);
  }
  if (guide.pluginIds.every((id) => id === manifest.id)) pass(`plugin id ${manifest.id} matches guide`);

  // 3. Commands: registerCommands() ↔ locale ↔ guide table
  const registered = parseRegisteredCommands(mainTs);
  const registeredKeys = new Set(registered.map((command) => command.localeKey));
  const guideZhNames = new Set(guide.commands.map((row) => row.zh));
  const guideEnNames = new Set(guide.commands.map((row) => row.en));
  for (const command of registered) {
    const zhName = zh[command.localeKey];
    const enName = en[command.localeKey];
    if (!zhName) fail(`command ${command.id}: locale key ${command.localeKey} missing from zh_CN`);
    if (!enName) fail(`command ${command.id}: locale key ${command.localeKey} missing from en`);
    if (zhName && !guideZhNames.has(zhName)) {
      fail(`command ${command.id} zh name "${zhName}" is not in the guide command table`);
    }
    if (enName && !guideEnNames.has(enName)) {
      fail(`command ${command.id} en name "${enName}" is not in the guide command table`);
    }
  }
  for (const row of guide.commands) {
    const zhKeys = zhIndex.get(row.zh) || [];
    const key = zhKeys.find((candidate) => candidate.startsWith("cmd") && registeredKeys.has(candidate));
    if (!key) {
      fail(`guide command row ${row.number} zh name "${row.zh}" is not a registered command name in zh_CN`);
      continue;
    }
    if (en[key] !== row.en) {
      fail(`guide command row ${row.number} en name "${row.en}" != en locale ${key} "${en[key]}"`);
    }
  }
  if (guide.commands.length !== registered.length) {
    fail(`guide lists ${guide.commands.length} commands but registerCommands() registers ${registered.length}`);
  }
  for (const count of guide.declaredCommandCounts) {
    if (count !== registered.length) {
      fail(`guide claims ${count} plugin commands but registerCommands() registers ${registered.length}`);
    }
  }
  pass(`${registered.length} commands: registerCommands ids ↔ locale names ↔ guide table`);

  // 4. Settings labels ↔ locale values
  let settingsChecked = 0;
  for (const row of guide.settings) {
    const zhKeys = zhIndex.get(row.zh) || [];
    const candidate = zhKeys.find((key) => (row.en ? en[key] === row.en : true));
    if (!candidate) {
      if (zhKeys.length === 0) {
        fail(`guide setting label "${row.raw}" is not a zh_CN locale value`);
      } else {
        fail(`guide setting label "${row.raw}" en half "${row.en}" != en locale for ${zhKeys.join("/")}`);
      }
      continue;
    }
    if (!mainTs.includes(`"${candidate}"`)) {
      fail(`guide setting "${row.zh}" maps to locale key ${candidate} which src/main.ts does not use`);
      continue;
    }
    settingsChecked += 1;
  }
  pass(`${settingsChecked}/${guide.settings.length} settings labels match locale values and src/main.ts keys`);

  // 5. Menu entry: ribbon tooltip + ribbon menu settings label
  if (guide.ribbonTooltips.length === 0) fail("guide has no ribbon tooltip「…」");
  for (const tooltip of guide.ribbonTooltips) {
    if (zh.ribbonTooltip !== tooltip) {
      fail(`guide ribbon tooltip "${tooltip}" != zh_CN ribbonTooltip "${zh.ribbonTooltip}"`);
    }
  }
  if (!guide.settingsMenu) fail("guide has no ribbon menu settings label");
  else if (zh.settingsMenu !== guide.settingsMenu) {
    fail(`guide ribbon menu label "${guide.settingsMenu}" != zh_CN settingsMenu "${zh.settingsMenu}"`);
  }
  if (guide.ribbonTooltips.length && guide.settingsMenu) pass("ribbon tooltip and menu settings label match zh_CN");

  // 6. First-run modal copy
  if (!guide.firstRun) {
    fail("guide first-run modal copy (title/body/buttons) not found");
  } else {
    if (guide.firstRun.title !== zh.firstRunTitle) {
      fail(`guide first-run title "${guide.firstRun.title}" != zh_CN firstRunTitle "${zh.firstRunTitle}"`);
    }
    if (guide.firstRun.body !== zh.firstRunBody) {
      fail(`guide first-run body != zh_CN firstRunBody`);
    }
    const expected = [zh.firstRunYes, zh.firstRunNo, zh.firstRunLater];
    if (guide.firstRun.buttons.join("|") !== expected.join("|")) {
      fail(
        `guide first-run buttons [${guide.firstRun.buttons.join(", ")}] != zh_CN [${expected.join(", ")}]`
      );
    }
    pass("first-run modal title/body/buttons match zh_CN locale");
  }

  return { ok: problems.length === 0, problems, passes, guide, manifestVersion: manifest.version };
}

function main() {
  const args = process.argv.slice(2);
  let guidePath = DEFAULT_GUIDE;
  let repo = DEFAULT_REPO;
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--guide") guidePath = path.resolve(args[i + 1] || "");
    else if (args[i] === "--repo") repo = path.resolve(args[i + 1] || "");
    else if (args[i] === "--json") json = true;
    else if (args[i] === "--help" || args[i] === "-h") {
      console.log("usage: node scripts/check-guide-drift.mjs [--guide <html>] [--repo <dir>] [--json]");
      process.exit(0);
    }
  }
  let result;
  try {
    result = checkGuideDrift({ guidePath, repo });
  } catch (error) {
    console.error(`[guide-drift] FAIL: cannot check: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (json) {
    console.log(JSON.stringify({ guide: guidePath, repo, ok: result.ok, problems: result.problems, passes: result.passes, manifestVersion: result.manifestVersion }, null, 2));
  } else {
    console.log(`[guide-drift] guide: ${guidePath}`);
    console.log(`[guide-drift] repo:  ${repo}`);
    for (const line of result.passes) console.log(`PASS ${line}`);
    for (const line of result.problems) console.error(`FAIL ${line}`);
    console.log(
      result.ok
        ? `[guide-drift] OK — guide matches manifest ${result.manifestVersion}, command registration and locale keys`
        : `[guide-drift] DRIFT — ${result.problems.length} problem(s)`
    );
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
