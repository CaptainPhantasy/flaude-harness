import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Credentials } from "../src/core/credentials";
import { FlightRecorder } from "../src/core/log";
import { Registry } from "../src/core/registry";
import { RouterHandle, startRouter } from "../src/router/server";

const run = promisify(execFile);
const admin = path.join(process.cwd(), "dist", "src", "cli", "flaude-admin.js");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "flaude-identity-"));
}

function vendor(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, close: () => new Promise<void>((done) => server.close(() => done())) });
    }),
  );
}

function registry(port: number): Registry {
  return {
    version: 1,
    alias: {},
    chain: ["p/m"],
    providers: [{ id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${port}`, auth: { type: "none" } }],
    models: [{ id: "p/m", providerId: "p", upstream: "m", context: { tokens: 200000, source: "catalog" }, cloud: true }],
  };
}

const read = (file: string): any => JSON.parse(fs.readFileSync(file, "utf8"));

test("identity (R106): a session's goal and decisions travel with the export, and a new session in that project starts with those decisions", async () => {
  const home = tempDir();
  const data = tempDir();
  const project = tempDir();
  const env = { PATH: process.env.PATH || "", HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data };
  await run(process.execPath, [admin, "add", "--id", "acme", "--url", "https://api.example.invalid/v1", "--model", "m1", "--none"], { env });
  // A session on this machine: its goal, and its decisions with the project each was made in.
  const older = path.join(data, "sessions", "20261204090000-aaaaaa");
  fs.mkdirSync(older, { recursive: true });
  fs.writeFileSync(path.join(older, "goal.json"), JSON.stringify({ first: { ts: "2026-12-04T09:00:00Z", text: "Build the picker." }, rest: [{ ts: "2026-12-04T09:05:00Z", text: "Keep it to two panes." }] }));
  fs.writeFileSync(
    path.join(older, "ledger.json"),
    JSON.stringify([
      { id: "q_1", date: "2026-12-04T09:01:00Z", question: "Editor: Which editor?", header: "Editor", answer: "Zed", source: "observed", project },
      { id: "q_2", date: "2026-12-04T09:02:00Z", question: "Layout: Which layout?", header: "Layout", answer: "Two columns", source: "recorded", project: "/somewhere/else" },
    ]),
  );
  const exported = path.join(home, "identity.json");
  assert.match((await run(process.execPath, [admin, "export", "--out", exported], { env })).stdout, /the goal and decisions of 1 session\(s\)/);
  const doc = read(exported);
  assert.equal(doc.sessions[0].sessionId, "20261204090000-aaaaaa");
  assert.equal(doc.sessions[0].goal.first.text, "Build the picker.");
  assert.equal(doc.sessions[0].goal.rest[0].text, "Keep it to two panes.");
  assert.equal(doc.sessions[0].ledger[0].answer, "Zed");
  assert.ok(doc.registry.providers.length === 1 && doc.registry.certifyEveryDays === undefined, "the registry travels as it is");

  // Another machine.
  const home2 = tempDir();
  const data2 = tempDir();
  const env2 = { ...env, FLAUDE_HOME: home2, FLAUDE_DATA_DIR: data2 };
  assert.match((await run(process.execPath, [admin, "import", exported], { env: env2 })).stdout, /Imported 1 new provider\(s\), replaced 0, 1 model\(s\), and the goal and decisions of 1 session\(s\)\./);
  assert.equal(read(path.join(data2, "sessions", "20261204090000-aaaaaa", "goal.json")).first.text, "Build the picker.");
  // A second import replaces nothing of what is already there.
  assert.match((await run(process.execPath, [admin, "import", exported], { env: env2 })).stdout, /Imported 0 new provider\(s\), replaced 1, 1 model\(s\)\. Credentials/);
  // A record with no safe session id is skipped, never written.
  const odd = path.join(home2, "odd.json");
  fs.writeFileSync(odd, JSON.stringify({ ...doc, sessions: [{ ...doc.sessions[0], sessionId: "../escape" }] }));
  assert.match((await run(process.execPath, [admin, "import", odd], { env: env2 })).stdout, /Imported 0 new provider\(s\), replaced 1, 1 model\(s\)\. Credentials/);
  assert.equal(fs.existsSync(path.join(data2, "sessions", "escape")), false);

  // A new session in that project starts with the decision made there; a session elsewhere starts with nothing.
  const up = await vendor();
  const logFile = path.join(data2, "new-1.log");
  const inProject = await startRouter({ sessionId: "new-1", registry: registry(up.port), credentials: new Credentials(null, data2), log: new FlightRecorder([logFile]), sessionDir: path.join(data2, "sessions", "new-1"), stateDir: data2, projectDir: project });
  try {
    const entries: any = await (await fetch(`${inProject.baseUrl}/flaude/ledger`, { headers: { "x-flaude-control": inProject.controlToken } })).json();
    assert.deepEqual(
      entries.entries.map((entry: any) => [entry.question, entry.answer, entry.source, entry.project]),
      [["Editor: Which editor?", "Zed", "observed", project]],
      "only the decision made in this project, and with its project kept",
    );
    assert.equal(fs.readFileSync(logFile, "utf8").includes('"event":"ledger-seeded"'), true, "the seeding is on the flight recorder");
  } finally {
    await inProject.close();
  }
  const elsewhere = await startRouter({ sessionId: "new-2", registry: registry(up.port), credentials: new Credentials(null, data2), log: new FlightRecorder(), sessionDir: path.join(data2, "sessions", "new-2"), stateDir: data2, projectDir: tempDir() });
  try {
    const entries: any = await (await fetch(`${elsewhere.baseUrl}/flaude/ledger`, { headers: { "x-flaude-control": elsewhere.controlToken } })).json();
    assert.deepEqual(entries.entries, []);
  } finally {
    await elsewhere.close();
    await up.close();
  }
});
