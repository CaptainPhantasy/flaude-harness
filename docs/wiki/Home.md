# FLAUDE

![FLAUDE — Founders Edition](https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/flaude-splash.png)

**One harness, one identity, every vendor.** FLAUDE is a Claude Code harness that switches the model
underneath mid-session — DeepSeek, GLM, OpenAI, Ollama, or a GGUF on your own disk — without losing
the conversation, the goal you stated, or the work already done.

## Start here

- **[[install]]** — install, update, roll back, on macOS, Ubuntu and Windows.
- **[[windows-validation]]** — what was run on Windows, and what the result was.
- **[[models]]** — add a provider, serve a local model, switch mid-session, grade a model.
- **[[steward]]** — the four hooks, what they block, and how to tune them per project.
- **[[operations]]** — where everything lives, the logs, recovery, and what never leaves the machine.

## Field guides

- **[[Model-Certification]]** — what the six certification checks are and how to run them on your own models.
- **[[Doctor-Diagnostics]]** — the checks `flaude-admin doctor` runs, and the fix for each failure.

## Fast commands

```sh
flaude                      # start a session
flaude-admin doctor         # probe the machine; changes nothing
flaude-admin list           # registered models; * marks the active one
flaude-admin use <model>    # switch a live session
flaude-admin test <model>   # certify a model before you rely on it
```

## Install

```sh
npm i -g flaude-harness
```

Or from a clone or a release folder: `sh install.sh` on macOS and Ubuntu, `.\install.ps1` on
Windows (or `install.cmd` if your script policy stops it). Node 22 or newer and Claude Code are the
whole requirement list.

## Verified on three platforms

| | |
|---|---|
| ![macOS](https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/macos.png) | ![Linux](https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/linux.png) |

![Windows](https://raw.githubusercontent.com/CaptainPhantasy/flaude-harness/main/docs/assets/proof/windows.png)
