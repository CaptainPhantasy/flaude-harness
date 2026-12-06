import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Credentials } from "../src/core/credentials";
import { FlightRecorder } from "../src/core/log";
import { Registry } from "../src/core/registry";
import { lookupRecords, recordFiles, searchRecords, terms } from "../src/router/records";
import { extractedAnswer, RouterHandle, startRouter } from "../src/router/server";
import { contractTail, openRequirementRows } from "../src/router/steward";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "flaude-preanswer-"));
}

function vendor(): Promise<{ port: number; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, requests, close: () => new Promise<void>((done) => server.close(() => done())) });
    }),
  );
}

function registry(port: number): Registry {
  return {
    version: 1,
    alias: {},
    chain: ["p/m"],
    providers: [{ id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${port}`, auth: { type: "none" } }],
    models: [{ id: "p/m", providerId: "p", upstream: "m", context: { tokens: 200000, source: "catalog" }, cloud: true, grade: "A" }],
  };
}

const systemText = (body: any): string => (typeof body.system === "string" ? body.system : (body.system || []).map((b: any) => String(b?.text ?? "")).join("\n"));

function ask(handle: RouterHandle, messages: unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${handle.baseUrl}/v1/messages`,
      { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${handle.sessionKey}`, "anthropic-version": "2023-06-01" } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode || 0));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model: "p/m", max_tokens: 32, messages }));
  });
}

const TABLE = ["| R | requirement | check | status | evidence |", "|---|---|---|---|---|", "| R1 | Install the gate | doctor | PASS | E-1 |", "| R2 | Ship the picker | screenshot | NOT_RUN | pending |", "| R3 | Write the docs | read | FAIL | E-3 |", "not a row | R9 | x | x | x | x", "| R4 | too few cells | x | x |"].join("\n");

test("open requirement rows and the contract's tail: closed rows stay out, the rest is carried with the decisions", () => {
  assert.deepEqual(openRequirementRows(TABLE), [
    { id: "R2", requirement: "Ship the picker", status: "NOT_RUN" },
    { id: "R3", requirement: "Write the docs", status: "FAIL" },
  ]);
  assert.deepEqual(openRequirementRows("| R5 | NA row | x | NA (trigger_false) | E-5 |"), [], "a row whose trigger is false is closed");
  const tail = contractTail([{ question: "Which layout?", answer: "Two columns" }], openRequirementRows(TABLE));
  assert.match(tail, /^FLAUDE DECISIONS AND OPEN WORK — kept by the harness, not by the model\.\nDecisions the user has already made in this session\. Do not ask for any of them again:\n- Which layout\? -> Two columns\n/);
  assert.match(tail, /- R2 \[NOT_RUN\]: Ship the picker\n- R3 \[FAIL\]: Write the docs\n/);
  assert.equal(contractTail([], []), "", "nothing to add adds nothing");
});

test("steward core (R131): once a request has lost the conversation, the contract carries the decisions and the open rows", async () => {
  const up = await vendor();
  const dir = tempDir();
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "REQUIREMENTS.md"), `${TABLE}\n`);
  const handle = await startRouter({ sessionId: "tail", registry: registry(up.port), credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: dir, projectDir: project });
  const decided = [
    { role: "user", content: "Build the model picker for me, and keep it to two panes." },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "AskUserQuestion", input: { questions: [{ header: "Layout", question: "Which layout do you want?", options: [] }] } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: 'Your questions have been answered: "Which layout do you want?"="Two columns"' }] },
  ];
  try {
    assert.equal(await ask(handle, decided), 200);
    assert.equal(systemText(up.requests[0]).includes("FLAUDE DECISIONS AND OPEN WORK"), false, "while the conversation is whole, nothing is added");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8")).map((entry: any) => [entry.question, entry.answer, entry.project]),
      [["Layout: Which layout do you want?", "Two columns", project]],
      "the decision is recorded with the project it was made in",
    );
    assert.equal(await ask(handle, [{ role: "user", content: "Continue." }]), 200);
    const afterLoss = systemText(up.requests[1]);
    assert.match(afterLoss, /FLAUDE GOAL CONTRACT/);
    assert.match(afterLoss, /Build the model picker for me, and keep it to two panes\./, "the user's own words, verbatim");
    assert.match(afterLoss, /- Layout: Which layout do you want\? -> Two columns/, "the decision, with the header it was asked under");
    assert.match(afterLoss, /- R2 \[NOT_RUN\]: Ship the picker/);
    assert.equal(afterLoss.includes("Install the gate"), false, "a closed row is not carried");
    // The model closes a row and opens another; the next request says so.
    fs.writeFileSync(path.join(project, "REQUIREMENTS.md"), TABLE.replace("| NOT_RUN |", "| PASS |").replace(/\nnot a row[^\n]*/, "\n| R6 | Record a demo | video | NOT_RUN | E-6 |\nnot a row | R9 | x | x | x | x"));
    assert.equal(await ask(handle, [{ role: "user", content: "Go on." }]), 200);
    const afterEdit = systemText(up.requests[2]);
    assert.equal(afterEdit.includes("R2 [NOT_RUN]: Ship the picker"), false);
    assert.match(afterEdit, /- R3 \[FAIL\]: Write the docs/);
    assert.match(afterEdit, /- R6 \[NOT_RUN\]: Record a demo/);
  } finally {
    await handle.close();
    await up.close();
  }
});

test("records: a question's rare terms find the lines that carry them; the records are markdown, decisions first", () => {
  assert.deepEqual(terms("Which editor should I use for the project?"), ["editor", "project"]);
  assert.deepEqual(terms("Which models listen on which ports, and what status?"), ["model", "listen", "port", "status"], "a plural finds its singular; process, status and is stay as they are");
  const files = [
    { file: "HANDOFF.md", text: "Editor for this project: the owner chose Zed on 2026-12-04.\nThe router listens on loopback only.\neditor editor editor" },
    { file: "README.md", text: "The project is a harness for Claude Code.\nFLAUDE edits files with the Edit tool; an editor is never required." },
  ];
  assert.deepEqual(searchRecords("Which editor should I use for the project?", files).map((p) => `${p.file}:${p.line}`), ["HANDOFF.md:1"], "a line needs both of the question's terms: the lines with one each stay out");
  assert.ok(searchRecords("Which editor should I use for the project?", files)[0]!.score > 0.9);
  const port = searchRecords("Does the router listen on a port?", files);
  assert.deepEqual(port.map((p) => `${p.file}:${p.line}`), ["HANDOFF.md:2"], "two of three terms, weighted, is a passage");
  assert.deepEqual(searchRecords("what about llamas", files), [], "a term the records do not hold finds nothing");
  assert.deepEqual(searchRecords("zz", files), [], "a question with no terms finds nothing");
  assert.deepEqual(searchRecords("Which editor should I open?", files).map((p) => `${p.file}:${p.line}`), ["HANDOFF.md:1", "HANDOFF.md:3", "README.md:2"], "a term the records never use is not held against the lines: the question is about the one they do");
  assert.deepEqual(searchRecords("Which editor?", files).map((p) => `${p.file}:${p.line}`), ["HANDOFF.md:1", "HANDOFF.md:3", "README.md:2"], "a one-term question takes the lines with that term, in file and line order");
  assert.deepEqual(searchRecords("The router listens on loopback only", files).map((p) => `${p.file}:${p.line}`), ["HANDOFF.md:2"], "a phrase in a row is found whole");

  const project = tempDir();
  fs.mkdirSync(path.join(project, "docs", "guide"), { recursive: true });
  fs.mkdirSync(path.join(project, ".claude"));
  for (const name of ["README.md", "PLAN.md", "REQUIREMENTS.md", "notes.txt", ".env", "CLAUDE.md"]) fs.writeFileSync(path.join(project, name), "x");
  fs.writeFileSync(path.join(project, "docs", "a.md"), "x");
  fs.writeFileSync(path.join(project, "docs", "guide", "b.md"), "x");
  fs.writeFileSync(path.join(project, ".claude", "secret.md"), "x");
  fs.writeFileSync(path.join(project, "Z-last.md"), "x");
  assert.deepEqual(
    recordFiles(project).map((f) => path.relative(project, f).split(path.sep).join("/")),
    ["REQUIREMENTS.md", "PLAN.md", "CLAUDE.md", "README.md", "Z-last.md", "docs/a.md", "docs/guide/b.md"],
    "decision records first, then markdown in name order; never other files or the .claude folder",
  );
  fs.writeFileSync(path.join(project, "HANDOFF.md"), "Use Zed as the editor.\n");
  const found = lookupRecords("Which editor should I use?", project);
  assert.equal(found.passages[0].file, "HANDOFF.md");
  assert.equal(found.passages[0].line, 1);
  assert.ok(found.searched >= 7);
  assert.deepEqual(lookupRecords("Which editor?", path.join(project, "missing")), { passages: [], searched: 0 }, "a folder that is not there is not an error");
});

/** A vendor that answers with fixed text, and remembers what it was asked. */
function answerer(reply: (body: any) => string): Promise<{ port: number; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: reply(body) }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, requests, close: () => new Promise<void>((done) => server.close(() => done())) });
    }),
  );
}

async function preanswerRig(extractor: ((body: any) => string) | null) {
  const working = await vendor();
  const second = extractor ? await answerer(extractor) : null;
  const dir = tempDir();
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "HANDOFF.md"), "Editor for this project: the owner chose Zed on 2026-12-04.\nThe mod draws the picker, not the router.\n");
  const logFile = path.join(dir, "router.log");
  const reg = registry(working.port);
  if (second) {
    reg.providers.push({ id: "q", name: "Q", protocol: "anthropic", baseUrl: `http://127.0.0.1:${second.port}`, auth: { type: "none" } });
    reg.models.push({ id: "q/n", providerId: "q", upstream: "n", context: { tokens: null, source: "unknown" }, cloud: true, grade: "A" });
  }
  const handle = await startRouter({ sessionId: "pre", registry: reg, credentials: new Credentials(null, dir), log: new FlightRecorder([logFile]), sessionDir: dir, projectDir: project, activeModel: "p/m" });
  // The session has done some work on its vendor, so that vendor is the one the pass must not use.
  assert.equal(await ask(handle, [{ role: "user", content: "Start the build." }]), 200);
  const post = async (body: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${handle.baseUrl}/flaude/preanswer`, { method: "POST", headers: { "content-type": "application/json", "x-flaude-control": handle.controlToken }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const close = async (): Promise<void> => {
    await handle.close();
    await working.close();
    if (second) await second.close();
  };
  return { handle, post, close, working, second, events: () => fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) };
}

test("pre-answer pass (R134): the router answers with the records' passages and the facts of this session", async () => {
  const rig = await preanswerRig(null);
  try {
    const editor = await rig.post({ question: "Which editor should I use for the project?" });
    assert.equal(editor.status, 200);
    assert.equal(editor.body.passages[0].file, "HANDOFF.md");
    assert.equal(editor.body.passages[0].line, 1);
    assert.match(editor.body.passages[0].text, /Zed/);
    assert.equal(rig.working.requests.length, 1, "the working vendor answered the session's one request, and was never asked to read past a question");
    assert.equal(editor.body.applied, null, "with no second vendor registered, nothing is applied");
    assert.match(editor.body.extractError, /no second vendor/);
    const picker = await rig.post({ question: "Which part draws the picker?" });
    assert.equal(picker.body.passages.length, 1, "the line that carries the question's terms, and only that one");
    const nothing = await rig.post({ question: "What is the weather like today?" });
    assert.deepEqual(nothing.body.passages, []);
    assert.deepEqual(nothing.body.environment, []);
    assert.equal(nothing.body.extractError, null, "no passage, so nothing was read");
    const model = await rig.post({ question: "Which model is active right now?" });
    assert.equal(model.body.environment.some((line: string) => line === "this session's active model: p/m"), true);
    assert.match(model.body.environment[0], /^registered models: p\/m \(cloud, grade A, window 200000\)$/);
    assert.equal(rig.events().filter((e) => e.event === "preanswer").length, 4, "each pass is on the flight recorder");
    assert.equal((await rig.post({})).status, 400);
    const noToken = await fetch(`${rig.handle.baseUrl}/flaude/preanswer`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(noToken.status, 403, "the control token is required");
  } finally {
    await rig.close();
  }
});

test("pre-answer pass (R134): a second vendor reads the records; its answer is returned to be applied, or nothing is", async () => {
  const zed = await preanswerRig(() => "ANSWERED HANDOFF.md:1 — Use Zed as the editor.");
  try {
    const applied = await zed.post({ question: "Which editor should I use for the project?" });
    assert.deepEqual(applied.body.applied, { answer: "Use Zed as the editor.", file: "HANDOFF.md", line: 1, provider: "q", model: "q/n" });
    assert.equal(zed.second!.requests.length, 1, "the second vendor read the records once");
    const asked = JSON.stringify(zed.second!.requests[0]);
    assert.match(asked, /ANSWERED <file>:<line>/, "the agreed line is what it was asked for");
    assert.match(asked, /Question: Which editor should I use for the project\?/);
    assert.match(asked, /HANDOFF\.md:1  Editor for this project: the owner chose Zed/);
    assert.equal(zed.working.requests.length, 1, "never the working vendor");
    assert.equal(zed.events().filter((e) => e.event === "extract").length, 1, "the read is on the flight recorder");
    // Passages given by the caller are read as they are: the end-of-turn hook has searched already.
    zed.second!.requests.length = 0;
    const given = await zed.post({ question: "Which editor should I use for the project?", passages: [{ file: "NOTES.md", line: 7, text: "Editor for this project: Zed." }] });
    assert.deepEqual(given.body.passages.map((p: any) => `${p.file}:${p.line}`), ["NOTES.md:7"]);
    assert.equal(given.body.searched, 0);
    assert.match(JSON.stringify(zed.second!.requests[0]), /NOTES\.md:7  Editor for this project: Zed\./);
  } finally {
    await zed.close();
  }
  // Anything but the agreed line is no answer: the question is left to the passages and the model.
  for (const text of ["OPEN", "I think it is Zed.", "ANSWERED HANDOFF.md — Use Zed.", `ANSWERED HANDOFF.md:1 — ${"word ".repeat(90)}`, "ANSWERED HANDOFF.md:1 — Use Zed.\nAnd also VS Code."]) {
    const rig = await preanswerRig(() => text);
    try {
      const out = await rig.post({ question: "Which editor should I use for the project?" });
      assert.equal(out.body.applied, null, JSON.stringify(text.slice(0, 40)));
      assert.equal(out.body.extractError, "the second vendor left the question open");
      assert.equal(out.body.passages.length, 1, "the passages are still returned, for the model to read");
    } finally {
      await rig.close();
    }
  }
  // A second vendor that cannot be reached is reported, and nothing is applied.
  const dead = await preanswerRig(() => "ANSWERED HANDOFF.md:1 — Use Zed as the editor.");
  await dead.second!.close();
  try {
    const out = await dead.post({ question: "Which editor should I use for the project?" });
    assert.equal(out.body.applied, null);
    assert.equal(out.body.passages.length, 1, "the passages are still there for the model");
    assert.ok(typeof out.body.extractError === "string" && out.body.extractError.length > 0, out.body.extractError);
  } finally {
    await dead.close();
  }
});

test("pre-answer pass (R134): a cloud model reads before a local one of the same grade; the chain's order decides between equals", async () => {
  const working = await vendor();
  // The local model is registered first and is asked nothing; the cloud model reads.
  const local = await answerer(() => "sure thing, whatever you say");
  const cloud = await answerer(() => "ANSWERED HANDOFF.md:1 — Use Zed as the editor.");
  const dir = tempDir();
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "HANDOFF.md"), "Editor for this project: the owner chose Zed on 2026-12-04.\n");
  const reg = registry(working.port);
  reg.providers.push(
    { id: "l", name: "L", protocol: "anthropic", baseUrl: `http://127.0.0.1:${local.port}`, auth: { type: "none" }, local: true },
    { id: "q", name: "Q", protocol: "anthropic", baseUrl: `http://127.0.0.1:${cloud.port}`, auth: { type: "none" } },
  );
  reg.models.push(
    { id: "l/m", providerId: "l", upstream: "m", context: { tokens: 8192, source: "catalog" }, local: true, grade: "A" },
    { id: "q/n", providerId: "q", upstream: "n", context: { tokens: null, source: "unknown" }, cloud: true, grade: "A" },
  );
  reg.chain = ["p/m", "l/m", "q/n"];
  const handle = await startRouter({ sessionId: "rank", registry: reg, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: dir, projectDir: project, activeModel: "p/m" });
  try {
    assert.equal(await ask(handle, [{ role: "user", content: "Start the build." }]), 200);
    const res = await fetch(`${handle.baseUrl}/flaude/preanswer`, { method: "POST", headers: { "content-type": "application/json", "x-flaude-control": handle.controlToken }, body: JSON.stringify({ question: "Which editor should I use for the project?" }) });
    const body: any = await res.json();
    assert.equal(body.applied?.provider, "q", JSON.stringify(body.applied));
    assert.equal(local.requests.length, 0, "the local model was not asked to read");
    assert.equal(cloud.requests.length, 1);
  } finally {
    await handle.close();
    await working.close();
    await local.close();
    await cloud.close();
  }
});

test("extractedAnswer: only the one agreed line is an answer", () => {
  assert.deepEqual(extractedAnswer("ANSWERED HANDOFF.md:12 — Use Zed as the editor.\n"), { answer: "Use Zed as the editor.", file: "HANDOFF.md", line: 12 });
  assert.equal(extractedAnswer("OPEN"), null);
  assert.equal(extractedAnswer("ANSWERED a.md:x — yes"), null);
  assert.equal(extractedAnswer(""), null);
});
