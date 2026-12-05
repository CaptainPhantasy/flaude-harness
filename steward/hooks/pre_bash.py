"""PreToolUse(Bash) gate.

Blocks:
  - recursive deletion, with or without -f, of a dangerous target (/, ~ and
    its whole contents, the top of a mounted volume, the steward suite's own
    folder, cwd, an ancestor, .git) — also inside `bash -c` / `sh -c` / `zsh -c`
  - plain force-push to main/master (force-with-lease is allowed)
  - `git commit` / `git push` when the affected files contain secrets or
    private/tailnet addresses
  - non-loopback bind addresses in staged config files without an
    `# EXPOSURE: approved by <name> <YYYY-MM-DD>` annotation

The commit, push, policy and branch checks follow `git -C <path>` and fall
back to the session cwd. An allowed copy/move that names a rollback point or
a live key-bearing settings file is recorded in runtime/audit.jsonl.

Everything else exits 0. Internal errors fail open with a stderr note so a
steward bug can never wedge the CLI.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import steward_lib as lib  # noqa: E402


def _scan_report(root: Path, names: list[str], config: dict) -> list[str]:
    findings = lib.scan_paths([Path(n) for n in names], root=root, config=config)
    return [f.render(path) + "  [add `steward:allow` to the line to accept]"
            for path, f in findings]


def main() -> int:
    payload = lib.read_payload()
    if not payload:
        return 0
    tool = payload.get("tool_name")
    if tool not in (None, "Bash"):
        return 0
    command = str((payload.get("tool_input") or {}).get("command") or "")
    if not command.strip():
        return 0

    cwd = payload.get("cwd") or os.getcwd()
    config = lib.load_config()
    problems: list[str] = []

    target = lib.destructive_rm(command, cwd)
    if target:
        problems.append(
            f"recursive delete of {target!r} — deleting this path would destroy "
            f"the home directory, a mounted volume, the steward suite, the "
            f"working tree, or git history"
        )

    actions = lib.git_actions(command)
    forced = lib.force_push(command, actions, cwd)
    if forced:
        problems.append(
            f"plain force-push to a protected branch ({forced}) — use "
            f"--force-with-lease, or prefix the command with STEWARD_ALLOW_FORCE=1 "
            f"if a rewrite is genuinely intended"
        )

    subcommands = {sub for sub, _, _ in actions}
    if "commit" in subcommands:
        commit_args = next((args for sub, args, _ in actions if sub == "commit"), [])
        stage_all = any(
            arg in ("-a", "--all")
            or (arg.startswith("-") and not arg.startswith("--") and "a" in arg[1:])
            for arg in commit_args
        )
        for git_cwd in lib.git_cwds(actions, cwd, "commit"):
            root, names = (lib.modified_files(git_cwd) if stage_all
                           else lib.staged_files(git_cwd))
            if root is not None and names:
                problems.extend(_scan_report(root, names, config))
                problems.extend(lib.check_policy_promotion(git_cwd, config))
    elif "push" in subcommands:
        for git_cwd in lib.git_cwds(actions, cwd, "push"):
            root, names = lib.unpushed_files(git_cwd)
            if root is not None and names:
                problems.extend(_scan_report(root, names, config))

    if problems:
        sys.stderr.write(
            lib.block_message(
                "blocked before the command ran",
                problems,
                "The owner's publish-exposure rule requires this check before "
                "content can leave the machine. Fix the finding, or add the "
                "line marker `steward:allow` where the value is intentional.",
            )
            + "\n"
        )
        return 2
    lib.audit_allowance(command, cwd)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:  # fail open, never wedge the CLI
        sys.stderr.write(f"steward: pre_bash internal error: {exc}\n")
        raise SystemExit(0)
