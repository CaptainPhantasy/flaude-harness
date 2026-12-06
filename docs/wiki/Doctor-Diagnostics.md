# Doctor diagnostics

`flaude-admin doctor` probes the machine and prints what it found. It changes nothing: no config is
written, no key is read, no server is started.

```sh
flaude-admin doctor
```

## The checks

| Check | What it looks at |
|---|---|
| `runtime` | Node.js version and platform |
| `claude` | Claude Code on `PATH`, or `FLAUDE_CLAUDE_BIN` |
| `steward` | the system prompt that gets appended to every session |
| `state` | the config and state folders exist and are owner-only |
| `registry` | how many models and providers are registered |
| `window` | the compaction threshold for the next session |
| `certify` | which grades are current and which are due |
| `provider` | each provider answers, or is honestly marked unavailable |
| `broker` | broker credentials present, and the broker reachable |
| `sessions` | live routers on this machine |

## Common failures and the fix

### `FAIL registry 0 model(s), 0 provider(s)`

Nothing is registered yet. Add a provider:

```sh
flaude-admin add --id my-provider --url https://host/v1 --protocol openai --model some-model --key
```

Or let FLAUDE find local models and save them:

```sh
flaude-admin scan --save
```

### `BLOCKED Claude Code (claude) was not found on PATH`

Claude Code is not installed, or not on the `PATH` this shell sees. Install it
(`npm i -g @anthropic-ai/claude-code`), or point FLAUDE at the binary:

```sh
export FLAUDE_CLAUDE_BIN=/full/path/to/claude
```

On Windows, use `where.exe claude` and set `FLAUDE_CLAUDE_BIN` to the full path.

### `broker  no credentials on this machine`

Broker-leased providers are unavailable without the broker credentials file
(`~/.config/clitools/broker.env`). Either present it, or register providers with a direct key or
with `--none` for a local server.

### `window  not set: no window is known`

The active model's context window is not established. Certify the model, or register it with a
known window (`flaude-admin add … --context N`).

### `FAIL certify 0 of N current`

The grades have aged out. Run `flaude-admin certify --stale`.

### PowerShell refuses `install.ps1`

Run `install.cmd` from the same folder. It invokes the same installation steps and is not a script,
so an execution policy does not apply.

## Related

- [[install]] — the installer and what it writes.
- [[operations]] — where the state lives and how to recover it.
- [[Model-Certification]] — producing the grades doctor reports on.
