# Operations: layout, logs, recovery, security

## Layout

| | macOS, Ubuntu | Windows |
|---|---|---|
| Config folder (also Claude Code's config dir for this harness) | `~/.config/flaude` | `%APPDATA%\flaude` |
| `settings.json`, `CLAUDE.md`, `.claude.json` | in the config folder | in the config folder |
| `skills` | a link to `~/.claude/skills` | a junction to `%USERPROFILE%\.claude\skills`, or a copy |
| Program | `~/.config/flaude/app` | `%APPDATA%\flaude\app` |
| Rollback point | `~/.config/flaude/app.previous` | `%APPDATA%\flaude\app.previous` |
| Steward copy, when no steward install exists | `~/.config/flaude/steward` | `%APPDATA%\flaude\steward` |
| State | `~/.config/flaude/state` | `%LOCALAPPDATA%\flaude` |
| Launcher entries | `~/.local/bin/flaude`, `flaude-admin` | `%LOCALAPPDATA%\flaude\bin\flaude.cmd`, `flaude-admin.cmd` |

`FLAUDE_HOME` and `FLAUDE_DATA_DIR` move the first and the last of these.

## State files

| File | What it holds |
|---|---|
| `registry.json` | Providers, models, aliases and the failover chain. No credential. |
| `secrets/<provider>.key` | A direct key you gave, readable by you only. Created only if you give a key. |
| `secret-fingerprints.json` | Salted fingerprints of registered keys, so the router can recognise them. Never the keys. |
| `sessions/<session>/` | `router.json`, `router.log`, the session's goal and decision ledger. |
| `flight.jsonl` | One redacted line per request and per event: vendor, model, latency, tokens, repairs, redactions, switches. |
| `governor.json` | What each model's context window was measured to be. |
| `learned.json` | What each vendor taught FLAUDE about its API, once per model. |
| `certify.lock` | Present only while a background re-certification runs; gone when it ends. |
| `library.json` | The folders you saved as model-library roots. |
| `local-servers.json` | The local model servers FLAUDE started, and which sessions use them. |
| `active-model.json` | The model new sessions start on. |
| `install-manifest.json` | Everything the installer wrote; uninstall works only from it. |
| `quarantine/` | What update, rollback and uninstall moved aside. Nothing is erased. |

## Day to day

```sh
flaude-admin doctor            # runtime, Claude Code, steward prompt, registry, the compaction threshold, certification, credentials, broker, live sessions
flaude-admin status            # what the live session is routing to
flaude-admin sessions          # the live sessions
flaude-admin log -n 40         # the flight recorder
flaude-admin cost --days 7     # tokens and cost per day, provider and model
```

## Recovery

| Situation | What to do |
|---|---|
| A session crashed or its terminal was closed | Its leases expire on their own and a local server it left running is stopped by `flaude-admin reap`, or by the next session's start. Start again with `flaude`; `flaude --continue` returns to the conversation. |
| A vendor is failing | Nothing to do: the router fails over and records it in `flaude-admin log`. `flaude-admin status` shows which providers have an open circuit. |
| The program is broken after an update | `sh install.sh rollback` from any release folder, or `node "<config>/app/dist/src/install/cli.js" rollback`. |
| Settings were changed by hand and something broke | The installer keeps a dated backup beside `settings.json` whenever it changes that file. Re-run the installer: it rewrites only its own parts. |
| The registry is wrong | `flaude-admin list` to see it, `flaude-admin add` to correct a provider, or `flaude-admin import` from an earlier export. |
| A model misbehaves | `flaude-admin test <model>` grades it; a grade of C means chat only. Switch with `flaude-admin use <model>`. |
| A grade is out of date | Cloud models are measured again after 7 days, when a session starts. Measure one now with `flaude-admin test <model>`, change the interval with `flaude-admin certify --every <days>`. |
| Space is short | Look in `state/quarantine`: it holds every superseded program and setting. It is yours to delete when you are sure. |

## Security

- **Loopback only.** The router for each session, and every local model server FLAUDE starts, listens on `127.0.0.1`. Nothing is published to the network.
- **Owner-only files.** `settings.json`, `.claude.json` and the state folders are created readable by you alone: mode `600` and `700` on macOS and Ubuntu, an access-control list for the current user on Windows.
- **No long-lived key on disk, by default.** Providers come through the secret broker as short-lived leases that are renewed at half-life and revoked when the session ends. A key you give by hand is the exception, and it is kept in `state/secrets`, readable by you alone.
- **One credential per hop.** Each upstream request is built with only its own vendor's credential.
- **Outbound scanning.** What the conversation carries is scanned for keys before it leaves the machine, and a match is redacted.
- **The installer never reads a credential.** It checks that the broker's credential file exists, and nothing more.

## Windows notes

- The launcher entries are `.cmd` files, so PowerShell's execution policy is never in the way.
- The launcher folder is added to the user's PATH through the registry (`HKCU\Environment`), not `setx`, which would truncate a long PATH. Uninstall takes only FLAUDE's entry back out.
- A `.ps1` installer is provided for PowerShell 5.1 and 7; it uses no syntax from later versions and never calls `curl`.
- The four steward hooks run the Python bodies directly, with the interpreter found at install time; the POSIX shims cannot run from PowerShell.
- MLX models run on Apple Silicon only. On Windows, serve a GGUF copy with `llama-server`.
