# FLAUDE 1.0.5

Released 2026-12-06. A feature release on 1.0.4.

## Adding a provider is now one word

```sh
flaude-admin add openai
```

It knows the address and the protocol, asks for the key only if one is needed, and lists the models
the endpoint returns so you choose from what is actually there instead of typing an id.

- `flaude-admin add` with no arguments opens a prompt: pick a provider, paste a key (not echoed),
  choose models from the list.
- `flaude-admin add --list` prints the known providers: openai, anthropic, deepseek, groq, mistral,
  openrouter, together, xai, gemini, plus the local servers ollama, lmstudio and llamacpp.
- Local presets ask for no key.
- After registering, it prints the next command with the first model already filled in:
  `flaude-admin test <provider>/<model>`.

The old flag form is unchanged, and everything interactive is skipped when the output is a pipe,
`--json` is set, or `CI` is present — scripts and CI behave exactly as they did in 1.0.4.

## Also in this release

- The wiki source, manifest and sync job (`docs/wiki/`, `scripts/sync_wiki.py`).
- `npm publish` runs from CI on a published release, so a release here is a release on npm.

## Install

```sh
npm i -g flaude-harness@1.0.5
```
