# FLAUDE 1.0.7

Released 2026-12-06.

## The program can say which version it is

```sh
flaude-admin --version
flaude 1.0.7  (node v22.23.5, linux x64)
```

`-v` and `flaude-admin version` do the same. It reads the `package.json` beside the installed
program and prints the version, the Node version and the platform. If the manifest is missing it
says `unknown` rather than guessing.

Until now there was no way to ask: `flaude --version` belongs to Claude Code, and the control plane
had no flag of its own.

## Install

```sh
npm i -g flaude-harness@1.0.7
```
