/**
 * REQUIREMENTS.md for the completion gate.
 *
 * The parser is a line-for-line port of the reference (`steward_lib.py`: `parse_requirements`,
 * `check_requirements`), so a row this gate treats as open is exactly a row the steward's own
 * `check requirements` reports. A check cell that names one literal command is re-run here as an
 * argv array: no shell and no Python, so the result is the same on macOS, Ubuntu and Windows.
 */
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../core/redact";

export interface RequirementRow {
  id: string;
  requirement: string;
  check: string;
  status: string;
  evidence: string;
}

const STATUSES: ReadonlySet<string> = new Set(["PASS", "FAIL", "NOT_RUN", "NA"]);

/** Table rows shaped `R<n> | requirement | check | status | evidence`. Anything else is ignored. */
export function parseRequirements(text: string): RequirementRow[] {
  const rows: RequirementRow[] = [];
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("|") && !/^R[0-9]+\s*\|/.test(line)) continue;
    const cells = line
      .replace(/^\|+/, "")
      .replace(/\|+$/, "")
      .split("|")
      .map((cell) => cell.trim());
    if (cells.length >= 5 && /^R[0-9]+$/.test(cells[0])) {
      rows.push({
        id: cells[0],
        requirement: cells[1],
        check: cells[2],
        status: cells[3],
        evidence: cells.slice(4).join("|").trim(),
      });
    }
  }
  return rows;
}

/** Null when the file cannot be read: the caller treats that as "nothing to verify". */
export function readRequirements(file: string): RequirementRow[] | null {
  try {
    return parseRequirements(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export interface OpenRow {
  row: RequirementRow;
  /** The reference checker's findings for this row, without its `§9: <file>: <id>:` prefix. */
  problems: string[];
  /** The status is FAIL or NOT_RUN: the row itself says its check has not passed. */
  unresolved: boolean;
}

/** Port of `check_requirements(path, strict=True)`: every row it reports, once, with its findings. */
export function openRequirements(rows: RequirementRow[]): OpenRow[] {
  const open: OpenRow[] = [];
  for (const row of rows) {
    const status = row.status.toUpperCase();
    const problems: string[] = [];
    if (status.startsWith("NA")) {
      const blob = `${row.status} ${row.evidence}`.toLowerCase();
      if (!blob.includes("trigger_false") && !blob.includes("trigger false")) problems.push("NA without trigger_false");
      if (!row.evidence) problems.push("NA without evidence");
    } else if (!STATUSES.has(status)) {
      problems.push(`status '${row.status}' is not one of PASS, FAIL, NOT_RUN, NA`);
    } else {
      if (status === "PASS" && !row.evidence) problems.push("PASS without evidence");
      if (status === "FAIL" || status === "NOT_RUN") problems.push(`not resolved (${status}): REPORT requires PASS or NA`);
    }
    if (problems.length) open.push({ row, problems, unresolved: status === "FAIL" || status === "NOT_RUN" });
  }
  return open;
}

/**
 * Programs a check cell may name. A cell is re-run only when it is exactly one literal command
 * that starts with one of these, so prose ("one live session shows two ports") and a command
 * buried in a sentence are read, never executed.
 */
export const KNOWN_RUNNERS: ReadonlySet<string> = new Set([
  "npm",
  "node",
  "python3",
  "git",
  "tsc",
  "bash",
  "sh",
  "flaude-admin",
  "ls",
  "cat",
  "grep",
  "test",
]);

export interface LiteralCommand {
  argv: string[];
  /** The command as written in the row, for messages. */
  display: string;
}

const RUNNER_HEAD = /^([A-Za-z0-9_.-]+)(?:\s|$)/;
/** Words that mark a bare cell as a sentence rather than a command ("npm test and npm run lint"). */
const PROSE_WORDS = new Set([
  "then", "and", "or", "should", "must", "show", "shows", "return", "returns", "exit", "exits", "print", "prints",
  "with", "without", "when", "if", "unless", "before", "after", "while",
]);

function runnerName(word: string): string {
  return (word.split(/[\\/]/).pop() || word).replace(/\.exe$/i, "").toLowerCase();
}

/**
 * Split a command line the way a shell would, without a shell. Returns null when the line needs
 * something only a shell can do: pipes, `&&`, `;`, redirects, `$` expansion, command substitution
 * or a comment. Globs and `~` are passed on literally.
 */
export function tokenize(text: string): string[] | null {
  const argv: string[] = [];
  let current = "";
  let started = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) current += text[++i];
      else if (ch === "$") return null;
      else current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        argv.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      current += text[++i];
      started = true;
      continue;
    }
    if ("|&;<>()`$".includes(ch) || (ch === "#" && !started)) return null;
    current += ch;
    started = true;
  }
  if (quote !== null) return null;
  if (started) argv.push(current);
  return argv;
}

/**
 * The one literal command a check cell names, or null when the cell is not something to execute:
 * prose, several commands, a command mixed into a sentence, an unknown program, or anything that
 * needs a shell.
 */
export function literalCommand(check: string): LiteralCommand | null {
  const cell = check.trim();
  const fenced = /^`([^`]+)`$/.exec(cell);
  const text = (fenced ? fenced[1] : RUNNER_HEAD.test(cell) ? cell : "").trim();
  if (!text) return null;
  const argv = tokenize(text);
  if (!argv || !argv.length) return null;
  const head = runnerName(argv[0]);
  if (!KNOWN_RUNNERS.has(head)) return null;
  if (!fenced && (head !== argv[0] || argv.slice(1).some((word) => PROSE_WORDS.has(word.replace(/[,?!]+$/, "").toLowerCase())))) return null;
  return { argv, display: text };
}

export type RerunOutcome = "passed" | "failed" | "timeout" | "skipped" | "error";

export interface RerunResult {
  id: string;
  outcome: RerunOutcome;
  /** The command as written in the row, when it names one this gate can run. */
  command: string | null;
  exitCode: number | null;
  /** A short, redacted excerpt of the command's combined output. */
  excerpt: string;
  /** Why the command was not run, or how it ended without an exit code. */
  note: string;
  ms: number;
}

/**
 * Checks the gate runs on its own. They only read. Anything else, including scripts and test
 * runners, is run only after this session itself ran the very same command, so a row written
 * into a project file can never make the gate execute something Claude Code never assessed.
 */
export const SAFE_RUNNERS: ReadonlySet<string> = new Set(["ls", "cat", "grep", "test"]);

/** One check never gets more than this. */
export const CHECK_TIMEOUT_MS = 120_000;
/** All re-runs together: a hook must answer well inside Claude Code's own 600 s limit. */
export const CHECK_BUDGET_MS = 240_000;

const CAPTURE_EACH = 4000;

interface Capture {
  head: string;
  tail: string;
  size: number;
}

function excerptOf(capture: Capture): string {
  const text = capture.size <= 700 ? capture.head : `${capture.head.slice(0, 350)} … ${capture.tail.slice(-350)}`;
  return redactText(text.replace(/\s+/g, " ").trim());
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

interface RawRun {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  output: string;
  timedOut: boolean;
  spawnError: NodeJS.ErrnoException | null;
}

function runCommand(argv: string[], cwd: string, timeoutMs: number): Promise<RawRun> {
  return new Promise((resolve) => {
    const capture: Capture = { head: "", tail: "", size: 0 };
    const take = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      capture.size += text.length;
      if (capture.head.length < CAPTURE_EACH) capture.head += text.slice(0, CAPTURE_EACH - capture.head.length);
      capture.tail = (capture.tail + text).slice(-CAPTURE_EACH);
    };
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (result: RawRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    // A new process group on POSIX lets a timed-out check be stopped with everything it started.
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (spawnError: NodeJS.ErrnoException) => finish({ exitCode: null, signal: null, output: "", timedOut: false, spawnError }));
    child.on("close", (exitCode, signal) => finish({ exitCode, signal, output: excerptOf(capture), timedOut: false, spawnError: null }));
    timer = setTimeout(() => {
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ exitCode: null, signal: "SIGKILL", output: excerptOf(capture), timedOut: true, spawnError: null });
    }, timeoutMs);
  });
}

/** On Windows `npm`, `npx` and `tsc` are `.cmd` shims, which cannot be spawned without a shell. */
const WINDOWS_SHIMS: Record<string, string[]> = {
  npm: ["npm", "bin", "npm-cli.js"],
  npx: ["npm", "bin", "npx-cli.js"],
  tsc: ["typescript", "bin", "tsc"],
};

/** The argv to spawn on this platform, or null when the command cannot be run here. */
function resolveOnWindows(argv: string[]): string[] | null {
  if (process.platform !== "win32" || argv[0].includes("/") || argv[0].includes("\\")) return argv;
  const shim = WINDOWS_SHIMS[runnerName(argv[0])];
  if (!shim) return argv;
  for (const dir of (process.env.PATH || "").split(";")) {
    if (!fs.existsSync(path.join(dir, `${argv[0]}.cmd`))) continue;
    const script = path.join(dir, "node_modules", ...shim);
    return fs.existsSync(script) ? [process.execPath, script, ...argv.slice(1)] : null;
  }
  return argv;
}

/**
 * Re-run, one at a time, the literal command each open FAIL / NOT_RUN row names. A row whose check
 * is prose is reported as not run; it is never guessed at.
 */
export async function rerunOpenRows(
  open: OpenRow[],
  cwd: string,
  options: { timeoutMs?: number; budgetMs?: number; ranCommands?: ReadonlySet<string> } = {},
): Promise<RerunResult[]> {
  const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
  const budgetMs = options.budgetMs ?? CHECK_BUDGET_MS;
  const started = Date.now();
  const results: RerunResult[] = [];
  const record = (id: string, outcome: RerunOutcome, command: string | null, note: string, extra: Partial<RerunResult> = {}): void => {
    results.push({ id, outcome, command, exitCode: null, excerpt: "", note, ms: 0, ...extra });
  };
  for (const item of open) {
    const { row } = item;
    if (!item.unresolved) continue;
    const command = literalCommand(row.check);
    if (!command) {
      record(row.id, "skipped", null, row.check ? "the check is not one literal command this gate can run" : "the row names no check");
      continue;
    }
    if (!SAFE_RUNNERS.has(runnerName(command.argv[0])) && !options.ranCommands?.has(command.display.replace(/\s+/g, " ").trim())) {
      record(row.id, "skipped", command.display, "it is not a read-only check, and this session has not run that exact command, so the gate does not run it either; run it yourself and record the result");
      continue;
    }
    if (Date.now() - started >= budgetMs) {
      record(row.id, "skipped", command.display, "the time budget for re-running checks ran out before this one");
      continue;
    }
    const argv = resolveOnWindows(command.argv);
    if (!argv) {
      record(row.id, "error", command.display, `${runnerName(command.argv[0])} is a command shim on Windows; name a node command instead`);
      continue;
    }
    const at = Date.now();
    const run = await runCommand(argv, cwd, Math.max(1, Math.min(timeoutMs, budgetMs - (at - started))));
    const ms = Date.now() - at;
    if (run.spawnError) {
      record(row.id, "error", command.display, run.spawnError.code === "ENOENT" ? `${argv[0]} is not installed here` : `it could not start (${run.spawnError.code || run.spawnError.message})`, { ms });
    } else if (run.timedOut) {
      record(row.id, "timeout", command.display, "it was stopped", { excerpt: run.output, ms });
    } else {
      record(row.id, run.exitCode === 0 ? "passed" : "failed", command.display, run.exitCode === null ? `it ended by signal ${run.signal}` : "", {
        exitCode: run.exitCode,
        excerpt: run.exitCode === 0 ? "" : run.output,
        ms,
      });
    }
  }
  return results;
}
