# FLAUDE

FLAUDE is a Claude Code harness that is one identity across many model vendors. Inside a
running session you can move the conversation from one vendor to another (DeepSeek, Z.AI's GLM,
OpenAI, Ollama, or a model file on your own disk) without restarting, and a model manager inside
the harness adds providers and grades models before you rely on them.

It follows the steward rules. The steward system prompt is in every session, the four steward
hooks are wired, and FLAUDE adds its own steward behaviour on top of them: the goal you stated
is kept across vendor switches, questions you already answered are not asked again, and a turn
that would hand back unfinished work is continued instead. See [docs/reference/steward.md](docs/reference/steward.md).

It installs and runs on macOS, Ubuntu and Windows PowerShell. The installer, the launcher, the
paths, the router and these documents contain no macOS-only assumption.

## Install

You need Node.js 22 or newer and Claude Code (`claude` on PATH).

macOS and Ubuntu, from the folder that holds this file:

```sh
sh install.sh
```

Windows PowerShell 5.1 or PowerShell 7, in that folder:

```powershell
.\install.ps1
```

If your script policy stops `install.ps1`, run `install.cmd` instead: it runs the same commands
and is not a script.

The installer looks at the machine first and prints what it found: Node, Claude Code, a steward
install, broker credentials (their presence only; the file is never read), Ollama and the local
model servers, the usual model folders, and the other harnesses on the machine (read-only; FLAUDE
never changes them). It then installs without asking anything, and stops with a plain reason if
something needed is missing.

Start a session with:

```sh
flaude
```

The rest is in the documentation below.

## What you get

| Piece | What it does |
|---|---|
| `flaude` | Starts Claude Code in FLAUDE's own configuration, with a router for this session on loopback. |
| The router | Sends each request to the session's current model, translated when the vendor does not speak Claude Code's protocol. A vendor that fails is replaced by the next one in your chain. |
| `/models` | The picker: browse, see status and context, switch now. |
| `/models add` | Add a provider by address or a local model by path, test it step by step, grade it, save it. |
| `flaude-admin` | The command line for all of it: `list`, `use`, `add`, `test`, `certify`, `doctor`, `log`, `cost`, `export`, `import`. |
| Local models | GGUF files and MLX folders are found and read from their own metadata; a model is served on demand and stopped when you switch away. |

## Where things live

| | macOS, Ubuntu | Windows |
|---|---|---|
| Config and history | `~/.config/flaude` | `%APPDATA%\flaude` |
| The program | `~/.config/flaude/app` | `%APPDATA%\flaude\app` |
| State: models, logs, keys | `~/.config/flaude/state` | `%LOCALAPPDATA%\flaude` |
| Launcher entries | `~/.local/bin/flaude`, `~/.local/bin/flaude-admin` | `%LOCALAPPDATA%\flaude\bin\flaude.cmd`, `flaude-admin.cmd` |

The other harnesses on the machine (`claude`, `zlaude`, `dlaude`, `claudx`) are not touched.

The management commands also work without the second name: `flaude doctor`, `flaude use <model>`,
`flaude update`, `flaude rollback`, `flaude export`, `flaude import <file>`, `flaude log`, `flaude cost`,
`flaude status`, `flaude sessions`, `flaude models`. A management word followed by other words is a
prompt, not a command: `flaude log the build output` starts a session.

## Documentation

- [Install, update, roll back, uninstall](docs/reference/install.md)
- [Validate on Windows (R153–R155)](docs/reference/windows-validation.md)
- [Models: switch, add, serve, grade](docs/reference/models.md)
- [The steward behaviour and its per-project switches](docs/reference/steward.md)
- [Operations: layout, logs, recovery, security](docs/reference/operations.md)

Tests: `npm test` runs the suite, after `npm install` and `npm run build`.
