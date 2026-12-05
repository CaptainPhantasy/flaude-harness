"""PostToolUse(Write|Edit|MultiEdit) advisory scan.

The file has already been written, so this cannot undo it. It warns the model
and the operator when a just-written file contains a high-confidence secret or
a private/tailnet address, catching leaks before they reach a commit.

Default is advisory (exit 0). Set "post_write_blocking": true in
~/.local/share/steward/config.json to make it exit 2 instead.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import steward_lib as lib  # noqa: E402


def main() -> int:
    payload = lib.read_payload()
    if not payload:
        return 0
    tool = payload.get("tool_name")
    if tool not in ("Write", "Edit", "MultiEdit"):
        return 0
    tool_input = payload.get("tool_input") or {}
    raw = tool_input.get("file_path") or tool_input.get("path")
    if not raw:
        return 0

    path = Path(str(raw))
    config = lib.load_config()
    findings = lib.scan_file(path, config)
    if not findings:
        return 0

    lines = [f.render(str(path)) for f in findings]
    if config.get("post_write_blocking"):
        sys.stderr.write(
            lib.block_message(
                "written file contains publish-exposure material",
                lines,
                "The write completed. Remove the value or mark the line with "
                "`steward:allow` before this file can be committed.",
            )
            + "\n"
        )
        return 2

    sys.stderr.write(
        "steward advisory — the file just written contains publish-exposure "
        "material that the commit gate will block:\n"
        + "\n".join(f"  - {line}" for line in lines[:20])
        + "\n"
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        sys.stderr.write(f"steward: post_write internal error: {exc}\n")
        raise SystemExit(0)
