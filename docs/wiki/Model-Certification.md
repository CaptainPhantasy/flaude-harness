# Model certification

A model is graded before you trust it with an afternoon. The grade is produced by running the model
for real, not by reading its card.

## What is measured

`flaude-admin test <model>` runs six checks against the configured endpoint:

1. **Tool calls in one step** — it calls one tool with valid arguments.
2. **Tool calls in sequence** — it calls a second tool using the first result.
3. **Streaming** — tokens arrive incrementally and the stream closes cleanly.
4. **Obedience** — it follows an instruction that constrains the answer.
5. **Structured output** — it returns the requested shape, not prose around it.
6. **Recall at depth** — it finds a fact placed well inside the context window.

Each check passes or fails. The model gets a grade, and the grade is stamped with how long ago it
was measured (`A 21h`). A measurement ages, so a stale grade is re-run rather than trusted.

## Run it

```sh
flaude-admin test                    # certify every registered model
flaude-admin test <model>            # certify one
flaude-admin certify --stale         # certify only the models whose result is due
flaude-admin certify --every 7        # re-certify cloud models after seven days; 0 turns it off
```

The launcher runs `certify --stale` in the background when a session starts, so a grade that has
gone stale is refreshed without you asking.

## Reading a grade

| Grade | Meaning |
|---|---|
| **A** | Every check passed. |
| **B** | Passed with a defect the router compensates for. |
| **C** | Failed a check the harness must repair around. |

Grade B and C models have failover armed by default, so a failing turn moves to the next model in
the chain instead of stopping.

## The table this machine measured

The README shows the table as measured on the author's machine; yours will differ:

```text
MODEL                                PROVIDER   PROTOCOL   WINDOW        GRADE   SOURCE   AUTH
ollama/chimera-beta-local:latest     ollama     ollama     catalog 66K   A 21h   local    none
deepseek/deepseek-flash              deepseek   anthropic  unknown       A 21h   cloud    broker lease (claude → deepseek)
* openai/gpt-6.2-sol                 openai     openai     catalog 1050K A 21h   cloud    broker lease (claudx → openai)
```

`WINDOW` is labelled `measured`, `catalog` or `unknown` — never guessed. `*` marks the model a new
session starts on.

## Related

- [[models]] — adding providers and local models before you certify them.
- [[Doctor-Diagnostics]] — when a provider is registered but doctor still complains.
