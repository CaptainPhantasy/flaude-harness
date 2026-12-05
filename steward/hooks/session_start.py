"""SessionStart readiness check. Never blocks.

Prints a single stderr line only when something is wrong (missing script,
unwired config dir, bad config). Writes one receipt line per session so
`steward doctor` has evidence the hook actually fired across all four CLIs.

Since 2026-11-29 it also puts the mandatory session-start order in front of the
model: onboarding first, then the full text of the rules (system-prompt.md),
then one new MCP tool to use and log in the project's own environment and
tools memory. The hook fires at every session start and again after compaction.
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import steward_lib as lib  # noqa: E402

REQUIRED = ("steward_lib.py", "pre_bash.py", "post_write.py",
            "session_start.py", "stop.py")
EVENTS = ("SessionStart", "PreToolUse", "PostToolUse", "Stop")

RULES_FILE = lib.STEWARD_ROOT / "system-prompt.md"
MEMORY_NAME = "ENVIRONMENT_AND_TOOLS.md"


def _wired(config_dir: Path) -> bool:
    settings = config_dir / "settings.json"
    try:
        data = json.loads(settings.read_text(encoding="utf-8"))
    except Exception:
        return False
    hooks = data.get("hooks")
    if not isinstance(hooks, dict):
        return False
    for event in EVENTS:
        entries = hooks.get(event)
        if not isinstance(entries, list):
            return False
        if not any(
            lib.is_own_hook(str(hook.get("command", "")))
            for entry in entries if isinstance(entry, dict)
            for hook in entry.get("hooks", []) if isinstance(hook, dict)
        ):
            return False
    return True


def _receipt(status: str) -> None:
    try:
        log = lib.STEWARD_ROOT / "receipts" / "session-start.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        if log.is_file() and log.stat().st_size > 200_000:
            log.replace(log.with_suffix(".log.1"))
        config_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "~/.claude"
        entry = {
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "config_dir": config_dir,
            "status": status,
        }
        with log.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry) + "\n")
    except Exception:
        pass


def _memory_file(payload: dict) -> Path | None:
    """The project's own environment and tools memory, beside the project's MEMORY.md."""
    transcript = str(payload.get("transcript_path") or "")
    if not transcript:
        return None
    return Path(transcript).parent / "memory" / MEMORY_NAME


def _logged_tools(memory_file: Path | None) -> list[str]:
    """Tools that already have an entry in this project's memory."""
    if memory_file is None:
        return []
    try:
        lines = memory_file.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    found: list[str] = []
    for line in lines:
        if line.startswith("TOOL:"):
            found.append(line.split("|")[0].removeprefix("TOOL:").strip())
    return found


def _context(payload: dict) -> str:
    try:
        rules = RULES_FILE.read_text(encoding="utf-8")
    except OSError:
        rules = f"(the rules file {RULES_FILE} could not be read)"
    memory_file = _memory_file(payload)
    where = (str(memory_file) if memory_file
             else f"{MEMORY_NAME}, in this project's memory folder beside MEMORY.md")
    logged = _logged_tools(memory_file)
    return "\n".join([
        "STEWARD — MANDATORY AT EVERY SESSION START AND AFTER EVERY COMPACTION "
        "(owner instruction, 2026-11-29). In this order:",
        "1. Onboarding first, and it is mandatory: prove the gateway, read the full "
        "briefing, acknowledge it, read the pending items.",
        "   Keep the receipt (RECEIPT ... passed=yes). If the gateway is down, say so "
        "in the first status line with the probe output.",
        f"2. Read the rules below before acting. They are the complete text of "
        f"{RULES_FILE}. If the harness cut the end, read the file in full.",
        "",
        rules,
        "",
        "3. Use ONE NEW MCP TOOL through the gateway (describe_tool for its live "
        "schema, then call_tool). New means no entry in this project's log yet.",
        "   Tools this project has already logged: "
        + (", ".join(logged) if logged else "none yet") + ".",
        f"4. Log it in {where}. That file is project-level and local: never global, "
        "never shared. It holds environment and tool memories only. Tools are tried "
        "in this project; another project's notes do not stand in for trying a tool.",
        "   The entry is dated and answers: which MCP service or tool is great; what "
        "needs work; how you will work on it immediately to bring it to best-practice "
        "level; the running log of the tools you tried, as proof or otherwise; and the "
        "change in state of any tool you repaired.",
    ])


def main() -> int:
    payload = lib.read_payload()
    problems: list[str] = []
    here = Path(__file__).resolve().parent

    for name in REQUIRED:
        if not (here / name).is_file():
            problems.append(f"missing hook file {name}")

    try:
        lib.load_config()
    except Exception as exc:
        problems.append(f"config unreadable: {exc}")

    config_dir = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude"))
    settings = config_dir / "settings.json"
    if settings.is_file():
        if not _wired(config_dir):
            problems.append(f"{config_dir} settings.json is missing steward hooks")
    else:
        problems.append(f"{config_dir} settings.json not found")

    if problems:
        sys.stderr.write(
            "steward: " + "; ".join(problems)
            + " — run `python3 -I ~/.local/share/steward/bin/steward.py doctor`\n"
        )
        _receipt("warn")
    else:
        _receipt("ok")

    try:
        sys.stdout.write(_context(payload) + "\n")
        sys.stdout.flush()
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:
        raise SystemExit(0)
