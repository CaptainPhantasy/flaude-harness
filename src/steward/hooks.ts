#!/usr/bin/env node
/**
 * Steward Core hooks: the completion half of the steward, as a portable Claude Code hook.
 *
 *   <node> hooks.js stop           re-run the open requirement checks, ask another vendor, block or allow
 *   <node> hooks.js session-start  nothing to do (exit 0, nothing printed)
 *
 * Stop contract (https://code.claude.com/docs/en/hooks, "Stop input" and "Stop decision control",
 * read 2026-12-04): stdin is the event JSON (`session_id`, `prompt_id`, `transcript_path`, `cwd`,
 * `stop_hook_active`, `last_assistant_message`); exit 0 with `{"decision":"block","reason":"..."}`
 * on stdout keeps the turn going and shows `reason` to the model; exit 0 without it lets the turn
 * end. Claude never sees the stderr of a hook that exits 0, so what the user must read also goes
 * out as `systemMessage`.
 *
 * Every failure fails open: a broken gate lets the turn end with one plain line on stderr.
 * Portable by construction: no shell, no POSIX-only calls, no fd passing.
 */
import crypto from "node:crypto";
import path from "node:path";
import { FlightRecorder } from "../core/log";
import { resolvePaths } from "../core/paths";
import { readJson, writeJsonAtomic } from "../core/registry";
import { redactText } from "../core/redact";
import { lookupRecords, type Passage } from "../router/records";
import { loadLedger, normalizeQuestion } from "../router/steward";
import { openRequirements, readRequirements, rerunOpenRows, type OpenRow, type RequirementRow, type RerunResult } from "./requirements";
import {
  REPORT_CHARS,
  VERIFY_SYSTEM,
  VERIFY_TIMEOUT_MS,
  buildVerifyPrompt,
  findRouterSession,
  parseVerdict,
  normalizeCommand,
  readTranscript,
  requestVerify,
  selectUserMessages,
  requestExtract,
  truncate,
  userOnlyMarkers,
  type Extracted,
  type ExtractInput,
  type RouterSession,
  type Transcript,
  type Verdict,
  type VerifyInput,
  type VerifyReply,
} from "./verify";

/** Claude Code cancels a command hook at its `timeout` and then renders no decision: stop first. */
const HARD_DEADLINE_MS = 540_000;
/** stdin is a pipe that ends; were it a terminal instead, do not wait for it. */
const STDIN_CAP_MS = 2_000;
/** Claude Code keeps at most 10,000 characters of a hook string. */
const MAX_REASON_CHARS = 6000;
const ROUNDS_KEPT = 12;
const ITEMS_SHOWN = 8;
const SAFE_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export interface HookPayload {
  session_id?: string;
  prompt_id?: string;
  transcript_path?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: unknown;
  hook_event_name?: string;
}

export interface Finding {
  /** `R<n>` when the finding belongs to a row; otherwise whatever the vendor named, or empty. */
  id: string;
  source: "row" | "check" | "vendor";
  problem: string;
  fix: string;
  /** Identity for the no-progress rule. It leaves out anything that changes between runs, such as command output. */
  key: string;
  /** R137: needs a decision only the user can make. Never handed to the model as work. */
  userOnly: boolean;
}

export interface Evaluation {
  decision: "allow" | "block";
  repairable: Finding[];
  userOnly: Finding[];
}

export interface StopDeps {
  env: NodeJS.ProcessEnv;
  stateDir: string;
  readRequirements(file: string): RequirementRow[] | null;
  rerun(open: OpenRow[], cwd: string, ranCommands: readonly string[]): Promise<RerunResult[]>;
  readTranscript(file: string): Transcript;
  findSession(payload: HookPayload): RouterSession | null;
  verify(input: VerifyInput): Promise<VerifyReply>;
  /** What the project's records hold for a question (R134). The default reads the project folder. */
  records?(question: string, cwd: string): Passage[];
  /** This session's decision ledger. The default reads the session's ledger file. */
  ledger?(session: RouterSession | null): Array<{ question: string; answer: string }>;
  /** A vendor other than the working one reads the records and says whether they answer the question. */
  extract?(input: ExtractInput): Promise<{ read: Extracted | null; error: string | null }>;
  now(): number;
  log: { write(event: Record<string, unknown>): void };
}

export interface HookOutput {
  stdout: string;
  stderr: string;
  decision: "allow" | "block";
  event: Record<string, unknown>;
}

export class GateError extends Error {}

export function defaultDeps(env: NodeJS.ProcessEnv = process.env): StopDeps {
  const stateDir = env.FLAUDE_STATE_DIR || resolvePaths(env).stateDir;
  return {
    env,
    stateDir,
    readRequirements,
    rerun: (open, cwd, ranCommands) => rerunOpenRows(open, cwd, { ranCommands: new Set(ranCommands.map(normalizeCommand)) }),
    readTranscript,
    findSession: (payload) => findRouterSession(path.join(stateDir, "sessions"), payload.session_id, env),
    verify: requestVerify,
    records: (question, cwd) => lookupRecords(question, cwd).passages,
    ledger: (session) => (session ? loadLedger(path.join(stateDir, "sessions", session.sessionId, "ledger.json")) : []),
    extract: requestExtract,
    now: () => Date.now(),
    log: new FlightRecorder([path.join(stateDir, "flight.jsonl")]),
  };
}

const norm = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const reasonOf = (err: unknown): string => redactText(err instanceof Error ? err.message : String(err));
const plural = (count: number, one: string, many = `${one}s`): string => (count === 1 ? one : many);

/* ------------------------------------------------------------------ decision */

function rowFinding(item: OpenRow, rerun: RerunResult | undefined): Finding {
  const { row } = item;
  const label = `${row.id} (${row.status || "no status"})`;
  const record = `set ${row.id} to PASS with the command and its real output as evidence, to FAIL with what blocks it, or to NA with trigger_false`;
  if (!item.unresolved) {
    const notApplicable = item.problems.some((problem) => problem.startsWith("NA"));
    return {
      id: row.id,
      source: "row",
      userOnly: false,
      problem: `${label}: ${item.problems.join("; ")}`,
      fix: notApplicable
        ? `if ${row.id} does not apply, write trigger_false and the reason in its status or evidence cell; otherwise give it its real status with evidence`
        : item.problems.some((problem) => problem.startsWith("status"))
          ? `set the status of ${row.id} to PASS, FAIL, NOT_RUN or NA`
          : `run the check named in ${row.id} and put its command and output in the evidence cell, or set the honest status`,
      key: `row|${row.id}|${norm(item.problems.join(";"))}`,
    };
  }
  if (!rerun) {
    return { id: row.id, source: "row", userOnly: false, problem: `${label}: ${item.problems[0]}`, fix: `run the check, then ${record}`, key: `row|${row.id}|${norm(item.problems[0])}` };
  }
  const command = rerun.command ? `\`${rerun.command}\`` : "its check";
  switch (rerun.outcome) {
    case "failed":
      return {
        id: row.id,
        source: "check",
        userOnly: false,
        problem: `${label}: the check ${command} was re-run and exited ${rerun.exitCode} (0 expected). Output: ${rerun.excerpt || "(no output)"}`,
        fix: `make this check pass, then ${record}`,
        key: `check|${row.id}|failed|${rerun.exitCode}|${rerun.command}`,
      };
    case "timeout":
      return {
        id: row.id,
        source: "check",
        userOnly: false,
        problem: `${label}: the check ${command} was re-run and did not finish within the time limit, so it was stopped`,
        fix: `make this check finish, then ${record}`,
        key: `check|${row.id}|timeout|${rerun.command}`,
      };
    case "passed":
      return {
        id: row.id,
        source: "check",
        userOnly: false,
        problem: `${label}: the row is out of date; its check ${command} was re-run and passed (exit 0)`,
        fix: `if the work itself is complete, set ${row.id} to PASS with the command and its exit code as evidence; otherwise finish the work first`,
        key: `check|${row.id}|passed|${rerun.command}`,
      };
    case "error":
      return {
        id: row.id,
        source: "check",
        userOnly: false,
        problem: `${label}: the check ${command} could not be re-run here (${rerun.note})`,
        fix: `run it yourself, then ${record}`,
        key: `check|${row.id}|error|${rerun.command}|${norm(rerun.note)}`,
      };
    default:
      return {
        id: row.id,
        source: "check",
        userOnly: false,
        problem: `${label}: the row is open and its check was not re-run (${rerun.note})`,
        fix: `run the check "${truncate(row.check, 160)}" yourself, then ${record}`,
        key: `check|${row.id}|skipped|${rerun.command || ""}|${norm(rerun.note)}`,
      };
  }
}

/**
 * The decision table. Open rows are findings on their own: they are defects in the project's own
 * record, which the model can repair whatever the second vendor says. A vendor finding that needs
 * the user's decision (R137) is set apart and never counts as a reason to block.
 */
export function evaluate(open: OpenRow[], reruns: Map<string, RerunResult>, verdict: Verdict | null): Evaluation {
  const repairable: Finding[] = [];
  const userOnly: Finding[] = [];
  for (const item of open) {
    const finding = rowFinding(item, item.unresolved ? reruns.get(item.row.id) : undefined);
    (finding.userOnly ? userOnly : repairable).push(finding);
  }
  for (const raw of verdict?.findings || []) {
    const id = raw.requirement.trim();
    const finding: Finding = {
      id: /^R[0-9]+$/.test(id) ? id.toUpperCase() : id,
      source: "vendor",
      userOnly: userOnlyMarkers(`${raw.problem} ${raw.fix}`).length > 0,
      problem: raw.problem,
      fix: raw.fix || "address it, then record the result in REQUIREMENTS.md",
      key: `vendor|${id}|${norm(raw.problem)}`,
    };
    (finding.userOnly ? userOnly : repairable).push(finding);
  }
  return { decision: repairable.length ? "block" : "allow", repairable, userOnly };
}

/* ------------------------------------------------------------------ no-progress rule (R136) */

export interface RoundRecord {
  at: string;
  promptId: string | null;
  decision: "allow" | "block";
  verdict: string;
  keys: string[];
  findings: { id: string; problem: string; fix: string; userOnly: boolean }[];
}

export interface VerificationState {
  rounds: RoundRecord[];
}

export function readVerificationState(file: string): VerificationState {
  const parsed = readJson<Partial<VerificationState>>(file, null);
  const rounds = parsed && Array.isArray(parsed.rounds) ? parsed.rounds.filter((round) => round && Array.isArray(round.keys)) : [];
  return { rounds };
}

/**
 * True when this round's finding set is the previous round's. A new user prompt (`prompt_id`)
 * starts over: a fresh instruction is a fresh chance, not more of the same.
 */
export function repeatsPreviousRound(state: VerificationState, keys: string[], promptId: string | null): boolean {
  const previous = state.rounds[state.rounds.length - 1];
  if (!previous) return false;
  if (promptId && previous.promptId && promptId !== previous.promptId) return false;
  return [...previous.keys].sort().join("\n") === [...keys].sort().join("\n");
}

export function withRound(state: VerificationState, round: RoundRecord): VerificationState {
  return { rounds: [...state.rounds, round].slice(-ROUNDS_KEPT) };
}

function verificationFile(stateDir: string, session: RouterSession | null, hookSessionId: string): string {
  const raw = session ? session.sessionId : `hook-${hookSessionId || "unknown"}`;
  const name = SAFE_NAME.test(raw) ? raw : `hook-${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16)}`;
  return path.join(stateDir, "sessions", name, "verification.json");
}

/* ------------------------------------------------------------------ messages */

/** A row or check finding already names its row in the problem; a vendor finding gets its id in front. */
const labelled = (item: Finding): string => `${item.source === "vendor" && item.id ? `${item.id}: ` : ""}${item.problem}`;
const listItems = (items: Finding[], limit = ITEMS_SHOWN): string => items.slice(0, limit).map((item) => `- ${labelled(item)}`).join("\n");

function blockReason(work: Finding[], userOnly: Finding[], second: { verdict: string; provider: string | null; model: string | null } | null): string {
  const lines = [
    `The completion gate stopped this turn. ${work.length} item${plural(work.length, " is", "s are")} still open, and ${work.length === 1 ? "it is" : "they are"} yours to finish.`,
    "Do each fix, then try to finish again.",
    "Recording the real result in REQUIREMENTS.md is part of the task, not a request to the user: use a file-writing tool you are permitted to use.",
  ];
  work.slice(0, ITEMS_SHOWN).forEach((item, index) => {
    lines.push("", `${index + 1}. ${labelled(item)}`, `   Fix: ${item.fix}`);
  });
  if (work.length > ITEMS_SHOWN) {
    lines.push("", `... and ${work.length - ITEMS_SHOWN} more: ${work.slice(ITEMS_SHOWN).map((item) => item.id || "unnamed").join(", ")}`);
  }
  if (userOnly.length) {
    const one = userOnly.length === 1;
    lines.push(
      "",
      `${userOnly.length} item${plural(userOnly.length, "")} ${one ? "needs" : "need"} a decision only the user can make. ${one ? "It has" : "They have"} been put to the user and ${one ? "is" : "are"} not your work; do not act on ${one ? "it" : "them"} until the user answers:`,
    );
    userOnly.slice(0, 5).forEach((item) => lines.push(`- ${labelled(item)}`));
  }
  if (second) lines.push("", `Second opinion: ${second.verdict} from ${second.provider || "a different vendor"}${second.model ? ` (${second.model})` : ""}.`);
  return truncate(lines.join("\n"), MAX_REASON_CHARS);
}

function questionsText(userOnly: Finding[]): string {
  const one = userOnly.length === 1;
  const lines = [
    `The completion gate has ${userOnly.length} question${plural(userOnly.length, "")} for you. ${one ? "It is" : "They are"} not the agent's work; the agent has been told not to act until you answer.`,
  ];
  userOnly.slice(0, 5).forEach((item) => lines.push(`- ${labelled(item)}${item.fix ? ` Suggested next step: ${item.fix}` : ""}`));
  return lines.join("\n");
}

function summaryLine(rows: number, open: number, reruns: RerunResult[], second: string): string {
  const parts = [`${rows} requirement ${plural(rows, "row")} (${rows - open} closed${open ? `, ${open} still open` : ""})`];
  if (reruns.length) {
    const passed = reruns.filter((result) => result.outcome === "passed").length;
    const failed = reruns.filter((result) => result.outcome === "failed").length;
    const rest = reruns.length - passed - failed;
    parts.push(`${reruns.length} ${plural(reruns.length, "check")} re-run (${passed} passed${failed ? `, ${failed} failed` : ""}${rest ? `, ${rest} not completed` : ""})`);
  }
  parts.push(second);
  return `steward: completion check done: ${parts.join(", ")}; letting the turn end.`;
}

function gateSwitchedOff(cwd: string): boolean {
  return readJson<{ completionGate?: unknown }>(path.join(cwd, ".flaude", "steward.json"), null)?.completionGate === false;
}

function refusalSwitchedOff(cwd: string): boolean {
  return readJson<{ interviewRefusal?: unknown }>(path.join(cwd, ".flaude", "steward.json"), null)?.interviewRefusal === false;
}

/* ------------------------------------------------------------------ pre-answer (R134) */

export interface PreanswerHit {
  question: string;
  /** `ledger`: the user said it in this session. `records`: a record may answer. `read`: a second vendor read the answer in a record. */
  source: "records" | "ledger" | "read";
  lines: string[];
  passages: Passage[];
}

const LABEL_LINE = /^[A-Z][A-Z_ /()-]{1,28}:\s/;

/**
 * The question a reply puts to its reader. It is the last sentence of the last paragraph when that
 * ends in a question mark, or, when the reply opens with the question and the report follows it,
 * the whole first paragraph. Labels such as `NEXT:` and list marks are never part of it.
 */
export function proseQuestion(text: string): string | null {
  const paragraphs = text.trim().split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean);
  const closing = closingQuestion(paragraphs[paragraphs.length - 1] ?? "");
  if (closing || paragraphs.length < 2) return closing;
  return closingQuestion(paragraphs[0]!);
}

function closingQuestion(paragraph: string): string | null {
  // A sentence ends at . ! or ? followed by whitespace; what comes after the last one is the closing sentence.
  const ends = [...paragraph.matchAll(/[.!?](?=\s)/g)];
  const tail = paragraph.slice(ends.length ? (ends[ends.length - 1]!.index ?? 0) + 1 : 0).trim();
  const lines = tail.split("\n").map((line) => line.trim()).filter(Boolean);
  while (lines.length > 1 && (LABEL_LINE.test(lines[0]!) || /^[*_\-•|]+\s*$/.test(lines[0]!))) lines.shift();
  const clean = lines.join(" ").replace(/[*_`]/g, "").replace(/^[-•|\s]+/, "").trim();
  return clean.endsWith("?") && clean.length >= 12 && clean.length <= 400 ? clean : null;
}

/* ------------------------------------------------------------------ one path, and no stop while next is known */

const HEDGE_PATTERNS: Array<{ name: string; rx: RegExp }> = [
  { name: "would you like", rx: /\bwould you like\b/i },
  { name: "do you want me to", rx: /\bdo you want me to\b/i },
  { name: "should I", rx: /\bshould i\b/i },
  { name: "shall I", rx: /\bshall i\b/i },
  { name: "let me know", rx: /\blet me know\b/i },
  { name: "you could", rx: /\byou could\b/i },
  { name: "you can either", rx: /\byou can either\b/i },
  { name: "I can either", rx: /\bi can either\b/i },
  { name: "I could either", rx: /\bi could either\b/i },
  { name: "we could", rx: /\bwe could\b/i },
  { name: "options menu", rx: /\boptions?\s*:/i },
  { name: "option A/B", rx: /\boption\s+[a-z0-9]\b/i },
  { name: "up to you", rx: /\bit'?s up to you\b/i },
  { name: "your call", rx: /\byour (call|choice)\b/i },
  { name: "both valid", rx: /\bboth (are|work|is) (valid|fine|acceptable|okay|ok)\b/i },
  { name: "either works", rx: /\beither (approach|option|way) (works|is fine)\b/i },
  { name: "if you want", rx: /\bif you (want|need|prefer)\b/i },
  { name: "feel free", rx: /\bfeel free\b/i },
  { name: "happy to", rx: /\bi'?d be happy to\b/i },
  { name: "would you prefer", rx: /\bwould you prefer\b/i },
  { name: "which would you prefer", rx: /\bwhich would you prefer\b/i },
  { name: "you may want", rx: /\byou may want to\b/i },
  { name: "choose one", rx: /\bchoose (one|between)\b/i },
  { name: "two options", rx: /\b(two|several|multiple) (options|approaches|choices)\b/i },
];

/** Hedging or a menu instead of the one path the goal and the evidence determine. */
export function hedgeFindings(text: string): string[] {
  return HEDGE_PATTERNS.filter(({ rx }) => rx.test(text)).map(({ name }) => name);
}

export function hedgeReason(findings: string[]): string {
  return [
    "The steward stopped this turn: it hedges or offers choices instead of taking the path the stated goal and the evidence determine.",
    `Found: ${findings.join(", ")}.`,
    "Choose one path, say in one line what you chose and why it serves the stated goal, and do it now.",
    "If the choice is genuinely the user's, use one `QUESTION:` line with your recommendation; never a menu and never permission for the obvious next step.",
  ].join(" ");
}

/** A known next action means the turn continues: NEXT must be NONE to stop. */
export function nextActionFindings(text: string): string[] {
  const match = /^\s*NEXT:\s*(.*)$/im.exec(text);
  if (!match) return [];
  const next = (match[1] ?? "").trim();
  if (/^NONE\b/i.test(next)) return [];
  const blocker = /^\s*BLOCKER:\s*(.*)$/im.exec(text)?.[1]?.trim() ?? "";
  if (blocker && !/^NONE\b/i.test(blocker)) return [];
  if (/^\s*QUESTION:\s*(\S.*)$/m.test(text)) return [];
  return [next || "(NEXT is empty; name the next action, or NONE)"];
}

export function nextActionReason(next: string): string {
  return [
    "The steward stopped this turn: the next action is known (NEXT is not NONE), so the turn does not end.",
    `Do it now, in this session: ${next}`,
    "Stop only when NEXT is NONE, a §4 BLOCKER is named, or a `QUESTION:` line puts one choice to the user.",
  ].join(" ");
}

const RECOMMENDATION = /\b(i recommend|my recommendation|the path i recommend|i would use|i'll use|i will use|the default is|i suggest)\b/i;

/** True when the reply names the path it recommends. */
export function hasRecommendation(text: string): boolean {
  return RECOMMENDATION.test(text);
}

/** A `QUESTION:` line must name the path the model recommends, not only ask. */
export function questionRecommendationFindings(text: string): string[] {
  if (!/^\s*QUESTION:\s*(\S.*)$/m.test(text)) return [];
  if (hasRecommendation(text)) return [];
  return ["a `QUESTION:` line with no recommended path"];
}

export function recommendationReason(): string {
  return [
    "The steward stopped this turn: it put a question to the user without recommending a path.",
    "State the path you recommend and why, in one line, with the question; then the user can decide.",
    "A menu is never acceptable; a recommendation is always required.",
  ].join(" ");
}

/** For each question put to the user: the record or the earlier answer that settles it, or nothing. */
export function preanswerHits(
  question: string | null,
  records: (question: string) => Passage[],
  ledger: Array<{ question: string; answer: string }>,
): PreanswerHit | null {
  if (!question || userOnlyMarkers(question).length) return null;
  const wanted = normalizeQuestion(question);
  const earlier = ledger.find((entry) => {
    const have = normalizeQuestion(entry.question);
    return have === wanted || have.endsWith(` ${wanted}`) || wanted.endsWith(` ${have}`);
  });
  if (earlier && earlier.answer.trim()) return { question, source: "ledger", lines: [earlier.answer.trim()], passages: [] };
  const passages = records(question);
  if (!passages.length) return null;
  return { question, source: "records", lines: passages.map((passage) => `${passage.file}:${passage.line}  ${passage.text}`), passages };
}

/** What the model is told when its closing question is already answered: continue, and do not ask again. */
export function preanswerReason(hit: PreanswerHit): string {
  const from = {
    ledger: "The user already answered it in this session:",
    read: "A second vendor read the project's records and found the answer:",
    records: "The project's own records answer it:",
  }[hit.source];
  return [
    `You ended the turn by putting a question to the user: "${hit.question}"`,
    from,
    ...hit.lines.slice(0, 3).map((line) => `  ${truncate(line, 400)}`),
    "The user was not asked. Unless the user told you, in their own words, to put this very question to them: take the answer from what is above, continue the work, and say in one line where the answer came from. If the same question ends your next reply, it goes to the user.",
  ].join("\n");
}

/* ------------------------------------------------------------------ the Stop hook */

/** The Stop hook. Whatever goes wrong inside, the turn ends: the caller gets an allow and one plain line. */
export async function runStop(payload: HookPayload, deps: StopDeps): Promise<HookOutput> {
  try {
    return await verify(payload, deps);
  } catch (err) {
    return giveUp(`the completion check could not run (${reasonOf(err)})`, deps);
  }
}

async function verify(payload: HookPayload, deps: StopDeps): Promise<HookOutput> {
  const started = deps.now();
  const notes: string[] = [];
  const base: Record<string, unknown> = { event: "verification", gate: "steward", hookEvent: "stop", hookSession: payload.session_id || null, promptId: payload.prompt_id || null };
  const out: HookOutput = { stdout: "", stderr: "", decision: "allow", event: base };
  const note = (line: string): void => {
    notes.push(redactText(line));
  };
  const finish = (): HookOutput => {
    out.stderr = notes.length ? `${notes.join("\n")}\n` : "";
    return out;
  };
  const stopEarly = (reason: string): HookOutput => {
    out.event = { ...base, decision: "allow", reason };
    deps.log.write(out.event);
    return finish();
  };

  // 1. A turn the gate itself continued is never blocked again: that could never end.
  if (payload.stop_hook_active === true) {
    note("steward: this turn was already continued by the completion gate; letting it end.");
    return stopEarly("stop_hook_active");
  }
  const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();

  let session: RouterSession | null = null;
  try {
    session = deps.findSession(payload);
  } catch (err) {
    note(`steward: the session's router could not be found (${reasonOf(err)}); no second opinion was asked.`);
  }

  // 2. One path, and no stopping while the next action is known.
  let finalText = typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : "";
  if (!finalText.trim() && payload.transcript_path) {
    try {
      finalText = deps.readTranscript(payload.transcript_path).finalReport;
    } catch {
      // The requirements half reports an unreadable transcript with the exact reason.
    }
  }
  const blockWith = (reason: string, why: string): HookOutput => {
    out.decision = "block";
    out.stdout = JSON.stringify({ decision: "block", reason: redactText(truncate(reason, MAX_REASON_CHARS)) });
    out.event = { ...base, decision: "block", reason: why, session: session ? session.sessionId : null };
    deps.log.write(out.event);
    return finish();
  };
  const hedges = hedgeFindings(finalText);
  if (hedges.length) {
    note(`steward: the turn hedged (${hedges.join(", ")}); the model continues on one path.`);
    return blockWith(hedgeReason(hedges), "hedge");
  }
  const nextActions = nextActionFindings(finalText);
  if (nextActions.length) {
    note(`steward: NEXT is not NONE (${nextActions[0]}); the model continues.`);
    return blockWith(nextActionReason(nextActions[0]!), "next-action");
  }
  const noRecommendation = questionRecommendationFindings(finalText);
  if (noRecommendation.length) {
    note("steward: the question carried no recommendation; the model continues.");
    return blockWith(recommendationReason(), "question-recommendation");
  }

  // 3. A question to the user that is already answered (R134). It is found first, because it
  //    must hold the turn even where nothing else does.
  let answered: PreanswerHit | null = null;
  if (!refusalSwitchedOff(cwd) && (deps.records || deps.ledger)) {
    try {
      const question = proseQuestion(finalText);
      if (question) {
        const entries = deps.ledger ? deps.ledger(session) : [];
        answered = preanswerHits(question, (asked) => (deps.records ? deps.records(asked, cwd) : []), entries);
        // A record may answer; a second vendor reads it and says. Only its reading is applied as fact.
        if (answered?.source === "records" && deps.extract && session) {
          const { read } = await deps.extract({ baseUrl: session.baseUrl, controlToken: session.controlToken, question, passages: answered.passages, excludeProvider: session.lastProvider || undefined });
          if (read) {
            // The model's id already names its vendor; a vendor with no model id is named alone.
            const reader = read.model || read.provider || "a second vendor";
            answered = { question, source: "read", lines: [`${read.answer}  (${read.file}${read.line ? `:${read.line}` : ""}; read by ${reader})`], passages: [] };
          }
        }
      }
    } catch (err) {
      note(`steward: the question could not be checked against the project's records (${reasonOf(err)}).`);
    }
  }
  // One block that carries the answered question, with whatever else keeps the turn open.
  const askAgain = answered ? preanswerReason(answered) : "";
  const origin = answered ? { records: "in the project's records", ledger: "by the user earlier in this session", read: "by a second vendor reading the project's records" }[answered.source] : "";

  // A question that will reach the user must carry the recommended path.
  if (!answered && proseQuestion(finalText) && !hasRecommendation(finalText)) {
    note("steward: the question would reach the user without a recommendation; the model continues.");
    return blockWith(recommendationReason(), "question-recommendation");
  }

  // 3. The project's off switch (R138).
  if (gateSwitchedOff(cwd)) {
    if (askAgain) {
      note(`steward: the completion gate is switched off for this project, but the turn ended on a question that is already answered ${origin}; the model continues.`);
      return blockWith(askAgain, "preanswer");
    }
    note("steward: the completion gate is switched off for this project (.flaude/steward.json); letting the turn end.");
    return stopEarly("off");
  }
  // 4. The requirement table.
  const rows = deps.readRequirements(path.join(cwd, "REQUIREMENTS.md"));
  if (!rows || !rows.length) {
    if (askAgain) {
      note(`steward: ${rows && !rows.length ? "REQUIREMENTS.md holds no requirement rows" : `${path.basename(cwd)} has no REQUIREMENTS.md`}, but the turn ended on a question that is already answered ${origin}; the model continues.`);
      return blockWith(askAgain, "preanswer");
    }
    note(rows ? "steward: REQUIREMENTS.md holds no requirement rows, so there is nothing to verify; letting the turn end." : `steward: ${path.basename(cwd)} has no REQUIREMENTS.md, so there is nothing to verify; letting the turn end.`);
    return stopEarly(rows ? "no-rows" : "no-requirements");
  }
  const open = openRequirements(rows);

  // 4. The transcript: the user's own words to judge against, and the commands this session ran.
  //    Without the user's words there is nothing to judge against.
  if (!payload.transcript_path) throw new GateError("the hook input named no transcript");
  let transcript: Transcript;
  try {
    transcript = deps.readTranscript(payload.transcript_path);
  } catch (err) {
    throw new GateError(`the transcript could not be read (${reasonOf(err)})`);
  }

  // 5. What can be re-run mechanically: read-only checks, and only what this session already ran.
  const reruns = await deps.rerun(open, cwd, transcript.ranCommands);
  const rerunById = new Map(reruns.map((result) => [result.id, result]));
  const claimed = finalText.trim();
  const finalReport = truncate(claimed || transcript.finalReport, REPORT_CHARS);
  const prompt = buildVerifyPrompt({ userMessages: selectUserMessages(transcript.userMessages), closedCount: rows.length - open.length, open, reruns, finalReport });

  let reply: VerifyReply | null = null;
  let verdict: Verdict | null = null;
  let verifyLatencyMs: number | null = null;
  if (session) {
    const verifyStarted = deps.now();
    try {
      reply = await deps.verify({ baseUrl: session.baseUrl, controlToken: session.controlToken, system: VERIFY_SYSTEM, prompt, excludeProvider: session.lastProvider || undefined, timeoutMs: VERIFY_TIMEOUT_MS });
    } catch (err) {
      reply = { ok: false, provider: null, model: null, text: "", usage: null, error: reasonOf(err) };
    }
    verifyLatencyMs = deps.now() - verifyStarted;
    if (reply.ok) {
      verdict = parseVerdict(reply.text);
      if (verdict.verdict === "UNPARSEABLE") note(`steward: the second opinion (${reply.provider || "the verifying vendor"}) was not valid JSON, so it was not used.`);
    } else {
      note(`steward: no second opinion was available (${reply.error || "the router gave no reason"}).`);
    }
  } else {
    note("steward: no FLAUDE router was found for this session, so no second opinion was asked.");
  }
  const verdictName = verdict ? verdict.verdict : reply?.ok ? "UNPARSEABLE" : "UNAVAILABLE";

  // 6. Decide, then apply the no-progress rule (R136).
  const evaluation = evaluate(open, rerunById, verdict);
  // Keys are stored, so they are redacted like everything else that leaves this process.
  const keys = evaluation.repairable.concat(evaluation.userOnly).map((finding) => redactText(finding.key)).sort();
  const stateFile = verificationFile(deps.stateDir, session, payload.session_id || "");
  const state = readVerificationState(stateFile);
  const repeat = evaluation.decision === "block" && repeatsPreviousRound(state, keys, payload.prompt_id || null);
  const gateBlocks = evaluation.decision === "block" && !repeat;
  out.decision = gateBlocks || askAgain ? "block" : "allow";
  const { repairable, userOnly } = evaluation;
  const round: RoundRecord = {
    at: new Date(deps.now()).toISOString(),
    promptId: payload.prompt_id || null,
    decision: out.decision,
    verdict: verdictName,
    keys,
    findings: [...repairable.map((finding) => ({ ...finding, userOnly: false })), ...userOnly].map((finding) => ({
      id: redactText(finding.id),
      problem: redactText(finding.problem),
      fix: redactText(finding.fix),
      userOnly: finding.userOnly,
    })),
  };
  try {
    writeJsonAtomic(stateFile, withRound(state, round));
  } catch (err) {
    note(`steward: this round could not be recorded in the session's verification.json (${reasonOf(err)}); the no-progress rule starts fresh next time.`);
  }
  const second = reply?.ok ? { verdict: verdictName, provider: reply.provider, model: reply.model } : null;
  const secondText = second
    ? `second opinion ${second.verdict} from ${second.provider || "a different vendor"}${second.model ? ` (${second.model})` : ""}`
    : `no second opinion${reply?.error ? ` (${reply.error})` : ""}`;

  if (out.decision === "block") {
    out.stdout = JSON.stringify({
      decision: "block",
      reason: redactText(truncate([gateBlocks ? blockReason(repairable, userOnly, second) : "", askAgain].filter(Boolean).join("\n\n"), MAX_REASON_CHARS)),
      ...(userOnly.length ? { systemMessage: redactText(truncate(questionsText(userOnly), 4000)) } : {}),
    });
    note(
      `steward: stopped the turn end${gateBlocks ? ` with ${repairable.length} item${plural(repairable.length, "")} still open for the agent` : ""}${userOnly.length ? `; ${userOnly.length} question${plural(userOnly.length, "")} put to the user` : ""}${askAgain ? `; the closing question was already answered ${origin}` : ""}.`,
    );
  } else if (repeat) {
    // 7. The same findings as last round: blocking again would change nothing.
    note(
      `steward: the same items are still open as in the previous round, so blocking again would change nothing; letting the turn end. Still open: ${repairable.map((finding) => finding.id || "unnamed").join(", ")}.`,
    );
    out.stdout = JSON.stringify({ systemMessage: redactText(truncate(`The turn is ending, but these items are still open:\n${listItems(repairable)}`, 4000)) });
  } else {
    note(summaryLine(rows.length, open.length, reruns, secondText));
    if (userOnly.length) {
      note(`steward: ${userOnly.length} question${plural(userOnly.length, "")} for the user (not the agent's work):`);
      userOnly.slice(0, 5).forEach((finding) => note(`steward: - ${labelled(finding)}${finding.fix ? ` Suggested next step: ${finding.fix}` : ""}`));
      out.stdout = JSON.stringify({ systemMessage: redactText(truncate(questionsText(userOnly), 4000)) });
    }
  }

  // 8. One redacted line for the flight log.
  out.event = {
    ...base,
    session: session ? session.sessionId : null,
    rounds: Math.min(state.rounds.length + 1, ROUNDS_KEPT),
    decision: out.decision,
    repeated: repeat,
    verdict: verdictName,
    provider: reply?.provider ?? null,
    model: reply?.model ?? null,
    rows: rows.length,
    open: open.length,
    reruns: {
      total: reruns.length,
      passed: reruns.filter((result) => result.outcome === "passed").length,
      failed: reruns.filter((result) => result.outcome === "failed").length,
    },
    findings: { total: repairable.length + userOnly.length, repairable: repairable.length, userOnly: userOnly.length },
    preanswer: answered ? answered.source : null,
    vendorError: reply && !reply.ok ? reply.error : null,
    latencyMs: deps.now() - started,
    verifyLatencyMs,
  };
  deps.log.write(out.event);
  return finish();
}

/* ------------------------------------------------------------------ entry */

/** One line for a gate that could not run. The turn always ends. */
function giveUp(line: string, deps: StopDeps): HookOutput {
  const event = { event: "verification", gate: "steward", hookEvent: "stop", decision: "allow", reason: "error", error: redactText(line) };
  deps.log.write(event);
  return { stdout: "", stderr: `steward: ${redactText(line)}; letting the turn end.\n`, decision: "allow", event };
}

export async function runHook(argv: string[], stdin: string, deps: StopDeps): Promise<HookOutput> {
  // session-start and every other event: nothing to do, and nothing on stdout (Claude Code would add it to the model's context).
  if ((argv[0] || "") !== "stop") return { stdout: "", stderr: "", decision: "allow", event: {} };
  let input: unknown = null;
  try {
    input = JSON.parse(stdin || "{}");
  } catch {
    /* handled below: input that is not JSON fails open */
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return giveUp("the hook input was not JSON", deps);
  return runStop(input as HookPayload, deps);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(cap);
      resolve(text);
    };
    const cap = setTimeout(done, STDIN_CAP_MS);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      if (text.length < 8_000_000) text += chunk;
    });
    process.stdin.on("end", done);
    process.stdin.on("error", done);
  });
}

function writeOut(stream: NodeJS.WritableStream, text: string): Promise<void> {
  return new Promise((done) => {
    if (!text) return done();
    // Wait for the write: a pipe can be asynchronous, and exit() would cut the answer off.
    stream.write(text, () => done());
  });
}

if (require.main === module) {
  const watchdog = setTimeout(() => {
    process.stderr.write("steward: the completion check did not finish in time; letting the turn end.\n");
    process.exit(0);
  }, HARD_DEADLINE_MS);
  watchdog.unref();
  readStdin()
    .then((stdin) => runHook(process.argv.slice(2), stdin, defaultDeps()))
    .then(async (result) => {
      await writeOut(process.stdout, result.stdout ? `${result.stdout}\n` : "");
      await writeOut(process.stderr, result.stderr);
    })
    .catch((err: unknown) => writeOut(process.stderr, `steward: the completion gate failed and let the turn end (${reasonOf(err)}).\n`))
    .then(() => process.exit(0));
}
