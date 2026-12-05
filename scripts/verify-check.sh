#!/usr/bin/env bash
# Fail unless the last verification passed and the source still matches its stamp.
#
#   ./scripts/verify-check.sh
set -Eeuo pipefail
IFS=$'\n\t'
export LC_ALL=C TZ=UTC
export PYTHONDONTWRITEBYTECODE=1

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
STAMP="$HERE/docs/evidence/verify/last.json"
MANIFEST="$HERE/docs/evidence/verify/last.manifest.json"

if [ ! -f "$STAMP" ]; then
  printf 'FAIL no verification stamp; run scripts/verify.sh\n' >&2
  exit 2
fi
if [ ! -f "$MANIFEST" ]; then
  printf 'FAIL no verification manifest; run scripts/verify.sh\n' >&2
  exit 2
fi

check_layout() {
  local rc=0
  [ -f "$HERE/docs/FLAUDE_SSOT.md" ] || { echo "FAIL missing docs/FLAUDE_SSOT.md"; rc=1; }
  [ -f "$HERE/REQUIREMENTS.md" ] || { echo "FAIL missing REQUIREMENTS.md"; rc=1; }
  if [ ! -L "$HERE/SSOT.md" ] || [ "$(readlink "$HERE/SSOT.md")" != "docs/FLAUDE_SSOT.md" ]; then
    echo "FAIL SSOT.md is not the expected symlink to docs/FLAUDE_SSOT.md"
    rc=1
  fi
  return "$rc"
}

check_layout || exit 1
python3 -I "$HERE/scripts/gates.py" || { echo "FAIL the steward gates do not pass"; exit 1; }

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
python3 "$HERE/scripts/source_manifest.py" > "$TMP"

python3 - "$STAMP" "$MANIFEST" "$TMP" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    stamp = json.load(handle)
with open(sys.argv[2], encoding="utf-8") as handle:
    manifest = json.load(handle)
with open(sys.argv[3], encoding="utf-8") as handle:
    current = json.load(handle)

if stamp.get("status") != "pass":
    print(f"FAIL the last verification did not pass (status={stamp.get('status')}); run scripts/verify.sh")
    raise SystemExit(1)

if stamp.get("source_sha256") != current.get("sha256"):
    old = manifest.get("files", {})
    new = current.get("files", {})
    added = sorted(set(new) - set(old))
    removed = sorted(set(old) - set(new))
    changed = sorted(path for path in old.keys() & new.keys() if old[path] != new[path])
    print("FAIL the source changed since the last verification:")
    for path in added:
        print(f"  added    {path}")
    for path in removed:
        print(f"  removed  {path}")
    for path in changed:
        print(f"  changed  {path}")
    print("run scripts/verify.sh again")
    raise SystemExit(1)

print(f"OK source={current['sha256']} verified={stamp.get('finished_at')} tests_pass={stamp.get('tests_pass')}")
PY
