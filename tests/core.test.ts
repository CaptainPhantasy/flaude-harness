import assert from "node:assert/strict";
import test from "node:test";
import { coerceToSchema, newRepairCounter, parseToolArguments, repairJson } from "../src/router/repair";
import { SecretFirewall } from "../src/core/redact";
import { sanitizeAnthropicMessages } from "../src/router/sanitize";
import { anthropicToOpenAI, ollamaLineToFrame, openAIResponseToAnthropic, OpenAIStreamToAnthropic, splitThink, ThinkSplitter, toOllamaChat, toolSchemas } from "../src/router/translate";
import { chatToResponses, ResponsesStreamAdapter, responsesResponseToChat } from "../src/router/responses";

test("repair: valid arguments are left alone", () => {
  const counter = newRepairCounter();
  const result = parseToolArguments('{"command":"ls -la"}', "Bash", new Map(), counter);
  assert.deepEqual(result.value, { command: "ls -la" });
  assert.equal(result.status, "none");
  assert.equal(counter.repaired, 0);
});

test("repair: fences, prose and truncation become valid JSON", () => {
  const counter = newRepairCounter();
  assert.deepEqual(repairJson('```json\n{"a": 1}\n```', counter).value, { a: 1 });
  assert.deepEqual(repairJson('I will run it: {"command": "pwd"} now.', counter).value, { command: "pwd" });
  const truncated = repairJson('{"command": "grep -rn foo src/", "timeout": 50', counter);
  assert.deepEqual(truncated.value, { command: "grep -rn foo src/", timeout: 50 });
  assert.equal(truncated.status, "parsed");
  assert.deepEqual(repairJson('{"command": "echo hi", "notes": ["a", "b"', counter).value, { command: "echo hi", notes: ["a", "b"] });
  assert.equal(repairJson('{"command": "echo "boom"', counter).status, "failed", 'an unparseable argument is reported, never guessed');
  assert.deepEqual(repairJson('{"command":', counter).value, { command: null });
  assert.deepEqual(repairJson("", counter).value, {});
});

test("repair: what cannot be repaired becomes an explicit error, never a guess", () => {
  const counter = newRepairCounter();
  const result = parseToolArguments("run the thing", "Bash", new Map(), counter);
  assert.equal(result.status, "failed");
  assert.ok(String(result.value._flaude_error).includes("valid JSON"));
  assert.equal(counter.failed, 1);
});

test("repair: simple type mismatches are coerced against the tool schema", () => {
  const schemas = toolSchemas([
    { name: "Bash", input_schema: { type: "object", properties: { timeout: { type: "number" }, limit: { type: "integer" }, verbose: { type: "boolean" } } } },
  ]);
  const counter = newRepairCounter();
  const result = parseToolArguments('{"timeout": "30", "limit": "4.9", "verbose": "true"}', "Bash", schemas, counter);
  assert.deepEqual(result.value, { timeout: 30, limit: 4, verbose: true });
  assert.equal(result.status, "coerced");
  assert.deepEqual(coerceToSchema({ n: 1 }, { type: "object", properties: { n: { type: "string" } } }).value, { n: "1" });
});

test("sanitize: thinking is stripped only on request, and tool calls stay paired", () => {
  const body = {
    messages: [
      { role: "user", content: "list the files" },
      { role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "sig-from-another-vendor" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "orphan", content: "stale" }, { type: "text", text: "" }, { type: "tool_result", tool_use_id: "t1", content: "a.txt" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ],
  };
  const kept = sanitizeAnthropicMessages(body, { stripThinking: false });
  assert.equal(kept.body.messages[1].content[0].type, "thinking");
  assert.equal(kept.report.droppedOrphanResults, 1);
  assert.deepEqual(kept.body.messages[2].content.map((b: any) => b.type), ["tool_result"]);
  assert.deepEqual(body.messages[2].content.length, 3, "the caller's body is not mutated");

  const stripped = sanitizeAnthropicMessages(body, { stripThinking: true });
  assert.equal(stripped.body.messages[1].content[0].type, "tool_use");
  assert.equal(stripped.report.droppedThinking, 1);
});

test("sanitize: a call without a result gets one, and turns alternate", () => {
  const body = {
    messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }, { type: "tool_use", id: "t2", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "continue" }] },
      { role: "user", content: "and also this" },
      { role: "assistant", content: [{ type: "tool_use", id: "t3", name: "Bash", input: {} }] },
    ],
  };
  const { body: fixed, report } = sanitizeAnthropicMessages(body, { stripThinking: true });
  assert.equal(report.synthesizedResults, 2);
  const third = fixed.messages[2];
  assert.deepEqual(third.content.map((b: any) => b.type), ["tool_result", "tool_result", "text", "text"], "results first, then text, turns merged");
  assert.equal(fixed.messages[fixed.messages.length - 1].role, "user", "a trailing call receives its result");
});

test("translate: request shape", () => {
  const body = {
    model: "claude",
    max_tokens: 500,
    system: [{ type: "text", text: "You are terse." }, { type: "text", text: "Use tools.", cache_control: { type: "ephemeral" } }],
    tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
    tool_choice: { type: "auto" },
    stream: true,
    messages: [
      { role: "user", content: [{ type: "text", text: "what is here?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "s" }, { type: "text", text: "Looking." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "a.txt" }] }] },
    ],
  };
  const { request, report } = anthropicToOpenAI(body, "upstream-model", { includeUsage: true });
  assert.equal(request.model, "upstream-model");
  assert.equal(request.messages[0].role, "system");
  assert.equal(request.messages[0].content, "You are terse.\n\nUse tools.");
  assert.equal(request.messages[1].content[1].image_url.url, "data:image/png;base64,AAAA");
  assert.deepEqual(request.messages[2].tool_calls, [{ id: "t1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }]);
  assert.deepEqual(request.messages[3], { role: "tool", tool_call_id: "t1", content: "a.txt" });
  assert.equal(request.tools[0].function.name, "Bash");
  assert.equal(request.tool_choice, "auto");
  assert.deepEqual(request.stream_options, { include_usage: true });
  assert.equal(report.droppedThinking, 1);
});

test("translate: response shape and stop reasons", () => {
  const schemas = toolSchemas([{ name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } }]);
  const counter = newRepairCounter();
  const resp = {
    id: "chatcmpl-1",
    choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: "Running it.", tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: '```json\n{"command":"ls"}\n```' } }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 14 },
  };
  const { message, usage } = openAIResponseToAnthropic(resp, "claude", schemas, counter);
  assert.equal(message.role, "assistant");
  assert.deepEqual(message.content.map((b: any) => b.type), ["text", "tool_use"]);
  assert.deepEqual(message.content[1].input, { command: "ls" });
  assert.equal(message.stop_reason, "tool_use");
  assert.equal(counter.repaired, 1);
  assert.deepEqual(usage, { input_tokens: 120, output_tokens: 14, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});

function parseEvents(text: string): Array<{ event: string; data: any }> {
  return text
    .split("\n\n")
    .filter((frame) => frame.trim())
    .map((frame) => {
      const event = /^event: (.+)$/m.exec(frame)![1];
      const data = JSON.parse(/^data: (.+)$/m.exec(frame)![1]);
      return { event, data };
    });
}

test("translate: a tool-calling stream becomes a valid Anthropic event sequence", () => {
  const schemas = toolSchemas([{ name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } }]);
  let usage: any = null;
  const convert = new OpenAIStreamToAnthropic("claude", 90, schemas, newRepairCounter(), (u) => (usage = u));
  const frame = (delta: any, finish: any = null, extra: any = {}) =>
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
  let out = "";
  const feed = (text: string): void => {
    out += convert.push(text).join("");
  };
  feed(frame({ role: "assistant", content: "" }));
  feed(frame({ content: "I'll list " }));
  feed(frame({ content: "the files." }));
  feed(frame({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Bas", arguments: "" } }] }));
  feed(frame({ tool_calls: [{ index: 0, function: { name: "h", arguments: '{"comma' } }] }));
  feed(frame({ tool_calls: [{ index: 0, function: { arguments: 'nd": "ls -la"}' } }] }));
  feed(frame({}, "tool_calls"));
  feed(frame({}, null, { choices: [], usage: { prompt_tokens: 77, completion_tokens: 21 } }));
  feed("data: [DONE]\n\n");
  out += convert.end().join("");
  const events = parseEvents(out);
  assert.deepEqual(
    events.map((e) => e.event),
    [
      "message_start",
      "content_block_start",
      "content_block_delta",
      "content_block_delta",
      "content_block_stop",
      "content_block_start",
      "content_block_delta",
      "content_block_stop",
      "message_delta",
      "message_stop",
    ],
  );
  assert.equal(events[0].data.message.usage.input_tokens, 90, "an estimate until the vendor reports usage");
  assert.equal(events[1].data.content_block.type, "text");
  const tool = events[5].data.content_block;
  assert.equal(tool.type, "tool_use");
  assert.equal(tool.name, "Bash", "a name split across chunks is joined before the block opens");
  assert.deepEqual(JSON.parse(events[6].data.delta.partial_json), { command: "ls -la" });
  assert.equal(events[8].data.delta.stop_reason, "tool_use");
  assert.deepEqual(usage, { input_tokens: 77, output_tokens: 21, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
});

test("translate: parallel tool calls and a plain-text stream", () => {
  const frame = (delta: any, finish: any = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const convert = new OpenAIStreamToAnthropic("claude", 10, new Map());
  let out = "";
  for (const chunk of [
    frame({ tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "Read", arguments: '{"p":"b"}' } }] }),
    frame({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "Read", arguments: '{"p":"a"}' } }] }),
    frame({}, "tool_calls"),
    "data: [DONE]\n\n",
  ]) {
    out += convert.push(chunk).join("");
  }
  out += convert.end().join("");
  const events = parseEvents(out);
  const tools = events.filter((e) => e.event === "content_block_start").map((e) => [e.data.index, e.data.content_block.id]);
  assert.deepEqual(tools, [
    [0, "c1"],
    [1, "c2"],
  ], "blocks open in index order even when the vendor emits them out of order");
  const plain = new OpenAIStreamToAnthropic("claude", 5, new Map());
  let text = plain.push(frame({ content: "hi" })).join("") + plain.push(frame({ content: " there" })).join("") + plain.push("data: [DONE]\n\n").join("") + plain.end().join("");
  const plainEvents = parseEvents(text);
  assert.equal(plainEvents.at(-2)!.data.delta.stop_reason, "end_turn");
});

test("firewall: secrets are redacted, ordinary content and image payloads are not", () => {
  const firewall = new SecretFirewall();
  firewall.register("my-registered-key-value-0123456789", "acme");
  const text = [
    "export OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx",
    // Segments joined at runtime: the source holds no JWT-shaped literal for a
    // scanner to flag, while the value under test is the public jwt.io example.
    "Authorization: Bearer " + ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk"].join("."),
    "use token my-registered-key-value-0123456789 now",
    "commit 3f2a9c1b7d5e8f04a6c0b2d9e1f4a7c8d0e2b5a6 and key \"claude-code\"",
    "path /Users/someone/Library/Application Support/tools/config.json",
  ].join("\n");
  const result = firewall.redactText(text);
  assert.ok(result.value.includes("OPENAI_API_KEY=[REDACTED]"));
  assert.ok(/Authorization: Bearer \[REDACTED:(jwt|bearer)\]/.test(result.value));
  assert.ok(result.value.includes("token [REDACTED:registered:acme] now"));
  assert.ok(result.value.includes("commit 3f2a9c1b7d5e8f04a6c0b2d9e1f4a7c8d0e2b5a6 and key \"claude-code\""), "hashes and plain values stay");
  assert.ok(result.value.includes("/Users/someone/Library/Application Support/tools/config.json"), "paths stay");
  const everyday = firewall.redactText(
    [
      "/Volumes/Storage/FLAUDE/.scratch/dist-steward/tests/steward.test.js",
      "https://files.example.invalid:18465/some/long/path?x=abc123",
      "@anthropic-ai/claude-code/bin/claude.exe",
      "C:\\Users\\someone\\AppData\\Local\\flaude\\state\\registry.json",
    ].join("\n"),
  );
  assert.equal(everyday.count, 0, "paths, URLs and specifiers are never mistaken for secrets");
  assert.equal(everyday.value.includes("REDACTED"), false);

  const scanned = firewall.redactJson({
    messages: [
      { role: "user", content: [{ type: "text", text: "ZAI key 0123456789abcdef0123456789abcdef.flaudeFixture000 leaked" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" } }] },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg" } }] },
    ],
    tools: [{ name: "Bash", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
  });
  assert.ok(scanned.count >= 1);
  assert.ok(String((scanned.value as any).messages[0].content[0].text).includes("[REDACTED:id-secret]"));
  assert.equal((scanned.value as any).messages[0].content[1].source.data.startsWith("iVBORw0KGgo"), true, "image payloads pass untouched");
  assert.equal((scanned.value as any).messages[1].content[0].image_url.url.startsWith("data:image/png;base64,"), true);
  assert.deepEqual(scanned.value.tools[0].input_schema, { type: "object", properties: { command: { type: "string" } } });
});

test("ollama: a tool call that arrives on the final line is not lost", () => {
  const frames: string[] = [
    '{"model":"m","message":{"role":"assistant","content":""},"done":false}',
    '{"model":"m","done":true,"done_reason":"stop","total_duration":1,"prompt_eval_count":44,"eval_count":9,"message":{"role":"assistant","content":"","tool_calls":[{"id":"x","function":{"index":0,"name":"Bash","arguments":{"command":"echo step-3"}}}]}}',
  ]
    .map((line) => ollamaLineToFrame(line) || "")
    .filter(Boolean);
  const convert = new OpenAIStreamToAnthropic("claude", 44, toolSchemas([{ name: "Bash", input_schema: { type: "object" } }]));
  let out = frames.map((frame) => convert.push(frame).join("")).join("") + convert.end().join("");
  const events = parseEvents(out);
  const tool = events.find((e) => e.event === "content_block_start" && e.data.content_block.type === "tool_use");
  assert.equal(tool?.data.content_block.name, "Bash");
  assert.equal(events.at(-2)?.data.delta.stop_reason, "tool_use");
  const deltas = events.filter((e) => e.event === "content_block_delta");
  assert.deepEqual(JSON.parse(deltas[deltas.length - 1].data.delta.partial_json), { command: "echo step-3" });
});

test("ollama: tool results carry their tool name, and options set the window", () => {
  const chat = anthropicToOpenAI(
    {
      stream: true,
      max_tokens: 50,
      messages: [
        { role: "user", content: "go" },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a" }] },
      ],
    },
    "local-model",
    { includeUsage: false },
  ).request;
  const native = toOllamaChat(chat, { num_ctx: 65536 });
  assert.equal(native.options.num_ctx, 65536);
  assert.equal(native.options.num_predict, 50);
  assert.deepEqual(native.messages[2], { role: "tool", content: "a", tool_name: "Bash" });
  assert.deepEqual(native.messages[1].tool_calls[0].function.arguments, { command: "ls" });
});

test("responses: request shape, streamed tool call and non-stream reply", () => {
  const chat = anthropicToOpenAI(
    {
      stream: true,
      max_tokens: 99,
      system: "Be terse.",
      tools: [{ name: "Bash", description: "run", input_schema: { type: "object", properties: { command: { type: "string" } } } }],
      tool_choice: { type: "auto" },
      messages: [
        { role: "user", content: "list" },
        { role: "assistant", content: [{ type: "tool_use", id: "call_a", name: "Bash", input: { command: "ls" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_a", content: "a.txt" }] },
      ],
    },
    "gpt-x",
    { includeUsage: false },
  ).request;
  const request = chatToResponses(chat);
  assert.equal(request.instructions, "Be terse.");
  assert.equal(request.max_output_tokens, 99);
  assert.equal(request.store, false);
  assert.equal(request.tools[0].name, "Bash");
  assert.deepEqual(request.input.map((i: any) => i.type || i.role), ["user", "function_call", "function_call_output"]);

  const adapter = new ResponsesStreamAdapter();
  const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  let chatFrames = "";
  for (const text of [
    frame("response.created", { response: { id: "r1" } }),
    frame("response.output_item.added", { output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_b", name: "Bash", arguments: "" } }),
    frame("response.function_call_arguments.delta", { item_id: "fc_1", delta: '{"command":' }),
    frame("response.function_call_arguments.delta", { item_id: "fc_1", delta: '"pwd"}' }),
    frame("response.function_call_arguments.done", { item_id: "fc_1", arguments: '{"command":"pwd"}' }),
    frame("response.completed", { response: { usage: { input_tokens: 12, output_tokens: 7 } } }),
    "event: response.completed\ndata: {}\n\n",
  ]) {
    chatFrames += adapter.push(text).join("");
  }
  chatFrames += adapter.end().join("");
  const convert = new OpenAIStreamToAnthropic("claude", 12, toolSchemas([{ name: "Bash", input_schema: { type: "object" } }]));
  let usage: any = null;
  const events = parseEvents(convert.push(chatFrames).join("") + convert.end().join(""));
  const tool = events.find((e) => e.event === "content_block_start" && e.data.content_block.type === "tool_use");
  assert.equal(tool?.data.content_block.id, "call_b");
  const argumentsDelta = events.filter((e) => e.event === "content_block_delta");
  assert.equal(argumentsDelta.length, 1, "arguments arrive once, not doubled");
  assert.deepEqual(JSON.parse(argumentsDelta[0].data.delta.partial_json), { command: "pwd" });
  assert.equal(events.at(-2)!.data.delta.stop_reason, "tool_use");

  const reply = responsesResponseToChat({
    id: "r2",
    output: [
      { type: "reasoning", id: "rs_1", summary: [] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] },
    ],
    usage: { input_tokens: 5, output_tokens: 2 },
  });
  assert.equal(reply.choices[0].message.content, "done");
  assert.equal(reply.choices[0].finish_reason, "stop");
  void usage;
});

test("governor: trims the oldest tool results first, leaves system, tools and pairing intact", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Governor, estimateTokens } = await import("../src/router/governor");
  const governor = new Governor(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flaude-gov-")), "governor.json"));
  const big = (ch: string): string => ch.repeat(20000);
  const body: any = {
    system: "SYSTEM",
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    messages: [
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: big("a") }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t2", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: big("b") }] }, { type: "text", text: "latest question" }] },
    ],
  };
  const before = estimateTokens(JSON.stringify(body.system) + JSON.stringify(body.tools) + JSON.stringify(body.messages));
  assert.ok(before > 9000);
  const report = governor.fit(body, 9000, 32000);
  assert.equal(report.trimmed, 1, "the oldest result is trimmed first and that is enough");
  assert.ok(report.estimated <= report.budget);
  assert.equal(report.overflow, false);
  assert.equal(body.system, "SYSTEM");
  assert.deepEqual(body.tools[0].input_schema, { type: "object" });
  const first = body.messages[2].content[0];
  assert.ok(String(first.content).includes("characters of this tool result were trimmed"));
  assert.equal(first.tool_use_id, "t1");
  assert.equal(body.messages[4].content[0].content[0].text.length, 20000, "the newest result is untouched");
  assert.equal(report.budget, 9000 - 2250 - 180, "a quarter of the window is held back for the reply");
  assert.equal(body.messages[4].content[1].text, "latest question");
});

test("governor: a measured rejection beats the catalog, and success raises the floor", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { Governor, estimateTokens } = await import("../src/router/governor");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flaude-gov-")), "governor.json");
  const governor = new Governor(file);
  const model: any = { id: "m/x", context: { tokens: 128000, source: "catalog" } };
  assert.deepEqual(governor.window(model), { tokens: 128000, source: "catalog", note: undefined });
  governor.observeSuccess(model, 90000);
  governor.observeOverflow(model, 150000);
  const after = governor.window(model);
  assert.equal(after.tokens, 128000, "a rejection above the catalog value does not shrink the catalog");
  governor.observeOverflow(model, 60000);
  assert.equal(governor.window(model).tokens, 60000);
  assert.equal(governor.window(model).source, "measured");
  const reloaded = new Governor(file);
  assert.equal(reloaded.bound("m/x").floor, 90000, "bounds persist across sessions");
  assert.equal(reloaded.bound("m/x").ceiling, 60000);
  const body: any = { messages: [{ role: "user", content: "x".repeat(40000) }] };
  assert.equal(governor.fit(body, 3000, undefined).overflow, true, "when nothing can be trimmed the overflow is reported, not hidden");
  assert.equal(estimateTokens("abcd"), 1);
});

test("steward core: the user's own words are kept verbatim, harness notices are not the user", async () => {
  const steward = await import("../src/router/steward");
  const body = {
    messages: [
      { role: "user", content: [{ type: "text", text: "Build the router.<system-reminder>caveat text</system-reminder>" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "not the user" }, { type: "text", text: "<system-reminder>only a reminder</system-reminder>" }] },
      { role: "user", content: "<command-name>/clear</command-name><local-command-stdout>cleared</local-command-stdout>" },
      { role: "user", content: [{ type: "text", text: "Actually, make it fast too." }] },
    ],
  };
  assert.deepEqual(steward.userTexts(body), ["Build the router.", "Actually, make it fast too."]);
  const goal = steward.emptyGoal();
  const first = new Date("2026-12-04T10:00:00Z");
  assert.equal(steward.observeGoal(goal, steward.userTexts(body), first), 2);
  assert.equal(steward.observeGoal(goal, steward.userTexts(body), first), 0, "the same words are not recorded twice");
  assert.equal(goal.first?.text, "Build the router.");
  assert.equal(steward.needsContract(goal, steward.userTexts(body), false), false, "the request still carries everything");
  assert.equal(steward.needsContract(goal, ["Actually, make it fast too."], false), true, "the first ask was compacted away");
  assert.equal(steward.needsContract(goal, steward.userTexts(body), true), true, "the vendor changed");
  assert.equal(steward.needsContract(steward.emptyGoal(), [], true), false);
  const contract = steward.contractText(goal);
  assert.ok(contract.includes("1. 2026-12-04 10:00Z  Build the router."));
  assert.ok(contract.includes("2. 2026-12-04 10:00Z  Actually, make it fast too."));
  for (const system of [undefined, "existing", [{ type: "text", text: "existing" }]]) {
    const target: any = { system };
    steward.appendSystem(target, "CONTRACT");
    assert.equal(Array.isArray(target.system) ? target.system.at(-1).text : target.system, "CONTRACT");
    if (system === "existing") assert.equal(target.system[0].text, "existing");
  }
});

test("steward core: questions the model asked are paired with the answers the user gave", async () => {
  const steward = await import("../src/router/steward");
  const body = {
    messages: [
      { role: "user", content: "add a feature" },
      { role: "assistant", content: [{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: { questions: [{ header: "Database", question: "Which database?", options: [] }] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "q1", content: JSON.stringify({ answers: { Database: "Postgres" }, interrupted: false }) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "q2", name: "AskUserQuestion", input: { questions: [{ header: "Budget", question: "What budget?", options: [] }] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "q2", content: "as much as it takes" }] },
    ],
  };
  const asked = steward.askAnswers(body);
  assert.deepEqual(asked, [
    { question: "Database: Which database?", header: "Database", answer: "Database: Postgres" },
    { question: "Budget: What budget?", header: "Budget", answer: "as much as it takes" },
  ]);
  const ledger: import("../src/router/steward").LedgerEntry[] = [];
  const once = steward.addLedger(ledger, asked, "observed", new Date("2026-12-04T10:00:00Z"));
  assert.equal(once.added, 2);
  assert.equal(steward.addLedger(once.entries, asked, "observed").added, 0, "already recorded");
  const changed = steward.addLedger(once.entries, [{ ...asked[0], answer: "SQLite" }], "recorded");
  assert.equal(changed.added, 1);
  assert.equal(changed.entries.length, 2, "a newer answer replaces the old one in place");
  assert.equal(changed.entries[0].answer, "SQLite");
  assert.equal(steward.normalizeQuestion("Which  DATABASE? "), steward.normalizeQuestion("which database"));
});

test("governor: a server asked for a smaller context than its model advertises is the smaller truth (R122)", async () => {
  const { Governor } = await import("../src/router/governor");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const governor = new Governor(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flaude-gov-")), "governor.json"));
  const model: any = { id: "ollama/local", context: { tokens: 262144, source: "measured" } };
  assert.deepEqual(governor.windowFor(model, { protocol: "ollama", options: { num_ctx: 65536 } }), { tokens: 65536, source: "catalog", note: "the window FLAUDE requests from the server (num_ctx 65536); the model advertises 262144" });
  assert.equal(governor.windowFor(model, { protocol: "ollama", options: { num_ctx: 262144 } }).tokens, 262144, "a request as large as the model allows changes nothing");
  assert.equal(governor.windowFor(model, { protocol: "anthropic" }).tokens, 262144, "only servers with a requested context are capped");
  const tiny: any = { id: "ollama/tiny", context: { tokens: null, source: "unknown" } };
  assert.deepEqual(governor.windowFor(tiny, { protocol: "ollama", options: { num_ctx: 32768 } }), { tokens: 32768, source: "catalog", note: "the window FLAUDE requests from the server (num_ctx 32768); the model advertises unknown" });
});


test("ledger: what the harness hands the model after the dialog becomes a plain answer, and one question is one entry", async () => {
  const steward = await import("../src/router/steward");
  const body = {
    messages: [
      { role: "user", content: "pick an editor" },
      { role: "assistant", content: [{ type: "tool_use", id: "q3", name: "AskUserQuestion", input: { questions: [{ header: "Editor", question: "Which editor do you prefer?", options: [] }] } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "q3", content: 'Your questions have been answered: "Which editor do you prefer?"="Zed". You can now continue with these answers in mind.' }] },
    ],
  };
  const observed = steward.askAnswers(body);
  assert.deepEqual(observed, [{ question: "Editor: Which editor do you prefer?", header: "Editor", answer: "Zed" }]);
  // Seen live on 2026-12-05: the mod records the plain question with the chosen answer, and the
  // router observes the header-prefixed one. They are the same question.
  const plain: import("../src/router/steward").LedgerEntry[] = [];
  const first = steward.addLedger(plain, [{ question: "Which editor do you prefer?", header: "Editor", answer: "Zed" }], "recorded", new Date("2026-12-05T01:06:47Z"));
  assert.equal(first.added, 1);
  const both = steward.addLedger(first.entries, observed, "observed", new Date("2026-12-05T01:06:48Z"));
  assert.equal(both.entries.length, 1, "one question, one entry");
  assert.equal(both.entries[0].answer, "Zed", "the answer the user chose is kept");
  const other = steward.addLedger(both.entries, [{ question: "Editor: Which database?", header: "Editor", answer: "Postgres" }], "observed");
  assert.equal(other.entries.length, 2, "a different question is a different entry");
});

test("translate: a reasoning model's thinking is returned apart from the answer, in whole replies and in streams", () => {
  // Whole replies. The shapes are what llama.cpp, DeepSeek-R1 endpoints and Ollama's OpenAI path send.
  const whole = (message: any): any => openAIResponseToAnthropic({ id: "c1", choices: [{ finish_reason: "stop", message }] }, "m", new Map(), newRepairCounter()).message;
  assert.deepEqual(whole({ content: "<think>\n\n</think>\n\nPONG" }).content, [{ type: "text", text: "PONG" }], "an empty think block leaves nothing behind");
  assert.deepEqual(whole({ content: "<think>\nThe word is PONG.\n</think>\n\nPONG" }).content, [{ type: "thinking", thinking: "The word is PONG." }, { type: "text", text: "PONG" }]);
  assert.deepEqual(whole({ content: "plain answer" }).content, [{ type: "text", text: "plain answer" }]);
  assert.deepEqual(whole({ content: "a <think>b</think> c" }).content, [{ type: "text", text: "a <think>b</think> c" }], "a tag that does not open the content is text");
  assert.deepEqual(whole({ content: "PONG", reasoning_content: "think first" }).content, [{ type: "thinking", thinking: "think first" }, { type: "text", text: "PONG" }]);
  assert.deepEqual(whole({ content: "<think>never closed" }).content, [{ type: "thinking", thinking: "never closed" }], "thinking that was cut off is not passed off as an answer");
  assert.deepEqual(splitThink(""), { thinking: "", text: "" });

  // The splitter, on whatever boundaries the vendor chooses.
  const run = (pieces: string[]): string[] => {
    const splitter = new ThinkSplitter();
    const out: string[] = [];
    // Pieces of one kind that arrive together are joined, so the list reads as what the user sees.
    const add = (item: { kind: string; text: string }): void => {
      const last = out[out.length - 1];
      if (last && last.startsWith(`${item.kind}:`)) out[out.length - 1] = last + item.text;
      else out.push(`${item.kind}:${item.text}`);
    };
    for (const piece of pieces) for (const item of splitter.push(piece)) add(item);
    for (const item of splitter.end()) add(item);
    return out;
  };
  assert.deepEqual(run(["<thi", "nk>plan", " it</th", "ink>\n\nans", "wer"]), ["thinking:plan it", "text:answer"], "a tag split across pieces is still one tag");
  assert.deepEqual(run(["<", "think>", "</think>"]), [], "nothing to show for an empty think block");
  assert.deepEqual(run(["hi ", "there"]), ["text:hi there"]);
  assert.deepEqual(run(["<think>cut"]), ["thinking:cut"]);

  // Streams: the chunks are the ones llama-server sent for "PONG".
  const schemas = toolSchemas([]);
  const frame = (delta: any, finish: any = null): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const shape = (e: { event: string; data: any }): string =>
    e.event === "content_block_start" ? `${e.event}:${e.data.content_block.type}` : e.event === "content_block_delta" ? `${e.event}:${e.data.delta.type}` : e.event;
  const stream = (chunks: string[]): Array<{ event: string; data: any }> => {
    const convert = new OpenAIStreamToAnthropic("m", 10, schemas);
    let text = "";
    for (const chunk of chunks) text += convert.push(chunk).join("");
    text += convert.end().join("");
    return parseEvents(text);
  };
  const events = stream([frame({ role: "assistant", content: null }), frame({ content: "<think>" }), frame({ content: "\n\n" }), frame({ content: "</think>" }), frame({ content: "\n\n" }), frame({ content: "PONG" }), frame({}, "stop"), "data: [DONE]\n\n"]);
  assert.deepEqual(
    events.map(shape),
    ["message_start", "content_block_start:text", "content_block_delta:text_delta", "content_block_stop", "message_delta", "message_stop"],
    "the empty think block opens no block and leaves no blank line",
  );
  assert.equal(events[2].data.delta.text, "PONG");

  const events2 = stream([frame({ role: "assistant", content: "" }), frame({ reasoning_content: "The user wants " }), frame({ reasoning_content: "one word." }), frame({ content: "PONG" }), frame({}, "stop"), "data: [DONE]\n\n"]);
  assert.deepEqual(
    events2.map(shape),
    ["message_start", "content_block_start:thinking", "content_block_delta:thinking_delta", "content_block_delta:thinking_delta", "content_block_stop", "content_block_start:text", "content_block_delta:text_delta", "content_block_stop", "message_delta", "message_stop"],
    "thinking opens first and closes before the answer begins",
  );
  assert.equal(events2[2].data.delta.thinking, "The user wants ");
});
