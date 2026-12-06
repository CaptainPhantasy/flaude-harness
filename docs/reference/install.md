# Install, update, roll back, uninstall

The installer is one program for every platform. `install.sh` (macOS, Ubuntu) and `install.ps1`
or `install.cmd` (Windows) only find Node.js and hand over to it, so the steps below are the same
everywhere. It asks nothing: it looks at the machine first, prints what it found, installs, and
stops with a plain reason if something needed is missing.

## What you need

| | macOS | Ubuntu | Windows |
|---|---|---|---|
| Node.js | 22 or newer: `brew install node`, or the installer from https://nodejs.org/ | 22 or newer: https://github.com/nodesource/distributions, or the binary from https://nodejs.org/ | 22 or newer: `winget install OpenJS.NodeJS.LTS`, or the installer from https://nodejs.org/ |
| Claude Code | `claude` on PATH | `claude` on PATH | `claude` on PATH |
| Python 3 | Only for the four steward hooks; `python3` on PATH, or in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` | Only for the four steward hooks; `python3` on PATH | Only for the four steward hooks: `winget install Python.Python.3.12` |

To use a specific interpreter, set `FLAUDE_NODE` to the path of `node` (or `node.exe`).

Optional, found automatically when present: a steward install (by default `~/.local/share/steward`),
broker credentials (`~/.config/clitools/broker.env`; the installer checks that the file exists and
never reads it), Ollama at `http://127.0.0.1:11434`, `llama-server` (llama.cpp) and `mlx_lm.server`.

## Install

With npm, on any platform:

```sh
npm i -g flaude-harness
```

Or from a clone or a release folder, on macOS and Ubuntu, in the folder that holds `install.sh`:

```sh
sh install.sh
```

Windows PowerShell 5.1 or PowerShell 7, in that folder:

```powershell
.\install.ps1
```

If the script policy stops `install.ps1`, run `install.cmd` instead. It holds the same commands
and is not a script, so no policy applies to it.

To record a Windows validation run against R153–R155, follow
[windows-validation.md](windows-validation.md).

To see what would happen without changing anything:

```sh
sh install.sh --dry-run
```

To probe the machine and change nothing at all:

```sh
sh install.sh doctor
```

### What it does, in order

1. **Probes the destination** and prints it: system, Node, Claude Code and its version, Python,
   the steward install, broker credentials (present or not), Ollama and the local servers, the
   usual model folders and any saved ones, and the other harnesses (which endpoint and models each
   one uses; read-only).
2. **Stops** if Claude Code is not on PATH, or if `FLAUDE_HOME` would overlap another harness's
   folder or be a home directory. Nothing is written in that case.
3. **Places the program** in `<config>/app`. An earlier program is kept whole as `<config>/app.previous`,
   the rollback point.
4. **Wires the four steward hooks**, from the machine's steward install when there is one, otherwise
   from FLAUDE's bundled copy, which it places in `<config>/steward`.
5. **Writes `settings.json`** (readable by you only) with the hooks above and FLAUDE's own Stop and
   SessionStart hooks. Whatever else is already in the file is kept; a backup is set beside it
   first.
6. **Marks the first-run walkthrough done** in `<config>/.claude.json`, so the first `flaude` opens
   at the prompt. Nothing else is pre-decided: which projects to trust stays Claude Code's own
   question to you.
7. **Writes `CLAUDE.md`** for the harness, unless you already have one of your own there.
8. **Links your skills** from `~/.claude/skills` (a link on macOS and Ubuntu, a junction on
   Windows, a copy if a link cannot be made). The skills folder itself is not modified.
9. **Puts `flaude` and `flaude-admin` on your PATH**: `~/.local/bin`, or `%LOCALAPPDATA%\flaude\bin`
   on Windows, where it is added to the user PATH (new terminals see it). An entry of the same name
   that FLAUDE did not write is left alone and said so.
10. **Creates the state folders**, readable by you only, and **registers what it can find without
    reading a secret**: the models of a running Ollama, and DeepSeek and OpenAI through the secret
    broker when broker credentials exist. A provider already in the registry is never replaced.

### Check

```sh
flaude-admin doctor
flaude-admin list
flaude
```

`doctor` probes the whole stack and says what, if anything, needs attention.

## Update

From the folder of the new release:

```sh
sh install.sh update
```

```powershell
.\install.ps1 update
```

The program is replaced as a unit. The previous one becomes the rollback point, your models, keys,
history and settings stay, and your own additions to `settings.json` are kept. An older rollback
point is moved to quarantine, under state, not erased.

## Roll back

```sh
sh install.sh rollback
```

Returns to the previous program. The newer one goes to quarantine. Models, keys and history are
kept. There is nothing to roll back to until one update has been made.

## Uninstall

```sh
sh install.sh uninstall
```

```powershell
.\install.ps1 uninstall
```

Removes what the installer wrote, and only that, by the record it kept: the program, the rollback
point, the hooks it wired, the launcher entries, `CLAUDE.md`, the `skills` link (the link, never
your skills), and the steward copy when FLAUDE made one. In `settings.json`, FLAUDE's parts come
out and everything else stays. Nothing is erased: it all goes to a dated folder under state, in
case any of it is wanted back.

Kept on purpose: the state folder (registered models, sessions, logs) and any key in it. Remove
that folder yourself when you are sure you do not need it.

## Environment variables

| Variable | What it does |
|---|---|
| `FLAUDE_HOME` | The config folder. Default `~/.config/flaude`, or `%APPDATA%\flaude`. |
| `FLAUDE_DATA_DIR` | The state folder. Default `<config>/state`, or `%LOCALAPPDATA%\flaude`. |
| `FLAUDE_NODE` | The `node` to run the installer with. |
| `FLAUDE_CLAUDE_BIN` | The Claude Code executable, when it is not on PATH. |
| `STEWARD_ROOT` | A steward install in another place. |
| `FLAUDE_OLLAMA_URL` | Ollama's address. Default `http://127.0.0.1:11434`. Set it empty to skip Ollama. |
| `FLAUDE_LLAMA_SERVER`, `FLAUDE_MLX_SERVER` | The server programs for GGUF and MLX models, when not on PATH. |

## If something goes wrong

| What you see | What to do |
|---|---|
| "Node.js was not found", or "is installed. FLAUDE needs Node.js 22 or newer" | Install Node.js 22 or newer (table above), open a new terminal, run the installer again, or point `FLAUDE_NODE` at it. |
| "BLOCKED  Claude Code (`claude`) was not found on PATH" | Install Claude Code, or set `FLAUDE_CLAUDE_BIN` to its full path. Nothing was installed. |
| "REFUSED  FLAUDE_HOME … overlaps the 'claude' harness directory" | FLAUDE may not live inside another harness. Unset `FLAUDE_HOME`, or point it at a folder of its own. |
| "REFUSED … holds no compiled program" | You are in a source folder that was never built: run `npm install` and `npm run build` there first. |
| `flaude` is not found after installing | Open a new terminal. On Windows, check that `%LOCALAPPDATA%\flaude\bin` is on your user PATH. |
| "kept … exists and was not written by FLAUDE" | Something else on PATH is already called `flaude`. Start with `<config>/app/bin/flaude` instead. |
| "Ollama is not answering" | Start Ollama, or set `FLAUDE_OLLAMA_URL` to its address, then run the installer again. |
| No steward hooks on Windows | The four steward hooks need Python 3. FLAUDE's own hooks work without it. |
