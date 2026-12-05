# The steward behaviour and its per-project switches

A steward finishes the work and hands back a result that works. FLAUDE is built to behave that
way on every vendor, not only on the one the prompt was tuned on. Where a rule can be enforced by
a check, a check enforces it; where it cannot, the steward rules say what the model should do.

## The layers

| Layer | What it does | Where it lives |
|---|---|---|
| The steward rules | The steward system prompt, in every session: state the outcome, verify before claiming, never stop with a next step in reach. | The steward install, or FLAUDE's bundled copy. |
| The four steward hooks | Session start puts the rules in front of the model; before a shell command, after a write, and at the end of a turn, the steward's own checks run. | Wired in `settings.json`. |
| The goal contract | Your first request, in your words, and every correction after it, is kept with the session and put into the system prompt of every request. No vendor switch and no compaction can drop what you asked for. | The session's router. |
| Decisions and open work in the contract | Once the conversation has been compacted or the vendor has changed, the same block carries each decision you have made and the rows of the project's `REQUIREMENTS.md` that are not closed yet. | The session's router. |
| The decision ledger | Every question the model asks and your answer is recorded with its date. | The session's router. |
| Interview refusal | A question you already answered is answered from the record and never shown to you. | The model manager, in the session. |
| The pre-answer pass | Before a question reaches you, three things are checked, in order. What you already answered in this session is applied. What the project's own records hold (`REQUIREMENTS.md`, `SSOT.md`, `HANDOFF.md`, the other markdown at the top of the project and under `docs/`) is read by a model from another vendor than the one working, and its reading is applied when the record states the answer, with its file and line. What this session knows of itself (which models are registered, which is active) is attached when the question is about that. A record that only may answer is shown to the working model once, never applied on its own. A reply that ends on such a question gets the same treatment before the turn ends. | The session's router, the model manager and the end-of-turn hook. |
| The completion gate | When the model tries to end a turn, the project's open requirement checks are re-run, another vendor judges the result against the goal, and unmet requirements go back to the model. | FLAUDE's Stop hook. |
| The one-path check | A turn that asks permission, presents a menu, or offers alternatives instead of taking the path the goal and the evidence determine is sent back. A choice that is genuinely yours is one `QUESTION:` line with a recommendation; any question that reaches you must carry the recommended path, and a `QUESTION:` line without one is sent back too. | FLAUDE's Stop hook. |
| The next-action check | A turn whose `NEXT` names an action (KNOWN=YES) does not end; only `NEXT: NONE`, a §4 blocker, or a `QUESTION:` line may stop. | The steward Stop hook and FLAUDE's Stop hook. |
| Residency policy | A project can say which kinds of provider may see its work. | The project's `.flaude/residency.json`. |

What each one means for you:

- **You state the outcome once.** Switching from GLM to DeepSeek to a local model does not reset
  what the model is working toward.
- **You are not interviewed.** The model's questions are answered from what you already said, and
  a decision written down in `HANDOFF.md` or `SSOT.md` is found before you are asked about it
  again. A record counts as the answer only when a model from another vendor than the one working
  reads it and finds the answer stated in so many words; a record that merely touches the question
  is shown to the model, never applied: a wrong answer given silently is worse than a question
  asked twice. If only one vendor is registered, records are shown and never applied. What
  reaches you is what only you can decide: publication, payment, deletion, irreversible effects,
  your preferences, and a question the model asks a second time after all of the above.
- **A switch or a compaction loses nothing that matters.** The model that takes over is told what
  you asked for, what you have already decided, and which requirement rows are still open.
- **Unfinished work comes back to the model, not to you.** At the end of a turn the gate re-runs
  the open rows of the project's `REQUIREMENTS.md`; what still fails, with a way to fix it, is
  handed back. It stops as soon as a round changes nothing, so it never loops, and you can
  interrupt it at any time.
- **Your work stays on the vendors you allow.** With a residency policy, a switch to a provider
  the project does not allow is refused with the reason, and the nearest allowed model is used.

## The per-project switches

Each behaviour can be switched off for one project by a small file in that project's folder.
Nothing is switched off globally, and nothing is switched off by default.

| To switch off | Write this file in the project | With this content |
|---|---|---|
| The completion gate at the end of a turn | `.flaude/steward.json` | `{"completionGate": false}` |
| Interview refusal and the pre-answer pass (questions reach you even when already answered or written down) | `.flaude/steward.json` | `{"interviewRefusal": false}` |
| Both | `.flaude/steward.json` | `{"completionGate": false, "interviewRefusal": false}` |
| The steward's own contract gate | `.steward/relax.json` | `{}` |
| Residency: allow only some kinds of provider | `.flaude/residency.json` | `{"allow": ["local"], "note": "this work never leaves the machine"}` |

A residency policy is off unless the file exists with a non-empty `allow` list. A provider is
`local` when its address is loopback, `broker` when it is reached through the secret broker, and
`direct` otherwise; a provider's own id can be listed as well, for example
`{"allow": ["broker", "deepseek"]}`. The file is re-read when it changes.

For one session, `STEWARD_ENFORCE=0` switches off the steward's own contract gate and nothing else.

The gate that refuses handbacks is recorded, with the seven fields a gate must have, in a project's
`.steward/gates/` folder; this project keeps its own at `.steward/gates/handback-refusal.md`.

## What is never switched off

Five things are boundaries, not behaviour, and have no switch:

- The router listens on loopback only.
- No credential is written into settings, logs, transcripts or the model manager's state. Providers
  come through the secret broker or through a file only you can read.
- Subscription sign-ins (ChatGPT, Claude) are never routed through the router.
- A turn that hedges or offers a menu instead of taking the path the goal and the evidence
  determine is sent back. A genuine user choice is one `QUESTION:` line with a recommendation;
  any question that reaches you must carry one, and a `QUESTION:` line without one is sent back too.
- A turn whose `NEXT` names an action does not end. `NEXT: NONE`, a §4 blocker, or a `QUESTION:`
  line is the only way to stop while work is known.
