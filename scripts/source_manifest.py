#!/usr/bin/env python3
"""Deterministic manifest of the FLAUDE build inputs.

The hash is over the sorted relative paths and the SHA-256 of each file's bytes. It does
not depend on the absolute path, mtimes or the order the filesystem returns entries.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INPUTS = [
    "src",
    "tests",
    "plugin",
    "steward",
    "bin",
    "scripts",
    "install.sh",
    "install.ps1",
    "install.cmd",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
]
EXCLUDE_DIRS = {"node_modules", "dist", ".tmp", ".quarantine", "artifacts", ".git", ".floyd", "__pycache__"}


def files() -> list[Path]:
    out: list[Path] = []
    for item in INPUTS:
        path = ROOT / item
        if not path.exists():
            continue
        if path.is_file():
            out.append(path)
            continue
        for dirpath, dirnames, filenames in os.walk(path):
            dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDE_DIRS)
            for name in sorted(filenames):
                if name == ".DS_Store" or name.endswith(".pyc"):
                    continue
                candidate = Path(dirpath) / name
                if candidate.is_file():
                    out.append(candidate)
    return sorted(out, key=lambda p: p.relative_to(ROOT).as_posix())


def main() -> int:
    manifest = {
        p.relative_to(ROOT).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in files()
    }
    canonical = json.dumps(
        {"version": 1, "files": manifest},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    json.dump(
        {"version": 1, "sha256": hashlib.sha256(canonical).hexdigest(), "files": manifest},
        sys.stdout,
        sort_keys=True,
        indent=2,
        ensure_ascii=False,
    )
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
