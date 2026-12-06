#!/usr/bin/env python3
"""Build the GitHub wiki from docs/wiki/pages.json.

The manifest is the source of truth for which pages exist, what they are called and which section
they sit in. This script copies each source file into the wiki clone, rewrites links that only make
sense inside the repository, and generates the sidebar. It deletes only pages it published itself
(recorded in .managed), so a page written by hand in the wiki is never lost.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

RAW = "https://raw.githubusercontent.com/{repo}/{branch}/{path}"
SKIP = {".git", ".managed"}


def load_manifest(path: Path) -> dict:
    with path.open(encoding="utf-8") as fh:
        return json.load(fh)


def rewrite(text: str, repo: str, branch: str, slugs: dict[str, str]) -> str:
    # Repository-relative asset links become absolute, so they render in the wiki.
    text = re.sub(
        r"\]\((?:\.\./)*assets/",
        lambda m: "](" + RAW.format(repo=repo, branch=branch, path="docs/assets/"),
        text,
    )
    text = re.sub(
        r"\]\(assets/",
        lambda m: "](" + RAW.format(repo=repo, branch=branch, path="docs/assets/"),
        text,
    )
    # Links to another synced document become wiki links (the wiki resolves by slug).
    def link(m: re.Match[str]) -> str:
        target = m.group(1)
        slug = slugs.get(target)
        return f"]({slug})" if slug else m.group(0)

    text = re.sub(r"\]\(([A-Za-z0-9._-]+\.md)\)", link, text)
    return text


def build_sidebar(manifest: dict) -> str:
    lines: list[str] = []
    for section in manifest["sections"]:
        lines.append(f"### {section['title']}")
        for page in section["pages"]:
            if page["slug"] == "Home":
                continue
            lines.append(f"* [[{page['title']}|{page['slug']}]]")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=".", help="repository root")
    ap.add_argument("--wiki", required=True, help="path to the wiki clone")
    ap.add_argument("--manifest", default="docs/wiki/pages.json")
    args = ap.parse_args()

    root = Path(args.root).resolve()
    wiki = Path(args.wiki).resolve()
    manifest = load_manifest(root / args.manifest)
    repo, branch = manifest["repo"], manifest.get("branch", "main")

    pages = [p for s in manifest["sections"] for p in s["pages"]]
    slugs = {Path(p["src"]).name: p["slug"] for p in pages}
    for p in pages:
        slugs[Path(p["src"]).name.lower()] = p["slug"]

    previous: set[str] = set()
    managed_file = wiki / ".managed"
    if managed_file.is_file():
        previous = {line.strip() for line in managed_file.read_text().splitlines() if line.strip()}

    produced: set[str] = set()
    for page in pages:
        src = root / page["src"]
        if not src.is_file():
            print(f"sync-wiki: missing source {page['src']}", file=sys.stderr)
            return 1
        body = rewrite(src.read_text(encoding="utf-8"), repo, branch, slugs)
        (wiki / f"{page['slug']}.md").write_text(body, encoding="utf-8")
        produced.add(f"{page['slug']}.md")

    (wiki / "_Sidebar.md").write_text(build_sidebar(manifest), encoding="utf-8")
    produced.add("_Sidebar.md")

    footer = root / "docs/wiki/_Footer.md"
    if footer.is_file():
        (wiki / "_Footer.md").write_text(footer.read_text(encoding="utf-8"), encoding="utf-8")
        produced.add("_Footer.md")

    # Delete only pages this script published last time and no longer produces.
    # Anything else in the wiki is left alone.
    for name in sorted(previous - produced):
        target = wiki / name
        if target.is_file():
            target.unlink()
            print(f"sync-wiki: removed {name}")

    managed_file.write_text("\n".join(sorted(produced)) + "\n", encoding="utf-8")
    print(f"sync-wiki: wrote {len(produced)} files into {wiki}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
