# FLAUDE 1.0.4

Released 2026-12-06. A patch on 1.0.3.

## What changed

- **`flaude-admin` is the control plane again.** 1.0.3 mapped the npm `flaude-admin` command to the
  installer entry, so `npm i -g` gave you the installer under that name. The mapping now points at
  `dist/src/cli/flaude-admin.js`.
- **The installer checks Node before it builds.** A clone on an older Node used to fail inside
  `npm ci` with npm's error; it now says "FLAUDE needs Node.js 22 or newer" first, on both
  `install.sh` and `install.ps1`.
- **`doctor` and `--help` no longer build.** Only `install` and `update` run `npm ci && npm run
  build`; the probe commands stop with "no compiled program" instead of writing `node_modules/`
  into a folder they promised not to change.
- **The records carry no host or volume paths.** The inference address, the storage volume names
  and the absolute project paths are gone from the tracked tree. The release archive is built from
  `git archive` plus the compiled `dist/`, so git-ignored files cannot reach it.
- **The Windows job gates pull requests** and runs `npm test` there. Three tests that describe the
  POSIX shell-hook layout are scoped to POSIX hosts; on Windows the Python hook layout is what runs
  and what those tests would be asserting against.

## Install

```
npm i -g flaude-harness        # or: npx flaude-harness
git clone https://github.com/CaptainPhantasy/flaude-harness.git && cd flaude-harness && sh install.sh
```

The release archive below is the tracked tree with `dist/` already built; nothing git ignores is in it.

```
shasum -a 256 -c flaude-1.0.4.tar.gz.sha256
```
