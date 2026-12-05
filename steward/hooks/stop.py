"""Stop hook — the §0/§8/§9/§10 contract gate, enforced by default.

Default-on since 2026-11-27, on the owner's instruction: "I want it
mechanically enforced in every project." Every project and every harness that
registers this hook is checked. Opt out for one project with a
`.steward/relax.json` marker, or for one session with STEWARD_ENFORCE=0.

A project may still tune the gate with `<repo>/.steward/enforce.json`
(contents `{}` enable every check).

When enabled:
  - the final assistant turn must carry a valid §0 contract block if it used a
    tool or claimed completion;
  - a turn that ends with NEXT set to anything but NONE is blocked and told to
    continue, unless it names a BLOCKER or carries a QUESTION: line;
  - BLOCKER types are checked against the §4 closed set;
  - transitions are checked against the §8 forbidden list;
  - GATE references are checked for all seven §5 fields;
  - REQUIREMENTS.md (if present) must resolve every row (§9);
  - SSOT.md (if present) must match the §10 changelog format.

Infrastructure failures (no transcript path, unreadable file) fail open.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import steward_lib as lib  # noqa: E402


QUESTION_RE = re.compile(r"^\s*QUESTION:\s*(\S.*)$", re.MULTILINE)


def _continuation_findings(text: str, fields: dict[str, str]) -> list[str]:
    """Block a turn that ends while it still has a next step.

    Owner instruction 2026-11-27: "Add a hook that inserts the next step
    automatically so you dont stop unless there is a real question."

    A turn may stop only when NEXT is NONE, when it names a BLOCKER, or when it
    carries a QUESTION line for something only the owner can answer. Otherwise
    the finding is returned to the agent, which continues in the same session.
    """
    next_step = fields.get("NEXT", "").strip()
    blocker = fields.get("BLOCKER", "").strip()
    if next_step.upper() == "NONE":
        return []
    if blocker and blocker.upper() != "NONE":
        return []
    if QUESTION_RE.search(text):
        return []
    return [
        "NEXT is not NONE — do it now, in this session: "
        f"{next_step or '(NEXT is empty; say what you will do, or NONE)'}"
        "  [to stop: set NEXT: NONE when the work is finished, name a BLOCKER, "
        "or add a line 'QUESTION: <what only the owner can answer>']"
    ]


def _project_root(cwd: Path) -> Path:
    return lib.repo_root(cwd) or cwd


def _marker_config(root: Path, cwd: Path) -> dict | None:
    """Return the gate config, or None only when explicitly opted out.

    Default-on since 2026-11-27 (owner instruction). Opt-outs: the environment
    variable STEWARD_ENFORCE=0 for one session, or a `.steward/relax.json`
    marker in the project. A `.steward/enforce.json` marker is still honoured
    as per-project tuning and no longer required to enable the gate.
    """
    if os.environ.get("STEWARD_ENFORCE") == "0":
        return None
    for base in (root, cwd):
        if (base / ".steward" / "relax.json").is_file():
            return None
    for base in (root, cwd):
        marker = base / ".steward" / "enforce.json"
        if marker.is_file():
            try:
                data = json.loads(marker.read_text(encoding="utf-8"))
                return data if isinstance(data, dict) else {}
            except Exception:
                return {}
    return {}


def main() -> int:
    payload = lib.read_payload()
    cwd = Path(payload.get("cwd") or os.getcwd())
    root = _project_root(cwd)
    config = _marker_config(root, cwd)
    if config is None:
        return 0

    findings: list[str] = []

    transcript = payload.get("transcript_path")
    if not transcript:
        sys.stderr.write(
            "steward: Stop gate is enabled for this project but no transcript_path "
            "was provided; contract check skipped.\n"
        )
    else:
        text, tools_used = lib.analyze_transcript(Path(str(transcript)))
        if text is None:
            sys.stderr.write(
                "steward: Stop gate is enabled but the transcript could not be read; "
                "contract check skipped.\n"
            )
        elif config.get("contract", True):
            fields = lib.parse_contract(text)
            if fields:
                contract_findings = lib.validate_contract(text, root)
                findings.extend(contract_findings)
                if not contract_findings:
                    findings.extend(_continuation_findings(text, fields))
            elif tools_used or lib.completion_claimed(text):
                findings.append(
                    "§0: the final turn used tools or claimed completion but "
                    "emitted no contract block"
                )

    requirements = root / "REQUIREMENTS.md"
    if config.get("requirements", True) and requirements.is_file():
        findings.extend(lib.check_requirements(requirements, strict=True))

    ssot = root / "SSOT.md"
    if config.get("ssot", True) and ssot.is_file():
        findings.extend(lib.check_ssot(ssot))

    if config.get("media", False):
        findings.extend(lib.check_media(root, lib.load_config()))

    if findings:
        sys.stderr.write(
            lib.block_message(
                "contract/completion gate failed (§0/§4/§5/§8/§9/§10)",
                findings,
                "The contract gate is on by default since 2026-11-27. Fix the "
                "block or the tables. To exempt one project, the owner may "
                "create .steward/relax.json; for one session, STEWARD_ENFORCE=0.",
            )
            + "\n"
        )
        return 2
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as exc:
        sys.stderr.write(f"steward: stop internal error: {exc}\n")
        raise SystemExit(0)
