#!/bin/sh
# Mid-session switch through the installed commands only: DeepSeek -> OpenAI -> Ollama.
# Usage: sh tests/platform/switch-spike.sh [project folder]   (needs Bash allowed; Ollama local model warm)
set -u
cd "${1:-$PWD}"
unset FLAUDE_HOME FLAUDE_DATA_DIR STEWARD_PROMPT
flaude-admin use deepseek/deepseek-flash >/dev/null 2>&1
FROM=$(date -u +%Y-%m-%dT%H:%M:%S)
(
  i=0
  while [ $i -lt 80 ]; do flaude-admin status >/dev/null 2>&1 && break; i=$((i+1)); sleep 0.5; done
  sleep 14; flaude-admin use openai/gpt-6.2-sol >/dev/null
  sleep 28; flaude-admin use ollama/chimera-beta-local:latest >/dev/null
) &
SWITCHER=$!
START=$(date +%s)
flaude -p "Do these three steps in order, one Bash call per step, and skip none: (1) run exactly: echo step-1 && sleep 20   (2) run exactly: echo step-2 && sleep 20   (3) run exactly: echo step-3.  Then reply with one line only: DONE" --allowedTools Bash < /dev/null 2>&1 | grep -v "unrecognized_model\|doesn't recognize" | tail -n 4
echo "elapsed: $(( $(date +%s) - START ))s"
wait $SWITCHER
FROM="$FROM" flaude-admin log -n 80 | FROM="$FROM" python3 -c '
import sys, json, os
frm = os.environ["FROM"].replace("Z", "")[:19]
for line in sys.stdin:
    try: e = json.loads(line)
    except Exception: continue
    if e.get("ts", "")[:19] < frm: continue
    ev = e.get("event")
    if ev == "request":
        print("REQUEST  %-9s %-30s %-5s %7dms %s" % (e.get("provider"), e.get("model"), e.get("outcome"), e.get("latencyMs", 0), "switched" if e.get("switched") else ""))
'
