# Platform checks

Scripts that exercise FLAUDE where the usual test runner cannot reach.

## `pwsh-shims.ps1` — the PowerShell shims

Runs `bin/flaude.ps1` and `bin/flaude-admin.ps1` under PowerShell 7 on Linux, against a stand-in
Claude that reports what it was given. It needs Node 22 or newer at `/usr/local` and this
repository at `/work`. From the repository root, with Docker:

```sh
ND=$(mktemp -d)
docker pull -q --platform linux/amd64 node:24-bookworm-slim
docker run --rm --platform linux/amd64 -v "$ND:/out" node:24-bookworm-slim sh -c 'cp -a /usr/local/. /out/'
docker run --rm --platform linux/amd64 --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e PATH=/usr/local/bin:/usr/bin:/bin -e FLAUDE_HOME=/tmp/h -e FLAUDE_DATA_DIR=/tmp/d \
  -e STEWARD_PROMPT=0 -e FLAUDE_CLAUDE_BIN=/tmp/fake.js \
  -v "$ND:/usr/local" -v "$PWD:/work" -w /work --entrypoint pwsh \
  mcr.microsoft.com/powershell:7.4-debian-12 -NoLogo -NoProfile -File /work/tests/platform/pwsh-shims.ps1
rm -rf "$ND"
```

Expected: `flaude.ps1 exit: 7`, `base url is loopback router: True`,
`inherited OPENAI_API_KEY scrubbed: True`, `flaude-admin.ps1 exit: 0`.

On a Windows machine, run the same script in PowerShell 5.1 and in PowerShell 7 with `$PWD`
in place of `/work`. That run has not been made yet.

## `switch-spike.sh` — the mid-session switch, end to end

Starts one Claude Code session through the installed `flaude` on DeepSeek, and while its Bash
tools are still running moves it to OpenAI and then to the local Ollama model. Run it from the
repository root in a throwaway folder:

```sh
sh tests/platform/switch-spike.sh            # the current folder is used as the project
```

It prints the model's final answer, the elapsed time and one line per request with its provider.
Expected: three `switched` lines, DeepSeek, OpenAI, Ollama, each `ok`, and `DONE` from the model.
Warm the local model first or the first Ollama request takes minutes: see `docs/reference/models.md`.

## `window-probe.mjs` — the compaction threshold, from Claude Code's own log

Starts the real launcher three times against a scripted vendor (no model, no token spent), with a
model window of 65,536, of 400,000 and with none, and prints what Claude Code writes in its debug
log as `effectiveWindow`:

```sh
node tests/platform/window-probe.mjs                 # after `npm run build`; the newest native Claude Code build
node tests/platform/window-probe.mjs /path/to/claude # another build
```

Expected: `65536 -> effectiveWindow 45536`, `400000 -> 380000`, `none -> 980000`. Claude Code keeps
a 20,000-token reserve, honours the window FLAUDE gives it, and falls back to its own default when
FLAUDE has none to give.

## The whole suite on Ubuntu

`npm test` needs only Node 22 or newer. The two installer end-to-end tests also need a Claude Code
binary; where none is installed, name a stand-in with `FLAUDE_CLAUDE_BIN` (a script that answers
`--version`) and they run against it. Without either they are reported as skipped, with the reason.

```sh
printf '#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("0.0.0 (Claude Code)"); process.exit(0); }\n' > /tmp/claude-stand-in
chmod +x /tmp/claude-stand-in
FLAUDE_CLAUDE_BIN=/tmp/claude-stand-in npm test
```

On 2026-12-04 this ran 145 of 145 on Ubuntu 24.04 in a container and on macOS.
