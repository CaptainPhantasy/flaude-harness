# FLAUDE 1.0.3

Released 2026-12-06. A patch on 1.0.2.

## What changed

- **A clone installs.** `install.sh` and `install.ps1` now build from source with `npm ci && npm run
  build` when `dist/` is absent, instead of stopping at "this folder holds no compiled program".
  Node 22+ and Claude Code are still the whole requirement list.
- **Windows is verified.** The installer ran on Windows Server 2025 under Windows PowerShell 5.1,
  PowerShell 7 and `cmd.exe`; `flaude-admin doctor` passed in all three. Evidence E-157, workflow
  run 47605800449.
- **The narration has a player.** GitHub strips `<audio>` from Markdown, so the README links to a
  Pages page with a real player.
- **The public tree carries no internal records.** The key-rotation note, host addresses, home
  paths and account names are gone from the working tree. Earlier commits still contain some of
  them; purging history is a separate decision.

## Install

```
git clone https://github.com/CaptainPhantasy/flaude-harness.git
cd flaude-harness && sh install.sh          # or .\install.ps1 on Windows
```

The release archive below is the same tree with `dist/` already built.

```
shasum -a 256 -c flaude-1.0.3.tar.gz.sha256
```
