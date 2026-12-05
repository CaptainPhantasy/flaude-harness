import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Credentials, LEASE_TTL_SECONDS } from "../src/core/credentials";
import { FlightRecorder } from "../src/core/log";
import { emptyRegistry, Provider, Registry, writeJsonAtomic } from "../src/core/registry";
import { RouterHandle, startRouter } from "../src/router/server";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "flaude-test-"));
}

interface Seen {
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  raw: string;
}

/** A mock vendor: records the last request and answers with a fixed body. */
function mockUpstream(check: (seen: Seen) => void, answer: (seen: Seen, res: http.ServerResponse) => void): Promise<{ server: http.Server; port: number; seen: () => Seen }> {
  const seen: Seen = { headers: {}, body: null, raw: "" };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.url = req.url;
      seen.headers = req.headers;
      seen.raw = Buffer.concat(chunks).toString("utf8");
      try {
        seen.body = JSON.parse(seen.raw);
      } catch {
        seen.body = null;
      }
      try {
        check(seen);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: (err as Error).message } }));
        return;
      }
      answer(seen, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as any).port, seen: () => seen }));
  });
}

const SYSTEM_KEY = "sk-flaude-test-session-key";

function sessionRequest(handle: RouterHandle, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      `${handle.baseUrl}/v1/messages?beta=true`,
      { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${handle.sessionKey}`, "anthropic-version": "2023-06-01", "anthropic-beta": "interleaved-thinking-2025-05-14" } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode || 0, text }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

async function post(pathname: string, port: number, headers: Record<string, string>, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test("router: the session key is required and the control API needs its own token", async () => {
  const anthropic = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    alias: { flaude: "mocka/m1" },
    providers: [{ id: "mocka", name: "Mock A", protocol: "anthropic", baseUrl: `http://127.0.0.1:${anthropic.port}`, auth: { type: "none" } }],
    models: [{ id: "mocka/m1", providerId: "mocka", upstream: "m1", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "t1", registry, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: dir });
  try {
    const anonymous = await fetch(`${handle.baseUrl}/v1/models`);
    assert.equal(anonymous.status, 401);
    assert.equal((await post("/flaude/use", handle.port, {}, { model: "mocka/m1" })).status, 403);
    const status = await fetch(`${handle.baseUrl}/flaude/status`, { headers: { "x-flaude-control": handle.controlToken } });
    assert.equal(status.status, 200);
    assert.match(handle.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/, "loopback only");
  } finally {
    await handle.close();
    anthropic.server.close();
  }
});

test("router: Anthropic-shaped providers pass through byte for byte, with only the upstream credential attached", async () => {
  const upstreamKey = "upstream-key-" + "x".repeat(20);
  let sessionKey = "";
  let checked = 0;
  const anthropic = await mockUpstream(
    (seen) => {
      checked++;
      assert.equal(seen.url, "/v1/messages?beta=true");
      assert.equal(seen.headers.authorization, `Bearer ${upstreamKey}`);
      assert.equal(seen.headers["anthropic-beta"], "interleaved-thinking-2025-05-14");
      assert.equal(seen.headers["anthropic-version"], "2023-06-01");
      assert.equal(String(seen.raw).includes(sessionKey), false, "the session key never leaves the machine");
    },
    (seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: seen.body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    alias: { flaude: "mocka/m1" },
    providers: [{ id: "mocka", name: "Mock A", protocol: "anthropic", baseUrl: `http://127.0.0.1:${anthropic.port}`, auth: { type: "key" } }],
    models: [{ id: "mocka/m1", providerId: "mocka", upstream: "m1", context: { tokens: null, source: "unknown" } }],
  };
  Credentials.storeKey(path.join(dir, "secrets"), "mocka", upstreamKey);
  const handle = await startRouter({ sessionId: "t2", registry, credentials: new Credentials(null, path.join(dir, "secrets")), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  sessionKey = handle.sessionKey;
  try {
    const body = {
      model: "flaude",
      max_tokens: 64,
      system: [{ type: "text", text: "Be terse.", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } }, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: [{ type: "text", text: "say ok", cache_control: { type: "ephemeral" } }] }],
    };
    const response = await sessionRequest(handle, body);
    assert.equal(response.status, 200);
    const echoed = JSON.parse(response.text);
    assert.equal(echoed.content[0].text, "ok");
    const sent = anthropic.seen().body;
    assert.deepEqual(sent.system.slice(0, body.system.length), body.system, "the harness's system blocks and cache markers reach the vendor untouched");
    assert.equal(sent.system.length, body.system.length + 1, "one constant identity note is appended, nothing else changes");
    assert.ok(String(sent.system.at(-1).text).startsWith("FLAUDE session note:"));
    assert.equal("cache_control" in sent.system.at(-1), false, "the note carries no cache marker of its own");
    assert.deepEqual(sent.tools, body.tools);
    assert.deepEqual(sent.messages, body.messages);
    assert.equal(checked, 1);
    const log = fs.readFileSync(path.join(dir, "router.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const request = log.find((e) => e.event === "request");
    assert.equal(request.provider, "mocka");
    assert.equal(request.usage.cache_creation_input_tokens, 4, "usage is read without altering the stream");
    assert.equal(fs.readFileSync(path.join(dir, "router.log"), "utf8").includes(upstreamKey), false, "the flight log holds no credential");
  } finally {
    await handle.close();
    anthropic.server.close();
  }
});

test("router: switching mid-session sends the next request to another vendor, translated and repaired", async () => {
  const anthropic = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", content: [{ type: "text", text: "from anthropic-shaped vendor" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 4 } }));
    },
  );
  let openaiSeen: Seen | null = null;
  const openai = await mockUpstream(
    (seen) => {
      openaiSeen = seen;
      assert.equal(seen.url, "/v1/chat/completions");
      assert.equal(seen.body.model, "upstream-gpt");
      assert.equal(seen.body.messages[0].role, "system");
    },
    (seen, res) => {
      if (seen.body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const frame = (delta: any, finish: any = null) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.end(
          frame({ role: "assistant", content: "" }) +
            frame({ content: "Listing." }) +
            frame({ tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "Bash", arguments: '{"command":"ls -la"}' } }] }) +
            frame({}, "tool_calls") +
            "data: [DONE]\n\n",
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "c2", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "from openai-shaped vendor" } }], usage: { prompt_tokens: 31, completion_tokens: 6 } }));
      }
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    alias: { flaude: "mocka/m1" },
    chain: ["mocka/m1", "mocko/m2"],
    providers: [
      { id: "mocka", name: "Mock A", protocol: "anthropic", baseUrl: `http://127.0.0.1:${anthropic.port}`, auth: { type: "none" } },
      { id: "mocko", name: "Mock O", protocol: "openai", baseUrl: `http://127.0.0.1:${openai.port}/v1`, auth: { type: "none" } },
    ],
    models: [
      { id: "mocka/m1", providerId: "mocka", upstream: "m1", context: { tokens: null, source: "unknown" } },
      { id: "mocko/m2", providerId: "mocko", upstream: "upstream-gpt", context: { tokens: 128000, source: "catalog" } },
    ],
  };
  const handle = await startRouter({ sessionId: "t3", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const conversation = () => ({
      model: "flaude",
      max_tokens: 100,
      system: "Be terse.",
      tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
      messages: [
        { role: "user", content: "list the files" },
        { role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "signed-by-vendor-a" }, { type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a.txt\nb.txt" }, { type: "text", text: "again, verbosely" }] },
      ],
    });
    assert.equal(JSON.parse((await sessionRequest(handle, conversation())).text).content[0].text, "from anthropic-shaped vendor");
    const switched = await post("/flaude/use", handle.port, { "x-flaude-control": handle.controlToken }, { model: "mocko/m2" });
    assert.equal(switched.status, 200);
    const second = await sessionRequest(handle, { ...conversation(), stream: false });
    assert.equal(second.status, 200);
    const message = JSON.parse(second.text);
    assert.equal(message.content[0].text, "from openai-shaped vendor");
    assert.equal(message.stop_reason, "end_turn");
    assert.equal(message.usage.input_tokens, 31);
    const sent = openaiSeen!.body;
    assert.equal(sent.messages.some((m: any) => JSON.stringify(m).includes("signed-by-vendor-a")), false, "another vendor's thinking signature does not cross over");
    assert.equal(sent.messages.some((m: any) => m.role === "tool" && m.content === "a.txt\nb.txt"), true);
    assert.equal(sent.tools[0].function.name, "Bash");
    const third = await sessionRequest(handle, { ...conversation(), stream: true });
    assert.equal(third.status, 200);
    assert.ok(third.text.includes('"type":"tool_use","id":"call_9","name":"Bash","input":{}'), "the tool block is translated");
    assert.ok(third.text.includes('"stop_reason":"tool_use"'));
    const partial = /"partial_json":"((?:[^"\\]|\\.)*)"/.exec(third.text);
    assert.ok(partial, "the tool arguments travel as one JSON delta");
    assert.deepEqual(JSON.parse(JSON.parse(`"${partial![1]}"`)), { command: "ls -la" });
    assert.ok(third.text.trimEnd().endsWith("event: message_stop\ndata: {\"type\":\"message_stop\"}"));
    const log = fs.readFileSync(path.join(dir, "router.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(
      log.filter((e) => e.event === "request").map((e) => e.provider),
      ["mocka", "mocko", "mocko"],
    );
    assert.equal(log.find((e) => e.event === "use").to, "mocko/m2");
    assert.equal(log.filter((e) => e.event === "request")[1].switched, true);
  } finally {
    await handle.close();
    anthropic.server.close();
    openai.server.close();
  }
});

test("router: two sessions own two distinct loopback ports, and vendor errors arrive in Anthropic form", async () => {
  const failing = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "mocko", name: "Mock O", protocol: "openai", baseUrl: `http://127.0.0.1:${failing.port}/v1`, auth: { type: "none" } }],
    models: [{ id: "mocko/m2", providerId: "mocko", upstream: "x", context: { tokens: null, source: "unknown" } }],
  };
  const a = await startRouter({ sessionId: "a", registry, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: path.join(dir, "a") });
  const b = await startRouter({ sessionId: "b", registry, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: path.join(dir, "b") });
  try {
    assert.notEqual(a.port, b.port);
    assert.notEqual(a.sessionKey, b.sessionKey);
    const response = await sessionRequest(a, { model: "flaude", max_tokens: 10, messages: [{ role: "user", content: "hi" }] });
    assert.equal(response.status, 429);
    assert.equal(JSON.parse(response.text).error.type, "rate_limit_error");
    assert.match(JSON.parse(response.text).error.message, /mocko: rate limited/);
  } finally {
    await a.close();
    await b.close();
    failing.server.close();
  }
});

test("launcher helpers: inherited provider keys are scrubbed, flags pass through", async () => {
  const { contextEnv, findClaude, governorWindow, isStewardWrapped, passthroughArgs, scrubEnv } = await import("../src/launcher/flaude");
  assert.deepEqual(contextEnv(null), {}, "an unknown window is never guessed");
  assert.deepEqual(contextEnv(65536), { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "65536", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "65536" });
  const windows: Registry = {
    ...emptyRegistry(),
    chain: ["big/a", "small/b"],
    providers: [],
    models: [
      { id: "big/a", providerId: "big", upstream: "a", context: { tokens: 1050000, source: "catalog" } },
      { id: "small/b", providerId: "small", upstream: "b", context: { tokens: 65536, source: "catalog" } },
    ],
  };
  assert.equal(governorWindow(windows, "big/a"), 1050000, "the active model's own window is what the harness is told");
  assert.equal(governorWindow(windows, "none/other"), 65536, "with no window of its own, the smallest in the chain is used");
  const scrubbed = scrubEnv({ PATH: "/bin", OPENAI_API_KEY: "x", DEEPSEEK_API_KEY: "y", ANTHROPIC_BASE_URL: "z", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000", TERM: "xterm-256color", CLAUDE_CODE_ENTRYPOINT: "cli" });
  assert.deepEqual(Object.keys(scrubbed).sort(), ["CLAUDE_CODE_ENTRYPOINT", "PATH", "TERM"]);
  assert.deepEqual(passthroughArgs(["-c", "--settings", "/tmp/a.json", "--model", "x", "--setting-sources=user", "--continue"]), ["-c", "--model", "x", "--continue"]);
  const claude = findClaude({ PATH: process.env.PATH || "", HOME: process.env.HOME } as NodeJS.ProcessEnv);
  if (claude) assert.equal(isStewardWrapped(claude.command), /claude-launcher/.test(fs.realpathSync(claude.command)));
  assert.equal(isStewardWrapped(path.join(process.cwd(), "package.json")), false);
  // A script that merely mentions "steward" is not the launcher: plain Claude Code must still get the prompt.
  const mentions = tempDir();
  const plain = path.join(mentions, "plain-claude.js");
  fs.writeFileSync(plain, '#!/usr/bin/env node\nif (process.argv.includes("--version")) { process.stdout.write("2.1.332 (Claude Code)"); process.exit(0); }\nconst text = "Steward test";\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");\nprocess.exit(7);\n', { mode: 0o755 });
  assert.equal(isStewardWrapped(plain), false, "a plain binary that mentions the steward prompt is not the launcher");
  // The launcher is recognised by what it does, from a copy, on a machine with or without a steward install.
  const sample = path.join(mentions, "launcher-sample.sh");
  fs.writeFileSync(sample, '#!/bin/sh\n# Claude Code launcher for the steward system prompt.\nexec "$REAL" --append-system-prompt-file "$STEWARD/system-prompt.md" "$@"\n', { mode: 0o755 });
  assert.equal(isStewardWrapped(sample), true, "a launcher that appends the steward prompt is recognised without a steward install");
  const installed = path.join(os.homedir(), ".local", "share", "steward", "bin", "claude-launcher.sh");
  if (fs.existsSync(installed)) {
    const copied = path.join(mentions, "launcher-copy.sh");
    fs.writeFileSync(copied, fs.readFileSync(installed, "utf8"), { mode: 0o755 });
    assert.equal(isStewardWrapped(copied), true, "the real steward launcher is recognised wherever it is copied");
  }
  void spawn;
  void SYSTEM_KEY;
});

test("launcher: the shim starts Claude Code against the session router with inherited keys scrubbed", { skip: process.platform === "win32" }, async () => {
  const built = path.join(process.cwd(), "dist", "src", "launcher", "flaude.js");
  if (!fs.existsSync(built)) return;
  const dir = tempDir();
  const home = path.join(dir, "home");
  const data = path.join(dir, "data");
  // A stand-in for Claude Code that reports what it was handed, then exits with a known code.
  const fake = path.join(dir, "fake-claude.js");
  fs.writeFileSync(
    fake,
    [
      "#!/usr/bin/env node",
      '"use strict";',
      'const fs = require("node:fs");',
      "const pick = {};",
      "for (const k of Object.keys(process.env).sort()) if (/^(ANTHROPIC_|FLAUDE_|CLAUDE_CONFIG_DIR|CLAUDE_CODE_MAX_CONTEXT_TOKENS|OPENAI_API_KEY|DEEPSEEK_API_KEY|HERDR_AGENT)/.test(k)) pick[k] = process.env[k];",
      'const overlay = process.argv[process.argv.indexOf("--settings") + 1];',
      'const text = fs.existsSync(overlay) ? fs.readFileSync(overlay, "utf8") : "missing";',
      'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: pick, overlayPath: overlay, overlayText: text }) + "\\n");',
      "process.exit(7);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const child: ChildProcess = spawn(path.join(process.cwd(), "bin", "flaude"), ["--continue", "--resume", "session x"], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      FLAUDE_HOME: home,
      FLAUDE_DATA_DIR: data,
      FLAUDE_CLAUDE_BIN: fake,
      STEWARD_PROMPT: "0",
      OPENAI_API_KEY: "inherited-openai-key",
      ANTHROPIC_AUTH_TOKEN: "inherited-anthropic-token",
      ANTHROPIC_BASE_URL: "https://elsewhere.invalid",
      DEEPSEEK_API_KEY: "inherited-deepseek-key",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const { out, code } = await new Promise<{ out: string; code: number | null }>((resolve) => {
    let text = "";
    child.stdout!.on("data", (c: Buffer) => (text += c.toString()));
    child.stderr!.on("data", (c: Buffer) => (text += c.toString()));
    child.on("exit", (exitCode) => resolve({ out: text, code: exitCode }));
  });
  assert.equal(code, 7, "the child's exit code is the launcher's");
  const report = JSON.parse(out.trim().split("\n")[0]);
  assert.equal(report.env.CLAUDE_CONFIG_DIR, home);
  assert.match(report.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/, "Claude Code is pointed at the loopback router");
  assert.ok(report.env.ANTHROPIC_AUTH_TOKEN.length > 20);
  assert.notEqual(report.env.ANTHROPIC_AUTH_TOKEN, "inherited-anthropic-token");
  assert.equal(report.env.OPENAI_API_KEY, undefined, "inherited provider keys are scrubbed");
  assert.equal(report.env.DEEPSEEK_API_KEY, undefined);
  assert.equal(report.env.HERDR_AGENT, "claude");
  assert.ok(report.env.FLAUDE_SESSION, "the session id travels to the mod and the CLI");
  const pluginDir = path.join(process.cwd(), "plugin");
  const pluginArgs = fs.existsSync(path.join(pluginDir, ".claude-plugin", "plugin.json")) ? ["--plugin-dir", pluginDir] : [];
  assert.deepEqual(report.argv, [...pluginArgs, "--settings", report.overlayPath, "--setting-sources", "user", "--continue", "--resume", "session x"]);
  assert.equal(JSON.parse(report.overlayText).env.ANTHROPIC_BASE_URL, report.env.ANTHROPIC_BASE_URL);
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(fs.existsSync(report.overlayPath), false, "the per-session overlay is removed on exit");
  const events = fs.readFileSync(path.join(data, "flight.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.event === "session-start") && events.some((e) => e.event === "session-end"));
  assert.equal(fs.readFileSync(path.join(data, "flight.jsonl"), "utf8").includes(report.env.ANTHROPIC_AUTH_TOKEN), false, "the session key is not logged");
  void writeJsonAtomic;
});

test("router: a stream that dies mid-tool-call ends as an error, never as a finished tool call", async () => {
  let calls = 0;
  const flaky = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (calls === 1) {
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"rm -rf /tmp/x' } }] }, finish_reason: null }] }) + "\n\n");
        setTimeout(() => res.destroy(), 20);
        return;
      }
      res.end(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bash", arguments: '{"command":"echo ok"}' } }] }, finish_reason: null }] }) + "\n\n" +
          "data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "\n\n" +
          "data: [DONE]\n\n",
      );
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "flaky", name: "Flaky", protocol: "openai", baseUrl: `http://127.0.0.1:${flaky.port}/v1`, auth: { type: "none" } }],
    models: [{ id: "flaky/m", providerId: "flaky", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "t5", registry, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: dir });
  try {
    const body = { model: "flaky/m", max_tokens: 100, stream: true, tools: [{ name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } }], messages: [{ role: "user", content: "run it" }] };
    const first = await sessionRequest(handle, body);
    assert.equal(first.text.includes('"type":"tool_use"'), false, "a half-received tool call is not delivered");
    assert.equal(first.text.includes("rm -rf"), false);
    assert.ok(first.text.includes("ended its reply early"), "the client is told the reply never finished, before any stream bytes");
    const second = await sessionRequest(handle, body);
    assert.equal(second.text.includes('"type":"tool_use"'), true);
    assert.ok(second.text.includes('"partial_json":"{\\"command\\":\\"echo ok\\"}"') || second.text.includes("echo ok"));
    assert.equal(second.text.includes("event: error"), false);
    assert.equal(calls, 2);
  } finally {
    await handle.close();
    flaky.server.close();
  }
});

function registryWith(aPort: number, bPort: number, aProtocol: "anthropic" | "openai" = "anthropic"): Registry {
  const anthropicAnswer = (seen: Seen, res: http.ServerResponse): void => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_b", type: "message", role: "assistant", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
    void seen;
  };
  void anthropicAnswer;
  return {
    ...emptyRegistry(),
    alias: { flaude: "mocka/m1" },
    chain: ["mocka/m1", "mockb/m1"],
    providers: [
      { id: "mocka", name: "A", protocol: aProtocol, baseUrl: `http://127.0.0.1:${aPort}`, auth: { type: "none" }, options: { firstByteMs: 2000 } },
      { id: "mockb", name: "B", protocol: "anthropic", baseUrl: `http://127.0.0.1:${bPort}`, auth: { type: "none" } },
    ],
    models: [
      { id: "mocka/m1", providerId: "mocka", upstream: "m1", context: { tokens: null, source: "unknown" } },
      { id: "mockb/m1", providerId: "mockb", upstream: "m1", context: { tokens: null, source: "unknown" } },
    ],
  };
}

const readLog = (dir: string): any[] => fs.readFileSync(path.join(dir, "router.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("continuity: a 429 fails over to the next model in the chain and the active choice stays", async () => {
  let aCalls = 0;
  const a = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      aCalls++;
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    },
  );
  let bCalls = 0;
  const b = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      bCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_b", type: "message", role: "assistant", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const handle = await startRouter({ sessionId: "c1", registry: registryWith(a.port, b.port), credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const body = { model: "flaude", max_tokens: 20, messages: [{ role: "user", content: "hello" }] };
    const response = await sessionRequest(handle, body);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.text).content[0].text, "from B");
    assert.equal(aCalls, 1);
    assert.equal(bCalls, 1);
    const events = readLog(dir);
    const failover = events.find((e) => e.event === "failover");
    assert.equal(failover.from, "mocka/m1");
    assert.equal(failover.to, "mockb/m1");
    assert.equal(failover.status, 429);
    const request = events.find((e) => e.event === "request");
    assert.equal(request.provider, "mockb");
    assert.equal(request.attempts, 2);
    assert.deepEqual(request.failover, { from: "mocka/m1", to: "mockb/m1" });
    const status: any = await (await fetch(`${handle.baseUrl}/flaude/status`, { headers: { "x-flaude-control": handle.controlToken } })).json();
    assert.equal(status.activeModel, "mocka/m1", "a failover does not overwrite the user's choice");
    assert.equal(status.providers.find((p: { id: string }) => p.id === "mocka").health.consecutiveErrors, 1);
  } finally {
    await handle.close();
    a.server.close();
    b.server.close();
  }
});

test("continuity: a 400 is the request's own fault and does not fail over; an unreachable vendor does", async () => {
  let aCalls = 0;
  const a = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      aCalls++;
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "messages: unexpected field" } }));
    },
  );
  const b = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_b", type: "message", role: "assistant", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const handle = await startRouter({ sessionId: "c2", registry: registryWith(a.port, b.port, "openai"), credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const body = { model: "flaude", max_tokens: 20, messages: [{ role: "user", content: "hello" }] };
    const bad = await sessionRequest(handle, body);
    assert.equal(bad.status, 400);
    assert.match(JSON.parse(bad.text).error.message, /unexpected field/);
    assert.equal(aCalls, 1);
  } finally {
    await handle.close();
    a.server.close();
  }
  const dead = await mockUpstream(
    () => undefined,
    () => undefined,
  );
  await new Promise<void>((resolve) => dead.server.close(() => resolve()));
  const dir2 = tempDir();
  const handle2 = await startRouter({ sessionId: "c3", registry: registryWith(dead.port, b.port), credentials: new Credentials(null, dir2), log: new FlightRecorder([path.join(dir2, "router.log")]), sessionDir: dir2 });
  try {
    const response = await sessionRequest(handle2, { model: "flaude", max_tokens: 20, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200, "a closed port is survived by the chain");
    assert.equal(JSON.parse(response.text).content[0].text, "from B");
    assert.ok(readLog(dir2).some((e) => e.event === "failover" && /unreachable/.test(String(e.error))));
  } finally {
    await handle2.close();
    b.server.close();
  }
});

test("continuity: three failures open the circuit, so later requests go straight to the healthy vendor", async () => {
  let aCalls = 0;
  const a = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      aCalls++;
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "overloaded" } }));
    },
  );
  const b = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "msg_b", type: "message", role: "assistant", content: [{ type: "text", text: "from B" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const handle = await startRouter({ sessionId: "c4", registry: registryWith(a.port, b.port), credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const body = { model: "flaude", max_tokens: 20, messages: [{ role: "user", content: "hello" }] };
    for (let i = 0; i < 3; i++) assert.equal((await sessionRequest(handle, body)).status, 200);
    assert.equal(aCalls, 3, "each of the first three requests tried the chosen vendor first");
    assert.ok(readLog(dir).some((e) => e.event === "circuit-open" && e.provider === "mocka"));
    assert.equal((await sessionRequest(handle, body)).status, 200);
    assert.equal(aCalls, 3, "with the circuit open the failing vendor is not tried again");
    const status: any = await (await fetch(`${handle.baseUrl}/flaude/status`, { headers: { "x-flaude-control": handle.controlToken } })).json();
    assert.equal(status.providers.find((p: { id: string }) => p.id === "mocka").health.circuitOpen, true);
    assert.equal(readLog(dir).filter((e) => e.event === "request").at(-1).attempts, 1);
  } finally {
    await handle.close();
    a.server.close();
    b.server.close();
  }
});

test("continuity: an empty reply is re-asked once before the session sees it", async () => {
  let calls = 0;
  const seenBodies: string[] = [];
  const vendor = await mockUpstream(
    (seen) => {
      seenBodies.push(JSON.stringify(seen.body));
    },
    (_seen, res) => {
      calls++;
      res.writeHead(200, { "content-type": "application/json" });
      if (calls === 1) res.end(JSON.stringify({ id: "c", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "" } }], usage: { prompt_tokens: 5, completion_tokens: 0 } }));
      else res.end(JSON.stringify({ id: "c", choices: [{ finish_reason: "stop", message: { role: "assistant", content: "certify-42 printed the line." } }], usage: { prompt_tokens: 9, completion_tokens: 6 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "v", name: "V", protocol: "openai", baseUrl: `http://127.0.0.1:${vendor.port}/v1`, auth: { type: "none" } }],
    models: [{ id: "v/m", providerId: "v", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "e1", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const response = await sessionRequest(handle, { model: "v/m", max_tokens: 50, system: "Be terse.", messages: [{ role: "user", content: "what happened?" }] });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.text).content[0].text, "certify-42 printed the line.");
    assert.equal(calls, 2);
    assert.equal(seenBodies[0].includes("came back empty"), false);
    assert.equal(seenBodies[1].includes("came back empty"), true, "the re-ask carries the nudge");
    const events = readLog(dir);
    assert.equal(events.filter((e) => e.event === "empty-reply").length, 1);
    assert.equal(events.find((e) => e.event === "request").emptyReasked, true);
  } finally {
    await handle.close();
    vendor.server.close();
  }
});

test("continuity: an empty Anthropic-shaped stream is re-asked too, and two empties yield a valid reply", async () => {
  let calls = 0;
  const emptyStream = 'event: message_start\ndata: ' + JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 4, output_tokens: 1 } } }) + '\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const goodStream = 'event: message_start\ndata: ' + JSON.stringify({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, usage: { input_tokens: 6, output_tokens: 1 } } }) + '\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"done now"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
  const vendor = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      calls++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(calls === 1 ? emptyStream : goodStream);
    },
  );
  const twice = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(emptyStream);
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [
      { id: "a", name: "A", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "none" } },
      { id: "b", name: "B", protocol: "anthropic", baseUrl: `http://127.0.0.1:${twice.port}`, auth: { type: "none" } },
    ],
    models: [
      { id: "a/m", providerId: "a", upstream: "m", context: { tokens: null, source: "unknown" } },
      { id: "b/m", providerId: "b", upstream: "m", context: { tokens: null, source: "unknown" } },
    ],
  };
  const handle = await startRouter({ sessionId: "e2", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const first = await sessionRequest(handle, { model: "a/m", max_tokens: 50, stream: true, messages: [{ role: "user", content: "go" }] });
    assert.equal(first.text.match(/event: message_start/g)?.length, 1, "the client sees one reply, not two");
    assert.ok(first.text.includes('"text":"done now"'));
    assert.equal(calls, 2);
    const second = await sessionRequest(handle, { model: "b/m", max_tokens: 50, stream: true, messages: [{ role: "user", content: "go" }] });
    assert.equal(second.text.match(/event: message_start/g)?.length, 1);
    assert.ok(second.text.trimEnd().endsWith('event: message_stop\ndata: {"type":"message_stop"}'), "two empties still produce a well-formed reply");
    const events = readLog(dir);
    assert.equal(events.filter((e) => e.event === "empty-reply" && e.action === "re-ask").length, 2);
    assert.equal(events.filter((e) => e.event === "empty-reply" && e.action === "gave an empty reply twice").length, 1);
  } finally {
    await handle.close();
    vendor.server.close();
    twice.server.close();
  }
});

test("router: a model string the harness changes is honored; an unchanged one yields to the session's choice", async () => {
  const a = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "a", type: "message", role: "assistant", content: [{ type: "text", text: "A" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const b = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "b", type: "message", role: "assistant", content: [{ type: "text", text: "B" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    alias: { flaude: "mocka/m1", flaude_fast: "mockb/m1" },
    providers: [
      { id: "mocka", name: "A", protocol: "anthropic", baseUrl: `http://127.0.0.1:${a.port}`, auth: { type: "none" } },
      { id: "mockb", name: "B", protocol: "anthropic", baseUrl: `http://127.0.0.1:${b.port}`, auth: { type: "none" } },
    ],
    models: [
      { id: "mocka/m1", providerId: "mocka", upstream: "m1", context: { tokens: null, source: "unknown" } },
      { id: "mockb/m1", providerId: "mockb", upstream: "m1", context: { tokens: null, source: "unknown" } },
    ],
  };
  const handle = await startRouter({ sessionId: "t6", registry, credentials: new Credentials(null, dir), log: new FlightRecorder(), sessionDir: dir });
  const text = async (model: string): Promise<string> => JSON.parse((await sessionRequest(handle, { model, max_tokens: 10, messages: [{ role: "user", content: "hi" }] })).text).content[0].text;
  try {
    assert.equal(await text("flaude"), "A", "the alias picks the first model");
    await post("/flaude/use", handle.port, { "x-flaude-control": handle.controlToken }, { model: "mockb/m1" });
    assert.equal(await text("flaude"), "B", "the session's choice routes while the harness keeps sending the same string");
    assert.equal(await text("flaude_fast"), "B");
    assert.equal(await text("flaude"), "A", "the harness changing the string (its own /model) is honored");
    assert.equal(await text("flaude"), "A", "and sticks while the string stays the same");
  } finally {
    await handle.close();
    a.server.close();
    b.server.close();
  }
});

test("router: a vendor that requires thinking blocks gets placeholders on turns another model wrote", async () => {
  let calls = 0;
  const vendor = await mockUpstream(
    () => undefined,
    (seen, res) => {
      calls++;
      const assistant = (seen.body.messages || []).find((m: any) => m.role === "assistant");
      const missing = !assistant || !assistant.content.some((b: any) => b.type === "thinking");
      if (missing) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "The `content[].thinking` in the thinking mode must be passed back to the API." } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "s" }, { type: "text", text: "finished" }], stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "v", name: "V", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "none" } }],
    models: [{ id: "v/m", providerId: "v", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "t7", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const body = { model: "v/m", max_tokens: 50, messages: [{ role: "user", content: "go" }, { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] }] };
    const response = await sessionRequest(handle, body);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.text).content.at(-1).text, "finished");
    assert.equal(calls, 2);
    const events = readLog(dir);
    assert.equal(events.find((e) => e.event === "capability-learned")?.capability, "thinking-blocks");
    assert.ok(fs.existsSync(path.join(dir, "learned.json")), "the lesson persists for later sessions");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "learned.json"), "utf8")), { "v/m": { thinkingBlocks: true } });
  } finally {
    await handle.close();
    vendor.server.close();
  }
});

async function fakeBroker(): Promise<{ server: http.Server; port: number; leases: () => number; revoked: () => string[]; authSeen: () => string[] }> {
  let leases = 0;
  const revoked: string[] = [];
  const authSeen: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      authSeen.push(String(req.headers.authorization || ""));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      if (req.url === "/v1/leases") {
        leases++;
        res.end(JSON.stringify({ token: `lease-${leases}`, leaseId: `lease-id-${leases}`, ttlSeconds: body.ttlSeconds, expiresAt: new Date(Date.now() + body.ttlSeconds * 1000).toISOString() }));
      } else if (req.url === "/v1/revoke") {
        revoked.push(String(body.leaseId));
        res.end(JSON.stringify({ ok: true }));
      } else res.end("{}");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as any).port, leases: () => leases, revoked: () => revoked, authSeen: () => authSeen })));
}

test("credentials: a lease is held past half-life, re-minted after it, and revoked on exit (R116, R118)", async () => {
  const broker = await fakeBroker();
  const dir = tempDir();
  const credentials = new Credentials({ url: `http://127.0.0.1:${broker.port}`, adminToken: "admin-secret", }, dir);
  const provider: Provider = { id: "p", name: "P", protocol: "anthropic", baseUrl: "http://127.0.0.1:1", auth: { type: "broker", brokerServer: "s", consumerId: "c" } };
  const realNow = Date.now;
  try {
    const first = await credentials.tokenFor(provider);
    assert.equal(first.token, "lease-1");
    const again = await credentials.tokenFor(provider);
    assert.equal(again.token, "lease-1", "more than half the lease remains, so it is reused");
    Date.now = () => realNow() + (LEASE_TTL_SECONDS * 1000 * 0.6);
    const renewed = await credentials.tokenFor(provider);
    assert.equal(renewed.token, "lease-2", "past half-life a fresh lease is minted");
    assert.deepEqual(broker.authSeen(), ["Bearer admin-secret", "Bearer admin-secret"], "the admin token travels only to the broker");
    credentials.invalidate(provider.id);
    assert.equal((await credentials.tokenFor(provider)).token, "lease-3");
    const result = await credentials.revokeAll("test-end");
    assert.deepEqual(result, { revoked: 1, failed: 0 }, "only the lease still held is revoked");
    assert.deepEqual(broker.revoked(), ["lease-id-3"]);
  } catch (err) {
    Date.now = realNow;
    throw err;
  }
  Date.now = realNow;
  const stored = fs.readdirSync(dir);
  assert.deepEqual(stored, [], "no lease is ever written to disk");
  broker.server.close();
});

test("router: a lease the vendor rejects is re-minted once and the request still succeeds (R116)", async () => {
  const broker = await fakeBroker();
  const vendor = await mockUpstream(
    (seen) => {
      assert.equal(seen.headers.authorization, "Bearer lease-2", "the second, fresh lease reaches the vendor");
    },
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "served" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const rejecting = vendor.server.listeners("request")[0] as (req: http.IncomingMessage, res: http.ServerResponse) => void;
  let first = true;
  vendor.server.removeAllListeners("request");
  vendor.server.on("request", (req, res) => {
    if (first && req.headers.authorization !== "Bearer lease-2") {
      first = false;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "expired lease" } }));
      return;
    }
    rejecting(req, res);
  });
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "broker", brokerServer: "s", consumerId: "c" } }],
    models: [{ id: "p/m", providerId: "p", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "l1", registry, credentials: new Credentials({ url: `http://127.0.0.1:${broker.port}`, adminToken: "admin-secret" }, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    const response = await sessionRequest(handle, { model: "p/m", max_tokens: 20, messages: [{ role: "user", content: "hello" }] });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.text).content[0].text, "served");
    assert.equal(broker.leases(), 2);
    assert.equal(readLog(dir).some((e) => e.event === "lease-refresh" && e.status === 401), true);
    assert.equal(fs.readFileSync(path.join(dir, "router.log"), "utf8").includes("lease-2"), false);
  } finally {
    await handle.close();
    vendor.server.close();
    broker.server.close();
  }
});

test("steward core at the router: the Goal Contract is pinned after compaction and on a switch; the ledger fills itself", async () => {
  const systems: any[] = [];
  const vendor = await mockUpstream(
    (seen) => {
      systems.push(seen.body.system);
    },
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "v", name: "V", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "none" } }],
    models: [{ id: "v/m", providerId: "v", upstream: "m", context: { tokens: 100000, source: "catalog" } }],
  };
  const handle = await startRouter({ sessionId: "s1", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  const headers = { "x-flaude-control": handle.controlToken, "content-type": "application/json" };
  try {
    const ask = { questions: [{ header: "Database", question: "Which database?", options: [] }] };
    const full = {
      model: "v/m",
      max_tokens: 50,
      system: "You are terse.",
      messages: [
        { role: "user", content: "Build the router for me." },
        { role: "assistant", content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: ask }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "q1", content: JSON.stringify({ answers: { Database: "Postgres" } }) }] },
      ],
    };
    assert.equal((await sessionRequest(handle, full)).status, 200);
    assert.equal(JSON.stringify(systems[0]).includes("GOAL CONTRACT"), false, "nothing to pin while the request carries the user's words");
    assert.ok(String(systems[0].at(-1).text).includes('The model generating your replies is "m", served by the provider "V"'), "the model is told what serves it");
    const compacted = { model: "v/m", max_tokens: 50, system: "You are terse.", messages: [{ role: "user", content: "This session is being continued from a previous conversation. Continue." }] };
    assert.equal((await sessionRequest(handle, compacted)).status, 200);
    assert.ok(JSON.stringify(systems[1]).includes("FLAUDE GOAL CONTRACT"));
    assert.ok(JSON.stringify(systems[1]).includes("Build the router for me."), "the original ask is pinned back verbatim");
    assert.equal((await sessionRequest(handle, compacted)).status, 200);
    assert.equal((await sessionRequest(handle, full)).status, 200);
    assert.equal(JSON.stringify(systems[2]), JSON.stringify(systems[1]), "once pinned it stays pinned, so the system prompt stops flipping and caches hold");
    assert.equal(JSON.stringify(systems[3]).includes("FLAUDE GOAL CONTRACT"), true, "even when the full history returns");
    assert.equal(JSON.stringify(systems[0]).includes("FLAUDE GOAL CONTRACT"), false, "but never before it is needed");
    assert.equal(systems[1].includes("continued from a previous conversation"), false, "a continuation notice is not the user's words");
    const goal = JSON.parse(fs.readFileSync(path.join(dir, "goal.json"), "utf8"));
    assert.equal(goal.first.text, "Build the router for me.");
    const ledger: any = await (await fetch(`${handle.baseUrl}/flaude/ledger`, { headers })).json();
    assert.equal(ledger.entries.length, 1);
    assert.deepEqual({ question: ledger.entries[0].question, answer: ledger.entries[0].answer, source: ledger.entries[0].source }, { question: "Database: Which database?", answer: "Database: Postgres", source: "observed" });
    const posted = await post("/flaude/ledger", handle.port, headers, { question: "Theme: dark or light?", answer: "dark" });
    assert.equal(posted.status, 200);
    const after: any = await (await fetch(`${handle.baseUrl}/flaude/ledger`, { headers })).json();
    assert.equal(after.entries.length, 2);
    assert.equal(after.entries[1].source, "recorded");
  } finally {
    await handle.close();
    vendor.server.close();
  }
});

test("control API: models with a switch preview, add, and a second-vendor verification that never touches the goal", async () => {
  const answer = (text: string) => async (): Promise<{ server: http.Server; port: number }> => {
    const mock = await mockUpstream(
      () => undefined,
      (_seen, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 4000, output_tokens: 2 } }));
      },
    );
    return mock;
  };
  const worker = await answer("worker speaking")();
  const checker = await answer('{"verdict":"PUNCH_LIST","findings":[]}')();
  const dir = tempDir();
  const registryFile = path.join(dir, "registry.json");
  writeJsonAtomic(registryFile, emptyRegistry());
  const handle = await startRouter({ sessionId: "c5", registry: emptyRegistry(), credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir, stateDir: dir, registryFile, paths: { platform: "macos", flaudeHome: dir, stateDir: dir, sessionsDir: dir, secretsDir: path.join(dir, "secrets"), registryFile, fingerprintFile: path.join(dir, "fp.json"), flightLog: path.join(dir, "flight.jsonl"), activeModelFile: path.join(dir, "active.json") } });
  const headers = { "x-flaude-control": handle.controlToken, "content-type": "application/json" };
  try {
    const added = await post("/flaude/add", handle.port, headers, { id: "worker", url: `http://127.0.0.1:${worker.port}`, protocol: "anthropic", models: ["w1"], auth: "none" });
    assert.equal(added.status, 200);
    assert.equal(added.body.models[0], "worker/w1");
    assert.equal((await post("/flaude/add", handle.port, headers, { id: "checker", url: `http://127.0.0.1:${checker.port}`, protocol: "anthropic", models: ["c1"], auth: "none" })).status, 200);
    assert.equal((await post("/flaude/add", handle.port, headers, { id: "tiny", url: "http://127.0.0.1:2", protocol: "anthropic", models: ["t1"], auth: "none", context: 3000 })).status, 200);
    const stored = JSON.parse(fs.readFileSync(registryFile, "utf8"));
    assert.equal(stored.models.length, 3, "the registry on disk follows the control API");
    const seenSystems: string[] = [];
    for (const prompt of ["do the work", "and this too"]) {
      assert.ok((await sessionRequest(handle, { model: "worker/w1", max_tokens: 20, messages: [{ role: "user", content: prompt }] })).text.includes("worker speaking"));
    }
    void seenSystems;
    const models: any = await (await fetch(`${handle.baseUrl}/flaude/models`, { headers })).json();
    assert.equal(models.activeModel, "worker/w1");
    assert.equal(models.lastInputTokens, 4000);
    assert.deepEqual(models.models.find((m: any) => m.id === "checker/c1").preview, { reprocessTokens: 4000, fits: "unknown" });
    assert.equal(models.models.find((m: any) => m.id === "checker/c1").window.source, "unknown", "a window is never invented");
    assert.deepEqual(models.models.find((m: any) => m.id === "tiny/t1").preview, { reprocessTokens: 4000, fits: "no" }, "a session larger than the target's window is flagged before the switch");
    const verify = await post("/flaude/verify", handle.port, headers, { prompt: "Is the work complete? Answer in JSON.", excludeProvider: "worker" });
    assert.equal(verify.status, 200);
    assert.equal(verify.body.ok, true);
    assert.equal(verify.body.provider, "checker", "the second opinion comes from another vendor");
    assert.ok(verify.body.text.includes("PUNCH_LIST"));
    assert.equal((await post("/flaude/verify", handle.port, headers, { prompt: "x", excludeProvider: "worker,checker" })).body.ok, false);
    const goal = JSON.parse(fs.readFileSync(path.join(dir, "goal.json"), "utf8"));
    assert.equal(goal.first.text, "do the work");
    assert.equal(JSON.stringify(goal).includes("Is the work complete"), false, "the router's own question is not recorded as the user's words");
    const denied = await post("/flaude/add", handle.port, { "content-type": "application/json" }, { id: "x", url: "http://127.0.0.1:1", models: ["m"], auth: "none" });
    assert.equal(denied.status, 403);
    // Every route the mod, the hooks and the CLI rely on is present, each answering to a valid token.
    const routes: Array<[string, string, unknown]> = [
      ["GET", "/flaude/status", undefined],
      ["GET", "/flaude/models", undefined],
      ["GET", "/flaude/ledger", undefined],
      ["GET", "/flaude/goal", undefined],
      ["POST", "/flaude/use", { model: "worker/w1" }],
      ["POST", "/flaude/discover", { url: "not-a-url" }],
      ["POST", "/flaude/ledger", { question: "Q", answer: "A" }],
      ["POST", "/flaude/verify", { prompt: "x", excludeProvider: "worker,checker,tiny" }],
    ];
    for (const [method, route, body] of routes) {
      const answer = await fetch(`${handle.baseUrl}${route}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      assert.equal(answer.status, 200, `${method} ${route} exists`);
    }
    // Certification runs as a job: the first answer is immediate and the result is polled.
    const started = await post("/flaude/test", handle.port, headers, { model: "worker/w1" });
    assert.equal(started.status, 200);
    assert.ok(started.body.job, "a job id comes back at once");
    let final: any = null;
    for (let poll = 0; poll < 100; poll++) {
      final = await (await fetch(`${handle.baseUrl}/flaude/test?job=${started.body.job}`, { headers })).json();
      if (final.done) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(final.done, true);
    assert.equal(final.ok, true, final.error);
    assert.ok(["A", "B", "C"].includes(final.grade));
    assert.ok(final.lines.some((line: string) => line.startsWith("Grade ")));
    assert.equal((await fetch(`${handle.baseUrl}/flaude/test?job=nope`, { headers })).status, 404);
  } finally {
    await handle.close();
    worker.server.close();
    checker.server.close();
  }
});

test("residency (R141): off by default; once set, routing and failover stay inside it and a disallowed switch is refused with a reason", async () => {
  const make = (status: number, text: string) =>
    mockUpstream(
      () => undefined,
      (_seen, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        if (status >= 400) res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: text } }));
        else res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      },
    );
  const local = await make(503, "local is down");
  // A provider at a non-loopback address is "direct" to the policy. Port 9 on this machine is closed,
  // so a connection is refused at once: unreachable without a timeout.
  const cloudPort = 9;
  const project = tempDir();
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    chain: ["local/m", "cloud/m"],
    providers: [
      { id: "local", name: "Local", protocol: "anthropic", baseUrl: `http://127.0.0.1:${local.port}`, auth: { type: "none" } },
      { id: "cloud", name: "Cloud", protocol: "anthropic", baseUrl: `http://0.0.0.0:${cloudPort}`, auth: { type: "key" } },
    ],
    models: [
      { id: "local/m", providerId: "local", upstream: "m", context: { tokens: null, source: "unknown" } },
      { id: "cloud/m", providerId: "cloud", upstream: "m", context: { tokens: null, source: "unknown" } },
    ],
  };
  Credentials.storeKey(dir, "cloud", "a-direct-key-0123456789abcdef");
  const body = { model: "local/m", max_tokens: 20, messages: [{ role: "user", content: "hello" }] };
  const start = (id: string, activeModel?: string) =>
    startRouter({ sessionId: id, registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, id, "router.log")]), sessionDir: path.join(dir, id), projectDir: project, activeModel });
  const controlHeaders = (handle: RouterHandle) => ({ "x-flaude-control": handle.controlToken, "content-type": "application/json" });

  // Off by default: a failing local provider fails over to the cloud provider, and the cloud can be chosen.
  const open = await start("open", "local/m");
  try {
    assert.equal((await sessionRequest(open, body)).status, 502, "the chain went on to the cloud provider, which is unreachable here");
    assert.equal(readLog(path.join(dir, "open")).some((e) => e.event === "failover" && e.to === "cloud/m"), true);
    assert.equal((await post("/flaude/use", open.port, controlHeaders(open), { model: "cloud/m" })).body.ok, true);
  } finally {
    await open.close();
  }

  // With a policy that allows local only.
  const policy = path.join(project, ".flaude", "residency.json");
  fs.mkdirSync(path.dirname(policy), { recursive: true });
  fs.writeFileSync(policy, JSON.stringify({ allow: ["local"], note: "client work stays here" }));
  const pinned = await start("pinned", "local/m");
  try {
    const refused = await post("/flaude/use", pinned.port, controlHeaders(pinned), { model: "cloud/m" });
    assert.equal(refused.body.ok, false);
    assert.equal(refused.body.refused, "cloud/m");
    assert.match(refused.body.reason, /client work stays here/);
    assert.equal(refused.body.activeModel, "local/m", "the nearest allowed model is activated instead");
    assert.equal((await sessionRequest(pinned, body)).status, 503, "a failing local provider is not rescued by a provider the project forbids");
    const explicit = await sessionRequest(pinned, { ...body, model: "cloud/m" });
    assert.equal(explicit.status, 503, "a request naming a forbidden model is routed to the nearest allowed one, not to it");
    const events = readLog(path.join(dir, "pinned"));
    assert.equal(events.some((e) => e.event === "failover"), false, "the chain never left the policy");
    assert.equal(events.filter((e) => e.event === "residency" && e.refused === "cloud/m").length, 1);
  } finally {
    await pinned.close();
    local.server.close();
  }
});

test("cost (R142): shown only from a price the registry states with a source; never estimated", async () => {
  const vendor = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1_000_000, output_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    chain: ["p/m"],
    providers: [{ id: "p", name: "P", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "none" }, pricing: { inputPerMillion: 2, outputPerMillion: 8, currency: "USD", source: "vendor price page, read 2026-12-04", date: "2026-12-04" } }],
    models: [{ id: "p/m", providerId: "p", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "cost", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir });
  try {
    assert.equal((await sessionRequest(handle, { model: "p/m", max_tokens: 20, messages: [{ role: "user", content: "hi" }] })).status, 200);
    (registry.providers[0] as any).pricing = undefined;
    assert.equal((await sessionRequest(handle, { model: "p/m", max_tokens: 20, messages: [{ role: "user", content: "hi again" }] })).status, 200);
    const events = readLog(dir).filter((e) => e.event === "request");
    assert.deepEqual(events[0].cost, { input: 2, output: 4, total: 6, currency: "USD" });
    assert.equal(events[1].cost, undefined, "no price in the registry, no cost figure");
  } finally {
    await handle.close();
    vendor.server.close();
  }
});

test("identity export and import (R106): providers and models travel, a credential never does", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const admin = path.join(process.cwd(), "dist", "src", "cli", "flaude-admin.js");
  const home = tempDir();
  const data = tempDir();
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, FLAUDE_HOME: home, FLAUDE_DATA_DIR: data };
  await run(process.execPath, [admin, "add", "--id", "acme", "--url", "https://api.example.invalid/v1", "--model", "m1", "--model", "m2", "--key", "--name", "Acme"], { env });
  Credentials.storeKey(path.join(data, "secrets"), "acme", "acme-secret-key-0123456789abcdef");
  const exported = (await run(process.execPath, [admin, "export"], { env })).stdout;
  assert.equal(exported.includes("acme-secret-key"), false, "the key never leaves the owner-only file");
  assert.ok(exported.includes('"acme/m2"'));
  const file = path.join(home, "identity.json");
  await run(process.execPath, [admin, "export", "--out", file], { env });
  const otherHome = tempDir();
  const otherData = tempDir();
  const imported = (await run(process.execPath, [admin, "import", file], { env: { ...env, FLAUDE_HOME: otherHome, FLAUDE_DATA_DIR: otherData } })).stdout;
  assert.match(imported, /Imported 1 new provider\(s\), replaced 0, 2 model\(s\)/);
  const listed = (await run(process.execPath, [admin, "list"], { env: { ...env, FLAUDE_HOME: otherHome, FLAUDE_DATA_DIR: otherData } })).stdout;
  assert.ok(listed.includes("acme/m1") && listed.includes("acme/m2"));
  assert.equal(fs.existsSync(path.join(otherData, "secrets")), false, "credentials are not imported");
});

test("router: a listener that goes away under a live session is taken back on the same port (R113)", async () => {
  const listeners: http.Server[] = [];
  const vendor = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "still here" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const dir = tempDir();
  const registry: Registry = {
    ...emptyRegistry(),
    providers: [{ id: "v", name: "V", protocol: "anthropic", baseUrl: `http://127.0.0.1:${vendor.port}`, auth: { type: "none" } }],
    models: [{ id: "v/m", providerId: "v", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "x1", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: dir, onListening: (server) => listeners.push(server) });
  const port = handle.port;
  try {
    assert.equal((await sessionRequest(handle, { model: "v/m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })).status, 200);
    // The listener closes as a crash would; the session's port must come back.
    const closed = new Promise<void>((resolve) => listeners[0].close(() => resolve()));
    await closed;
    assert.equal(handle.isListening(), false);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(handle.isListening(), true, "the listener was re-created");
    assert.equal(handle.port, port, "on the same port, so the harness needs nothing new");
    assert.equal(listeners.length, 2);
    const after = await sessionRequest(handle, { model: "v/m", max_tokens: 10, messages: [{ role: "user", content: "again" }] });
    assert.equal(after.status, 200);
    assert.equal(JSON.parse(after.text).content[0].text, "still here");
    assert.equal(readLog(dir).some((e) => e.event === "router-rebound" && e.port === port), true);
    assert.equal(await handle.recover(), port, "recover is a no-op while the listener is up");
  } finally {
    await handle.close();
    vendor.server.close();
  }
});

test("router: a local server this session started is retired when the session routes elsewhere, and kept while it is used", async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const serversFile = path.join(stateDir, "local-servers.json");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(serversFile, JSON.stringify([{ token: "t1", entryId: "gguf:f16", slug: "floyd-slm", kind: "gguf", modelPath: "/nowhere/model.gguf", pid: process.pid, port: 4321, baseUrl: "http://127.0.0.1:4321", contextTokens: 4096, marker: "floyd-slm", sessions: [{ sessionId: "s9", pid: process.pid }], startedAt: new Date().toISOString(), executable: "/nowhere/llama-server" }]));
  const list = (): any[] => JSON.parse(fs.readFileSync(serversFile, "utf8"));
  const cloud = await mockUpstream(
    () => undefined,
    (_seen, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "cloud" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    },
  );
  const registry: Registry = {
    ...emptyRegistry(),
    alias: { flaude: "cloud/m" },
    providers: [{ id: "cloud", name: "Cloud", protocol: "anthropic", baseUrl: `http://127.0.0.1:${cloud.port}`, auth: { type: "none" } }],
    models: [{ id: "cloud/m", providerId: "cloud", upstream: "m", context: { tokens: null, source: "unknown" } }],
  };
  const handle = await startRouter({ sessionId: "s9", registry, credentials: new Credentials(null, dir), log: new FlightRecorder([path.join(dir, "router.log")]), sessionDir: path.join(dir, "s9"), stateDir });
  try {
    assert.equal((await sessionRequest(handle, { model: "flaude", max_tokens: 10, messages: [{ role: "user", content: "hi" }] })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(readLog(dir).some((e) => e.event === "local-server-retired" && e.slug === "floyd-slm"), true, "routing to the cloud retires the local server this session owned");
    assert.equal(list().length, 0, "the server record is released for this session");
  } finally {
    await handle.close();
    cloud.server.close();
  }
});

test("launcher: where claude is not the steward launcher, FLAUDE appends the steward prompt itself (R151)", { skip: process.platform === "win32" }, async () => {
  const built = path.join(process.cwd(), "dist", "src", "launcher", "flaude.js");
  if (!fs.existsSync(built)) return;
  const run = async (acceptsFileFlag: boolean): Promise<{ argv: string[]; home: string }> => {
    const dir = tempDir();
    // A stand-in that says whether it understands the file flag, then reports its arguments.
    const fake = path.join(dir, "fake-claude.js");
    fs.writeFileSync(
      fake,
      [
        "#!/usr/bin/env node",
        '"use strict";',
        "if (process.argv.includes('--version')) process.exit(" + (acceptsFileFlag ? "0" : "7") + ");",
        'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");',
        "process.exit(7);",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const child: ChildProcess = spawn(path.join(process.cwd(), "bin", "flaude"), ["-p", "hi"], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, FLAUDE_HOME: path.join(dir, "home"), FLAUDE_DATA_DIR: path.join(dir, "data"), FLAUDE_CLAUDE_BIN: fake, STEWARD_ROOT: path.join(dir, "no-steward-here") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = await new Promise<string>((resolve) => {
      let text = "";
      child.stdout!.on("data", (c: Buffer) => (text += c.toString()));
      child.stderr!.on("data", (c: Buffer) => (text += c.toString()));
      child.on("exit", () => resolve(text));
    });
    return { argv: JSON.parse(out.trim().split("\n")[0]).argv, home: dir };
  };
  const withFile = await run(true);
  const fileFlag = withFile.argv.indexOf("--append-system-prompt-file");
  assert.ok(fileFlag >= 0, "the file flag is used when the binary accepts it");
  assert.ok(withFile.argv[fileFlag + 1].endsWith(path.join("steward", "system-prompt.md")), "and names the bundled prompt");
  assert.ok(fs.readFileSync(withFile.argv[fileFlag + 1], "utf8").includes("Steward test"), "the bundled prompt is the steward prompt");

  const withoutFile = await run(false);
  const textFlag = withoutFile.argv.indexOf("--append-system-prompt");
  assert.ok(textFlag >= 0, "without the file flag the prompt travels as text");
  assert.ok(withoutFile.argv[textFlag + 1].includes("Steward test"));
  assert.equal(withoutFile.argv.some((arg) => arg === "--append-system-prompt-file"), false);
});

