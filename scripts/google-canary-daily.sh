#!/usr/bin/env bash
# VPS daily driver for the DualTran Google real-service canary (170 W4 / DUAA-99).
#
# Daily cron entry (UTC; 01:17 UTC = 09:17 Asia/Shanghai). NOTE: the script is
# fed to bash through process substitution, never `| bash -s` — a child inside
# node-task.sh (ssh/scp) would otherwise swallow the rest of the script from
# stdin and the pull/alert steps would silently never run.
#   17 1 * * * /usr/bin/env bash -c 'cd /root/DualTran-hosts/dualtran-obsidian && git fetch origin -q && bash <(git show origin/main:scripts/google-canary-daily.sh)' >> /root/DualTran-manage/evidence/google-canary/cron.log 2>&1
#
# What it does (one node task, serial, inside node-task.sh's lock):
#   1. export origin/main into a throwaway tree and build the canary bundle
#      (real bridge + vendored core + recorded contract fixtures, ~212 KB);
#   2. node-task.sh run <bundle> google-canary on the home node;
#   3. pull the result JSON into the evidence directory as <YYYY-MM-DD>.json;
#   4. if (and only if) that run hit the 429 circuit breaker on its very first
#      request — the home-node accelerator exit is rate-limited — run the SAME
#      bundle ONCE on the VPS with --no-proxy --ipv4 (different IP, same real
#      endpoint), archive the blocked home-node JSON under history/, and use
#      the VPS result as the evidence;
#   5. notify on failure or contract drift (success stays silent).
#
# The canary itself never retries. Manual runs / release gates can override:
#   GOOGLE_CANARY_NAME=release-0.16.1-2026-12-25   (evidence file name)
#   GOOGLE_CANARY_TAG=google-canary-release-0.16.1
#   GOOGLE_CANARY_BUNDLE=<prebuilt.cjs> GOOGLE_CANARY_COMMIT=<sha>   (skip build)
#   GOOGLE_CANARY_EVIDENCE_DIR=/path/to/dir
#   GOOGLE_CANARY_NO_FALLBACK=1                     (never use the VPS fallback)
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
sha=""
VERDICT=""
echo "[canary-daily] $(stamp) start date=$day name=$name"

# Write a failed evidence document when the run could not produce one (build
# failure, node unreachable, ...) so the failure alert path stays uniform.
write_failure_evidence() {
  python3 - "$dest" "$day" "$sha" "$1" "$EVIDENCE_DIR/$name.node.log" <<'PY'
import json, sys
dest, day, sha, reason, log = sys.argv[1:6]
try:
    tail = open(log, "r", errors="replace").read()[-1200:]
except OSError:
    tail = ""
doc = {
    "formatVersion": 1,
    "kind": "dualtran-google-canary",
    "date": day,
    "node": "WIN-V2O520NNITN (Windows 10, ssh dual-home)",
    "build": {"commit": sha or "unknown"},
    "overall": {"passed": False, "drift": False, "probesPassed": 0, "probesTotal": 3},
    "probes": [],
    "error": reason,
    "nodeLogTail": tail,
}
with open(dest, "w", encoding="utf-8") as fh:
    json.dump(doc, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY
}

# Read the verdict from the evidence JSON: ok | drift | fail | rate-limited.
# rate-limited = the 429 circuit breaker let exactly one request leave (the
# home-node accelerator exit is blocked). It is the only case that may use the
# VPS direct fallback below.
verdict_of() {
  VERDICT="$(python3 - "$dest" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    print("fail")
    raise SystemExit(0)
o = d.get("overall") or {}
probes = d.get("probes") or []
calls = [c for p in probes for c in (p.get("calls") or [])]
live = [c for c in calls if not c.get("shortCircuited")]
rate_limited = (
    len(calls) > 0
    and len(live) == 1
    and all(c.get("status") == 429 for c in calls)
)
if not o.get("passed"):
    print("rate-limited" if rate_limited else "fail")
elif o.get("drift") or (d.get("contract") or {}).get("drift"):
    print("drift")
else:
    print("ok")
PY
)"
  echo "[canary-daily] $(stamp) verdict=$VERDICT evidence=$dest"
}

# One VPS direct fallback for a 429-blocked home-node exit. The home node
# reaches Google only through the user's local accelerator (a shared exit IP);
# a 429 there says nothing about the endpoint or the plugin. The VPS has a
# different IP and reaches translate.googleapis.com directly, so the same
# bundle runs ONCE with --no-proxy. Only the rate-limited signature triggers
# it — assertion failures, drift and missing evidence never do. The blocked
# home-node evidence stays under history/.
run_vps_fallback() {
  local archive="$EVIDENCE_DIR/history/$name-home-node-429.json"
  mkdir -p "$EVIDENCE_DIR/history"
  mv -f "$dest" "$archive"
  echo "[canary-daily] $(stamp) home-node exit rate-limited (HTTP 429); archived -> $archive; running one VPS direct fallback"
  local vps_out="$work/vps-google-canary.json"
  local vps_label="VPS $(hostname) (direct egress fallback; home-node proxy exit returned HTTP 429)"
  DUALTRAN_CANARY_COMMIT="$sha" "$NODE_BIN" "$bundle" --no-proxy --ipv4 --out "$vps_out" --node-label "$vps_label" 2>&1 | tee -a "$node_log"
  local rc=${PIPESTATUS[0]}
  echo "[canary-daily] $(stamp) vps fallback exit=$rc"
  if [ -s "$vps_out" ]; then
    mv -f "$vps_out" "$dest"
    echo "[canary-daily] $(stamp) evidence=$dest (VPS direct fallback)"
  else
    echo "[canary-daily] $(stamp) VPS fallback produced no JSON; restoring the home-node evidence"
    mv -f "$archive" "$dest"
  fi
}

# Read the verdict from the evidence JSON and send one notify.sh message for
# fail / rate-limited / drift. Success stays silent.
notify_from_evidence() {
  verdict_of
  if [ "$VERDICT" = "ok" ]; then
    return 0
  fi
  local body_file notify_rc
  body_file="$work/notify.txt"
  python3 - "$dest" "$VERDICT" "$dest" <<'PY' >"$body_file"
import json, sys
path, verdict, shown = sys.argv[1:4]
try:
    d = json.load(open(path, encoding="utf-8"))
except Exception as exc:
    print(f"DualTran Google 真实 canary — 结果文件无法解析：{path}\n{exc}")
    raise SystemExit(0)
o = d.get("overall") or {}
b = d.get("build") or {}
head = "契约漂移" if verdict == "drift" else "失败"
lines = [
    f"DualTran Google 真实 canary — {head}（{d.get('date', '?')}）",
    f"证据: {shown}",
    f"节点: {d.get('node', '?')} · 出口: {d.get('egress', '?')}",
    f"构建: plugin v{b.get('pluginVersion', '?')} commit={b.get('commit', '?')}",
    f"总览: passed={o.get('passed')} drift={o.get('drift')} probes={o.get('probesPassed')}/{o.get('probesTotal')} networkRequests={o.get('networkRequests', '?')}",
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
        for item in (p.get("driftDetails") or [])[:6]:
            lines.append(f"  - {item}")
lines.append("处置: 失败不重试；核对证据后按 scripts/google-canary.README.md 处理（契约漂移 = 重新录制 + 人工审核 + 更新断言）。")
print("\n".join(lines))
PY
  if [ "$VERDICT" = "fail" ] || [ "$VERDICT" = "rate-limited" ]; then
    "$NOTIFY" "$(cat "$body_file")" "Google canary 失败" "❌ 告警"
    notify_rc=$?
    echo "[canary-daily] $(stamp) notify exit=$notify_rc title=❌ 告警-Google canary 失败"
  else
    "$NOTIFY" "$(cat "$body_file")" "Google canary 契约漂移" "⚠️ 漂移"
    notify_rc=$?
    echo "[canary-daily] $(stamp) notify exit=$notify_rc title=⚠️ 漂移-Google canary 契约漂移"
  fi
  return 0
}

if [ -n "${GOOGLE_CANARY_BUNDLE:-}" ]; then
  bundle="$GOOGLE_CANARY_BUNDLE"
  sha="${GOOGLE_CANARY_COMMIT:-external-bundle}"
  if [ ! -f "$bundle" ]; then
    echo "[canary-daily] bundle not found: $bundle"
    write_failure_evidence "canary bundle not found: $bundle"
    notify_from_evidence
    exit 1
  fi
else
  if ! git -C "$REPO" fetch origin -q; then
    echo "[canary-daily] git fetch failed in $REPO"
    write_failure_evidence "git fetch failed in $REPO"
    notify_from_evidence
    exit 1
  fi
  sha="$(git -C "$REPO" rev-parse origin/main)"
  if ! git -C "$REPO" archive origin/main | tar -x -C "$work"; then
    echo "[canary-daily] git archive origin/main failed"
    write_failure_evidence "git archive origin/main failed"
    notify_from_evidence
    exit 1
  fi
  # Resolve `dualtran` from the archive's own vendor/dualtran-core.tgz — never
  # from $REPO/node_modules. That shared install is mutable and once held a
  # pre-batch core, so the daily canary tested the old gtx transport and
  # flagged the translate_a/t contract as "drift". Symlink every other
  # dependency from the shared install.
  if [ ! -f "$work/vendor/dualtran-core.tgz" ]; then
    echo "[canary-daily] archive has no vendor/dualtran-core.tgz"
    write_failure_evidence "archive has no vendor/dualtran-core.tgz (commit $sha)"
    notify_from_evidence
    exit 1
  fi
  mkdir -p "$work/node_modules/dualtran"
  for entry in "$REPO"/node_modules/*; do
    name="$(basename "$entry")"
    [ "$name" = "dualtran" ] && continue
    ln -s "$entry" "$work/node_modules/$name"
  done
  if [ -d "$REPO/node_modules/.bin" ]; then
    ln -s "$REPO/node_modules/.bin" "$work/node_modules/.bin"
  fi
  if ! tar -xzf "$work/vendor/dualtran-core.tgz" --strip-components=1 -C "$work/node_modules/dualtran"; then
    echo "[canary-daily] cannot unpack vendor/dualtran-core.tgz"
    write_failure_evidence "cannot unpack vendor/dualtran-core.tgz (commit $sha)"
    notify_from_evidence
    exit 1
  fi
  if ! "$NODE_BIN" "$work/scripts/build-google-canary.mjs" --out "$work/google-canary.cjs" --commit "$sha"; then
    echo "[canary-daily] canary bundle build failed"
    write_failure_evidence "canary bundle build failed (commit $sha)"
    notify_from_evidence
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
DUALTRAN_TASK="$tag" NODE_TASK_WAIT="${NODE_TASK_WAIT:-300}" "$NODE_TASK" run "$bundle" google-canary </dev/null 2>&1 | tee "$node_log"
run_rc=${PIPESTATUS[0]}
echo "[canary-daily] $(stamp) node-task exit=$run_rc tag=$tag"

pulled="$work/google-canary.json"
if "$NODE_TASK" pull "C:/DualTran-node/out/$tag/google-canary.json" "$pulled" </dev/null >/dev/null 2>&1 && [ -s "$pulled" ]; then
  mv -f "$pulled" "$dest"
  echo "[canary-daily] $(stamp) evidence=$dest"
else
  echo "[canary-daily] $(stamp) no result JSON pulled (node-task exit=$run_rc); writing failure evidence"
  write_failure_evidence "no result JSON from home node (node-task exit $run_rc)"
fi

# A 429-blocked home-node exit gets one VPS direct run (see run_vps_fallback).
# The fallback verdict replaces the alert decision; success stays silent.
verdict_of
if [ "$VERDICT" = "rate-limited" ] && [ -z "${GOOGLE_CANARY_NO_FALLBACK:-}" ]; then
  run_vps_fallback
  verdict_of
fi
if [ "$VERDICT" != "ok" ]; then
  notify_from_evidence
fi

if [ "$VERDICT" = "fail" ] || [ "$VERDICT" = "rate-limited" ]; then
  exit 1
fi
exit 0
