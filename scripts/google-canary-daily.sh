#!/usr/bin/env bash
# VPS daily driver for the DualTran Google real-service canary (170 W4 / DUAA-99).
#
# Daily cron entry (UTC; 01:17 UTC = 09:17 Asia/Shanghai):
#   17 1 * * * /usr/bin/env bash -c 'cd /root/DualTran-hosts/dualtran-obsidian && git fetch origin -q && git show origin/main:scripts/google-canary-daily.sh | bash -s' >> /root/DualTran-manage/evidence/google-canary/cron.log 2>&1
#
# What it does (one node task, serial, inside node-task.sh's lock):
#   1. export origin/main into a throwaway tree and build the canary bundle
#      (real bridge + vendored core + recorded contract fixtures);
#   2. node-task.sh run <bundle> google-canary on the home node;
#   3. pull the result JSON into the evidence directory as <YYYY-MM-DD>.json;
#   4. notify on failure or contract drift (success stays silent).
#
# The canary itself never retries. Manual runs / release gates can override:
#   GOOGLE_CANARY_NAME=release-0.16.1-2026-12-25   (evidence file name)
#   GOOGLE_CANARY_TAG=google-canary-release-0.16.1
#   GOOGLE_CANARY_BUNDLE=<prebuilt.cjs> GOOGLE_CANARY_COMMIT=<sha>   (skip build)
#   GOOGLE_CANARY_EVIDENCE_DIR=/path/to/dir
set -uo pipefail

REPO="${GOOGLE_CANARY_REPO:-/root/DualTran-hosts/dualtran-obsidian}"
NODE_TASK="${GOOGLE_CANARY_NODE_TASK:-/root/DualTran-manage/scripts/home-node/node-task.sh}"
EVIDENCE_DIR="${GOOGLE_CANARY_EVIDENCE_DIR:-/root/DualTran-manage/evidence/google-canary}"
NOTIFY="${GOOGLE_CANARY_NOTIFY:-/root/.hermes/scripts/notify.sh}"
SCRATCH="${TMPDIR:-/root/.hermes/cache/scratch}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || NODE_BIN=/usr/bin/node

day="$(TZ=Asia/Shanghai date +%F)"
name="${GOOGLE_CANARY_NAME:-$day}"
mkdir -p "$EVIDENCE_DIR"
dest="$EVIDENCE_DIR/$name.json"
work="$(mktemp -d "$SCRATCH/canary-src.XXXXXX")"
trap 'rm -rf "$work"' EXIT

stamp() { date -u +%FT%TZ; }
echo "[canary-daily] $(stamp) start date=$day name=$name"

if [ -n "${GOOGLE_CANARY_BUNDLE:-}" ]; then
  bundle="$GOOGLE_CANARY_BUNDLE"
  sha="${GOOGLE_CANARY_COMMIT:-external-bundle}"
  [ -f "$bundle" ] || { echo "[canary-daily] bundle not found: $bundle"; exit 1; }
else
  if ! git -C "$REPO" fetch origin -q; then
    echo "[canary-daily] git fetch failed in $REPO"
    exit 1
  fi
  sha="$(git -C "$REPO" rev-parse origin/main)"
  if ! git -C "$REPO" archive origin/main | tar -x -C "$work"; then
    echo "[canary-daily] git archive origin/main failed"
    exit 1
  fi
  ln -sfn "$REPO/node_modules" "$work/node_modules"
  if ! "$NODE_BIN" "$work/scripts/build-google-canary.mjs" --out "$work/google-canary.cjs" --commit "$sha"; then
    echo "[canary-daily] canary bundle build failed"
    exit 1
  fi
  bundle="$work/google-canary.cjs"
fi
echo "[canary-daily] $(stamp) bundle=$bundle commit=$sha"

tag_raw="${GOOGLE_CANARY_TAG:-google-canary-$name}"
# node-task.sh sanitises and truncates DUALTRAN_TASK to 32 chars for its remote
# out directory — mirror that here so the pull path always matches.
tag="$(printf '%s' "$tag_raw" | tr -c 'A-Za-z0-9._-' '-' | cut -c1-32)"
node_log="$EVIDENCE_DIR/$name.node.log"
echo "[canary-daily] $(stamp) starting node-task (tag=$tag)"
DUALTRAN_TASK="$tag" NODE_TASK_WAIT="${NODE_TASK_WAIT:-300}" "$NODE_TASK" run "$bundle" google-canary 2>&1 | tee "$node_log"
run_rc=${PIPESTATUS[0]}
echo "[canary-daily] $(stamp) node-task exit=$run_rc tag=$tag"

pulled="$work/google-canary.json"
if "$NODE_TASK" pull "C:/DualTran-node/out/$tag/google-canary.json" "$pulled" >/dev/null 2>&1 && [ -s "$pulled" ]; then
  mv -f "$pulled" "$dest"
  echo "[canary-daily] $(stamp) evidence=$dest"
else
  echo "[canary-daily] $(stamp) no result JSON pulled (node-task exit=$run_rc); writing failure evidence"
  python3 - "$dest" "$day" "$sha" "$run_rc" "$node_log" <<'PY'
import json, sys
dest, day, sha, rc, log = sys.argv[1:6]
try:
    tail = open(log, "r", errors="replace").read()[-1200:]
except OSError:
    tail = ""
doc = {
    "formatVersion": 1,
    "kind": "dualtran-google-canary",
    "date": day,
    "node": "WIN-V2O520NNITN (Windows 10, ssh dual-home)",
    "build": {"commit": sha},
    "overall": {"passed": False, "drift": False, "probesPassed": 0, "probesTotal": 3},
    "probes": [],
    "error": f"no result JSON from home node (node-task exit {rc})",
    "nodeLogTail": tail,
}
with open(dest, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
fi

verdict="$(python3 - "$dest" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    print("fail")
    raise SystemExit(0)
o = d.get("overall") or {}
if not o.get("passed"):
    print("fail")
elif o.get("drift") or (d.get("contract") or {}).get("drift"):
    print("drift")
else:
    print("ok")
PY
)"

echo "[canary-daily] $(stamp) verdict=$verdict evidence=$dest"

if [ "$verdict" != "ok" ]; then
  body_file="$work/notify.txt"
  python3 - "$dest" "$verdict" "$dest" <<'PY' >"$body_file"
import json, sys
path, verdict, shown = sys.argv[1:4]
try:
    d = json.load(open(path, encoding="utf-8"))
except Exception as exc:
    print(f"DualTran Google 真实 canary — 结果文件无法解析：{path}\n{exc}")
    raise SystemExit(0)
o = d.get("overall") or {}
b = d.get("build") or {}
head = "失败" if verdict == "fail" else "契约漂移"
lines = [
    f"DualTran Google 真实 canary — {head}（{d.get('date', '?')}）",
    f"证据: {shown}",
    f"节点: {d.get('node', '?')} · 出口: {d.get('egress', '?')}",
    f"构建: plugin v{b.get('pluginVersion', '?')} commit={b.get('commit', '?')}",
    f"总览: passed={o.get('passed')} drift={o.get('drift')} probes={o.get('probesPassed')}/{o.get('probesTotal')}",
]
if d.get("error"):
    lines.append(f"错误: {d['error']}")
for p in d.get("probes") or []:
    if not p.get("passed"):
        lines.append(f"失败探针: {p.get('id')} (requests={p.get('requests')})")
        for a in p.get("assertions") or []:
            if not a.get("ok"):
                lines.append(f"  - {a.get('name')}: {a.get('detail')}")
    if p.get("drift"):
        lines.append(f"漂移探针: {p.get('id')}")
        for item in p.get("driftDetails") or []:
            lines.append(f"  - {item}")
lines.append("处置: 失败不重试；核对证据后按 scripts/google-canary.README.md 处理（契约漂移 = 重新录制 + 人工审核 + 更新断言）。")
print("\n".join(lines))
PY
  if [ "$verdict" = "fail" ]; then
    "$NOTIFY" "$(cat "$body_file")" "Google canary 失败" "❌ 告警"
    notify_rc=$?
  else
    "$NOTIFY" "$(cat "$body_file")" "Google canary 契约漂移" "⚠️ 漂移"
    notify_rc=$?
  fi
  echo "[canary-daily] $(stamp) notify exit=$notify_rc title=$( [ "$verdict" = fail ] && echo '❌ 告警-Google canary 失败' || echo '⚠️ 漂移-Google canary 契约漂移' )"
fi

if [ "$verdict" = "fail" ]; then
  exit 1
fi
exit 0
