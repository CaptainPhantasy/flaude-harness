#!/bin/sh
# steward PreToolUse(Bash) wrapper. Finds python3 without trusting PATH alone.
set -u
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd -P) || exit 0
[ -f "$HERE/pre_bash.py" ] || exit 0
PY=""
for candidate in "$(command -v python3 2>/dev/null || true)" \
                 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3; do
  [ -n "$candidate" ] || continue
  if command -v "$candidate" >/dev/null 2>&1; then PY=$(command -v "$candidate"); break; fi
done
if [ -z "$PY" ]; then
  echo "steward: python3 not found; Bash gate skipped" >&2
  exit 0
fi
exec "$PY" -I "$HERE/pre_bash.py"
