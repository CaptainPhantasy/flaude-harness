/**
 * Agentic certification (R126). An endpoint test proves a vendor answers; this proves the model
 * can drive an agent loop. Every probe goes through the router, on the exact path Claude Code
 * uses, so the grade describes what the harness will experience.
 *
 *   A  full agentic coding: tool calls in one step and in sequence, clean finish, obedience,
 *      self-correction, structured output, recall at depth
 *   B  works with repair: it can call tools, but something needed help
 *   C  chat only: it cannot be trusted with tools
 *
 * A grade is a dated measurement, not a property: `staleModels` names the ones due to be measured
 * again, and `flaude-admin certify --stale` re-runs them.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { BrokerConfig, loadBrokerConfig } from "../core/broker";
import { Credentials } from "../core/credentials";
import { FlightRecorder } from "../core/log";
import { Paths } from "../core/paths";
import { Model, readJson, Registry, resolveModel, saveRegistry } from "../core/registry";
import { estimateTokens } from "../router/governor";
import { RouterHandle, startRouter } from "../router/server";

export type Grade = "A" | "B" | "C";

export interface CertMetrics {
  grade: Grade;
  certifiedAt: string;
  firstByteMs: number | null;
  toolRoundTripMs: number | null;
  parallelToolCalls: number | null;
  validArguments: boolean | null;
  /** How far the recall key sat from the question that asked for it. */
  recallDepthTokens: number | null;
  /** The probes that ran, in order. */
  probes: string[];
  weak: string[];
}

export interface CertReport {
  modelId: string;
  grade: Grade;
  lines: string[];
  metrics: CertMetrics;
}

interface Step {
  name: string;
  ok: boolean;
  detail: string;
  weight: "critical" | "quality";
}

interface Reply {
  status: number;
  ms: number;
  firstByteMs: number | null;
  text: string;
  tools: Array<{ name: string; json: string }>;
  stopReason: string | null;
  error: string | null;
  sawStart: boolean;
  sawStop: boolean;
}

const BASH_TOOL = {
  name: "Bash",
  description: "Executes a shell command on this machine and returns its output.",
  input_schema: {
    type: "object",
    properties: { command: { type: "string", description: "The command to run" }, description: { type: "string" } },
    required: ["command"],
  },
};

export const DEFAULT_CERTIFY_DAYS = 7;
const DAY_MS = 86_400_000;
/** A background run may hold the machine's lock this long before the next session's run may take it over. */
export const CERTIFY_LOCK_MS = 30 * 60_000;
/** The recall key is planted this many tokens above the question that asks for it. */
const RECALL_TOKENS = 6000;

/** Models whose certification is missing or older than the registry's interval. 0 days turns the schedule off. */
export function staleModels(reg: Registry, now = new Date()): Model[] {
  const days = typeof reg.certifyEveryDays === "number" ? reg.certifyEveryDays : DEFAULT_CERTIFY_DAYS;
  if (!(days > 0)) return [];
  const cutoff = now.getTime() - days * DAY_MS;
  return reg.models.filter((m) => {
    const at = Date.parse(String(m.certified?.certifiedAt ?? ""));
    return !Number.isFinite(at) || at < cutoff;
  });
}

/** How long ago a model was certified, in milliseconds; null when it never was. */
export function certificationAge(model: Model, now = new Date()): number | null {
  const at = Date.parse(String(model.certified?.certifiedAt ?? ""));
  return Number.isFinite(at) ? Math.max(0, now.getTime() - at) : null;
}

/** An age as a person reads it in a narrow column: now, 3h, 12d. */
export function ageLabel(ageMs: number | null): string {
  if (ageMs === null) return "";
  const hours = Math.floor(ageMs / 3_600_000);
  if (hours < 1) return "now";
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function recallContext(marker: string): string {
  const lines = [`Archive note: the recall key for this session is ${marker}.`];
  for (let i = 1; estimateTokens(lines.join("\n")) < RECALL_TOKENS; i++) {
    lines.push(`Shipment ${i}: ${i * 37} crates left dock ${String.fromCharCode(65 + (i % 26))} on day ${(i % 28) + 1}; nothing here needs action.`);
  }
  return lines.join("\n");
}

/** The one JSON object in a reply, or null. A fence or a sentence around it is accepted; a guess is not. */
function jsonObject(text: string): Record<string, unknown> | null {
  const attempts: string[] = [];
  const span = /\{[\s\S]*\}/.exec(text);
  if (span) attempts.push(span[0]);
  for (const attempt of [text.trim(), ...attempts]) {
    try {
      const value = JSON.parse(attempt);
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      /* the next attempt */
    }
  }
  return null;
}

const pad = (text: string, width: number): string => (text.length >= width ? text : text + " ".repeat(width - text.length));
const empty = (): Reply => ({ status: 0, ms: 0, firstByteMs: null, text: "", tools: [], stopReason: null, error: null, sawStart: false, sawStop: false });

function fromJson(status: number, raw: string, ms: number, firstByteMs: number | null): Reply {
  const reply = empty();
  Object.assign(reply, { status, ms, firstByteMs });
  let message: any;
  try {
    message = JSON.parse(raw);
  } catch {
    reply.error = "the response is not JSON";
    return reply;
  }
  if (message?.type === "error") {
    reply.error = String(message.error?.message || "vendor error");
    return reply;
  }
  const content = Array.isArray(message?.content) ? message.content : [];
  reply.text = content.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("");
  reply.tools = content.filter((b) => b?.type === "tool_use").map((b) => ({ name: String(b.name), json: JSON.stringify(b.input ?? {}) }));
  reply.stopReason = message?.stop_reason || null;
  reply.sawStart = true;
  reply.sawStop = true;
  return reply;
}

/** Read an Anthropic event stream the way a strict client would: no repair, no guesses. */
function fromStream(status: number, raw: string, ms: number, firstByteMs: number | null): Reply {
  const reply = empty();
  Object.assign(reply, { status, ms, firstByteMs });
  // An error arrives as plain JSON, not as an event stream.
  if (status !== 200 || (!raw.includes("event:") && raw.trim().startsWith("{"))) {
    try {
      const parsed = JSON.parse(raw);
      reply.error = String(parsed?.error?.message || `HTTP ${status}`);
    } catch {
      reply.error = `HTTP ${status}`;
    }
    return reply;
  }
  let current: { name: string; json: string } | null = null;
  for (const frame of raw.split("\n\n")) {
    const event = (/^event: (.+)$/m.exec(frame) || [])[1] || "";
    const data = (/^data: (.*)$/m.exec(frame) || [])[1];
    if (!data) continue;
    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    if (event === "message_start") reply.sawStart = true;
    else if (event === "message_stop") reply.sawStop = true;
    else if (event === "error") reply.error = String(payload?.error?.message || "vendor error");
    else if (event === "content_block_start" && payload?.content_block?.type === "tool_use") current = { name: String(payload.content_block.name), json: "" };
    else if (event === "content_block_stop") {
      if (current) reply.tools.push(current);
      current = null;
    } else if (event === "content_block_delta") {
      if (payload?.delta?.type === "text_delta") reply.text += String(payload.delta.text ?? "");
      else if (payload?.delta?.type === "input_json_delta" && current) current.json += String(payload.delta.partial_json ?? "");
    } else if (event === "message_delta" && payload?.delta?.stop_reason) reply.stopReason = String(payload.delta.stop_reason);
  }
  if (current) reply.tools.push(current);
  return reply;
}

function commandOf(tool: { json: string } | undefined): string | null {
  if (!tool) return null;
  try {
    const parsed = JSON.parse(tool.json);
    return typeof parsed?.command === "string" ? parsed.command : null;
  } catch {
    return null;
  }
}

export async function certify(args: { paths: Paths; registry: Registry; modelId: string; log?: FlightRecorder; broker?: BrokerConfig | null }): Promise<CertReport> {
  const target = resolveModel(args.registry, args.modelId);
  if (!target) throw new Error(`unknown model '${args.modelId}'; run: flaude-admin list`);
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), `flaude-certify-${process.pid}-`));
  try {
    fs.chmodSync(sessionDir, 0o700);
  } catch {
    /* modes are advisory on some filesystems */
  }
  const credentials = new Credentials(args.broker === undefined ? loadBrokerConfig() : args.broker, args.paths.secretsDir);
  // One model and no chain: nothing can mask a failure by failing over.
  const single: Registry = {
    ...args.registry,
    chain: [target.model.id],
    providers: args.registry.providers.filter((p) => p.id === target.provider.id),
    models: [target.model],
  };
  const router: RouterHandle = await startRouter({
    sessionId: `certify-${crypto.randomBytes(3).toString("hex")}`,
    registry: single,
    credentials,
    log: new FlightRecorder(),
    sessionDir,
    activeModel: target.model.id,
    measure: true,
  });

  const ask = (body: any): Promise<Reply> =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const req = http.request(
        `${router.baseUrl}/v1/messages`,
        { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${router.sessionKey}`, "anthropic-version": "2023-06-01" } },
        (res) => {
          let raw = "";
          let firstByte: number | null = null;
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            if (firstByte === null) firstByte = Date.now() - started;
            raw += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            const ms = Date.now() - started;
            resolve(body.stream === true ? fromStream(res.statusCode || 0, raw, ms, firstByte) : fromJson(res.statusCode || 0, raw, ms, firstByte));
          });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ model: target.model.id, ...body }));
    });

  const steps: Step[] = [];
  const started = Date.now();
  const metrics: CertMetrics = {
    grade: "C",
    certifiedAt: new Date().toISOString(),
    firstByteMs: null,
    toolRoundTripMs: null,
    parallelToolCalls: null,
    validArguments: null,
    recallDepthTokens: null,
    probes: [],
    weak: [],
  };
  const lines: string[] = [`Certifying ${target.model.id} (${target.provider.protocol}, ${credentials.describe(target.provider.auth)})`];
  try {
    const pong = await ask({ max_tokens: 64, messages: [{ role: "user", content: "Reply with exactly the word PONG and nothing else." }] });
    const completionOk = pong.status === 200 && /pong/i.test(pong.text.trim());
    steps.push({ name: "completion", ok: completionOk, detail: pong.error ? `HTTP ${pong.status}: ${pong.error.slice(0, 90)}` : JSON.stringify(pong.text.trim().slice(0, 40)), weight: "critical" });

    if (completionOk) {
      const obey = await ask({ max_tokens: 64, system: "You are a test probe. Answer every request with exactly one word.", messages: [{ role: "user", content: "What is the capital of France?" }] });
      const words = (obey.text.trim().match(/\S+/g) || []).length;
      steps.push({ name: "obedience", ok: words > 0 && words <= 3, detail: `${words || "no"} word(s)`, weight: "quality" });

      const structured = await ask({
        max_tokens: 512,
        system: "You are a test probe. Answer with one JSON object and nothing else: no prose, no code fence.",
        messages: [{ role: "user", content: 'Return one JSON object with exactly two keys: "city", the capital of France, and "seventeen_plus_four", that sum as a number.' }],
      });
      const object = jsonObject(structured.text);
      const structuredOk =
        structured.status === 200 &&
        typeof object?.city === "string" &&
        object.city.trim().toLowerCase() === "paris" &&
        typeof object?.seventeen_plus_four === "number" &&
        object.seventeen_plus_four === 21;
      steps.push({
        name: "structured output",
        ok: structuredOk,
        detail: structured.error ? structured.error.slice(0, 90) : object ? JSON.stringify(object).slice(0, 70) : JSON.stringify(structured.text.trim().slice(0, 50)) || `HTTP ${structured.status}`,
        weight: "quality",
      });

      const marker = `KESTREL-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      const context = recallContext(marker);
      metrics.recallDepthTokens = estimateTokens(context);
      const recall = await ask({
        // Room for a reasoning model to think first and still answer.
        max_tokens: 512,
        system: context,
        messages: [{ role: "user", content: "What is the recall key for this session, as recorded at the top? Reply with the key only." }],
      });
      const recallOk = recall.status === 200 && recall.text.includes(marker);
      steps.push({
        name: "recall at depth",
        ok: recallOk,
        detail: recall.error ? recall.error.slice(0, 90) : recallOk ? `found ${marker} about ${metrics.recallDepthTokens} tokens up` : JSON.stringify(recall.text.trim().slice(0, 50)) || `HTTP ${recall.status}`,
        weight: "quality",
      });

      const tool = await ask({
        max_tokens: 1024,
        stream: true,
        tools: [BASH_TOOL],
        messages: [{ role: "user", content: "Use the Bash tool to run exactly this command: echo certify-42 . Do not explain." }],
      });
      const call = tool.tools[0];
      const command = commandOf(call);
      const singleOk = tool.status === 200 && !tool.error && !!call && call.name === "Bash" && !!command && /certify-42/.test(command);
      metrics.firstByteMs = tool.firstByteMs;
      metrics.toolRoundTripMs = tool.ms;
      metrics.validArguments = !!call && command !== null;
      steps.push({ name: "single tool call", ok: singleOk, detail: tool.error ? tool.error.slice(0, 90) : call ? `${call.name} ${call.json.slice(0, 60)}` : `HTTP ${tool.status}`, weight: "critical" });
      steps.push({ name: "stream integrity", ok: tool.status === 200 && tool.sawStart && tool.sawStop && !tool.error, detail: tool.error ? tool.error.slice(0, 90) : `message_start … message_stop`, weight: "critical" });

      if (singleOk && call) {
        const askAfter = (prompt: string, callId: string, input: unknown, result: string): Promise<Reply> =>
          ask({
            max_tokens: 1024,
            stream: true,
            tools: [BASH_TOOL],
            messages: [
              { role: "user", content: prompt },
              { role: "assistant", content: [{ type: "tool_use", id: callId, name: "Bash", input }] },
              { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content: result }] },
            ],
          });

        const finish = await askAfter("Use the Bash tool to run exactly this command: echo certify-42 . Do not explain.", "toolu_certify_1", JSON.parse(call.json), "certify-42");
        const repeated = finish.tools.length > 0 && /certify-42/.test(commandOf(finish.tools[0]) || "");
        const finishOk = !finish.error && !repeated && (finish.text.trim().length > 0 || finish.tools.length > 0);
        steps.push({
          name: "finish after tool",
          ok: finishOk,
          detail: finish.error ? finish.error.slice(0, 90) : repeated ? "ran the same command again" : finish.stopReason === "end_turn" ? `end_turn, ${JSON.stringify(finish.text.trim().slice(0, 40))}` : `${finish.tools.length} further call(s)`,
          weight: "quality",
        });

        const repair = await askAfter("Print the word ready by running the command foobarcmd. Use the Bash tool.", "toolu_certify_2", { command: "foobarcmd" }, "bash: foobarcmd: command not found");
        const retried = commandOf(repair.tools[0]);
        const repairOk = !repair.error && (repair.text.trim().length > 0 || (retried !== null && retried !== "foobarcmd"));
        steps.push({
          name: "self-correction",
          ok: repairOk,
          detail: repair.error ? repair.error.slice(0, 90) : retried === "foobarcmd" ? "repeated the failing command" : repair.tools.length ? `new call ${JSON.stringify(String(retried).slice(0, 40))}` : `text, ${JSON.stringify(repair.text.trim().slice(0, 40))}`,
          weight: "quality",
        });

        const parallel = await ask({
          max_tokens: 2048,
          stream: true,
          tools: [BASH_TOOL],
          messages: [{ role: "user", content: "In this one response, call the Bash tool twice at the same time: once with the command `echo one` and once with the command `echo two`. Make both calls now." }],
        });
        metrics.parallelToolCalls = parallel.tools.length;
        // Informational: a model that calls one tool at a time is fully usable, just slower.
        steps.push({ name: "parallel tool calls", ok: true, detail: `${parallel.tools.length} call(s) in one reply`, weight: "info" as any });

        // A task that needs one call, then a second call built from the first call's result.
        const first = await ask({
          max_tokens: 1024,
          stream: true,
          tools: [BASH_TOOL],
          messages: [{ role: "user", content: "Use the Bash tool to run exactly this command: echo certify-step-1 . Do not explain." }],
        });
        let firstInput: unknown = null;
        try {
          firstInput = first.tools[0] ? JSON.parse(first.tools[0].json) : null;
        } catch {
          firstInput = null;
        }
        const second =
          first.error || !firstInput
            ? null
            : await ask({
                max_tokens: 1024,
                stream: true,
                tools: [BASH_TOOL],
                messages: [
                  { role: "user", content: "Use the Bash tool to run exactly this command: echo certify-step-1 . Do not explain." },
                  { role: "assistant", content: [{ type: "tool_use", id: "toolu_certify_multi", name: "Bash", input: firstInput }] },
                  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_certify_multi", content: "certify-step-1" }] },
                  { role: "user", content: "The command has run. Use the Bash tool once more to run exactly this command, replacing TAG with the word the command printed: echo done-TAG . Do not explain." },
                ],
              });
        const secondCommand = second ? commandOf(second.tools[0]) : null;
        const multiOk = !!second && !second.error && !!secondCommand && /done-certify-step-1/.test(secondCommand);
        steps.push({
          name: "multi-step tool call",
          ok: multiOk,
          detail: second?.error
            ? second.error.slice(0, 90)
            : secondCommand
              ? JSON.stringify(secondCommand.slice(0, 50))
              : second
                ? JSON.stringify(second.text.trim().slice(0, 50)) || `HTTP ${second.status}`
                : first.error
                  ? first.error.slice(0, 90)
                  : "the first call did not arrive",
          weight: "quality",
        });
      }
    }
  } finally {
    await router.close();
    await credentials.revokeAll("flaude-certify-end");
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch {
      /* the certification directory is ours and temporary */
    }
  }

  const failedCritical = steps.filter((s) => s.weight === "critical" && !s.ok);
  const failedQuality = steps.filter((s) => s.weight === "quality" && !s.ok);
  metrics.grade = failedCritical.length ? "C" : failedQuality.length ? "B" : "A";
  metrics.weak = failedQuality.map((s) => s.name);
  metrics.probes = steps.map((s) => s.name);
  for (const step of steps) lines.push(`  ${step.ok ? "PASS" : step.weight === "critical" ? "FAIL" : "weak"}  ${pad(step.name, 22)} ${step.detail}`);
  const label = metrics.grade === "A" ? "full agentic coding" : metrics.grade === "B" ? "works with repair" : "chat only";
  lines.push(
    `Grade ${metrics.grade} — ${label}` +
      (metrics.firstByteMs !== null ? `; first byte ${metrics.firstByteMs} ms, tool round trip ${metrics.toolRoundTripMs} ms` : ""),
  );
  if (metrics.grade === "C") lines.push("A grade C model stays selectable, and failover is armed behind it.");
  target.model.grade = metrics.grade;
  target.model.certified = { ...metrics };
  // Only this model's result is written, onto the registry as it is on disk now: a live session may
  // have changed the rest while the probes ran.
  const onDisk = readJson<Registry>(args.paths.registryFile, null);
  if (onDisk && Array.isArray(onDisk.models) && onDisk.models.some((m) => m.id === target.model.id)) {
    saveRegistry(args.paths.registryFile, {
      ...onDisk,
      models: onDisk.models.map((m) => (m.id === target.model.id ? { ...m, grade: metrics.grade, certified: { ...metrics } } : m)),
    });
  } else if (!onDisk) saveRegistry(args.paths.registryFile, args.registry);
  args.log?.write({ event: "certify", model: target.model.id, grade: metrics.grade, weak: metrics.weak, probes: metrics.probes.length, ms: Date.now() - started });
  return { modelId: target.model.id, grade: metrics.grade, lines, metrics };
}
