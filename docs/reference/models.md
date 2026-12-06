# Models: switch, add, serve, grade

Every FLAUDE session talks to one router, on loopback, that belongs to that session. The router
sends each request to the session's current model. Which vendor answers is your choice, and you
can change it while the session is running.

Models are kept in a registry: the file `registry.json` in the state folder. `flaude-admin list`
shows it; `*` marks the model new sessions start on.

```text
  MODEL                                      PROVIDER  PROTOCOL  WINDOW          GRADE  SOURCE  AUTH
* openai/gpt-6.2-sol                         openai    openai    catalog 1050K   A      -       broker lease (claudx → openai)
  deepseek/deepseek-flash                    deepseek  anthropic unknown         A      -       broker lease (claude → deepseek)
  ollama/chimera-beta-local:latest           ollama    ollama    measured 262K   B      local   none
```

A window is `measured` when it comes from the model's own metadata or from what the vendor
accepted, `catalog` when it was supplied by hand, and `unknown` when nothing established it. A
number is never invented.

## Switching

Three ways, all taking effect on the next request, with no restart:

| Way | How |
|---|---|
| In the session | `/models`, then pick. |
| From another terminal | `flaude-admin use <model>`. It applies to the running session and to new sessions. |
| Claude Code's own `/model` | Works too: when the harness changes the model it asks for, FLAUDE follows. |

Before you switch, you can see what it costs:

```sh
flaude-admin use deepseek/deepseek-flash --dry-run
```

It prints how large the last request was (the new vendor reprocesses all of it, uncached) and
whether the conversation fits the target's window. If it does not fit, the router sends a
smaller view: the oldest tool results are trimmed first, your own session history is never
changed, and switching back to a larger vendor restores everything.

## Adding a provider

The shortest way is a known provider by name. It knows the address and the protocol, asks for the
key if one is needed, and lists the models the endpoint offers:

```sh
flaude-admin add openai
```

`flaude-admin add` with nothing after it opens the same flow as a prompt: pick a provider, paste a
key (it is not echoed), choose from the models the endpoint returns. `flaude-admin add --list`
prints every known provider.

Known: openai, anthropic, deepseek, groq, mistral, openrouter, together, xai, gemini, and the local
servers ollama, lmstudio and llamacpp — local ones need no key.

Everything below is the same operation with the answers spelled out, for scripts and sessions
without a terminal. In the session with `/models add`, or from the terminal:

```sh
flaude-admin add --id <provider> --url <address> --model <model> [--model <model>…] \\
  [--protocol anthropic|openai|ollama] [--context <tokens>] [--alias <name>] [--name <label>]
```

The protocol is detected from the address when it can be; say it when it cannot. Authentication
is chosen with one of three options:

**Through the secret broker** (the default way on this fleet). Short-lived leases; nothing long-lived
is ever written to disk:

```sh
flaude-admin add --id deepseek --url http://secretbroker/proxy/deepseek/anthropic \\
  --protocol anthropic --broker deepseek --consumer claude --model deepseek-flash
```

**With a key of your own.** The key goes from standard input into a file only you can read; it is
never an argument, never printed, and its fingerprint is registered so the router can recognise
and strip it if it ever appears in a conversation:

```sh
printf '%s' "$ZAI_KEY" | flaude-admin key zai
flaude-admin add --id zai --url https://api.z.ai/api/anthropic --protocol anthropic --key \\
  --model glm-5.4
```

**With none**, for a local server:

```sh
flaude-admin add --id lmstudio --url http://127.0.0.1:1234/v1 --protocol openai --none \\
  --model <the name the server lists> --context 32768
```

Two rules hold for every provider. Subscription sign-ins (ChatGPT, Claude) are never routed
through the router: they are not API entitlement. And every upstream request carries only its own
vendor's credential.

## Local models

FLAUDE finds models in three forms and reads from each what it is: a GGUF file's architecture,
context length, parameter count and quantisation from its header; an MLX folder's precision and
window from its configuration; and Ollama's store through its own API.

```sh
flaude-admin scan                      # the saved folders, or the usual ones
flaude-admin scan /path/to/models      # any folder or file
flaude-admin roots add /path/to/models # remember a folder for later scans
```

Every entry is labelled `local`, or `cloud` when it is served by Ollama's cloud. Copies of one
file in several places are listed once. Files under 100 MB, vocabulary-only files and incomplete
downloads are skipped, each with the reason (for an incomplete file: how many bytes the tensor
table still needs).

A GGUF or MLX entry is served when you ask for it and stopped when you switch away or the last
session using it ends:

```sh
flaude-admin serve local-gguf/floyd-slm-v3-floyd-plus-locoremind-f16 --context 65536
flaude-admin use local-floyd-slm-v3-floyd-plus-locoremind-f16/…
flaude-admin stop local-gguf/floyd-slm-v3-floyd-plus-locoremind-f16
```

Serving a GGUF file needs `llama-server` (llama.cpp) on PATH, or `FLAUDE_LLAMA_SERVER` pointing
to it. Serving an MLX folder needs `mlx_lm.server` (`pip install mlx-lm`) or `FLAUDE_MLX_SERVER`,
and runs on Apple Silicon Macs only; on other machines serve a GGUF copy of the model. The server
is started on loopback, with the context size you gave, and FLAUDE stops only a process it has
proved it started.

## Grading a model

An endpoint that answers is not yet a model that can do agentic work. Before you rely on one:

```sh
flaude-admin test <model>       # or every model, with no argument
```

It sends real tasks through the router, on the path Claude Code uses, and reports each step:
completion, obedience, structured output (one JSON object with the right keys and types), recall at
depth (a key planted about 6,000 tokens above the question that asks for it), a single tool call,
stream integrity, finishing after a tool result, self-correction after a failing command, parallel
tool calls, and a two-step tool task whose second call is built from the first call's result.

| Grade | Meaning |
|---|---|
| A | Full agentic coding. |
| B | Works with repair: it calls tools, but one step needed help. |
| C | Chat only. It stays selectable, and failover stands behind it. |

A grade is a measurement with a date. `flaude-admin list` shows how old it is beside the grade, and
so does `/models`. A cloud model is measured again when its result is older than seven days. That
runs in the background the next time a session starts, one model at a time, and `flaude-admin log`
records it. A local model is never loaded in the background, where it would take memory and speed
from the session you just started: measure it yourself when it suits you.

```sh
flaude-admin certify --stale        # measure what is due now
flaude-admin certify --every 3      # measure again after 3 days
flaude-admin certify --every 0      # never in the background
```

## What the router does for you

- **Speaks each vendor's protocol.** Anthropic-shaped vendors are passed through untouched;
  OpenAI-shaped ones (chat completions, the Responses API) and Ollama's own API are translated.
- **Learns what a vendor needs**, once per model: which token field it takes, which API, whether it
  requires thinking blocks. Later sessions start from what was learned.
- **Repairs tool arguments** the model got wrong (fences, prose around JSON, truncation), and
  never guesses: what cannot be made valid returns to the model as an error.
- **Fails over.** A vendor that rate-limits, errors or does not answer is replaced by the next
  model in your chain; three failures in a row open a circuit for a minute. Your chosen model
  stays chosen. `flaude-admin log` shows every switch.
- **Never ends a turn on a broken stream.** A reply the vendor did not finish, or one that came
  back empty, is retried before you see it.
- **Keeps secrets in.** Everything leaving the machine is scanned for keys and registered
  fingerprints, and a match is redacted before it goes.

## Between machines

```sh
flaude-admin export --out flaude-models.json
flaude-admin import flaude-models.json
```

Providers, models, grades and prices move, and so do the goal and the decisions of your ten most
recent sessions. Credentials never do: each machine gets its own. A new session in a project
starts with the decisions earlier sessions in that project recorded, on either machine, so a
question you answered once is not asked again there; a session in another project starts with
nothing of the kind.
