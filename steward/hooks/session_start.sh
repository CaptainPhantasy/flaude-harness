#!/bin/sh
# steward SessionStart wrapper. Never blocks.
set -u
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd -P) || exit 0
[ -f "$HERE/session_start.py" ] || exit 0
PY=""
for candidate in "$(command -v python3 2>/dev/null || true)" \
                 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  [ -n "$candidate" ] || continue
  if command -v "$candidate" >/dev/null 2>&1; then PY=$(command -v "$candidate"); break; fi
done
if [ -z "$PY" ]; then
  exit 0
fi
exec "$PY" -I "$HERE/session_start.py"
