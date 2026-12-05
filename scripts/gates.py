#!/usr/bin/env python3
"""Run the two steward gates against this project's records."""
from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(ROOT / "steward" / "hooks"))
import steward_lib  # noqa: E402


def main() -> int:
    issues = steward_lib.check_ssot(ROOT / "SSOT.md")
    issues += steward_lib.check_requirements(ROOT / "REQUIREMENTS.md")
    for issue in issues:
        print(issue)
    return 1 if issues else 0


if __name__ == "__main__":
    raise SystemExit(main())
