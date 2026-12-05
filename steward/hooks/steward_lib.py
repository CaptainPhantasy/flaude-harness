"""Shared, dependency-free checks for the steward Claude Code hooks.

Compatible with Python 3.9+ (macOS system python3 is 3.9.6). No third-party
imports. Every public function returns findings instead of raising; the hook
entry points decide whether a finding blocks (exit 2) or advises (exit 0).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

STEWARD_ROOT = Path(
    os.environ.get("STEWARD_ROOT", str(Path.home() / ".local/share/steward"))
)
CONFIG_PATH = STEWARD_ROOT / "config.json"

MAX_SCAN_BYTES = 2 * 1024 * 1024
MAX_FILES_PER_SCAN = 500

BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp", ".tiff",
    ".mp4", ".mov", ".webm", ".mkv", ".mp3", ".wav", ".flac", ".zip", ".gz",
    ".tgz", ".tar", ".bz2", ".7z", ".whl", ".so", ".dylib", ".dll", ".exe",
    ".pdf", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".class", ".jar",
    ".pyc", ".o", ".a", ".bin", ".sqlite", ".db",
}

CONFIG_EXT = {
    ".toml", ".yaml", ".yml", ".json", ".conf", ".ini", ".cfg", ".env",
    ".properties", ".xml",
}

MEDIA_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico", ".bmp",
    ".mp4", ".mov", ".webm", ".mkv",
}

# --------------------------------------------------------------------------
# config / payload
# --------------------------------------------------------------------------

DEFAULT_CONFIG = {
    "post_write_blocking": False,
    "allow_markers": ["steward:allow", "steward-allow"],
    "prohibited_vocabulary": [],
    "policy_bearing_filenames": [],
    "reserved_port_range": [2990, 3010],
    "media_receipt_ttl_days": 30,
    # The port registry of this machine's fleet, when it has one: STEWARD_PORT_REGISTRY.
    "port_registry": os.environ.get("STEWARD_PORT_REGISTRY", ""),
}


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    try:
        data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            cfg.update(data)
    except Exception:
        pass
    return cfg


def read_payload() -> dict:
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


# --------------------------------------------------------------------------
# secret / private-IP / exposure scanning
# --------------------------------------------------------------------------

SECRET_PATTERNS = [
    ("private key block",
     re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----"),
     "secret"),
    ("AWS access key id",
     re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b"), "secret"),
    ("GitHub token",
     re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b"),
     "secret"),
    ("Slack token",
     re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"), "secret"),
    ("Anthropic API key",
     re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b"), "secret"),
    ("OpenAI project key",
     re.compile(r"\bsk-proj-[A-Za-z0-9_-]{20,}\b"), "secret"),
    ("Stripe live key",
     re.compile(r"\bsk_live_[A-Za-z0-9]{16,}\b"), "secret"),
    ("Google API key",
     re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"), "secret"),
    ("JWT",
     re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"),
     "secret"),
]

ASSIGN_RE = re.compile(
    r"""(?ix)
    \b([A-Z0-9_]*(?:TOKEN|SECRET|API_?KEY|PASSWORD|PASSWD|CREDENTIALS?)[A-Z0-9_]*)
    \b\s*[:=]\s*["']?([^\s"'#,;]{12,})
    """
)
PLACEHOLDER_RE = re.compile(
    r"(?i)(?:your|example|placeholder|changeme|change-me|replace|redacted|"
    r"xxxxxxxx|\$\{|\$[A-Z_]+|<[^>]+>|\.\.\.|^todo|dummy|sample)"
)

IPV4_RE = re.compile(
    r"\b(?:"
    r"10\.\d{1,3}\.\d{1,3}\.\d{1,3}"
    r"|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}"
    r"|192\.168\.\d{1,3}\.\d{1,3}"
    r"|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}"
    r"|169\.254\.\d{1,3}\.\d{1,3}"
    r")\b"
)

EXPOSURE_RE = re.compile(r"(?:\b0\.0\.0\.0\b|\[::\]|:\s*\*)")
EXPOSURE_APPROVAL_RE = re.compile(
    r"#\s*EXPOSURE:\s*approved by .+\d{4}-\d{2}-\d{2}"
)


class Finding:
    __slots__ = ("line", "kind", "label", "match")

    def __init__(self, line: int, kind: str, label: str, match: str):
        self.line = line
        self.kind = kind
        self.label = label
        self.match = match

    def render(self, path: str) -> str:
        shown = self.match
        if self.kind == "secret":
            shown = (shown[:6] + "…" + shown[-2:]) if len(shown) > 10 else "***"
        return f"{path}:{self.line}: {self.label}: {shown}"


def _valid_ipv4(ip: str) -> bool:
    try:
        return all(0 <= int(part) <= 255 for part in ip.split("."))
    except ValueError:
        return False


def _looks_like_secret_value(value: str) -> bool:
    if PLACEHOLDER_RE.search(value):
        return False
    if len(value) < 16:
        return False
    if not re.search(r"[A-Za-z]", value) or not re.search(r"\d", value):
        return False
    if len(set(value)) < 6:
        return False
    return True


def scan_text(text: str, config: dict | None = None) -> list[Finding]:
    cfg = config or load_config()
    markers = [m for m in (cfg.get("allow_markers") or []) if m]
    findings: list[Finding] = []
    seen: set[tuple[int, str]] = set()

    for lineno, line in enumerate(text.splitlines(), 1):
        if any(marker in line for marker in markers):
            continue

        for label, pattern, kind in SECRET_PATTERNS:
            for match in pattern.finditer(line):
                key = (lineno, label + match.group(0))
                if key not in seen:
                    seen.add(key)
                    findings.append(Finding(lineno, kind, label, match.group(0)))

        for match in ASSIGN_RE.finditer(line):
            name, value = match.group(1), match.group(2)
            if _looks_like_secret_value(value):
                key = (lineno, "assignment:" + name)
                if key not in seen:
                    seen.add(key)
                    findings.append(
                        Finding(lineno, "secret", f"credential assignment ({name})", value)
                    )

        for match in IPV4_RE.finditer(line):
            ip = match.group(0)
            if _valid_ipv4(ip):
                key = (lineno, "ip:" + ip)
                if key not in seen:
                    seen.add(key)
                    findings.append(
                        Finding(lineno, "private_ip", "private/tailnet address", ip)
                    )

    return findings


def scan_exposure(text: str) -> list[Finding]:
    findings: list[Finding] = []
    for lineno, line in enumerate(text.splitlines(), 1):
        if EXPOSURE_RE.search(line) and not EXPOSURE_APPROVAL_RE.search(line):
            findings.append(
                Finding(lineno, "exposure", "non-loopback bind without approval", line.strip()[:80])
            )
    return findings


def scan_file(path: Path, config: dict | None = None) -> list[Finding]:
    cfg = config or load_config()
    try:
        if not path.is_file():
            return []
        if path.suffix.lower() in BINARY_EXT:
            return []
        data = path.read_bytes()[:MAX_SCAN_BYTES]
    except OSError:
        return []
    if b"\x00" in data[:8192]:
        return []
    text = data.decode("utf-8", "replace")
    findings = scan_text(text, cfg)
    if path.suffix.lower() in CONFIG_EXT:
        findings.extend(scan_exposure(text))
    return findings


def scan_paths(paths: list[Path], root: Path | None = None,
               config: dict | None = None) -> list[tuple[str, Finding]]:
    cfg = config or load_config()
    out: list[tuple[str, Finding]] = []
    for rel in paths[:MAX_FILES_PER_SCAN]:
        path = Path(rel)
        if not path.is_absolute():
            path = (root or Path.cwd()) / path
        for finding in scan_file(path, cfg):
            label = str(path.relative_to(root)) if root and _is_under(path, root) else str(path)
            out.append((label, finding))
    return out


def _is_under(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except Exception:
        return False


# --------------------------------------------------------------------------
# git helpers
# --------------------------------------------------------------------------

def run_git(cwd: Path | str, *args: str, timeout: int = 20):
    try:
        return subprocess.run(
            ["git", "-C", str(cwd), *args],
            capture_output=True, text=True, timeout=timeout,
        )
    except Exception:
        return None


def repo_root(cwd: Path | str) -> Path | None:
    result = run_git(cwd, "rev-parse", "--show-toplevel")
    if result is not None and result.returncode == 0 and result.stdout.strip():
        return Path(result.stdout.strip())
    return None


def _names(result) -> list[str]:
    if result is None or result.returncode != 0:
        return []
    return [line for line in result.stdout.splitlines() if line.strip()]


def staged_files(cwd: Path | str) -> tuple[Path | None, list[str]]:
    root = repo_root(cwd)
    if root is None:
        return None, []
    return root, _names(run_git(root, "diff", "--cached", "--name-only",
                                "--diff-filter=ACMR"))


def modified_files(cwd: Path | str) -> tuple[Path | None, list[str]]:
    """Staged plus modified tracked files (covers `git commit -a`)."""
    root, staged = staged_files(cwd)
    if root is None:
        return None, []
    modified = _names(run_git(root, "diff", "--name-only", "HEAD", "--diff-filter=ACMR"))
    merged: list[str] = []
    for name in staged + modified:
        if name not in merged:
            merged.append(name)
    return root, merged


def unpushed_files(cwd: Path | str) -> tuple[Path | None, list[str]]:
    root = repo_root(cwd)
    if root is None:
        return None, []
    for spec in ("@{upstream}..HEAD", "origin/HEAD..HEAD", "HEAD~20..HEAD"):
        names = _names(run_git(root, "diff", "--name-only", spec, "--diff-filter=ACMR"))
        if names:
            return root, names
    return root, []


def current_branch(cwd: Path | str) -> str | None:
    result = run_git(cwd, "symbolic-ref", "--short", "HEAD")
    if result is not None and result.returncode == 0 and result.stdout.strip():
        return result.stdout.strip()
    return None


# --------------------------------------------------------------------------
# shell command analysis
# --------------------------------------------------------------------------

_SEGMENT_SPLIT = re.compile(r"&&|\|\||;|\n|\|")
_ENV_ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")


def split_segments(command: str) -> list[str]:
    return [part.strip() for part in _SEGMENT_SPLIT.split(command) if part.strip()]


def parse_argv(segment: str) -> list[str]:
    try:
        return shlex.split(segment, posix=True)
    except ValueError:
        return segment.split()


def _strip_prefix(argv: list[str]) -> list[str]:
    index = 0
    while index < len(argv) and (argv[index] == "sudo" or _ENV_ASSIGN.match(argv[index])):
        index += 1
    return argv[index:]


def git_actions(command: str) -> list[tuple[str, list[str], str | None]]:
    """(subcommand, args, `git -C` path or None) for every git invocation."""
    actions: list[tuple[str, list[str], str | None]] = []
    for segment in split_segments(command):
        argv = _strip_prefix(parse_argv(segment))
        if not argv or Path(argv[0]).name != "git":
            continue
        rest = argv[1:]
        index = 0
        repo = None
        while index < len(rest) and rest[index].startswith("-"):
            if rest[index] in ("-C", "-c", "--git-dir", "--work-tree") and index + 1 < len(rest):
                if rest[index] == "-C":
                    repo = rest[index + 1]
                index += 2
            else:
                index += 1
        if index < len(rest):
            actions.append((rest[index], rest[index + 1:], repo))
    return actions


def git_cwd(repo: str | None, cwd: Path | str) -> Path:
    """Directory a git invocation runs in: its `-C` path, else the session cwd."""
    if not repo:
        return Path(cwd)
    path = Path(_expand_home(repo))
    return path if path.is_absolute() else Path(cwd) / path


def git_cwds(actions: list[tuple[str, list[str], str | None]], cwd: Path | str,
             subcommand: str) -> list[Path]:
    """Directories of each `git <subcommand>` in the command, without repeats."""
    out: list[Path] = []
    for sub, _, repo in actions:
        if sub != subcommand:
            continue
        target = git_cwd(repo, cwd)
        if target not in out:
            out.append(target)
    return out


def _expand_home(raw: str) -> str:
    home = str(Path.home())
    expanded = raw.replace("${HOME}", home).replace("$HOME", home)
    if expanded.startswith("~"):
        expanded = home + expanded[1:]
    return expanded


_SHELLS = ("bash", "sh", "zsh")
_MAX_SHELL_DEPTH = 1  # a `bash -c '…'` payload is read one nesting level deep
_VOLUMES = Path("/Volumes")
# a trailing component of stars (`dir/*`, `dir/.*`) means everything inside dir
_GLOB_TAIL = re.compile(r"/[.*]*\*[.*]*/?$")


def destructive_rm(command: str, cwd: Path | str) -> str | None:
    return _destructive_rm(command, cwd, 0)


def _destructive_rm(command: str, cwd: Path | str, depth: int) -> str | None:
    for segment in split_segments(command):
        argv = _strip_prefix(parse_argv(segment))
        if not argv:
            continue
        name = Path(argv[0]).name
        if name in _SHELLS:
            payload = _shell_payload(argv[1:])
            if payload and depth < _MAX_SHELL_DEPTH:
                target = _destructive_rm(payload, cwd, depth + 1)
                if target:
                    return target
            continue
        if name != "rm":
            continue
        rest = argv[1:]
        flags = [a for a in rest if a.startswith("-")]
        targets = [a for a in rest if not a.startswith("-")]
        recursive = any("r" in f.lower() for f in flags if not f.startswith("--")) \
            or any(f == "--recursive" for f in flags)
        if not recursive:
            continue
        for target in targets:
            if _dangerous_target(target, cwd):
                return target
    return None


def _shell_payload(args: list[str]) -> str | None:
    """Command string of a `bash -c`, `sh -c` or `zsh -c` invocation."""
    for index, arg in enumerate(args):
        if arg == "--":
            return None
        if arg.startswith("-") and not arg.startswith("--") and "c" in arg:
            return args[index + 1] if index + 1 < len(args) else None
    return None


def _volume_entries() -> list[str]:
    try:
        return sorted(str(entry) for entry in _VOLUMES.iterdir())
    except OSError:
        return []


def _same_dir(path: Path, other: Path) -> bool:
    """Equal paths, or one directory under two spellings or links."""
    if path == other:
        return True
    try:
        return path.samefile(other)
    except OSError:
        return False


def _dangerous_target(raw: str, cwd: Path | str,
                      volumes: list[str] | None = None) -> bool:
    """volumes: the entries of /Volumes to treat as mounted (the live list by default)."""
    if raw in ("/", "/*", "*", "~", "~/", "$HOME", "$HOME/", ".", ".."):
        return True
    if raw.rstrip("/").endswith("/.git") or Path(raw).name == ".git":
        return True
    base = _GLOB_TAIL.sub("", raw)
    contents = base != raw
    candidate = Path(_expand_home(base))
    try:
        resolved = (candidate if candidate.is_absolute() else Path(cwd) / candidate).resolve()
        workdir = Path(cwd).resolve()
        home = Path.home().resolve()
        suite = STEWARD_ROOT.resolve()
        if resolved == Path("/") or resolved == home:
            return True
        if _same_dir(resolved, _VOLUMES) or any(
                _same_dir(resolved, Path(volume))
                for volume in (_volume_entries() if volumes is None else volumes)):
            return True
        if _same_dir(resolved, suite) or suite in resolved.parents:
            return True
        if not contents and (resolved == workdir or resolved in workdir.parents):
            return True
    except Exception:
        return False
    return False


def force_push(command: str, actions: list[tuple[str, list[str], str | None]],
               cwd: Path | str) -> str | None:
    if "STEWARD_ALLOW_FORCE=1" in command:
        return None
    for sub, args, repo in actions:
        if sub != "push":
            continue
        if any(a == "--force-with-lease" or a.startswith("--force-with-lease=")
               for a in args):
            continue
        forced = any(a in ("-f", "--force") or a.startswith("+") for a in args)
        if not forced:
            continue
        refs = [a for a in args if not a.startswith("-")]
        branch = current_branch(git_cwd(repo, cwd))
        protected = {"main", "master"}
        hit = any(
            r in protected or r.endswith(":main") or r.endswith(":master")
            for r in refs
        )
        if not refs and branch in protected:
            hit = True
        if hit:
            return " ".join(args)
    return None


# --------------------------------------------------------------------------
# §0 / §4 / §5 / §8 contract validation
# --------------------------------------------------------------------------

CONTRACT_FIELDS = (
    "OUTCOME", "STATE", "TRANSITION", "DID", "OBSERVED", "INFERRED",
    "UNKNOWN", "NEXT", "BLOCKER", "GATE",
)
STATES = {"DISCOVER", "PLAN", "ACT", "VERIFY", "REPAIR", "REPORT", "BLOCKED"}
BLOCKER_TYPES = {
    "EXTERNAL_AUTHORITY", "MISSING_FACT", "MISSING_ACCESS",
    "IRREVERSIBLE_PENDING", "CAPABILITY_ABSENT",
}
FORBIDDEN_TRANSITIONS = {
    ("DISCOVER", "REPORT"),
    ("ACT", "REPORT"),
    ("VERIFY", "ACT"),
    ("REPAIR", "ACT"),
}
GATE_FIELDS = {
    "TRIGGER", "EFFECT", "RISK", "GOAL", "COST", "ALTERNATIVES", "REMOVAL",
}
NONE_OK = {"BLOCKER", "GATE", "UNKNOWN", "NEXT", "INFERRED", "TRANSITION", "OBSERVED"}

FIELD_RE = re.compile(r"^\s*([A-Z][A-Z0-9_]*):\s*(.*)$")
TRANSITION_RE = re.compile(
    r"^\s*([A-Z]+)\s*(?:->|→)\s*([A-Z]+)\s*\|\s*entry:\s*(.+?)"
    r"\s*\|\s*artifact:\s*(.+?)\s*$"
)
EVIDENCE_RE = re.compile(
    r"`|/|\.py|\.sh|hostname|lsof|ss |curl|cat |ls |python|git |docker|"
    r"exit\s*-?\d|returncode|md5|sha256",
    re.IGNORECASE,
)
COMPLETION_RE = re.compile(
    r"(?i)\b(?:complete|completed|done|finished|shipped|ready to (?:publish|ship)|"
    r"all (?:checks|tests) pass)\b"
)


def parse_contract(text: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    for line in text.splitlines():
        match = FIELD_RE.match(line)
        if match and match.group(1) in CONTRACT_FIELDS:
            fields[match.group(1)] = match.group(2).strip()
    return fields


def validate_contract(text: str, base: Path) -> list[str]:
    findings: list[str] = []
    fields = parse_contract(text)

    if not fields:
        return ["§0: no contract block found"]

    for name in CONTRACT_FIELDS:
        if name not in fields:
            findings.append(f"§0: missing field {name}")

    state = fields.get("STATE", "").strip()
    if state and state not in STATES:
        findings.append(f"§0: STATE not in enum: {state!r}")

    transition = fields.get("TRANSITION", "").strip()
    if transition and transition.upper() != "NONE":
        match = TRANSITION_RE.match(transition)
        if not match:
            findings.append(f"§0: TRANSITION malformed: {transition!r}")
        else:
            pair = (match.group(1), match.group(2))
            if pair[0] not in STATES or pair[1] not in STATES:
                findings.append(f"§8: TRANSITION names unknown state: {pair}")
            if pair in FORBIDDEN_TRANSITIONS:
                findings.append(f"§8: forbidden transition {pair[0]}→{pair[1]}")

    blocker = fields.get("BLOCKER", "").strip()
    if blocker and blocker.upper() != "NONE":
        btype = blocker.split("|")[0].strip()
        if btype not in BLOCKER_TYPES:
            findings.append(f"§4: BLOCKER type not in closed set: {btype!r}")
        if "|" not in blocker or not blocker.split("|", 1)[1].strip():
            findings.append("§4: BLOCKER has no evidence after '|'")

    observed = fields.get("OBSERVED", "").strip()
    if observed and observed.upper() != "NONE" and not EVIDENCE_RE.search(observed):
        findings.append("§0: OBSERVED names no probe evidence")

    gate = fields.get("GATE", "").strip()
    if gate and gate.upper() != "NONE":
        findings.extend(_validate_gate_reference(gate, base))

    return findings


def _validate_gate_reference(gate: str, base: Path) -> list[str]:
    findings: list[str] = []
    match = re.match(r"^(?:gate proposed|applied)[:\s]+(\S+)", gate, re.IGNORECASE)
    if not match:
        return [f"§5: GATE must reference a gate file: {gate!r}"]
    gate_path = Path(match.group(1))
    if not gate_path.is_absolute():
        gate_path = base / gate_path
    if not gate_path.is_file():
        return [f"§5: gate file missing: {gate_path}"]
    try:
        text = gate_path.read_text(encoding="utf-8")
    except OSError as exc:
        return [f"§5: gate file unreadable: {exc}"]
    data: dict[str, str] = {}
    for line in text.splitlines():
        mm = FIELD_RE.match(line)
        if mm:
            data[mm.group(1)] = mm.group(2).strip()
    missing = GATE_FIELDS - set(data)
    if missing:
        findings.append(f"§5: gate missing fields: {sorted(missing)}")
    goal = data.get("GOAL", "")
    if goal and '"' not in goal and "'" not in goal:
        findings.append("§5: gate GOAL does not quote the user's words")
    if "RISK" in data and not data["RISK"].strip():
        findings.append("§5: gate RISK is empty")
    if not re.search(r"\d{4}-\d{2}-\d{2}", text):
        findings.append("§5: gate has no date (advisory)")
    return findings


# --------------------------------------------------------------------------
# §9 requirements / §10 SSOT
# --------------------------------------------------------------------------

STATUS_SET = {"PASS", "FAIL", "NOT_RUN", "NA"}
SSOT_RE = re.compile(
    r"^\s*(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) (EST|EDT) \| (.+?) \| (.+?) \| (.+?)\s*$"
)


def parse_requirements(path: Path) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return rows
    for line in lines:
        stripped = line.strip()
        if not stripped.startswith("|") and not re.match(r"R\d+\s*\|", stripped):
            continue
        parts = [part.strip() for part in stripped.strip("|").split("|")]
        if len(parts) >= 5 and re.fullmatch(r"R\d+", parts[0]):
            rows.append({
                "id": parts[0],
                "requirement": parts[1],
                "check": parts[2],
                "status": parts[3],
                "evidence": "|".join(parts[4:]).strip(),
            })
    return rows


def check_requirements(path: Path, strict: bool = True) -> list[str]:
    findings: list[str] = []
    rows = parse_requirements(path)
    if not rows:
        return [f"§9: {path.name}: no requirement rows found"]

    for row in rows:
        status = row["status"].upper()
        if status.startswith("NA"):
            blob = (row["status"] + " " + row["evidence"]).lower()
            if "trigger_false" not in blob and "trigger false" not in blob:
                findings.append(f"§9: {row['id']}: NA without trigger_false")
            if not row["evidence"]:
                findings.append(f"§9: {row['id']}: NA without evidence")
            continue
        if status not in STATUS_SET:
            findings.append(
                f"§9: {row['id']}: status {row['status']!r} not in {{PASS,FAIL,NOT_RUN,NA}}"
            )
            continue
        if status == "PASS" and not row["evidence"]:
            findings.append(f"§9: {row['id']}: PASS without evidence")
        if strict and status in ("FAIL", "NOT_RUN"):
            findings.append(
                f"§9: {row['id']}: not resolved ({status}); REPORT requires PASS or NA"
            )
    return findings


def check_ssot(path: Path) -> list[str]:
    findings: list[str] = []
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        return [f"§10: SSOT unreadable: {exc}"]
    seen = 0
    for line in lines:
        match = SSOT_RE.match(line)
        if not match:
            continue
        seen += 1
        try:
            datetime.strptime(match.group(1), "%Y-%m-%d")
        except ValueError:
            findings.append(f"§10: bad date: {line.strip()[:60]}")
    if seen == 0:
        findings.append("§10: no changelog lines in SSOT "
                        "(YYYY-MM-DD HH:MM EST|EDT | what | why | how)")
    return findings


# --------------------------------------------------------------------------
# §11 media receipts / §14 policy promotion / ports / mounts
# --------------------------------------------------------------------------

def tracked_files(cwd: Path | str) -> list[str]:
    root = repo_root(cwd)
    if root is None:
        return []
    return _names(run_git(root, "ls-files"))


def check_media(cwd: Path | str, config: dict | None = None) -> list[str]:
    cfg = config or load_config()
    root = repo_root(cwd)
    if root is None:
        return ["§11: not a git repository"]
    receipt_path = root / "receipts" / "media.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        if not isinstance(receipt, dict):
            receipt = {}
    except Exception:
        receipt = {}
    ttl = int(cfg.get("media_receipt_ttl_days", 30) or 30)
    cutoff = datetime.now(timezone.utc) - timedelta(days=ttl)
    findings: list[str] = []
    for name in tracked_files(root):
        if Path(name).suffix.lower() not in MEDIA_EXT:
            continue
        entry = receipt.get(name)
        if not isinstance(entry, dict) or "opened_at" not in entry:
            findings.append(f"§11: no inspection receipt for {name}")
            continue
        try:
            opened = datetime.fromisoformat(str(entry["opened_at"]).replace("Z", "+00:00"))
            if opened.tzinfo is None:
                opened = opened.replace(tzinfo=timezone.utc)
        except Exception:
            findings.append(f"§11: unreadable opened_at for {name}")
            continue
        if opened < cutoff:
            findings.append(f"§11: receipt older than {ttl}d for {name}")
    return findings


def check_policy_promotion(cwd: Path | str, config: dict | None = None) -> list[str]:
    cfg = config or load_config()
    names = set(cfg.get("policy_bearing_filenames") or [])
    if not names:
        return []
    root, staged = staged_files(cwd)
    if root is None:
        return []
    changed = [name for name in staged if Path(name).name in names]
    if not changed:
        return []
    accepted = root / "policy" / "accepted.md"
    if not accepted.is_file():
        return [f"§14: policy change ({', '.join(changed)}) with no policy/accepted.md"]
    try:
        lines = accepted.read_text(encoding="utf-8").splitlines()
    except OSError as exc:
        return [f"§14: policy/accepted.md unreadable: {exc}"]
    findings: list[str] = []
    for name in changed:
        base = Path(name).name
        ok = any(
            base in line
            and ('"' in line or "'" in line)
            and re.search(r"\d{4}-\d{2}-\d{2}", line)
            for line in lines
        )
        if not ok:
            findings.append(
                f"§14: {base} changed; policy/accepted.md needs a line with "
                'YYYY-MM-DD, a quoted user instruction, and the filename'
            )
    return findings


def check_port(port: int, config: dict | None = None) -> str | None:
    cfg = config or load_config()
    low, high = cfg.get("reserved_port_range", [2990, 3010])
    if low <= port <= high:
        return f"§13: {port} is in the reserved range {low}-{high}"
    registry = Path(str(cfg.get("port_registry", "")))
    if not registry.is_file():
        return f"§13: port registry not reachable: {registry}"
    try:
        text = registry.read_text(encoding="utf-8")
    except OSError as exc:
        return f"§13: port registry unreadable: {exc}"
    claimed = {int(m) for m in re.findall(r"\b(\d{3,5})\b", text)}
    if port not in claimed:
        return f"§13: {port} not claimed in {registry}"
    return None


def check_mount(path: str) -> str | None:
    import tempfile
    target = Path(path)
    if not target.exists():
        return f"§13: {target} does not exist"
    if not os.access(target, os.W_OK):
        return f"§13: {target} not writable"
    try:
        fd, tmp = tempfile.mkstemp(prefix=".steward-probe-", dir=str(target))
        os.write(fd, b"ok")
        os.close(fd)
        if Path(tmp).read_bytes() != b"ok":
            return f"§13: {target} write/read mismatch"
        os.unlink(tmp)
    except OSError as exc:
        return f"§13: {target} probe failed: {exc}"
    return None


# --------------------------------------------------------------------------
# transcript analysis (Stop hook)
# --------------------------------------------------------------------------

def analyze_transcript(path: Path) -> tuple[str | None, bool]:
    """Return (last assistant text, tools_used_in_final_turn).

    Transcript is JSONL. The final turn begins after the last user message.
    Returns (None, False) when the transcript is missing or unreadable.
    """
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None, False

    entries = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict):
            entries.append(obj)

    last_user = -1
    for index, entry in enumerate(entries):
        if entry.get("type") == "user":
            last_user = index

    last_text: str | None = None
    tools_used = False
    for entry in entries[last_user + 1:]:
        if entry.get("type") != "assistant":
            continue
        message = entry.get("message") or {}
        content = message.get("content")
        if isinstance(content, str):
            last_text = content
            continue
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and block.get("text"):
                last_text = block["text"]
            elif block.get("type") == "tool_use":
                tools_used = True

    return last_text, tools_used


def completion_claimed(text: str) -> bool:
    return bool(COMPLETION_RE.search(text))


# --------------------------------------------------------------------------
# installed-hook detection
# --------------------------------------------------------------------------

_RUNNERS = ("python", "sh", "bash", "zsh", "dash", "env")


def _is_runner(word: str) -> bool:
    name = Path(word).name
    return name in _RUNNERS or name.startswith("python")


def hook_scripts(command: str) -> list[Path]:
    """Paths of the scripts a hook command runs, in order."""
    scripts: list[Path] = []
    for segment in split_segments(command):
        argv = _strip_prefix(parse_argv(segment))
        index = 0
        while index < len(argv) and (_is_runner(argv[index]) or argv[index].startswith("-")):
            index += 1
        if index < len(argv):
            scripts.append(Path(_expand_home(argv[index])))
    return scripts


def is_own_hook(command: str, hooks: Path | None = None) -> bool:
    """True when the command runs a script from this installation's hooks dir."""
    root = hooks if hooks is not None else Path(__file__).resolve().parent
    return any(_is_under(script, root) for script in hook_scripts(str(command)))


# --------------------------------------------------------------------------
# audit of notable allowances
# --------------------------------------------------------------------------

COPY_TOOLS = ("cp", "mv", "rsync", "scp", "tar", "ditto")
KEY_BEARING_FILES = (".claude/settings.json", ".claude/.credentials.json")
ROLLBACK_RE = re.compile(r"(?<![A-Za-z0-9_.-])rollback(?![A-Za-z0-9_-])")


def _watched_files() -> list[str]:
    """Live key-bearing settings files, relative to the home directory."""
    files = list(KEY_BEARING_FILES)
    # The harness that is running may keep its settings in its own config folder.
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR", "")
    if config_dir:
        own = Path(config_dir).expanduser()
        try:
            files.append(str((own / "settings.json").relative_to(Path.home())))
        except ValueError:
            files.append(str(own / "settings.json"))
    return files


def notable_command(command: str) -> bool:
    """A copy/move naming a rollback point or a live key-bearing settings file."""
    prefixes = (str(Path.home()) + "/", "~/", "$HOME/")
    mentioned = [prefix + name for name in _watched_files() for prefix in prefixes]
    for segment in split_segments(command):
        argv = _strip_prefix(parse_argv(segment))
        if argv and Path(argv[0]).name in COPY_TOOLS and (
                ROLLBACK_RE.search(segment)
                or any(name in segment for name in mentioned)):
            return True
    return False


def audit_allowance(command: str, cwd: Path | str) -> None:
    """Append one line to runtime/audit.jsonl when an allowed command is notable."""
    try:
        if not notable_command(command):
            return
        log = STEWARD_ROOT / "runtime" / "audit.jsonl"
        log.parent.mkdir(parents=True, exist_ok=True)
        entry = {
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "command": command,
            "cwd": str(cwd),
        }
        with log.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(entry) + "\n")
    except Exception:
        pass


# --------------------------------------------------------------------------
# output helpers
# --------------------------------------------------------------------------

def block_message(title: str, findings: list[str], extra: str | None = None) -> str:
    lines = [f"STEWARD GATE — {title}", ""]
    lines.extend(f"  - {item}" for item in findings[:25])
    if len(findings) > 25:
        lines.append(f"  ... and {len(findings) - 25} more")
    if extra:
        lines.extend(["", extra])
    return "\n".join(lines)
