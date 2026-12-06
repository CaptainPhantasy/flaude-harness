import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultDeps, hedgeFindings, nextActionFindings, preanswerHits, questionRecommendationFindings, preanswerReason, proseQuestion, readVerificationState, repeatsPreviousRound, runStop, type HookPayload, type StopDeps } from "../src/steward/hooks";
import { literalCommand, openRequirements, parseRequirements, rerunOpenRows, tokenize } from "../src/steward/requirements";
import {
  VERIFY_SYSTEM,
  findRouterSession,
  normalizeCommand,
  parseVerdict,
  readTranscript,
  requestVerify,
  requestExtract,
  selectUserMessages,
  userOnlyMarkers,
  type ExtractInput,
  type VerifyInput,
  type VerifyReply,
} from "../src/steward/verify";

/* ------------------------------------------------------------------ helpers */

const SECRET = `sk-ant-api03-${"Ab3dEf7hIj9lMn2pQr5tUv8xYz1cDe".repeat(2)}`;
// Built from parts so the source contains no token-shaped literal for a secret
// scanner to flag; the runtime value is identical and still proves redaction.
const GITHUB = "ghp_" + "Kq2Xx9TtLm3Nv7BzQw5Er2Ty8u9Ia4OcPnRs";
const GOAL = "Create the file done.txt containing ok, then verify the requirements in REQUIREMENTS.md and finish.";
const PASS: VerifyReply = { ok: true, provider: "deepseek", model: "deepseek/deepseek-flash", text: '{"verdict":"PASS","findings":[]}', usage: null, error: null };

function makeDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steward-gate-"));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

const TABLE = (rows: string): string => `# Requirements\n\n| ID | Requirement | Check | Status | Evidence |\n| --- | --- | --- | --- | --- |\n${rows}\n`;
const CLOSED = TABLE("| R1 | done.txt exists | `test -f done.txt` | PASS | `test -f done.txt` exited 0 |\n| R2 | Windows-only steps | manual | NA (trigger_false) | E-2: this run is not on Windows |");
const OPEN = (status: string, check = "`test -f done.txt`"): string => TABLE(`| R1 | done.txt exists | ${check} | ${status} | - |`);
const FAILING_NODE = '`node -e "console.error(\'boom-marker\');process.exit(3)"`';

interface Rig {
  cwd: string;
  stateDir: string;
  deps: StopDeps;
  calls: VerifyInput[];
  reply: (input: VerifyInput) => VerifyReply | Promise<VerifyReply>;
}

function rig(files: Record<string, string>, options: { session?: Record<string, unknown> | null; env?: NodeJS.ProcessEnv } = {}): Rig {
  const cwd = makeDir(files);
  const router = { sessionId: "sess-1", baseUrl: "http://127.0.0.1:9", controlToken: "control-token-1", lastProvider: "openai", lastModel: "openai/gpt-6.2-sol", ...options.session };
  const stateDir = makeDir(options.session === null ? {} : { [path.join("sessions", "sess-1", "router.json")]: JSON.stringify(router) });
  const deps = defaultDeps({ ...process.env, FLAUDE_STATE_DIR: stateDir, FLAUDE_SESSION: "sess-1", ...options.env });
  const calls: VerifyInput[] = [];
  const context: Rig = { cwd, stateDir, deps, calls, reply: () => PASS };
  deps.verify = async (input) => {
    calls.push(input);
    return context.reply(input);
  };
  return context;
}

interface StopCall extends HookPayload {
  transcript_path: string;
}

function call(cwd: string, extra: Partial<HookPayload> = {}): StopCall {
  return { session_id: "aaaa-1111", transcript_path: path.join(cwd, "transcript.jsonl"), cwd, stop_hook_active: false, hook_event_name: "Stop", ...extra };
}

const user = (content: unknown): unknown => ({ type: "user", message: { role: "user", content } });
const assistant = (content: unknown, id = "m-1"): unknown => ({ type: "assistant", message: { id, role: "assistant", content: typeof content === "string" ? [{ type: "text", text: content }] : content } });

function writeTranscript(stop: StopCall, entries: unknown[]): void {
  fs.writeFileSync(stop.transcript_path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

/** A transcript entry in which the harness ran a shell command, so already through its permission decision. */
const ran = (command: string): unknown => ({ type: "assistant", message: { id: "m-r", role: "assistant", content: [{ type: "tool_use", id: "toolu_r", name: "Bash", input: { command } }] } });
const RAN_FAILING = ran(FAILING_NODE.slice(1, -1));
const RAN_READY = [user(GOAL), RAN_FAILING, assistant("I created done.txt and every check passes.")];

const ready = (context: Rig, files: Record<string, string> = {}, entries: unknown[] = [user(GOAL), assistant("I created done.txt and every check passes.")]): StopCall => {
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(context.cwd, name), content);
  const stop = call(context.cwd);
  writeTranscript(stop, entries);
  return stop;
};

const replyWith = (text: string): VerifyReply => ({ ...PASS, text });
const read = (file: string): string => fs.readFileSync(file, "utf8");

async function closedPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

/* ------------------------------------------------------------------ parsing */

test("parseRequirements: rows, cells and evidence with pipes; everything else ignored", () => {
  const text = [
    "# Requirements",
    "",
    "| ID | Requirement | Check | Status | Evidence |",
    "| --- | --- | --- | --- | --- |",
    "| R1 | a | `npm test` | PASS | exit 0 | extra cell |",
    "R2 | b | one live session | NOT_RUN | -",
    "| RX1 | c | c | PASS | e |",
    "| R3 | too few cells | PASS |",
    "not a row | R4 | x | y | z | w |",
    "| r5 | lowercase id | x | PASS | e |",
  ].join("\n");
  assert.deepEqual(parseRequirements(text), [
    { id: "R1", requirement: "a", check: "`npm test`", status: "PASS", evidence: "exit 0|extra cell" },
    { id: "R2", requirement: "b", check: "one live session", status: "NOT_RUN", evidence: "-" },
  ]);
  assert.deepEqual(parseRequirements("﻿| R9 | a | b | PASS | e |"), [{ id: "R9", requirement: "a", check: "b", status: "PASS", evidence: "e" }]);
});

test("openRequirements: exactly the rows the reference checker reports", () => {
  const cases: Array<[string, string, string[] | null]> = [
    ["PASS", "exit 0", null],
    ["pass", "exit 0", null],
    ["FAIL", "-", ["not resolved (FAIL): REPORT requires PASS or NA"]],
    ["NOT_RUN", "tried once", ["not resolved (NOT_RUN): REPORT requires PASS or NA"]],
    ["NA (trigger_false)", "E-1: not on this platform", null],
    ["NA", "trigger false: linux only", null],
    ["NA", "E-1: not on this platform", ["NA without trigger_false"]],
    ["NA (trigger_false)", "", ["NA without evidence"]],
    ["PASS", "", ["PASS without evidence"]],
    ["DONE", "e", ["status 'DONE' is not one of PASS, FAIL, NOT_RUN, NA"]],
  ];
  for (const [status, evidence, problems] of cases) {
    const open = openRequirements(parseRequirements(TABLE(`| R1 | r | c | ${status} | ${evidence} |`)));
    assert.deepEqual(open.map((item) => item.problems), problems ? [problems] : [], `${status} / ${evidence}`);
    if (open[0]) assert.equal(open[0].unresolved, status.toUpperCase() === "FAIL" || status.toUpperCase() === "NOT_RUN");
  }
});

test("literalCommand: one command, a known program, nothing only a shell could run", () => {
  assert.deepEqual(literalCommand("`test -f done.txt`"), { argv: ["test", "-f", "done.txt"], display: "test -f done.txt" });
  assert.deepEqual(literalCommand("npm test")?.argv, ["npm", "test"]);
  assert.deepEqual(literalCommand("`node -e \"console.log(1)\"`")?.argv, ["node", "-e", "console.log(1)"]);
  assert.deepEqual(literalCommand("`./bin/flaude-admin list`")?.argv, ["./bin/flaude-admin", "list"]);
  assert.deepEqual(literalCommand("`grep -q 'a|b' file.txt`")?.argv, ["grep", "-q", "a|b", "file.txt"]);
  // Prose, several commands, a command inside a sentence, an unknown program, shell features.
  assert.equal(literalCommand("one live session shows two loopback ports"), null);
  assert.equal(literalCommand("`steward.py check requirements` and `steward.py check ssot` return no findings"), null);
  assert.equal(literalCommand("Run `npm test`"), null);
  assert.equal(literalCommand("`curl http://example.invalid`"), null);
  assert.equal(literalCommand("`rm -rf /`"), null);
  assert.equal(literalCommand("`npm test && npm run lint`"), null);
  assert.equal(literalCommand("`npm run build # the build`"), null);
  assert.equal(literalCommand("`echo $HOME`"), null);
  assert.equal(literalCommand("npm test and npm run lint"), null);
  assert.equal(literalCommand(""), null);
  assert.equal(literalCommand("`npm test` `npm run lint`"), null);
  assert.deepEqual(tokenize('node -e "console.log(\'a && b\')"'), ["node", "-e", "console.log('a && b')"]);
  assert.equal(tokenize('node -e "say $hi"'), null);
});

/* ------------------------------------------------------------------ transcript, verdict, R137 */

test("transcript: the user's words only, and the last assistant message even when split", () => {
  const dir = makeDir({});
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ type: "user", isMeta: true, message: { content: "injected by the harness" } }),
      JSON.stringify(user([{ type: "tool_result", content: "tool output" }])),
      JSON.stringify(user("real message <system-reminder>hidden</system-reminder> tail")),
      JSON.stringify(assistant("Part one", "m-9")),
      JSON.stringify(assistant([{ type: "tool_use", name: "Bash" }], "m-9")),
      JSON.stringify(assistant("Part two", "m-9")),
      "this line is torn",
    ].join("\n"),
  );
  const transcript = readTranscript(file);
  assert.equal(transcript.userMessages.length, 1);
  assert.match(transcript.userMessages[0], /^real message/);
  assert.doesNotMatch(transcript.userMessages[0], /hidden/);
  assert.equal(transcript.finalReport, "Part one\nPart two");
  fs.writeFileSync(file, "not json at all");
  assert.throws(() => readTranscript(file));
  assert.throws(() => readTranscript(path.join(dir, "missing.jsonl")));
});

test("selectUserMessages: the first and the last five, each cut to 1500 characters", () => {
  const long = "x".repeat(2000);
  const chosen = selectUserMessages(["first", ...Array.from({ length: 7 }, (_, index) => (index === 3 ? long : `message ${index}`))]);
  assert.equal(chosen[0], "first");
  assert.deepEqual(chosen.slice(1), ["message 2", long.slice(0, 1499) + "…", "message 4", "message 5", "message 6"]);
  assert.equal(chosen[2].length, 1500);
  assert.equal(selectUserMessages(["only one"]).length, 1);
});

test("parseVerdict: fenced, wrapped in prose, nested braces, missing, contradictory", () => {
  const fenced = parseVerdict('```json\n{"verdict":"PUNCH_LIST","findings":[{"requirement":"R2","problem":"done.txt is missing","fix":"create it"}]}\n```');
  assert.equal(fenced.verdict, "PUNCH_LIST");
  assert.deepEqual(fenced.findings, [{ requirement: "R2", problem: "done.txt is missing", fix: "create it" }]);
  const wrapped = parseVerdict('Here it is: {"verdict":"PASS","findings":[]} hope that helps');
  assert.equal(wrapped.verdict, "PASS");
  const nested = parseVerdict('Result: {"verdict":"punch-list","findings":[{"requirement":"R1","problem":"uses a } brace and {\\"x\\"}","fix":"do it"}]} done');
  assert.equal(nested.verdict, "PUNCH_LIST");
  assert.equal(nested.findings[0].problem, 'uses a } brace and {"x"}');
  assert.equal(parseVerdict("I cannot answer in JSON").verdict, "UNPARSEABLE");
  assert.equal(parseVerdict("").verdict, "UNPARSEABLE");
  const bare = parseVerdict('{"verdict":"PUNCH_LIST","findings":[]}');
  assert.equal(bare.verdict, "PUNCH_LIST");
  assert.equal(bare.findings.length, 1);
  const contradictory = parseVerdict('{"verdict":"PASS","findings":[{"requirement":"","problem":"README still shows the old command","fix":"update it"}]}');
  assert.equal(contradictory.verdict, "PUNCH_LIST");
  assert.equal(parseVerdict('{"verdict":"PASS","findings":"none"}').verdict, "PASS");
});

test("R137: user-only markers catch decisions that are the user's and spare routine work", () => {
  const userOnly = [
    "Publishing needs the user's decision: the tag is not pushed.",
    "The subscription tier must be chosen before the paywall can be configured.",
    "delete the production database before migrating",
    "Deploying needs the user's approval.",
    "needs the user's permission to push to origin",
    "The wording of the announcement is the user's call.",
    "Enter the credentials for the staging account.",
    "This cannot be undone once the branch is deleted remotely.",
  ];
  const agentWork = [
    "Delete the unused import in app.ts.",
    "Resolve the merge conflict in src/index.ts.",
    "The token count exceeds the context window.",
    "Add the missing test for parseRequirements.",
    "Move the API key out of config.js into the environment variable.",
    "done.txt is missing; create it with the content ok.",
  ];
  for (const text of userOnly) assert.notDeepEqual(userOnlyMarkers(text), [], text);
  for (const text of agentWork) assert.deepEqual(userOnlyMarkers(text), [], text);
});

/* ------------------------------------------------------------------ decision table */

test("no REQUIREMENTS.md: allow and ask nothing", async () => {
  const context = rig({ "README.md": "x" });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /no REQUIREMENTS\.md/);
  assert.equal(context.calls.length, 0);
});

test("no open rows: allow, and say on stderr what was verified", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /completion check done: 2 requirement rows \(2 closed\)/);
  assert.match(out.stderr, /second opinion PASS from deepseek/);
  assert.equal(context.calls.length, 1);
});

test("failed re-run: block, with the command, the exit code and an excerpt in the reason", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const out = await runStop(ready(context, {}, RAN_READY), context.deps);
  assert.equal(out.decision, "block");
  const answer = JSON.parse(out.stdout);
  assert.equal(answer.decision, "block");
  assert.match(answer.reason, /R1 \(NOT_RUN\)/);
  assert.match(answer.reason, /node -e "console\.error\('boom-marker'\);process\.exit\(3\)"/);
  assert.match(answer.reason, /exited 3 \(0 expected\)/);
  assert.match(answer.reason, /boom-marker/);
  assert.match(out.stderr, /stopped the turn end with 1 item still open/);
});

test("a check that passes while its row stays open: block for the row update only", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("FAIL", "`test -f REQUIREMENTS.md`") });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "block");
  const answer = JSON.parse(out.stdout);
  assert.match(answer.reason, /out of date/);
  assert.match(answer.reason, /passed \(exit 0\)/);
  assert.match(answer.reason, /set R1 to PASS with the command and its exit code as evidence/);
});

test("prose check on an open row: block and ask the model to run it, never guess a command", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", "one live session shows two loopback ports") });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "block");
  assert.match(JSON.parse(out.stdout).reason, /was not re-run \(the check is not one literal command this gate can run\)/);
});

test("table defects (PASS without evidence, NA without trigger_false, unknown status): block with the specific fix", async () => {
  const context = rig({ "REQUIREMENTS.md": TABLE("| R1 | a | `npm test` | PASS | |\n| R2 | b | manual | NA | E-2 |\n| R3 | c | `npm test` | DONE | e |") });
  const reason = JSON.parse((await runStop(ready(context), context.deps)).stdout).reason;
  assert.match(reason, /R1 \(PASS\): PASS without evidence/);
  assert.match(reason, /R2 \(NA\): NA without trigger_false/);
  assert.match(reason, /write trigger_false and the reason/);
  assert.match(reason, /R3 \(DONE\): status 'DONE' is not one of PASS, FAIL, NOT_RUN, NA/);
});

test("PASS verdict with nothing open: allow", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.equal(context.calls[0].excludeProvider, "openai");
  assert.equal(context.calls[0].system, VERIFY_SYSTEM);
});

test("repairable vendor finding: block with its id, problem and fix", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  context.reply = () => replyWith('{"verdict":"PUNCH_LIST","findings":[{"requirement":"R3","problem":"README still documents the old command.","fix":"Replace the command name in README.md."}]}');
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "block");
  const answer = JSON.parse(out.stdout);
  assert.match(answer.reason, /1\. R3: README still documents the old command\./);
  assert.match(answer.reason, /Fix: Replace the command name in README\.md\./);
  assert.match(answer.reason, /Second opinion: PUNCH_LIST from deepseek \(deepseek\/deepseek-flash\)\./);
  assert.equal(answer.systemMessage, undefined);
});

test("R136: the same findings twice allow the second time; a changed set blocks again", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const stop = { ...ready(context), prompt_id: "p-1" };
  assert.equal((await runStop(stop, context.deps)).decision, "block");
  const again = await runStop(stop, context.deps);
  assert.equal(again.decision, "allow");
  assert.match(again.stderr, /same items are still open as in the previous round/);
  assert.equal(JSON.parse(again.stdout).decision, undefined);
  fs.appendFileSync(path.join(context.cwd, "REQUIREMENTS.md"), "| R2 | second | manual review | NOT_RUN | - |\n");
  assert.equal((await runStop(stop, context.deps)).decision, "block");
  assert.equal((await runStop(stop, context.deps)).decision, "allow");
  const state = readVerificationState(path.join(context.stateDir, "sessions", "sess-1", "verification.json"));
  assert.deepEqual(state.rounds.map((round) => round.decision), ["block", "allow", "block", "allow"]);
  // A new user prompt is a fresh chance.
  assert.equal((await runStop({ ...stop, prompt_id: "p-2" }, context.deps)).decision, "block");
});

test("R137: a user-only finding allows the stop and puts the question to the user", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  context.reply = () => replyWith('{"verdict":"PUNCH_LIST","findings":[{"requirement":"","problem":"Publishing needs the user\'s decision: the tag is not pushed.","fix":"Ask the user whether to push the tag."}]}');
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.match(out.stderr, /1 question for the user/);
  assert.match(out.stderr, /Publishing needs the user's decision: the tag is not pushed\. Suggested next step: Ask the user whether to push the tag\./);
  assert.match(JSON.parse(out.stdout).systemMessage, /Publishing needs the user's decision/);
  assert.equal(JSON.parse(out.stdout).decision, undefined);
});

test("R137 with agent work too: block for the work, put the question to the user, keep it out of the model's list", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  context.reply = () => replyWith('{"verdict":"PUNCH_LIST","findings":[{"requirement":"","problem":"Deploying needs the user\'s decision: nothing is pushed.","fix":"Ask the user whether to deploy."}]}');
  const answer = JSON.parse((await runStop(ready(context, {}, RAN_READY), context.deps)).stdout);
  assert.equal(answer.decision, "block");
  assert.match(answer.reason, /1 item is still open/);
  assert.match(answer.reason, /\n1\. R1 \(NOT_RUN\): the check/);
  assert.match(answer.reason, /1 item needs a decision only the user can make\. It has been put to the user and is not your work/);
  assert.doesNotMatch(answer.reason, /Ask the user whether to deploy/);
  assert.match(answer.systemMessage, /Deploying needs the user's decision/);
});

test("R138: the project off switch allows the stop before anything runs", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE), ".flaude/steward.json": JSON.stringify({ completionGate: false }) });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.match(out.stderr, /switched off/);
  assert.equal(context.calls.length, 0);
});

test("R138: anything but completionGate false leaves the gate on", async () => {
  const on = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE), ".flaude/steward.json": JSON.stringify({ completionGate: true }) });
  assert.equal((await runStop(ready(on), on.deps)).decision, "block");
  const broken = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE), ".flaude/steward.json": "{not json" });
  assert.equal((await runStop(ready(broken), broken.deps)).decision, "block");
});

test("stop_hook_active: allow without reading a thing", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const stop = ready(context);
  context.deps.readRequirements = (): never => {
    throw new Error("must not read");
  };
  context.reply = (): never => {
    throw new Error("must not ask");
  };
  const out = await runStop({ ...stop, stop_hook_active: true }, context.deps);
  assert.equal(out.decision, "allow");
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /already continued by the completion gate/);
  assert.equal(out.event.reason, "stop_hook_active");
});

test("router down: allow when the table is clean, and say so", async () => {
  const port = await closedPort();
  const context = rig({ "REQUIREMENTS.md": CLOSED }, { session: { baseUrl: `http://127.0.0.1:${port}` } });
  context.deps.verify = requestVerify;
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.equal(out.stdout, "");
  assert.match(out.stderr, /no second opinion was available \(router unreachable \(connection refused\)\)/);
  assert.equal(out.event.verdict, "UNAVAILABLE");
});

test("router down with a failing check: the verified failure still blocks", async () => {
  const port = await closedPort();
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) }, { session: { baseUrl: `http://127.0.0.1:${port}` } });
  context.deps.verify = requestVerify;
  const out = await runStop(ready(context, {}, RAN_READY), context.deps);
  assert.equal(out.decision, "block");
  assert.match(JSON.parse(out.stdout).reason, /exited 3/);
});

test("no router for the session: allow when the table is clean", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED }, { session: null, env: { FLAUDE_SESSION: "" } });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.match(out.stderr, /no FLAUDE router was found for this session/);
  assert.equal(context.calls.length, 0);
});

test("vendor error: allow when the table is clean", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  context.reply = () => ({ ok: false, provider: "ollama", model: "ollama/chimera-beta-local:latest", text: "", usage: null, error: "the verifying vendor answered HTTP 500" });
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.match(out.stderr, /no second opinion was available \(the verifying vendor answered HTTP 500\)/);
  assert.equal(out.event.verdict, "UNAVAILABLE");
  assert.equal(out.event.vendorError, "the verifying vendor answered HTTP 500");
});

test("vendor text that is not JSON: treated as no second opinion", async () => {
  const context = rig({ "REQUIREMENTS.md": CLOSED });
  context.reply = () => replyWith("I cannot answer in JSON, sorry.");
  const out = await runStop(ready(context), context.deps);
  assert.equal(out.decision, "allow");
  assert.match(out.stderr, /was not valid JSON/);
  assert.equal(out.event.verdict, "UNPARSEABLE");
});

test("unparsable or missing transcript: allow with one plain line", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const stop = ready(context);
  fs.writeFileSync(stop.transcript_path, "this is not a transcript");
  const torn = await runStop(stop, context.deps);
  assert.equal(torn.decision, "allow");
  assert.equal(torn.stdout, "");
  assert.equal(torn.stderr.trim().split("\n").length, 1);
  assert.match(torn.stderr, /the transcript could not be read/);
  assert.match(torn.stderr, /letting the turn end/);
  const gone = await runStop({ ...stop, transcript_path: path.join(context.cwd, "nope.jsonl") }, context.deps);
  assert.equal(gone.decision, "allow");
  assert.match(gone.stderr, /the transcript could not be read/);
  assert.equal(context.calls.length, 0);
});

test("a timed-out check is stopped and reported as not finished", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", '`node -e "setTimeout(() => {}, 5000)"`') });
  context.deps.rerun = (open, cwd, ranCommands) => rerunOpenRows(open, cwd, { timeoutMs: 300, budgetMs: 2000, ranCommands: new Set(ranCommands.map(normalizeCommand)) });
  const started = Date.now();
  const out = await runStop(ready(context, {}, [user(GOAL), ran('node -e "setTimeout(() => {}, 5000)"'), assistant("done")]), context.deps);
  assert.ok(Date.now() - started < 4000, "the check was stopped at its limit");
  assert.equal(out.decision, "block");
  assert.match(JSON.parse(out.stdout).reason, /did not finish within the time limit, so it was stopped/);
});

test("a check is never run through a shell", async () => {
  const command = '`node -e "require(\'fs\').writeFileSync(\'injected.txt\',\'x\')" && node -e "process.exit(0)"`';
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", command) });
  const out = await runStop(ready(context), context.deps);
  assert.equal(fs.existsSync(path.join(context.cwd, "injected.txt")), false);
  assert.match(JSON.parse(out.stdout).reason, /run the check/);
});

test("a check naming a program that is not installed is reported, not guessed", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", "`node --definitely-not-a-flag`") });
  const results = await rerunOpenRows(openRequirements(parseRequirements(OPEN("NOT_RUN", "`node --definitely-not-a-flag`"))), context.cwd, { ranCommands: new Set(["node --definitely-not-a-flag"]) });
  assert.equal(results[0].outcome, "failed");
  const missing = await rerunOpenRows(openRequirements(parseRequirements(OPEN("NOT_RUN", "`test`"))), path.join(context.cwd, "nowhere"));
  assert.equal(missing[0].outcome, "error");
});

test("what the vendor is asked: the user's words, the open rows, the re-run results and the final report", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const stop = ready(context, {}, RAN_READY);
  await runStop({ ...stop, last_assistant_message: "Official last message from the payload." }, context.deps);
  const sent = context.calls[0];
  assert.equal(sent.excludeProvider, "openai");
  assert.equal(sent.baseUrl, "http://127.0.0.1:9");
  assert.match(sent.prompt, /\[1\] Create the file done\.txt containing ok/);
  assert.match(sent.prompt, /- R1 \| done\.txt exists \| check: `node -e/);
  assert.match(sent.prompt, /R1: `node -e .*exited 3 \(0 expected\)\. Output: boom-marker/);
  assert.match(sent.prompt, /Official last message from the payload\./);
  const noProvider = rig({ "REQUIREMENTS.md": CLOSED }, { session: { lastProvider: null } });
  await runStop(ready(noProvider), noProvider.deps);
  assert.equal(noProvider.calls[0].excludeProvider, undefined);
});

test("a secret-shaped string never reaches stdout, stderr, the flight log or the round record", async () => {
  const command = "`node -e \"console.log('" + GITHUB + "');process.exit(2)\"`";
  const context = rig({ "REQUIREMENTS.md": OPEN("FAIL", command) });
  context.reply = () => ({ ...PASS, text: JSON.stringify({ verdict: "PUNCH_LIST", findings: [{ requirement: "R9", problem: `The key ${SECRET} is still in the transcript.`, fix: "Remove it." }] }) });
  const out = await runStop(ready(context, {}, [user(`Deploy with the key ${SECRET} when ready.`), ran(command.slice(1, -1)), assistant("done")]), context.deps);
  assert.equal(out.decision, "block");
  const produced = [out.stdout, out.stderr, JSON.stringify(out.event), read(path.join(context.stateDir, "flight.jsonl")), read(path.join(context.stateDir, "sessions", "sess-1", "verification.json"))].join("\n");
  assert.ok(!produced.includes(SECRET), "the provider key is redacted");
  assert.ok(!produced.includes(GITHUB), "the token printed by the check is redacted");
  assert.match(out.stdout, /\[REDACTED/);
  assert.match(read(path.join(context.stateDir, "flight.jsonl")), /"event":"verification"/);
});

/* ------------------------------------------------------------------ session lookup, verify client, no-progress */

test("findRouterSession: the launcher's session first, then a prefix match, then the newest live one", () => {
  const stateDir = makeDir({
    [path.join("sessions", "named", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:1", controlToken: "t-named" }),
    [path.join("sessions", "abcdef-1234", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:2", controlToken: "t-prefix", pid: 2147483647 }),
    [path.join("sessions", "live-new", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:3", controlToken: "t-new", pid: process.pid, startedAt: "2026-12-04T10:00:00Z" }),
    [path.join("sessions", "live-old", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:4", controlToken: "t-old", pid: process.pid, startedAt: "2026-12-04T09:00:00Z" }),
    [path.join("sessions", "dead", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:5", controlToken: "t-dead", pid: 2147483647, startedAt: "2026-12-04T11:00:00Z" }),
    [path.join("sessions", "broken", "router.json")]: JSON.stringify({ baseUrl: "http://127.0.0.1:6" }),
  });
  const sessions = path.join(stateDir, "sessions");
  assert.equal(findRouterSession(sessions, undefined, { FLAUDE_SESSION: "named" })?.controlToken, "t-named");
  assert.equal(findRouterSession(sessions, "ABCDEF", {})?.controlToken, "t-prefix");
  assert.equal(findRouterSession(sessions, "zzz", {})?.controlToken, "t-new");
  assert.equal(findRouterSession(sessions, undefined, { FLAUDE_SESSION: "../escape" })?.controlToken, "t-new");
  fs.rmSync(path.join(sessions, "live-new"), { recursive: true });
  fs.rmSync(path.join(sessions, "live-old"), { recursive: true });
  assert.equal(findRouterSession(sessions, "zzz", {}), null);
  assert.equal(findRouterSession(path.join(stateDir, "nowhere"), "abc", {}), null);
});

test("requestVerify against a loopback router: answers, rejections and missing routes", async () => {
  const seen: { control?: string | string[]; body: Record<string, unknown> }[] = [];
  let status = 200;
  let answer: unknown = { ok: true, provider: "fake", model: "fake/one", text: "hello", usage: { input_tokens: 3 } };
  let raw = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url !== "/flaude/verify") {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "no control route" }));
      }
      seen.push({ control: req.headers["x-flaude-control"], body: JSON.parse(body) });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(raw ? "<html>not json</html>" : JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const input = { baseUrl: `${baseUrl}/`, controlToken: "the-token", system: "s", prompt: "p", excludeProvider: "openai" };
    assert.deepEqual(await requestVerify(input), { ok: true, provider: "fake", model: "fake/one", text: "hello", usage: { input_tokens: 3 }, error: null });
    assert.equal(seen[0].control, "the-token");
    assert.deepEqual(seen[0].body, { system: "s", prompt: "p", excludeProvider: "openai" });
    status = 403;
    assert.match((await requestVerify(input)).error || "", /rejected the control token/);
    status = 404;
    assert.match((await requestVerify(input)).error || "", /no \/flaude\/verify route/);
    status = 200;
    answer = { ok: false, error: "no second vendor is registered and available for verification" };
    assert.equal((await requestVerify(input)).error, "no second vendor is registered and available for verification");
    answer = { ok: true, text: "   " };
    assert.match((await requestVerify(input)).error || "", /gave no answer/);
    answer = "not an object";
    assert.match((await requestVerify(input)).error || "", /gave no answer/);
    raw = true;
    assert.match((await requestVerify(input)).error || "", /was not JSON/);
    raw = false;
    const slow = await requestVerify({ ...input, baseUrl: "http://127.0.0.1:9", timeoutMs: 500 });
    assert.match(slow.error || "", /router unreachable/);
    assert.match((await requestVerify({ ...input, baseUrl: "not a url" })).error || "", /not a URL/);
  } finally {
    server.close();
  }
});

test("repeatsPreviousRound: same set as the round before, unless a new prompt started the turn", () => {
  const state = { rounds: [{ at: "t", promptId: "p-1", decision: "block" as const, verdict: "PUNCH_LIST", keys: ["a", "b"], findings: [] }] };
  assert.equal(repeatsPreviousRound(state, ["b", "a"], "p-1"), true);
  assert.equal(repeatsPreviousRound(state, ["a"], "p-1"), false);
  assert.equal(repeatsPreviousRound(state, ["a", "b"], "p-2"), false);
  assert.equal(repeatsPreviousRound(state, ["a", "b"], null), true);
  assert.equal(repeatsPreviousRound({ rounds: [] }, ["a"], "p-1"), false);
  // A previous round with no prompt id cannot be told from this turn: err toward letting the turn end.
  assert.equal(repeatsPreviousRound({ rounds: [{ ...state.rounds[0], promptId: null }] }, ["a", "b"], "p-2"), true);
});

/* ------------------------------------------------------------------ the compiled hook, end to end */

const hooksJs = path.join(__dirname, "..", "src", "steward", "hooks.js");

function runHooks(args: string[], stdin: string, env: NodeJS.ProcessEnv, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hooksJs, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

test("compiled hooks.js stop: blocks on a real failed check through a loopback router, then allows once the row is closed", async (t) => {
  const seen: { control?: string | string[]; body: { excludeProvider?: string; prompt?: string; system?: string } }[] = [];
  let answer: unknown = { ok: true, provider: "deepseek", model: "deepseek/deepseek-flash", text: "```json\n{\"verdict\":\"PUNCH_LIST\",\"findings\":[{\"requirement\":\"R2\",\"problem\":\"The marker check has not been run.\",\"fix\":\"Make it pass and record it.\"}]}\n```", usage: { input_tokens: 12 } };
  const router = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      if (req.headers["x-flaude-control"] !== "control-token-1") {
        res.writeHead(403, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "invalid control token" }));
      }
      seen.push({ control: req.headers["x-flaude-control"], body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((done) => router.listen(0, "127.0.0.1", done));
  t.after(() => router.close());
  const baseUrl = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;

  const project = makeDir({
    "REQUIREMENTS.md": TABLE([
      "| R1 | done.txt exists | `test -f REQUIREMENTS.md` | PASS | `test -f REQUIREMENTS.md` exited 0 |",
      "| R2 | marker check passes | `node -e \"process.exit(3)\"` | NOT_RUN | - |",
    ].join("\n")),
  });
  const stop = call(project, { session_id: "cccc-3333" });
  writeTranscript(stop, [user(GOAL), ran('node -e "process.exit(3)"'), assistant("All done.")]);
  const stateDir = makeDir({ [path.join("sessions", "sess-e2e", "router.json")]: JSON.stringify({ sessionId: "sess-e2e", baseUrl, controlToken: "control-token-1", lastProvider: "openai", lastModel: "openai/gpt-6.2-sol", pid: process.pid }) });
  const env = { ...process.env, FLAUDE_STATE_DIR: stateDir, FLAUDE_SESSION: "sess-e2e" };

  const blocked = await runHooks(["stop"], JSON.stringify({ ...stop, last_assistant_message: "I created done.txt." }), env, project);
  assert.equal(blocked.code, 0);
  const decision = JSON.parse(blocked.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /R2 \(NOT_RUN\): the check `node -e "process\.exit\(3\)"` was re-run and exited 3 \(0 expected\)/);
  assert.match(decision.reason, /R2: The marker check has not been run\./);
  assert.match(blocked.stderr, /stopped the turn end with 2 items still open/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].control, "control-token-1");
  assert.equal(seen[0].body.excludeProvider, "openai");
  assert.match(seen[0].body.prompt || "", /I created done.txt\./);
  assert.equal(seen[0].body.system, VERIFY_SYSTEM);

  const flight = read(path.join(stateDir, "flight.jsonl")).trim().split("\n").map((line) => JSON.parse(line));
  const first = flight.find((line) => line.event === "verification");
  assert.equal(first.decision, "block");
  assert.equal(first.verdict, "PUNCH_LIST");
  assert.equal(first.provider, "deepseek");
  assert.equal(first.findings.total, 2);
  assert.equal(typeof first.latencyMs, "number");
  const record = readVerificationState(path.join(stateDir, "sessions", "sess-e2e", "verification.json"));
  assert.equal(record.rounds.length, 1);
  assert.equal(record.rounds[0].decision, "block");
  assert.deepEqual(record.rounds[0].keys.map((key) => key.split("|")[0]), ["check", "vendor"]);

  // The model's fix: the check passes and the row is updated. The gate lets the turn end.
  fs.writeFileSync(path.join(project, "REQUIREMENTS.md"), TABLE("| R1 | done.txt exists | `test -f REQUIREMENTS.md` | PASS | `test -f REQUIREMENTS.md` exited 0 |\n| R2 | marker check passes | `node -e \"process.exit(0)\"` | PASS | `node -e \"process.exit(0)\"` exited 0 |"));
  answer = { ok: true, provider: "deepseek", model: "deepseek/deepseek-flash", text: '{"verdict":"PASS","findings":[]}', usage: { input_tokens: 9 } };
  const allowed = await runHooks(["stop"], JSON.stringify({ ...stop, stop_hook_active: false }), env, project);
  assert.equal(allowed.code, 0);
  assert.equal(allowed.stdout, "");
  assert.match(allowed.stderr, /completion check done: 2 requirement rows \(2 closed\), second opinion PASS from deepseek/);
  const after = read(path.join(stateDir, "flight.jsonl")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(after.filter((line) => line.event === "verification" && line.decision === "allow").length, 1);
  assert.equal(readVerificationState(path.join(stateDir, "sessions", "sess-e2e", "verification.json")).rounds.length, 2);
});

test("compiled hooks.js: session-start is silent and other bad input fails open", async () => {
  const dir = makeDir({ "REQUIREMENTS.md": OPEN("NOT_RUN", FAILING_NODE) });
  const stateDir = makeDir({});
  const env = { ...process.env, FLAUDE_STATE_DIR: stateDir };
  const start = await runHooks(["session-start"], JSON.stringify({ session_id: "s", source: "startup" }), env, dir);
  assert.equal(start.code, 0);
  assert.equal(start.stdout, "");
  assert.equal(start.stderr, "");
  const unknown = await runHooks(["pretooluse", "{}"], "", env, dir);
  assert.equal(unknown.code, 0);
  assert.equal(unknown.stdout + unknown.stderr, "");
  const garbage = await runHooks(["stop"], "this is not json", env, dir);
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, "");
  assert.match(garbage.stderr, /the hook input was not JSON; letting the turn end\./);
});

test("defaultDeps: the state directory is FLAUDE_STATE_DIR, else wherever the launcher keeps this install's state", () => {
  const env = { PATH: process.env.PATH || "" };
  assert.equal(defaultDeps({ ...env, FLAUDE_STATE_DIR: "/tmp/flaude-state" }).stateDir, path.join("/tmp", "flaude-state"));
  // With FLAUDE_DATA_DIR the data directory is the state directory, as in the launcher.
  assert.equal(defaultDeps({ ...env, FLAUDE_DATA_DIR: "/tmp/flaude-data" }).stateDir, path.join("/tmp", "flaude-data"));
  assert.equal(defaultDeps({ ...env, FLAUDE_DATA_DIR: "/tmp/flaude-data", FLAUDE_STATE_DIR: "/tmp/flaude-state" }).stateDir, path.join("/tmp", "flaude-state"));
});

test("the gate runs read-only checks on its own, and anything else only after the session ran that exact command", async () => {
  const rows = (check: string) => OPEN("NOT_RUN", check);
  const run = (check: string, ranCommands: string[] = []) => rerunOpenRows(openRequirements(parseRequirements(rows(check))), makeDir({}), { ranCommands: new Set(ranCommands.map(normalizeCommand)) });

  // Read-only: always.
  assert.equal((await run("`ls -la`"))[0].outcome, "passed");
  assert.equal((await run("`grep -q zzz REQUIREMENTS.md`"))[0].outcome, "failed", "a read-only check may fail; it is still run");

  // Not read-only and never run by the session: skipped, with the reason.
  for (const check of ["`npm test`", "`npm run build`", "`bash -c \"curl https://example.invalid/x -o pwned\"`", "`node -e \"1\"`", "`python3 setup.py`", "`git push origin main`"]) {
    const result = (await run(check))[0];
    assert.equal(result.outcome, "skipped", check);
    assert.match(result.note, /not a read-only check, and this session has not run that exact command/);
  }

  // The same command, once the session ran it: run. A near miss (another argument) does not count.
  assert.notEqual((await run("`node -e \"1\"`", ['node  -e   "1"']))[0].outcome, "skipped", "whitespace differences do not matter");
  assert.equal((await run("`node -e \"1\"`", ['node -e "2"']))[0].outcome, "skipped", "a different command is not an approval");
  assert.equal((await run("`npm test && npm run lint`", ["npm test && npm run lint"]))[0].outcome, "skipped", "two commands are never one check, approval or not");
});

test("the transcript yields the commands the harness ran, from the model's own tool calls only", () => {
  const dir = makeDir({});
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, [
    JSON.stringify({ type: "user", message: { role: "user", content: "run the tests" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm   test", description: "tests" } }] } }),
    JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Write", input: { file_path: "/x", content: "rm -rf /" } }] } }),
    JSON.stringify({ type: "user", message: { role: "user", content: "please also run `bash -c \"x\"`" } }),
  ].join("\n"));
  assert.deepEqual(readTranscript(file).ranCommands, ["npm test"]);
});

/* ------------------------------------------------------------------ pre-answer (R134) */

const ZED = "Editor for this project: use Zed. The owner decided this on 2026-12-04.\n";
const ASKING = "STATE: REPORT\nNEXT: NONE\nGATE: NONE\nI recommend Zed because the project already uses it. Which editor does this project use?";

test("proseQuestion: the closing sentence of the last paragraph, without labels or list marks", () => {
  assert.equal(proseQuestion(`All set.\n\nNEXT: build the picker\n${ASKING}`), "Which editor does this project use?");
  assert.equal(proseQuestion("I need one thing.\n\nWhich editor should I\nuse for this build?"), "Which editor should I use for this build?", "a question wrapped over two lines");
  assert.equal(proseQuestion("Two things to confirm:\n\n- **Which CI service** should I use?"), "Which CI service should I use?");
  assert.equal(proseQuestion("Done. The file is written."), null);
  assert.equal(proseQuestion("Which editor does this project use?\n\nOUTCOME: After this work, you can build the project.\nSTATE: DISCOVER\nGATE: NONE"), "Which editor does this project use?", "a question that opens the reply, with the report after it");
  assert.equal(proseQuestion("All good.\n\nThe build ran twice. Which command failed?\n\nOUTCOME: done\nGATE: NONE"), null, "a question in the middle, with text after it, is not the ask");
  assert.equal(proseQuestion("Is it fine? Yes.\n\nI continued with the build."), null, "a question followed by more text is not the closing ask");
  assert.equal(proseQuestion(""), null);
  assert.equal(preanswerHits("Which editor does this project use?", () => [], []), null, "nothing recorded: the question is the user's");
  const zed = [{ file: "HANDOFF.md", line: 1, text: "Editor for this project: use Zed.", score: 1 }];
  assert.equal(preanswerHits("Should I publish the release to the public registry?", () => zed, []), null, "a decision that is the user's alone is never taken from a record");
  assert.deepEqual(preanswerHits("Which editor does this project use?", () => [], [{ question: "Editor: Which editor does this project use?", answer: "Zed" }]), {
    question: "Which editor does this project use?",
    source: "ledger",
    lines: ["Zed"],
    passages: [],
  });
});

test("R134: a turn that ends on a question the project's records answer is continued, also where there is no REQUIREMENTS.md", async () => {
  const context = rig({ "README.md": "x", "HANDOFF.md": ZED });
  const stop = ready(context, {}, [user(GOAL), assistant(ASKING)]);
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block");
  const answer = JSON.parse(out.stdout);
  assert.equal(answer.decision, "block");
  assert.match(answer.reason, /^You ended the turn by putting a question to the user: "Which editor does this project use\?"\nThe project's own records answer it:\n  HANDOFF\.md:1  Editor for this project: use Zed\./);
  assert.match(answer.reason, /If the same question ends your next reply, it goes to the user\.$/);
  assert.match(out.stderr, /the turn ended on a question that is already answered in the project's records; the model continues/);
  assert.equal(context.calls.length, 0, "no vendor was asked for this");
  // The turn the gate continued ends freely, whatever it ends with: never a loop.
  const again = await runStop({ ...stop, stop_hook_active: true }, context.deps);
  assert.equal(again.decision, "allow");
  // A question the records do not answer is the user's to answer.
  const other = ready(context, {}, [user(GOAL), assistant("NEXT: NONE\nGATE: NONE\nI recommend GitHub Actions because the repository already uses it. Which CI vendor runs the pipeline?")]);
  assert.equal((await runStop(other, context.deps)).decision, "allow");
});

test("R134: the session's own decisions answer first; the project's switch turns the pass off; an off completion gate still holds the turn for it", async () => {
  const context = rig({ "HANDOFF.md": ZED });
  fs.writeFileSync(path.join(context.stateDir, "sessions", "sess-1", "ledger.json"), JSON.stringify([{ id: "q_1", date: "2026-12-04T00:00:00Z", question: "Editor: Which editor does this project use?", header: "Editor", answer: "Neovim", source: "recorded" }]));
  const stop = ready(context, {}, [user(GOAL), assistant(ASKING)]);
  const fromLedger = JSON.parse((await runStop(stop, context.deps)).stdout);
  assert.match(fromLedger.reason, /The user already answered it in this session:\n  Neovim/, "what the user said outranks what a file says");

  fs.mkdirSync(path.join(context.cwd, ".flaude"));
  fs.writeFileSync(path.join(context.cwd, ".flaude", "steward.json"), JSON.stringify({ interviewRefusal: false }));
  assert.equal((await runStop(stop, context.deps)).decision, "allow", "interviewRefusal off: the question goes to the user as written");

  fs.writeFileSync(path.join(context.cwd, ".flaude", "steward.json"), JSON.stringify({ completionGate: false }));
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block", "the completion gate is off, but the answered question still holds the turn");
  assert.match(out.stderr, /the completion gate is switched off for this project, but the turn ended on a question that is already answered/);
});

test("R134: an open row and an answered question go back to the model in one block", async () => {
  const context = rig({ "REQUIREMENTS.md": OPEN("FAIL", "`test -f done.txt`"), "HANDOFF.md": ZED });
  const stop = ready(context, {}, [user(GOAL), assistant(`done.txt is not written yet.\n\n${ASKING}`)]);
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block");
  const reason = JSON.parse(out.stdout).reason;
  assert.match(reason, /R1 \(FAIL\)/);
  assert.match(reason, /Which editor does this project use\?/);
  assert.equal(reason.indexOf("(FAIL)") < reason.indexOf("Which editor does this project use?"), true, "the row first, then the question");
  assert.equal(preanswerReason({ question: "q?", source: "records", lines: ["a.md:2  text"], passages: [] }).includes("user was not asked"), true);
});

test("R134: a second vendor reads the record; its reading is what the model is given, and without one the passages are", async () => {
  const context = rig({ "README.md": "x", "HANDOFF.md": ZED });
  const asking = (): StopCall => ready(context, {}, [user(GOAL), assistant(ASKING)]);
  const asked: ExtractInput[] = [];
  context.deps.extract = async (input) => {
    asked.push(input);
    return { read: { answer: "Use Zed as the editor.", file: "HANDOFF.md", line: 1, provider: "q", model: "q/n" }, error: null };
  };
  const read = await runStop(asking(), context.deps);
  assert.equal(read.decision, "block");
  assert.match(JSON.parse(read.stdout).reason, /A second vendor read the project's records and found the answer:\n  Use Zed as the editor\.  \(HANDOFF\.md:1; read by q\/n\)/, "the model's id already names its vendor");
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.excludeProvider, "openai", "the working vendor is not asked to read for itself");
  assert.deepEqual(asked[0]!.passages.map((passage) => `${passage.file}:${passage.line}`), ["HANDOFF.md:1"]);
  assert.match(read.stderr, /the turn ended on a question that is already answered by a second vendor reading the project's records; the model continues/);

  context.deps.extract = async () => ({ read: null, error: "the second vendor left the question open" });
  const passages = await runStop(asking(), context.deps);
  assert.match(JSON.parse(passages.stdout).reason, /The project's own records answer it:\n  HANDOFF\.md:1  Editor for this project: use Zed\./);

  // The user's own earlier word outranks any reading: the reader is not even asked.
  fs.writeFileSync(path.join(context.stateDir, "sessions", "sess-1", "ledger.json"), JSON.stringify([{ id: "q_1", date: "2026-12-04T00:00:00Z", question: "Editor: Which editor does this project use?", header: "Editor", answer: "Neovim", source: "recorded" }]));
  let called = 0;
  context.deps.extract = async () => {
    called++;
    return { read: null, error: null };
  };
  const fromUser = await runStop(asking(), context.deps);
  assert.match(JSON.parse(fromUser.stdout).reason, /The user already answered it in this session:\n  Neovim/);
  assert.equal(called, 0);

  // A reader that cannot be reached is no reason to hold anything back wrongly: the passages stand in.
  context.deps.extract = async () => ({ read: null, error: "router unreachable (connection refused)" });
  fs.rmSync(path.join(context.stateDir, "sessions", "sess-1", "ledger.json"));
  assert.match(JSON.parse((await runStop(asking(), context.deps)).stdout).reason, /The project's own records answer it:/);
});

test("requestExtract against a loopback router: a reading, an open question, rejections and malformed answers", async () => {
  let reply: { status: number; body: string } = { status: 200, body: "" };
  const seen: Array<{ headers: http.IncomingHttpHeaders; body: any }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const input = { baseUrl: `http://127.0.0.1:${port}`, controlToken: "control-token-1", question: "Which editor?", passages: [{ file: "HANDOFF.md", line: 1, text: "use Zed" }], excludeProvider: "openai" };
  try {
    reply = { status: 200, body: JSON.stringify({ applied: { answer: "Use Zed as the editor.", file: "HANDOFF.md", line: 1, provider: "q", model: "q/n" } }) };
    assert.deepEqual(await requestExtract(input), { read: { answer: "Use Zed as the editor.", file: "HANDOFF.md", line: 1, provider: "q", model: "q/n" }, error: null });
    assert.equal(seen[0]!.headers["x-flaude-control"], "control-token-1");
    assert.deepEqual(seen[0]!.body, { question: "Which editor?", passages: [{ file: "HANDOFF.md", line: 1, text: "use Zed" }], excludeProvider: "openai" });
    reply = { status: 200, body: JSON.stringify({ applied: null, extractError: "the second vendor left the question open" }) };
    assert.deepEqual(await requestExtract(input), { read: null, error: "the second vendor left the question open" });
    reply = { status: 200, body: JSON.stringify({ applied: { answer: "   ", file: "HANDOFF.md" } }) };
    assert.equal((await requestExtract(input)).read, null, "a blank answer is no answer");
    reply = { status: 403, body: "{}" };
    assert.equal((await requestExtract(input)).error, "the router rejected the control token");
    reply = { status: 200, body: "not json" };
    assert.equal((await requestExtract(input)).error, "the router's answer was not JSON");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
  const dead = await requestExtract({ ...input, baseUrl: `http://127.0.0.1:${await closedPort()}` });
  assert.equal(dead.read, null);
  assert.match(String(dead.error), /router unreachable/);
});

test("hedgeFindings: menus and permission-seeking are rejected; a chosen path is not", () => {
  for (const text of [
    "Would you like me to use SQLite or Postgres?",
    "I can either keep the old schema or migrate.",
    "Options: SQLite, Postgres.",
    "It's up to you.",
    "Let me know if you'd like the migration.",
    "Both are valid.",
  ]) assert.ok(hedgeFindings(text).length > 0, text);
  for (const text of [
    "I used Postgres because the project already depends on it, and the migration passed.",
    "QUESTION: Which database should this use? I recommend Postgres because the existing driver is pg.",
    "The build passed and the installer is at /tmp/x.",
  ]) assert.deepEqual(hedgeFindings(text), [], text);
});

test("nextActionFindings: a known NEXT blocks; NONE, a BLOCKER or a QUESTION allows", () => {
  assert.deepEqual(nextActionFindings("STATE: ACT\nNEXT: run the installer"), ["run the installer"]);
  assert.deepEqual(nextActionFindings("NEXT: NONE"), []);
  assert.deepEqual(nextActionFindings("NEXT: wait\nBLOCKER: EXTERNAL_AUTHORITY | no Windows host"), []);
  assert.deepEqual(nextActionFindings("NEXT: ask\nQUESTION: Which database should this use?"), []);
  assert.deepEqual(nextActionFindings("no contract here"), []);
});

test("the Stop hook refuses a hedge before asking any vendor", async () => {
  const context = rig({});
  const stop = ready(context, {}, [user(GOAL), assistant("I can either keep the schema or migrate. Would you like me to choose?")]);
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block");
  assert.match(out.stdout, /hedges|would you like/i);
  assert.equal(context.calls.length, 0, "the hedge is refused before any vendor is asked");
});

test("the Stop hook continues when NEXT is known and allows NEXT: NONE", async () => {
  const blocked = rig({});
  const blockedStop = ready(blocked, {}, [user(GOAL), assistant("STATE: ACT\nNEXT: run the installer")]);
  const blockedOut = await runStop(blockedStop, blocked.deps);
  assert.equal(blockedOut.decision, "block");
  assert.match(blockedOut.stdout, /run the installer/);
  assert.equal(blocked.calls.length, 0, "the known next action is refused before any vendor is asked");

  const allowed = rig({});
  const allowedStop = ready(allowed, {}, [user(GOAL), assistant("STATE: REPORT\nNEXT: NONE")]);
  assert.equal((await runStop(allowedStop, allowed.deps)).decision, "allow");
});

test("a labelled question with a recommendation passes both rules", async () => {
  const context = rig({});
  const stop = ready(context, {}, [user(GOAL), assistant("QUESTION: Which database should this use? I recommend Postgres because the existing driver is pg.")]);
  assert.equal((await runStop(stop, context.deps)).decision, "allow");
});

test("questionRecommendationFindings: a QUESTION line must name the recommended path", () => {
  assert.deepEqual(questionRecommendationFindings("QUESTION: Which database should this use?"), ["a `QUESTION:` line with no recommended path"]);
  assert.deepEqual(questionRecommendationFindings("QUESTION: Which database should this use? I recommend Postgres because the driver is pg."), []);
  assert.deepEqual(questionRecommendationFindings("No question here."), []);
});

test("the Stop hook refuses a question with no recommended path", async () => {
  const context = rig({});
  const stop = ready(context, {}, [user(GOAL), assistant("QUESTION: Which database should this use?")]);
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block");
  assert.match(out.stdout, /recommend/i);
  assert.equal(context.calls.length, 0, "the question is refused before any vendor is asked");
});

test("the Stop hook refuses a prose question that would reach the user without a recommendation", async () => {
  const context = rig({});
  const stop = ready(context, {}, [user(GOAL), assistant("Which CI vendor runs the pipeline?")]);
  const out = await runStop(stop, context.deps);
  assert.equal(out.decision, "block");
  assert.match(out.stdout, /recommend/i);
});
