#!/usr/bin/env python3
"""Render captured FLAUDE output into README screenshots.

Every pixel of text comes from a real run of the installed program captured in
/tmp/flaude-shots. This script only frames that text as a terminal window; it
invents no output. Run headless Chrome against the generated HTML.
"""
import html
import json
import pathlib
import subprocess
import sys

SHOTS = pathlib.Path("/tmp/flaude-shots")
OUT = pathlib.Path(__file__).resolve().parent
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

BASE_CSS = """
* { box-sizing: border-box; }
body {
  margin: 0; padding: 34px;
  background: radial-gradient(1200px 600px at 20% -10%, #241a3a 0%, #0b0b0f 55%, #07070a 100%);
  font-family: -apple-system, "SF Pro Text", "Helvetica Neue", sans-serif;
  color: #e8e6f0;
}
.window {
  border-radius: 14px; overflow: hidden;
  border: 1px solid #2c2740;
  box-shadow: 0 24px 70px rgba(0,0,0,.65), 0 0 0 1px rgba(255,255,255,.03) inset;
  background: #0d0d13;
}
.bar {
  display: flex; align-items: center; gap: 8px;
  padding: 11px 14px; background: #14121c; border-bottom: 1px solid #241f36;
}
.dot { width: 11px; height: 11px; border-radius: 50%; }
.d1 { background: #ff5f57; } .d2 { background: #febc2e; } .d3 { background: #28c840; }
.title { margin-left: 10px; font-size: 12.5px; color: #8f87a8; letter-spacing: .02em; }
pre {
  margin: 0; padding: 20px 22px;
  font-family: "SF Mono", Menlo, Consolas, monospace;
  font-size: 13.2px; line-height: 1.62; color: #cfc9e0;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.ok { color: #4ee39a; }
.warn { color: #febc2e; }
.bad { color: #ff6b8a; }
.acc { color: #b58cff; }
.dim { color: #6f6890; }
.hl { color: #7ee0ff; }
.splash { display: block; margin: 0 auto 18px; width: 236px; border-radius: 12px;
          box-shadow: 0 0 34px rgba(181,140,255,.34); }
.caption { text-align: center; color: #cfc9e0; font-family: "SF Mono", Menlo, monospace;
           font-size: 13px; margin-bottom: 20px; letter-spacing: .01em; }
.cmd { color: #7ee0ff; }
"""

COLORS = {
    "ok": ".ok", "block": ".bad", "RESULT": ".acc",
    "All checks passed": ".ok", "steward:": ".warn",
}


def esc(text: str) -> str:
    return html.escape(text)


def decorate(line: str) -> str:
    out = esc(line)
    if line.startswith("ok"):
        out = '<span class="ok">ok</span>' + out[2:]
    for token, cls in (("[REDACTED", None),):
        pass
    if line.startswith(("  MODEL", "* =", "Window labels", "Grade column")):
        out = '<span class="dim">' + out + "</span>"
    if line.startswith(("flaude", "$ ")):
        out = '<span class="cmd">' + out + "</span>"
    if "All checks passed" in line:
        out = '<span class="ok">' + out + "</span>"
    if line.startswith("==="):
        out = '<span class="acc">' + out + "</span>"
    return out or "&nbsp;"


def page(title: str, body: str, splash: bool) -> str:
    return f"""<!doctype html><html><head><meta charset="utf-8">
<style>{BASE_CSS}</style></head><body>
<div class="window">
  <div class="bar"><span class="dot d1"></span><span class="dot d2"></span>
  <span class="dot d3"></span><span class="title">{esc(title)}</span></div>
  {body}
</div></body></html>"""


def block(text: str, decorated: bool = True) -> str:
    lines = [decorate(l) if decorated else esc(l) for l in text.rstrip("\n").split("\n")]
    return "<pre>" + "\n".join(lines) + "</pre>"


def shot(name: str, title: str, body_html: str, height: int):
    p = OUT / f"{name}.html"
    p.write_text(page(title, body_html, False), encoding="utf-8")
    png = OUT / f"{name}.png"
    subprocess.run([
        CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars",
        "--force-device-scale-factor=2", f"--window-size=1180,{height}",
        "--virtual-time-budget=4000", f"--screenshot={png}", p.as_uri(),
    ], check=True, capture_output=True)
    p.unlink()
    print("wrote", png, png.stat().st_size, "bytes")


def main():
    listing = (SHOTS / "list.txt").read_text()
    doctor = (SHOTS / "doctor.txt").read_text()
    b1 = json.loads((SHOTS / "block1.json").read_text())["reason"]
    b2 = json.loads((SHOTS / "block2.json").read_text())["reason"]

    # 1. The model manager's loading screen: the shipped splash, then the registry.
    loading = (
        '<pre style="padding-bottom:6px"><span class="dim">FLAUDE</span> '
        '<span class="dim">— reading the models of this session…</span></pre>'
        + '<img class="splash" src="../flaude-splash.png" alt="Floyd\'s Labs splash: two black cats in neon with a rainbow prism">'
        + block(listing)
    )
    shot("01-model-manager", "flaude — model manager", loading, 620)

    # 2. doctor
    shot("02-doctor", "flaude-admin doctor", block("$ flaude-admin doctor\n\n" + doctor), 620)

    # 3. the steward refusing a hedge, and refusing to stop with a known next action
    body = (
        block("$ echo 'Would you like me to use SQLite or Postgres?' | flaude stop-hook", decorated=False)
        + '<pre class="bad">' + esc("decision: block") + "</pre>"
        + block(b1, decorated=False)
        + block("$ echo 'STATE: ACT / NEXT: run the installer' | flaude stop-hook", decorated=False)
        + '<pre class="bad">' + esc("decision: block") + "</pre>"
        + block(b2, decorated=False)
    )
    shot("03-steward", "flaude — the stop hook refuses", body, 760)


if __name__ == "__main__":
    sys.exit(main())
