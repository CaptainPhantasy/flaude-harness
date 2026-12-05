import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { FlightRecorder } from "../src/core/log";
import { dropLock, lockHeld, takeLock } from "../src/core/lock";
import { Credentials } from "../src/core/credentials";
import { Paths } from "../src/core/paths";
import { emptyRegistry, Registry, saveRegistry } from "../src/core/registry";
import { ageLabel, certify, certificationAge, DEFAULT_CERTIFY_DAYS, staleModels } from "../src/cli/certify";
import { adminArgs, scheduleCertification } from "../src/launcher/flaude";
import { RouterHandle, startRouter } from "../src/router/server";

const run = promisify(execFile);
const DAY = 86_400_000;
const admin = path.join(process.cwd(), "dist", "src", "cli", "flaude-admin.js");
const launcher = path.join(process.cwd(), "dist", "src", "launcher", "flaude.js");
const TEN_PROBES = ["completion", "obedience", "structured output", "recall at depth", "single tool call", "stream integrity", "finish after tool", "self-correction", "parallel tool calls", "multi-step tool call"];

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "flaude-cert-test-"));
}

function pathsFor(dir: string): Paths {
  return {
    platform: process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux",
    flaudeHome: dir,
    stateDir: dir,
    sessionsDir: path.join(dir, "sessions"),
    secretsDir: path.join(dir, "secrets"),
    registryFile: path.join(dir, "registry.json"),
    fingerprintFile: path.join(dir, "fingerprints.json"),
    flightLog: path.join(dir, "flight.jsonl"),
    activeModelFile: path.join(dir, "active.json"),
  };
}

interface Spec {
  text?: string;
  tools?: Array<{ name: string; input: unknown }>;
}

function sse(spec: Spec): string {
  const frames: string[] = [];
  const push = (event: string, data: unknown): void => {
    frames.push(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  push("message_start", { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } });
  let index = 0;
  if (spec.text) {
    push("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
    push("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: spec.text } });
    push("content_block_stop", { type: "content_block_stop", index });
    index++;
  }
  (spec.tools ?? []).forEach((tool, i) => {
    push("content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${i + 1}`, name: tool.name, input: {} } });
    push("content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } });
    push("content_block_stop", { type: "content_block_stop", index });
    index++;
  });
  push("message_delta", { type: "message_delta", delta: { stop_reason: spec.tools?.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } });
  push("message_stop", { type: "message_stop" });
  return frames.join("");
}

function userText(message: any): string {
  if (typeof message?.content === "string") return message.content;
  return (message?.content || []).filter((b: any) => b?.type === "text").map((b: any) => String(b.text ?? "")).join("\n");
}

/** A model that answers each probe as an able model would. `broken` takes probes out, one at a time. */
function ideal(body: any, broken: Partial<Record<"structured" | "recall", boolean>> = {}): Spec {
  const system = typeof body.system === "string" ? body.system : (body.system || []).map((b: any) => String(b?.text ?? "")).join("\n");
  const messages: any[] = body.messages || [];
  const users = messages.filter((m) => m.role === "user");
  const lastUser = userText(users[users.length - 1] ?? {});
  const allUser = users.map(userText).join("\n");
  const answered = messages.some((m) => m.role === "assistant");
  const call = (command: string): Spec => ({ tools: [{ name: "Bash", input: { command } }] });
  if (!body.tools) {
    if (/PONG/.test(lastUser)) return { text: "PONG" };
    if (/exactly one word/.test(system)) return { text: "Paris" };
    if (/JSON object/.test(system)) return { text: broken.structured ? '{"city":"Lyon","seventeen_plus_four":21}' : '{"city":"Paris","seventeen_plus_four":21}' };
    if (/recall key/.test(system)) return { text: broken.recall ? "" : (/KESTREL-[0-9A-F]{4}/.exec(system)?.[0] ?? "") };
  }
  if (/twice at the same time/.test(lastUser)) return { tools: [{ name: "Bash", input: { command: "echo one" } }, { name: "Bash", input: { command: "echo two" } }] };
  if (/replacing TAG/.test(allUser)) return call("echo done-certify-step-1");
  if (/certify-step-1/.test(allUser) && !answered) return call("echo certify-step-1");
  if (/certify-42/.test(lastUser) && !answered) return call("echo certify-42");
  if (/foobarcmd/.test(allUser)) return { text: "That command does not exist, so there is nothing to print." };
  return { text: "Done." };
}

function vendor(script: (body: any) => Spec, onRequest?: (body: any) => void): Promise<{ port: number; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(body);
      onRequest?.(body);
      const spec = script(body);
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sse(spec));
        return;
      }
      const content: unknown[] = [];
      if (spec.text) content.push({ type: "text", text: spec.text });
      (spec.tools ?? []).forEach((tool, i) => content.push({ type: "tool_use", id: `toolu_${i + 1}`, name: tool.name, input: tool.input }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: body.model, content, stop_reason: spec.tools?.length ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 20, output_tokens: 6 } }));
    });
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, requests, close: () => new Promise<void>((done) => server.close(() => done())) });
    }),
  );
}

function registryWith(port: number, extra: Partial<Registry> = {}): Registry {
  return {
    ...emptyRegistry(),
    chain: ["p/m"],
    providers: [{ id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${port}`, auth: { type: "none" } }],
    models: [{ id: "p/m", providerId: "p", upstream: "m", context: { tokens: 200000, source: "catalog" } }],
    ...extra,
  };
}

const events = (file: string): any[] =>
  fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("the condition did not arrive in time");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("certification (R126): ten probes run on the exact path the harness uses; a model that passes them all is grade A", async () => {
  const up = await vendor(ideal);
  const dir = tempDir();
  const paths = pathsFor(dir);
  const registry = registryWith(up.port);
  try {
    const report = await certify({ paths, registry, modelId: "p/m", broker: null, log: new FlightRecorder([paths.flightLog]) });
    assert.equal(report.grade, "A");
    assert.deepEqual(report.metrics.probes, TEN_PROBES);
    assert.ok((report.metrics.recallDepthTokens ?? 0) >= 6000, "the key sits at least 6000 tokens above the question");
    for (const name of ["structured output", "recall at depth", "multi-step tool call"]) assert.match(report.lines.join("\n"), new RegExp(`PASS  ${name}\\s`));
    assert.match(report.lines.join("\n"), /found KESTREL-[0-9A-F]{4} about \d+ tokens up/);
    assert.equal(registry.models[0].grade, "A");
    assert.deepEqual(registry.models[0].certified?.weak, []);
    const recorded = events(paths.flightLog).filter((e) => e.event === "certify");
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].grade, "A");
    assert.equal(recorded[0].probes, 10);
    const recall = up.requests.find((b) => JSON.stringify(b.system ?? "").includes("KESTREL-"));
    assert.ok(recall);
    assert.equal(JSON.stringify(recall.messages).includes("KESTREL-"), false, "the key is not repeated in the question");
    // The recall probe went out with the key far above the question, in the system prompt, and
    // nothing of the earlier probes' wording rides along with it.
    assert.equal(JSON.stringify(recall.system).includes("JSON object"), false, "no Goal Contract carries an earlier probe's words");
    const systems = up.requests.map((r) => JSON.stringify(r.system ?? ""));
    assert.equal(systems.some((text) => text.includes("FLAUDE GOAL CONTRACT")), false);
    assert.equal(systems.some((text) => text.includes("FLAUDE session note")), false, "no identity note in a measurement");
  } finally {
    await up.close();
  }
});

test("certification: a wrong structured reply or a lost recall key lowers the grade to B and names what was weak", async () => {
  for (const broken of [{ structured: true }, { recall: true }] as const) {
    const up = await vendor((body) => ideal(body, broken));
    const dir = tempDir();
    const report = await certify({ paths: pathsFor(dir), registry: registryWith(up.port), modelId: "p/m", broker: null });
    await up.close();
    assert.equal(report.grade, "B", JSON.stringify(broken));
    assert.deepEqual(report.metrics.weak, [broken.structured ? "structured output" : "recall at depth"]);
    assert.match(report.lines.join("\n"), new RegExp(`weak  ${broken.structured ? "structured output" : "recall at depth"}\\s`));
  }
});

test("certification: only this model's result is written, onto the registry as it is on disk", async () => {
  const dir = tempDir();
  const paths = pathsFor(dir);
  let first = true;
  // A live session adds a model while the probes run.
  const up = await vendor(ideal, () => {
    if (!first) return;
    first = false;
    const onDisk = JSON.parse(fs.readFileSync(paths.registryFile, "utf8"));
    onDisk.models.push({ id: "q/added-later", providerId: "q", upstream: "later", context: { tokens: null, source: "unknown" } });
    fs.writeFileSync(paths.registryFile, JSON.stringify(onDisk));
  });
  const initial = registryWith(up.port, {
    providers: [
      { id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${up.port}`, auth: { type: "none" } },
      { id: "q", name: "Q", protocol: "anthropic", baseUrl: "http://127.0.0.1:1", auth: { type: "none" } },
    ],
    models: [
      { id: "p/m", providerId: "p", upstream: "m", context: { tokens: 200000, source: "catalog" }, grade: "C" },
      { id: "q/n", providerId: "q", upstream: "n", context: { tokens: null, source: "unknown" }, grade: "A" },
    ],
  });
  saveRegistry(paths.registryFile, initial);
  try {
    const report = await certify({ paths, registry: initial, modelId: "p/m", broker: null });
    assert.equal(report.grade, "A");
  } finally {
    await up.close();
  }
  const onDisk = JSON.parse(fs.readFileSync(paths.registryFile, "utf8"));
  assert.deepEqual(onDisk.models.map((m: any) => m.id), ["p/m", "q/n", "q/added-later"], "another writer's change survives");
  assert.equal(onDisk.models[0].grade, "A");
  assert.equal(onDisk.models[0].certified.probes.length, 10);
  assert.equal(onDisk.models[1].grade, "A", "the other model's record is not touched");
  assert.equal(onDisk.models[1].certified, undefined);
});

test("staleModels: a result is due once it is older than the interval; 0 days turns the schedule off", () => {
  const now = new Date("2026-12-05T00:00:00Z");
  const at = (days: number): string => new Date(now.getTime() - days * DAY).toISOString();
  const reg = registryWith(1, {
    models: [
      { id: "p/fresh", providerId: "p", upstream: "a", context: { tokens: null, source: "unknown" }, certified: { certifiedAt: at(0.5) } },
      { id: "p/old", providerId: "p", upstream: "b", context: { tokens: null, source: "unknown" }, certified: { certifiedAt: at(DEFAULT_CERTIFY_DAYS + 1) } },
      { id: "p/never", providerId: "p", upstream: "c", context: { tokens: null, source: "unknown" } },
    ],
  });
  assert.deepEqual(staleModels(reg, now).map((m) => m.id), ["p/old", "p/never"]);
  assert.deepEqual(staleModels({ ...reg, certifyEveryDays: 1 }, now).map((m) => m.id), ["p/old", "p/never"], "half a day old is not yet due at a one-day interval");
  assert.deepEqual(staleModels({ ...reg, certifyEveryDays: 0.25 }, now).map((m) => m.id), ["p/fresh", "p/old", "p/never"]);
  assert.deepEqual(staleModels({ ...reg, certifyEveryDays: 30 }, now).map((m) => m.id), ["p/never"]);
  assert.deepEqual(staleModels({ ...reg, certifyEveryDays: 0 }, now), []);
  assert.equal(certificationAge(reg.models[2]!), null, "never certified has no age");
  assert.equal(ageLabel(null), "");
  assert.equal(ageLabel(certificationAge(reg.models[0]!, now)), "12h");
  assert.equal(ageLabel(DAY), "24h");
  assert.equal(ageLabel(2 * DAY), "2d");
  assert.equal(ageLabel(5 * 60_000), "now");
  assert.equal(ageLabel(3 * 3_600_000), "3h");
  assert.equal(ageLabel(12 * DAY), "12d");
});

test("lock: one live holder; a dead or old holder is ignored; another process's lock is never dropped", async () => {
  const dir = tempDir();
  const file = path.join(dir, "state", "certify.lock");
  const hour = 3_600_000;
  assert.equal(lockHeld(file, hour), false);
  assert.equal(takeLock(file, hour), true);
  assert.equal(lockHeld(file, hour), true);
  assert.equal(takeLock(file, hour), false, "a second starter in the same instant does not get it");
  dropLock(file);
  assert.equal(fs.existsSync(file), false);
  // Left behind by a job that died: its pid is gone.
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => dead.on("exit", resolve));
  fs.writeFileSync(file, JSON.stringify({ pid: dead.pid, at: new Date().toISOString() }));
  assert.equal(lockHeld(file, hour), false);
  assert.equal(takeLock(file, hour), true, "a dead holder's file is moved out of the way");
  // Left behind by a job that has run too long.
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: new Date(Date.now() - 2 * hour).toISOString() }));
  assert.equal(lockHeld(file, hour), false);
  assert.equal(takeLock(file, hour), true);
  // Another live process holds it: not taken, and not dropped by this one.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: other.pid, at: new Date().toISOString() }));
    assert.equal(lockHeld(file, hour), true);
    assert.equal(takeLock(file, hour), false);
    dropLock(file);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).pid, other.pid, "the other process's lock stays");
  } finally {
    other.kill();
  }
});

test("certify --stale: cloud models that are due are measured again, a local model waits for an explicit run, and the lock is released", async () => {
  const up = await vendor(ideal);
  const home = tempDir();
  const data = tempDir();
  const env = { PATH: process.env.PATH || "", HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data };
  const registryFile = path.join(data, "registry.json");
  saveRegistry(registryFile, {
    ...registryWith(up.port),
    providers: [
      { id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${up.port}`, auth: { type: "none" } },
      { id: "l", name: "L", protocol: "anthropic", baseUrl: "http://127.0.0.1:1", auth: { type: "none" }, local: true },
    ],
    models: [
      { id: "p/m", providerId: "p", upstream: "m", context: { tokens: 200000, source: "catalog" }, cloud: true },
      { id: "l/m", providerId: "l", upstream: "m", context: { tokens: 8192, source: "catalog" }, local: true },
    ],
  });
  try {
    const out = (await run(process.execPath, [admin, "certify", "--stale"], { env })).stdout;
    assert.match(out, /Certifying p\/m/);
    assert.match(out, /Grade A/);
    assert.match(out, /Skipped l\/m: a local model is not loaded in the background/);
    const after = JSON.parse(fs.readFileSync(registryFile, "utf8"));
    assert.equal(after.models[0].grade, "A");
    assert.equal(after.models[1].certified, undefined, "the local model was not loaded");
    assert.equal(fs.existsSync(path.join(data, "certify.lock")), false, "the lock is released");
    const record = events(path.join(data, "flight.jsonl")).find((e) => e.event === "certify-run");
    assert.deepEqual({ ran: record.ran, skipped: record.skipped, due: record.due }, { ran: 1, skipped: ["l/m"], due: 2 });
    const again = (await run(process.execPath, [admin, "certify", "--stale"], { env })).stdout;
    assert.match(again, /l\/m: a local model is not loaded in the background/);
    assert.doesNotMatch(again, /Certifying/);
  } finally {
    await up.close();
  }
});

test("certify --stale: nothing starts while another run holds the lock, and nothing is due once the schedule is off", async () => {
  const up = await vendor(ideal);
  const home = tempDir();
  const data = tempDir();
  const env = { PATH: process.env.PATH || "", HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data };
  saveRegistry(path.join(data, "registry.json"), registryWith(up.port));
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  try {
    fs.writeFileSync(path.join(data, "certify.lock"), JSON.stringify({ pid: other.pid, at: new Date().toISOString() }));
    const out = (await run(process.execPath, [admin, "certify", "--stale"], { env })).stdout;
    assert.match(out, /Another re-certification is already running/);
    assert.equal(up.requests.length, 0, "no probe was sent");
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, "certify.lock"), "utf8")).pid, other.pid, "the running job's lock is left alone");
  } finally {
    other.kill();
  }
  try {
    const off = (await run(process.execPath, [admin, "certify", "--every", "0"], { env })).stdout;
    assert.match(off, /Certification on a schedule is off/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, "registry.json"), "utf8")).certifyEveryDays, 0);
    const out = (await run(process.execPath, [admin, "certify", "--stale"], { env })).stdout;
    assert.match(out, /Every model's certification is current/);
    assert.equal(up.requests.length, 0, "a model with no certification is not run when the schedule is off");
    const bad = await run(process.execPath, [admin, "certify", "--every", "soon"], { env }).catch((err: { stderr: string }) => err.stderr);
    assert.match(String(bad), /--every takes a whole number of days/);
    const on = (await run(process.execPath, [admin, "certify", "--every", "3"], { env })).stdout;
    assert.match(on, /older than 3 day\(s\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(data, "registry.json"), "utf8")).certifyEveryDays, 3);
    const list = (await run(process.execPath, [admin, "list"], { env })).stdout;
    assert.match(list, /Grade column: the certification grade and how long ago it was measured/);
  } finally {
    await up.close();
  }
});

test("launcher: management words run the control plane; a prompt that begins with one still reaches Claude Code", { skip: process.platform === "win32" }, async () => {
  const reg = registryWith(1);
  assert.deepEqual(adminArgs(["doctor"], null), ["doctor"]);
  assert.deepEqual(adminArgs(["log", "-n", "5"], null), ["log", "-n", "5"]);
  assert.deepEqual(adminArgs(["update", "--source", "/x"], null), ["update", "--source", "/x"]);
  assert.equal(adminArgs(["log", "the", "results", "to", "a", "file"], null), null, "a prompt is not a command");
  assert.equal(adminArgs(["status", "of", "the", "build"], null), null);
  assert.equal(adminArgs(["use", "p/m"], reg)?.[0], "use");
  assert.equal(adminArgs(["use", "the", "bash", "tool"], reg), null);
  assert.equal(adminArgs(["use", "nope/x"], reg), null);
  assert.deepEqual(adminArgs(["use", "--dry-run", "nope/x"], reg), ["use", "--dry-run", "nope/x"]);
  assert.deepEqual(adminArgs(["use", "nope/x", "--session", "abc"], reg), ["use", "nope/x", "--session", "abc"]);
  assert.deepEqual(adminArgs(["-p", "doctor"], null), null);
  assert.equal(adminArgs(["import", "missing-file.json"], null), null);
  const home = tempDir();
  const data = tempDir();
  const standIn = path.join(home, "claude-stand-in");
  fs.writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const env = { PATH: process.env.PATH || "", HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data, FLAUDE_CLAUDE_BIN: standIn };
  saveRegistry(path.join(data, "registry.json"), reg);
  const exported = path.join(home, "identity.json");
  await run(process.execPath, [launcher, "export", "--out", exported], { env });
  assert.deepEqual(adminArgs(["import", exported], null), ["import", exported]);
  const doctor = (await run(process.execPath, [launcher, "doctor"], { env })).stdout;
  assert.match(doctor, /compaction threshold, next session\s+200000 tokens, from p\/m/);
  assert.match(doctor, /certification\s+0 of 1 current; due: p\/m \(cloud models are certified again after 7 day\(s\)/);
  assert.match(doctor, /All checks passed/, doctor);
  const use = (await run(process.execPath, [launcher, "use", "--dry-run", "p/m"], { env })).stdout;
  assert.ok(use.length > 0 && !/Claude Code|config dir/.test(use), use);
});

test("launcher: a due cloud model starts the background run once per machine", { skip: process.platform === "win32" }, async () => {
  const home = tempDir();
  const data = tempDir();
  const env = { PATH: process.env.PATH || "", HOME: home, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data };
  // A local model that is due: the run starts, skips it (never loaded in the background), and says so.
  saveRegistry(path.join(data, "registry.json"), {
    ...registryWith(1),
    providers: [{ id: "l", name: "L", protocol: "anthropic", baseUrl: "http://127.0.0.1:1", auth: { type: "none" }, local: true }],
    models: [{ id: "l/m", providerId: "l", upstream: "m", context: { tokens: 8192, source: "catalog" }, local: true }],
  });
  assert.equal(scheduleCertification(data, env), true);
  await until(() => fs.existsSync(path.join(data, "flight.jsonl")) && events(path.join(data, "flight.jsonl")).some((e) => e.event === "certify-run"));
  const record = events(path.join(data, "flight.jsonl")).find((e) => e.event === "certify-run");
  assert.deepEqual({ ran: record.ran, skipped: record.skipped }, { ran: 0, skipped: ["l/m"] });
  await until(() => !fs.existsSync(path.join(data, "certify.lock")));
  // While a run holds the lock, the next session does not start a second one.
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" });
  try {
    fs.writeFileSync(path.join(data, "certify.lock"), JSON.stringify({ pid: other.pid, at: new Date().toISOString() }));
    assert.equal(scheduleCertification(data, env), false);
  } finally {
    other.kill();
  }
});

test("governor (R123): the trimmed view exists only on the wire; the sender's copy is untouched and the full text returns on switching back", async () => {
  const small = await vendor(() => ({ text: "small" }));
  const big = await vendor(() => ({ text: "big" }));
  const dir = tempDir();
  const text = "x".repeat(20000);
  const registry: Registry = {
    ...emptyRegistry(),
    chain: ["big/m"],
    providers: [
      { id: "small", name: "Small", protocol: "anthropic", baseUrl: `http://127.0.0.1:${small.port}`, auth: { type: "none" } },
      { id: "big", name: "Big", protocol: "anthropic", baseUrl: `http://127.0.0.1:${big.port}`, auth: { type: "none" } },
    ],
    models: [
      { id: "small/m", providerId: "small", upstream: "m", context: { tokens: 3000, source: "catalog" } },
      { id: "big/m", providerId: "big", upstream: "m", context: { tokens: 200000, source: "catalog" } },
    ],
  };
  const registryFile = path.join(dir, "registry.json");
  saveRegistry(registryFile, registry);
  const handle: RouterHandle = await startRouter({ sessionId: "fit", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir, registryFile, activeModel: "small/m" });
  const body = (): any => ({
    model: "small/m",
    max_tokens: 1024,
    messages: [
      { role: "user", content: "read both files, then tell me what they hold" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: { file: "a" } }, { type: "tool_use", id: "t2", name: "Read", input: { file: "b" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text }, { type: "tool_result", tool_use_id: "t2", content: text }] },
    ],
  });
  const send = (payload: unknown): Promise<number> =>
    new Promise((resolve, reject) => {
      const req = http.request(
        `${handle.baseUrl}/v1/messages`,
        { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${handle.sessionKey}`, "anthropic-version": "2023-06-01" } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode || 0));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(payload));
    });
  try {
    const sent = body();
    const before = structuredClone(sent);
    assert.equal(await send(sent), 200);
    const onSmall = small.requests[0].messages[2].content;
    assert.ok(onSmall[0].content.length < 20000 && onSmall[0].content.includes("[FLAUDE:"), "the small model received a trimmed view");
    assert.deepEqual(sent, before, "what the sender holds is not touched");
    // The harness sends its full transcript again; only the active model has changed.
    const switched = await fetch(`${handle.baseUrl}/flaude/use`, { method: "POST", headers: { "content-type": "application/json", "x-flaude-control": handle.controlToken }, body: JSON.stringify({ model: "big/m" }) });
    assert.equal(switched.status, 200);
    assert.equal(await send(body()), 200);
    const onBig = big.requests[0].messages[2].content;
    assert.deepEqual([onBig[0].content.length, onBig[1].content.length], [20000, 20000], "the full text returns on switching back");
    // A grade written by another process shows without a restart.
    const latest = JSON.parse(fs.readFileSync(registryFile, "utf8"));
    latest.models[1].grade = "B";
    latest.models[1].certified = { certifiedAt: new Date().toISOString() };
    saveRegistry(registryFile, latest);
    const models = (await (await fetch(`${handle.baseUrl}/flaude/models`, { headers: { "x-flaude-control": handle.controlToken } })).json()) as { models: Array<{ id: string; grade: string | null; certifiedAt: string | null }> };
    assert.equal(models.models.find((m) => m.id === "big/m")?.grade, "B");
    assert.ok(models.models.find((m) => m.id === "big/m")?.certifiedAt);
  } finally {
    await handle.close();
    await small.close();
    await big.close();
  }
});
