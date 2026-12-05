#!/usr/bin/env bash
# Build, typecheck, test and gate FLAUDE, then write a stamp bound to the source bytes.
#
#   ./scripts/verify.sh
#
# The stamp is docs/evidence/verify/last.json; the manifest it is bound to is
# docs/evidence/verify/last.manifest.json. A source change invalidates the stamp.
set -Eeuo pipefail
IFS=$'\n\t'
export LC_ALL=C TZ=UTC
export PYTHONDONTWRITEBYTECODE=1

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$HERE"
OUT="$HERE/docs/evidence/verify"
STAMP="$OUT/last.json"
MANIFEST="$OUT/last.manifest.json"
LOG="$OUT/last.log"
mkdir -p "$OUT"
: > "$LOG"

STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TMP_MANIFEST="$OUT/.last.manifest.tmp.$$"
trap 'rm -f "$TMP_MANIFEST"' EXIT

write_stamp() {
  local status="$1"
  trap - EXIT
  STAMP_STATUS="$status" \
    STAMP_SHA="$SOURCE_SHA" \
    STAMP_STARTED="$STARTED" \
    STAMP_TESTS_PASS="$TESTS_PASS" \
    STAMP_TESTS_FAIL="$TESTS_FAIL" \
    STAMP_NODE="$NODE_VERSION" \
    STAMP_TSC="$TSC_VERSION" \
    python3 - "$STAMP" <<'PY'
import json
import os
import sys
from datetime import datetime, timezone

data = {
    "version": 1,
    "status": os.environ["STAMP_STATUS"],
    "source_sha256": os.environ["STAMP_SHA"],
    "started_at": os.environ["STAMP_STARTED"],
    "finished_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "node": os.environ["STAMP_NODE"],
    "tsc": os.environ["STAMP_TSC"],
    "tests_pass": int(os.environ["STAMP_TESTS_PASS"]) if os.environ["STAMP_TESTS_PASS"] else None,
    "tests_fail": int(os.environ["STAMP_TESTS_FAIL"]) if os.environ["STAMP_TESTS_FAIL"] else None,
    "log": "docs/evidence/verify/last.log",
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    json.dump(data, handle, sort_keys=True, indent=2, ensure_ascii=False)
    handle.write("\n")
PY
  rm -f "$TMP_MANIFEST"
}

run() {
  local label="$1"
  shift
  printf '\n== %s ==\n' "$label"
  "$@" 2>&1 | tee -a "$LOG"
}

check_layout() {
  local rc=0
  [ -f "$HERE/docs/FLAUDE_SSOT.md" ] || { echo "missing docs/FLAUDE_SSOT.md"; rc=1; }
  [ -f "$HERE/REQUIREMENTS.md" ] || { echo "missing REQUIREMENTS.md"; rc=1; }
  [ -f "$HERE/MegaFloyd.md" ] || { echo "missing MegaFloyd.md"; rc=1; }
  if [ ! -L "$HERE/SSOT.md" ]; then
    echo "SSOT.md is not a symlink"
    rc=1
  elif [ "$(readlink "$HERE/SSOT.md")" != "docs/FLAUDE_SSOT.md" ]; then
    echo "SSOT.md points to $(readlink "$HERE/SSOT.md"), not docs/FLAUDE_SSOT.md"
    rc=1
  fi
  return "$rc"
}

SOURCE_SHA=""
TESTS_PASS=""
TESTS_FAIL=""
NODE_VERSION="$(node --version 2>/dev/null || echo unknown)"
TSC_VERSION="$(npx tsc --version 2>/dev/null || echo unknown)"

python3 "$HERE/scripts/source_manifest.py" > "$TMP_MANIFEST"
SOURCE_SHA="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1], encoding="utf-8"))["sha256"])' "$TMP_MANIFEST")"
mv "$TMP_MANIFEST" "$MANIFEST"

trap 'write_stamp fail' EXIT

run "layout" check_layout
run "build" npm run build
run "plugin typecheck" npx tsc -p plugin --noEmit
run "tests" npm test
run "steward gates" python3 -I "$HERE/scripts/gates.py"

TESTS_PASS="$(grep -E '(^| )pass [0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+' || true)"
TESTS_FAIL="$(grep -E '(^| )fail [0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+' || true)"

write_stamp pass
printf '\nPASS source=%s tests_pass=%s stamp=%s\n' "$SOURCE_SHA" "${TESTS_PASS:-?}" "$STAMP"
