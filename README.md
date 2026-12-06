# FLAUDE

<img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/flaude-splash.png" alt="FLAUDE — Founders Edition: two black cats under a neon rainbow prism" width="320">

**One harness, one identity, every vendor.** Built in a garage in Brown County, Indiana, because
switching models shouldn't mean switching tools, re-reading your own project to a stranger, or
signing up for another subscription treadmill.

FLAUDE is a Claude Code harness that stays *you* while the model underneath changes. Mid-session.
No restart. DeepSeek, Z.AI's GLM, OpenAI, Ollama, or a GGUF file sitting on your own disk — the
conversation, the goal you stated, and the work already done all survive the swap.

Listen instead of reading: [the README, narrated in 3 min 38 s](https://theworkingcopy.floydslabs.com/flaude-harness/audio.html).

<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/screens/01-model-manager.png" alt="The model manager listing models with provider, protocol, window, grade and auth" width="900">
</p>

## Verified, not claimed

Three real sessions, captured as they ran: macOS on Apple silicon, Debian in a container, and
Windows Server 2025 on GitHub's runner. Each image is that machine's own `flaude-admin doctor`
output.

<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/macos.png" alt="flaude-admin doctor on macOS 27.3 arm64: all checks passed" width="900">
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/linux.png" alt="flaude-admin doctor on Debian GNU/Linux 12 aarch64: all checks passed" width="900">
</p>
<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/windows.png" alt="flaude-admin doctor on Windows Server 2025 build 26100: all checks passed" width="900">
</p>

## What it is, without the marketing department

Claude Code is a great front door. It is also a front door with one key. FLAUDE keeps the door and
replaces the lock.

The model manager lives inside the harness. It adds a provider by address, adds a local model by
path, tests it step by step, and grades it **before** you trust it with your afternoon. The grade
is not a vibe — it's tool calls in one step, tool calls in sequence, streaming, obedience,
structured output and recall at depth, run for real and stamped with how long ago it was measured.

```
  MODEL                                PROVIDER   PROTOCOL   WINDOW        GRADE   SOURCE   AUTH
  ollama/chimera-beta-local:latest     ollama     ollama     catalog 66K   A 21h   local    none
  deepseek/deepseek-flash              deepseek   anthropic  unknown       A 21h   cloud    broker lease (claude → deepseek)
* openai/gpt-6.2-sol                  openai     openai     catalog 1050K A 21h   cloud    broker lease (claudx → openai)
```

`*` is what new sessions start on. Switch a live session with `flaude-admin use <model>`.

## The part we actually care about: it doesn't hand you a menu

Every session gets the steward system prompt, and the four steward hooks are wired in. FLAUDE adds
its own behaviour on top: the goal you stated is carried across vendor switches, questions you
already answered don't come back, and a turn that would hand back unfinished work gets continued.
The full behaviour is in [docs/reference/steward.md](docs/reference/steward.md).

That is not a paragraph asking the model nicely. It is a stop-hook check, and it says no:

<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/screens/03-steward.png" alt="The stop hook returning decision block for a menu and for a known next action" width="900">
</p>

A hedged offer is refused. A "would you like me to…" is refused. A turn that tries to end while the
next action is known is refused. A question that reaches you without a recommended path is refused.
What survives is a recommendation and the work already done — which is the only honest thing a tool
can hand back at 2:47 AM.

## Install

You need **Node.js 22 or newer** and **Claude Code** (`claude` on PATH). That's the list.

With npm, on any platform:

```sh
npm i -g flaude-harness
```

Or from a clone or a release folder, on macOS and Ubuntu:

```sh
sh install.sh
```

Windows PowerShell 5.1 or PowerShell 7, in that folder:

```powershell
.\install.ps1
```

If your script policy stops `install.ps1`, run `install.cmd` instead: it runs the same commands and
is not a script, so no policy applies.

The installer looks at the machine first and **prints what it found**: Node, Claude Code, a steward
install, broker credentials (their presence only — that file is never read), Ollama and the local
model servers, the usual model folders, and the other harnesses on the machine (read-only; FLAUDE
never changes them). Then it installs without asking a single question, and if something needed is
missing it stops with a plain reason instead of a stack trace.

Start it:

```sh
flaude
```

Check the whole stack without changing anything:

```sh
flaude-admin doctor
```

<p align="center">
  <img src="https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/screens/02-doctor.png" alt="flaude-admin doctor reporting every check ok and All checks passed" width="900">
</p>

## What you get

| Piece | What it does |
|---|---|
| `flaude` | Starts Claude Code in FLAUDE's own configuration, with a router for this session on loopback. |
| The router | Sends each request to the session's current model, translated when the vendor does not speak Claude Code's protocol. A vendor that fails is replaced by the next one in your chain. |
| `/models` | The picker: browse, see status and context, switch now. |
| `/models add` | Add a provider by address or a local model by path, test it step by step, grade it, save it. |
| `flaude-admin` | The command line for all of it: `list`, `use`, `add`, `test`, `certify`, `doctor`, `log`, `cost`, `export`, `import`. |
| Local models | GGUF files and MLX folders are found and read from their own metadata; a model is served on demand and stopped when you switch away. |

It runs on macOS, Ubuntu and Windows PowerShell. The installer, the launcher, the paths, the router
and these documents contain no macOS-only assumption.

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

## Tests

165 of them, and the Stop hook is exercised with real payloads rather than described: a hedge is
blocked, a known `NEXT` is blocked, a question without a recommendation is blocked, `NEXT: NONE` is
allowed. On this machine macOS is green, Ubuntu 24.04.5 and Debian are green, and the installer runs
end to end on all three.

```sh
npm install && npm run build && npm test
```

## Documentation

- [Install, update, roll back, uninstall](docs/reference/install.md)
- [Validate on Windows (R153–R155)](docs/reference/windows-validation.md)
- [Models: switch, add, serve, grade](docs/reference/models.md)
- [The steward behaviour and its per-project switches](docs/reference/steward.md)
- [Operations: layout, logs, recovery, security](docs/reference/operations.md)

---

Two black cats run QA here. Bella (Senior Quality Assurance, Rubenesque, walks on keyboards) and
Bowser (Technical Director, skinny, monitors routers) approved the parts they could sit on.

Because existing solutions pissed us off. That's the whole roadmap.
