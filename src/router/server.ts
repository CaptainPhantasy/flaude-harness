/**
 * The per-session router (R107–R111). One process owns one listener on an ephemeral loopback
 * port. Claude Code speaks the Anthropic Messages protocol to it; it relays each request to the
 * session's active model, untranslated for Anthropic-shaped providers and translated for the rest.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { SafeError } from "../core/broker";
import { Credentials, UpstreamCredential } from "../core/credentials";
import { errorText, FlightRecorder } from "../core/log";
import { redactText, SecretFirewall } from "../core/redact";
import { Model, Provider, readJson, Registry, resolveModel, Target, writeJsonAtomic } from "../core/registry";
import { newRepairCounter, RepairCounter } from "./repair";
import { discover, registerProvider, storeKey } from "../core/register";
import { Paths } from "../core/paths";
import { listLocalServers, stopLocalServer } from "../local";
import { Governor } from "./governor";
import { ResidencyPolicy, loadPolicy, nearest, policyStamp } from "./residency";
import { addLedger, appendSystem, askAnswers, contractTail, contractText, LedgerEntry, loadGoal, loadLedger, needsContract, observeGoal, openRequirementRows, saveLedger, seedLedger, ledgerLines, userTexts } from "./steward";
import { lookupRecords, terms } from "./records";
import { chatToResponses, ResponsesStreamAdapter, responsesResponseToChat } from "./responses";
import { sanitizeAnthropicMessages, SanitizeReport } from "./sanitize";
import {
  anthropicToOpenAI,
  emptyUsage,
  ollamaLineToFrame,
  ollamaResponseToOpenAI,
  toOllamaChat,
  estimateTokens,
  OpenAIStreamToAnthropic,
  openAIResponseToAnthropic,
  toolSchemas,
  Usage,
} from "./translate";

const MAX_BODY = 96 * 1024 * 1024;
const MAX_ERROR_BODY = 1024 * 1024;
const EARLY = "the provider ended its reply early; the request will be retried";

export interface RouterOptions {
  sessionId: string;
  registry: Registry;
  credentials: Credentials;
  log: FlightRecorder;
  sessionDir: string;
  /** Where durable state lives; defaults to the session directory. */
  stateDir?: string;
  registryFile?: string;
  /** Present when the control API may add providers and run certification. */
  paths?: Paths;
  /** The directory the session was started in; its `.flaude/residency.json` may restrict providers (R141). */
  projectDir?: string;
  /** Called with each listener as it is created; the launcher uses it to observe listener errors. */
  onListening?: (server: http.Server) => void;
  fingerprintFile?: string;
  firewall?: SecretFirewall;
  activeModel?: string | null;
  /** This router takes a measurement, not a session: the Goal Contract and the identity note stay out of it. */
  measure?: boolean;
}

export interface SessionState {
  sessionId: string;
  port: number;
  baseUrl: string;
  pid: number;
  startedAt: string;
  activeModel: string | null;
  lastProvider: string | null;
  lastModel: string | null;
  lastRequestedModel: string | null;
  lastUsage: Usage | null;
  requests: number;
  errors: number;
}

export interface RouterHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly sessionKey: string;
  readonly controlToken: string;
  readonly stateFile: string;
  state(): SessionState;
  /** True while this session's listener is accepting connections. */
  isListening(): boolean;
  /** Puts the listener back on the session's own port if it went away; a no-op while it is up. */
  recover(): Promise<number>;
  close(): Promise<void>;
}

interface RelayOutcome {
  status: number;
  usage: Usage | null;
  /** The vendor finished without any text or tool call. */
  empty?: boolean;
}

function sameSecret(a: unknown, b: string): boolean {
  const ha = crypto.createHash("sha256").update(String(a ?? "")).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sendError(res: http.ServerResponse, status: number, type: string, message: string): void {
  sendJson(res, status, { type: "error", error: { type, message: redactText(message) } });
}

function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new SafeError("the request body is too large for the FLAUDE router"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** Read a whole response. A socket that closes before the end still resolves, with what arrived. */
function collect(stream: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = [];
    let size = 0;
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      resolve(chunks.join(""));
    };
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      if (size >= limit) return;
      chunks.push(chunk);
      size += chunk.length;
    });
    stream.on("end", done);
    stream.on("close", done);
    stream.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/** A message that is safe to show: our own words, or a bare error code. */
function safeMessage(err: unknown): string {
  if (err instanceof SafeError) return err.message;
  const code = (err as { code?: string })?.code;
  return code ? `the provider request failed (${code})` : "the provider request failed";
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text.slice(0, 400) } };
  }
}

function mapOpenAIError(status: number, payload: any): { status: number; type: string; message: string } {
  const raw = payload?.error?.message ?? payload?.message ?? payload?.error ?? "";
  const message = redactText(typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 600);
  const tooLong = /(context length|context window|maximum context|too many tokens|prompt is too long|input length)/i.test(message);
  if (status === 413 || (status === 400 && tooLong)) {
    return { status: 400, type: "invalid_request_error", message: `prompt is too long: ${message}` };
  }
  const type =
    status === 401 ? "authentication_error"
    : status === 403 ? "permission_error"
    : status === 404 ? "not_found_error"
    : status === 429 ? "rate_limit_error"
    : status === 400 ? "invalid_request_error"
    : "api_error";
  return { status, type, message };
}

function usageFromAnthropic(body: any): Usage {
  const u = body?.usage || {};
  return {
    input_tokens: Number(u.input_tokens) || 0,
    output_tokens: Number(u.output_tokens) || 0,
    cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
  };
}

/** Read usage out of an Anthropic event stream without altering a byte of it. */
class SseTap {
  private buffer = "";
  usage: Usage = emptyUsage();
  sawStop = false;
  feed(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      try {
        const event = JSON.parse(line.slice(5).trim());
        if (event.type === "message_start") {
          const u = event.message?.usage || {};
          this.usage = usageFromAnthropic({ usage: u });
        } else if (event.type === "message_delta") {
          const u = event.usage || {};
          if (u.output_tokens != null) this.usage.output_tokens = Number(u.output_tokens) || 0;
          if (u.input_tokens != null) this.usage.input_tokens = Number(u.input_tokens) || 0;
        } else if (event.type === "message_stop") {
          this.sawStop = true;
        }
      } catch {
        /* a non-JSON frame is not ours to judge */
      }
    }
  }
}

function upstreamUrl(target: Target, search: string): URL {
  const base = target.provider.baseUrl.replace(/\/+$/, "");
  if (target.provider.protocol === "anthropic") {
    return new URL(base + (/\/v\d+$/.test(base) ? "/messages" : "/v1/messages") + (search ? `?${search}` : ""));
  }
  if (target.provider.protocol === "ollama") return new URL(base.replace(/\/v1$/, "") + "/api/chat");
  if (learned.get(target.model.id)?.api === "responses") return new URL(base + "/responses");
  return new URL(base + "/chat/completions");
}

function upstreamHeaders(
  target: Target,
  stream: boolean,
  client: http.IncomingHttpHeaders,
  cred: UpstreamCredential,
): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: stream ? "text/event-stream" : "application/json",
  };
  if (cred.token) {
    if (cred.scheme === "x-api-key") headers["x-api-key"] = cred.token;
    else headers.authorization = `Bearer ${cred.token}`;
  }
  if (target.provider.protocol === "anthropic") {
    const version = client["anthropic-version"];
    headers["anthropic-version"] = typeof version === "string" ? version : "2023-06-01";
    const beta = client["anthropic-beta"];
    if (typeof beta === "string" && beta) headers["anthropic-beta"] = beta;
  }
  return headers;
}

/** What each vendor taught us about itself; keyed by model id. */
/** What a request cost, from prices the registry states with their source. Never estimated. */
export function costOf(usage: Usage, pricing?: { inputPerMillion: number; outputPerMillion: number; currency: string }): { input: number; output: number; total: number; currency: string } | undefined {
  if (!pricing || ![pricing.inputPerMillion, pricing.outputPerMillion].every((n) => Number.isFinite(n) && n >= 0)) return undefined;
  const inputTokens = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens;
  const input = (inputTokens / 1_000_000) * pricing.inputPerMillion;
  const output = (usage.output_tokens / 1_000_000) * pricing.outputPerMillion;
  return { input: Number(input.toFixed(6)), output: Number(output.toFixed(6)), total: Number((input + output).toFixed(6)), currency: pricing.currency };
}

export interface Learned {
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  api?: "chat" | "responses";
  /** The vendor requires a thinking block on assistant turns, even ones another model wrote. */
  thinkingBlocks?: boolean;
}

/** Vendors in thinking mode reject a turn without its thinking block; a placeholder satisfies them. */
export function addThinkingPlaceholders(body: any): number {
  let added = 0;
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    if (message.content.some((b: any) => b?.type === "thinking" || b?.type === "redacted_thinking")) continue;
    message.content.unshift({ type: "thinking", thinking: "", signature: "" });
    added++;
  }
  return added;
}
export const learned = new Map<string, Learned>();

export function startRouter(opts: RouterOptions): Promise<RouterHandle> {
  const sessionKey = `sk-flaude-${crypto.randomBytes(24).toString("hex")}`;
  const controlToken = crypto.randomBytes(24).toString("hex");
  const stateFile = path.join(opts.sessionDir, "router.json");
  const firewall = opts.firewall || new SecretFirewall();
  const learnedFile = path.join(opts.stateDir || opts.sessionDir, "learned.json");
  // Residency policy (R141): off unless the project writes one; re-read when the file changes.
  let residency: ResidencyPolicy | null = loadPolicy(opts.projectDir).policy;
  let residencyStamp = policyStamp(loadPolicy(opts.projectDir).file);
  const refreshResidency = (): ResidencyPolicy | null => {
    const loaded = loadPolicy(opts.projectDir);
    if (policyStamp(loaded.file) !== residencyStamp) {
      residencyStamp = policyStamp(loaded.file);
      residency = loaded.policy;
    }
    return residency;
  };
  /** Route within the project's residency policy, falling back to the nearest allowed model. */
  function withinResidency(preferred: Target): { target: Target; refused: Target | null; reason: string | null } {
    const order = opts.registry.chain.map((id) => resolveModel(opts.registry, id)).filter((t): t is Target => !!t);
    const decision = nearest(refreshResidency(), preferred, order.length ? order : [preferred]);
    if (decision.refused && decision.target === preferred) throw new SafeError(decision.reason || "no provider satisfies this project's residency policy");
    return decision;
  }
  const governor = new Governor(path.join(opts.stateDir || opts.sessionDir, "governor.json"));
  // Steward Core state for this session: the user's own words and the questions already answered.
  const goalFile = path.join(opts.sessionDir, "goal.json");
  const ledgerFile = path.join(opts.sessionDir, "ledger.json");
  let goal = loadGoal(goalFile);
  // Once a switch or a compaction has pinned the Goal Contract, it stays pinned for the session:
  // a system prompt that flips on and off defeats every vendor's prompt cache.
  let contractPinned = false;
  /** The project's open requirement rows, read again only when the file changed. */
  let rowsCache: { file: string; mtime: number; rows: ReturnType<typeof openRequirementRows> } | null = null;
  function openRows(): ReturnType<typeof openRequirementRows> {
    if (!opts.projectDir) return [];
    const file = path.join(opts.projectDir, "REQUIREMENTS.md");
    try {
      const mtime = fs.statSync(file).mtimeMs;
      if (!rowsCache || rowsCache.file !== file || rowsCache.mtime !== mtime) {
        rowsCache = { file, mtime, rows: openRequirementRows(fs.readFileSync(file, "utf8")).map((row) => ({ ...row, requirement: redactText(row.requirement), status: redactText(row.status) })) };
      }
      return rowsCache.rows;
    } catch {
      return [];
    }
  }
  let ledger: LedgerEntry[] = loadLedger(ledgerFile);
  for (const [id, entry] of Object.entries(readJson<Record<string, Learned>>(learnedFile, null) || {})) {
    if (entry && typeof entry === "object") learned.set(id, entry);
  }
  const state: SessionState = {
    sessionId: opts.sessionId,
    port: 0,
    baseUrl: "",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    activeModel: opts.activeModel || null,
    lastProvider: null,
    lastModel: null,
    lastRequestedModel: null,
    lastUsage: null,
    requests: 0,
    errors: 0,
  };
  // A new session in a project starts with the decisions earlier sessions there recorded (R106, R132).
  if (!ledger.length && opts.stateDir) {
    const seeded = seedLedger(path.join(opts.stateDir, "sessions"), opts.projectDir, state.sessionId);
    if (seeded.length) {
      ledger = seeded;
      saveLedger(ledgerFile, ledger);
      opts.log.write({ event: "ledger-seeded", session: state.sessionId, entries: seeded.length });
    }
  }
  let closing = false;
  let server: http.Server | null = null;
  const certJobs = new Map<string, CertJob>();

  const persist = (): void => {
    try {
      writeJsonAtomic(stateFile, { ...state, controlToken });
    } catch (err) {
      opts.log.write({ event: "state-write-failed", session: state.sessionId, message: errorText(err) });
    }
  };

  const listen = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const created = http.createServer((req, res) => {
        route(req, res).catch((err) => {
          state.errors++;
          opts.log.write({ event: "router-error", session: state.sessionId, message: safeMessage(err) });
          if (!res.headersSent) sendError(res, 500, "api_error", safeMessage(err));
          else res.end();
        });
      });
      created.requestTimeout = 0;
      created.headersTimeout = 120_000;
      created.keepAliveTimeout = 75_000;
      created.once("error", reject);
      created.listen(port, "127.0.0.1", () => {
        server = created;
        opts.onListening?.(created);
        created.on("error", (err) => opts.log.write({ event: "router-listener-error", session: state.sessionId, message: errorText(err) }));
        const bound = (created.address() as AddressInfo).port;
        // Whatever port this listener was asked for, the one it got is the session's: a listener
        // that goes away comes back on that same port, never on a new one.
        created.removeAllListeners("close");
        created.on("close", () => {
          if (server === created) server = null;
          if (closing) return;
          setTimeout(() => {
            if (closing) return;
            listen(bound)
              .then((again) => {
                state.port = again;
                state.baseUrl = `http://127.0.0.1:${again}`;
                persist();
                opts.log.write({ event: "router-rebound", session: state.sessionId, port: again });
              })
              .catch((err) => opts.log.write({ event: "router-rebind-failed", session: state.sessionId, message: errorText(err) }));
          }, 50);
        });
        resolve(bound);
      });
      created.on("close", () => {
        if (server === created) server = null;
        if (closing) return;
        // The listener went away under a live session: take the same port back.
        setTimeout(() => {
          if (closing) return;
          listen(port)
            .then((bound) => {
              state.port = bound;
              persist();
              opts.log.write({ event: "router-rebound", session: state.sessionId, port: bound });
            })
            .catch((err) => opts.log.write({ event: "router-rebind-failed", session: state.sessionId, message: errorText(err) }));
        }, 50);
      });
    });

  /**
   * Claude Code sends the same model string on every request. So:
   *   - a model string that changed since the last request is the harness choosing (its own
   *     `/model`, a tier mapping): it is honored and becomes the session's choice;
   *   - an unchanged model string is only the launch default: the session's choice routes,
   *     which is what `/models` and `flaude-admin use` change.
   */
  function pickTarget(requested: string): Target {
    if (requested && requested !== state.lastRequestedModel) {
      const changed = resolveModel(opts.registry, requested);
      if (changed) {
        state.activeModel = changed.model.id;
        state.lastRequestedModel = requested;
        return changed;
      }
    }
    state.lastRequestedModel = requested || state.lastRequestedModel;
    const active = state.activeModel ? resolveModel(opts.registry, state.activeModel) : null;
    if (active) return active;
    const byRequest = resolveModel(opts.registry, requested);
    if (byRequest) return byRequest;
    const chained = opts.registry.chain.map((id) => resolveModel(opts.registry, id)).find(Boolean);
    if (chained) return chained;
    const first = opts.registry.models[0] ? resolveModel(opts.registry, opts.registry.models[0].id) : null;
    if (!first) throw new SafeError("no models are registered with FLAUDE; add one with: flaude-admin add");
    return first;
  }

  /** Send the request upstream and hand back the response once its status is known. */
  function openUpstream(
    target: Target,
    search: string,
    body: unknown,
    stream: boolean,
    clientHeaders: http.IncomingHttpHeaders,
    clientRes: http.ServerResponse,
  ): Promise<http.IncomingMessage> {
    return opts.credentials.tokenFor(target.provider).then(
      (credential) =>
        new Promise<http.IncomingMessage>((resolve, reject) => {
          const url = upstreamUrl(target, search);
          const transport = url.protocol === "https:" ? https : http;
          const timer = setTimeout(() => {
            upstream.destroy(Object.assign(new Error("first byte timeout"), { code: "ETIMEDOUT" }));
          }, firstByteMs(target));
          const upstream = transport.request(
            url,
            { method: "POST", headers: upstreamHeaders(target, stream, clientHeaders, credential) },
            (response) => {
              clearTimeout(timer);
              resolve(response);
            },
          );
          upstream.on("error", (err) => {
            clearTimeout(timer);
            reject(new SafeError(`provider '${target.provider.id}' is unreachable (${(err as { code?: string }).code || "error"})`));
          });
          clientRes.on("close", () => {
            if (!clientRes.writableEnded) upstream.destroy();
          });
          upstream.end(JSON.stringify(body));
        }),
    );
  }

  const NUDGE =
    "[FLAUDE] Your previous reply to this conversation came back empty. Answer the user's latest message in one or two sentences, or call a tool. Never reply with nothing.";

  /** Add the nudge to the system prompt of one request only. */
  function withNudge(body: any): any {
    if (typeof body.system === "string") return { ...body, system: `${body.system}\n\n${NUDGE}` };
    if (Array.isArray(body.system)) return { ...body, system: [...body.system, { type: "text", text: NUDGE }] };
    return { ...body, system: [{ type: "text", text: NUDGE }] };
  }

  function hasContent(content: unknown): boolean {
    return (
      Array.isArray(content) &&
      content.some((b: any) => b?.type === "tool_use" || (b?.type === "text" && String(b.text ?? "").trim().length > 0))
    );
  }

  /** Whether an Anthropic event stream has carried anything the user would see or run yet. */
  function streamHasContent(text: string): boolean {
    for (const frame of text.split("\n\n")) {
      const data = (/^data: (.*)$/m.exec(frame) || [])[1];
      if (!data) continue;
      let event: any;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      const block = event?.content_block;
      if (event?.type === "content_block_start" && (block?.type === "tool_use" || block?.type === "server_tool_use")) return true;
      const delta = event?.delta;
      if (event?.type === "content_block_delta" && ((delta?.type === "text_delta" && String(delta.text ?? "").trim().length > 0) || delta?.type === "input_json_delta")) return true;
    }
    return false;
  }

  /** A valid, explicitly empty reply, so a client is never left waiting. */
  function finishEmpty(res: http.ServerResponse, stream: boolean, model: string, usage: Usage | null): void {
    const u = usage || { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const message = { id: "msg_flaude_empty", type: "message", role: "assistant", model, content: [] as unknown[], stop_reason: "end_turn", stop_sequence: null };
    if (!stream) {
      sendJson(res, 200, { ...message, content: [{ type: "text", text: "" }], usage: u });
      return;
    }
    const frame = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.end(
      frame("message_start", { type: "message_start", message: { ...message, stop_reason: null, usage: { ...u, output_tokens: 1 } } }) +
        frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
        frame("content_block_stop", { type: "content_block_stop", index: 0 }) +
        frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: u.output_tokens } }) +
        frame("message_stop", { type: "message_stop" }),
    );
  }

  /**
   * Copy one upstream response to the client, translating when the provider is not
   * Anthropic-shaped. Nothing is written to the client until the vendor has produced content,
   * so a reply that comes back empty can be re-asked before the session ever sees it.
   */
  function pipe(
    up: http.IncomingMessage,
    res: http.ServerResponse,
    target: Target,
    tools: any[],
    stream: boolean,
    requested: string,
    estimateIn: number,
    counter: RepairCounter,
  ): Promise<RelayOutcome> {
    return new Promise((resolve) => {
      const status = up.statusCode || 502;
      let usage: Usage | null = null;
      const anthropic = target.provider.protocol === "anthropic";
      // A reply the vendor never finished is an error, never a completed turn (R117).
      const earlyEnd = (): string => `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: `provider '${target.provider.id}' ended its reply early; the request will be retried` } })}\n\n`;
      const tapState = new SseTap();
      let convert: OpenAIStreamToAnthropic | null = null;
      let finished = false;
      let wrote = false;
      // Registered first, so a normal end is recorded before the socket's close is seen.
      up.on("end", () => {
        finished = true;
      });
      const begin = (): void => {
        if (res.headersSent) return;
        res.writeHead(status, { "content-type": stream ? "text/event-stream" : "application/json", ...(stream ? { "cache-control": "no-cache" } : {}) });
      };
      const write = (text: string): void => {
        if (!text) return;
        begin();
        wrote = true;
        res.write(text);
      };
      // Events are held until one carries something visible or runnable. A reply that is only
      // whitespace is as empty as no reply at all.
      let gateOpen = false;
      const heldEvents: string[] = [];
      const emit = (text: string): void => {
        if (!text) return;
        if (gateOpen) {
          write(text);
          return;
        }
        heldEvents.push(text);
        if (streamHasContent(heldEvents.join(""))) {
          gateOpen = true;
          for (const item of heldEvents) write(item);
          heldEvents.length = 0;
        }
      };
      const premature = (): void => {
        if (finished) return;
        finished = true;
        if (!res.writableEnded) {
          if (!wrote) sendError(res, 502, "api_error", EARLY);
          else if (anthropic) {
            if (!tapState.sawStop) res.write(earlyEnd());
          } else if (convert) {
            for (const event of convert.prematureEnd(EARLY)) res.write(event);
          }
          res.end();
        }
        resolve({ status: 502, usage: null });
      };
      up.on("error", premature);
      up.on("aborted", premature);
      up.on("close", () => {
        if (!finished) premature();
      });

      if (status >= 400) {
        void collect(up, MAX_ERROR_BODY).then((text) => {
          finished = true;
          if (anthropic) {
            const body = text || JSON.stringify({ type: "error", error: { type: "api_error", message: `HTTP ${status}` } });
            res.writeHead(status, { "content-type": String(up.headers["content-type"] || "application/json") });
            res.end(redactText(body));
          } else {
            const mapped = mapOpenAIError(status, safeJson(text));
            sendError(res, mapped.status, mapped.type, `${target.provider.id}: ${mapped.message}`);
          }
          resolve({ status, usage: null });
        });
        return;
      }

      if (anthropic) {
        if (stream) {
          const tap = tapState;
          up.setEncoding("utf8");
          up.on("data", (chunk: string) => {
            tap.feed(chunk);
            emit(chunk);
          });
          up.on("end", () => {
            finished = true;
            if (!gateOpen) {
              if (tap.sawStop) resolve({ status, usage: tap.usage, empty: true });
              else {
                sendError(res, 502, "api_error", EARLY);
                resolve({ status: 502, usage: tap.usage });
              }
              return;
            }
            if (!tap.sawStop) write(earlyEnd());
            res.end();
            resolve({ status, usage: tap.usage });
          });
        } else {
          void collect(up, MAX_BODY).then((text) => {
            finished = true;
            let parsed: any = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            if (parsed && !hasContent(parsed.content)) {
              resolve({ status, usage: usageFromAnthropic(parsed), empty: true });
              return;
            }
            res.writeHead(status, { "content-type": String(up.headers["content-type"] || "application/json") });
            res.end(text);
            resolve({ status, usage: parsed ? usageFromAnthropic(parsed) : null });
          });
        }
        return;
      }

      const schemas = toolSchemas(tools);
      const responsesApi = target.provider.protocol === "openai" && learned.get(target.model.id)?.api === "responses";
      if (stream) {
        const converter = new OpenAIStreamToAnthropic(requested, estimateIn, schemas, counter, (u) => {
          usage = u;
        });
        convert = converter;
        const feed = (frame: string): void => {
          for (const event of converter.push(frame)) emit(event);
        };
        const adapter = responsesApi ? new ResponsesStreamAdapter() : null;
        let pending = "";
        const ingest = (chunk: string): void => {
          if (adapter) {
            for (const frame of adapter.push(chunk)) feed(frame);
            return;
          }
          if (target.provider.protocol !== "ollama") {
            feed(chunk);
            return;
          }
          pending += chunk;
          for (;;) {
            const nl = pending.indexOf("\n");
            if (nl < 0) break;
            const frame = ollamaLineToFrame(pending.slice(0, nl));
            pending = pending.slice(nl + 1);
            if (frame) feed(frame);
          }
        };
        up.setEncoding("utf8");
        up.on("data", ingest);
        up.on("end", () => {
          finished = true;
          if (adapter) {
            for (const frame of adapter.end()) feed(frame);
          } else if (target.provider.protocol === "ollama" && pending.trim()) {
            ingest(pending + "\n");
          }
          if (!converter.complete) {
            if (gateOpen) for (const event of converter.prematureEnd(EARLY)) res.write(event);
            else sendError(res, 502, "api_error", EARLY);
            res.end();
            resolve({ status: 502, usage: null });
            return;
          }
          for (const event of converter.end()) emit(event);
          if (!gateOpen) {
            // Only bookkeeping events came out of the vendor: no text, no tool call.
            resolve({ status, usage, empty: true });
            return;
          }
          res.end();
          resolve({ status, usage });
        });
        return;
      }
      void collect(up, MAX_BODY).then((text) => {
        finished = true;
        let payload: any;
        try {
          payload = JSON.parse(text);
        } catch {
          sendError(res, 502, "api_error", `provider '${target.provider.id}' returned a response that is not JSON`);
          resolve({ status: 502, usage: null });
          return;
        }
        if (target.provider.protocol === "ollama" && payload && payload.error) {
          sendError(res, 502, "api_error", `${target.provider.id}: ${String(payload.error).slice(0, 400)}`);
          resolve({ status: 502, usage: null });
          return;
        }
        const { message, usage: real } = openAIResponseToAnthropic(
          target.provider.protocol === "ollama" ? ollamaResponseToOpenAI(payload) : responsesApi ? responsesResponseToChat(payload) : payload,
          requested,
          schemas,
          counter,
        );
        if (!hasContent(message.content)) {
          resolve({ status, usage: real, empty: true });
          return;
        }
        sendJson(res, 200, message);
        resolve({ status, usage: real });
      });
    });
  }

  interface Prepared {
    body: any;
    tools: any[];
    report: SanitizeReport;
    scan: { count: number; kinds: Record<string, number> };
    governor: { window: number | null; source: string; budget: number | null; estimated: number | null; trimmed: number; overflow: boolean };
  }

  /**
   * One read-only request to a vendor other than the one doing the work: a second opinion, never
   * the working vendor judging or reading for itself.
   */
  async function askAnother(
    input: { system: string; prompt: string; exclude?: string[]; maxTokens?: number; event: string; noneAvailable: string },
    req: http.IncomingMessage,
  ): Promise<{ ok: true; provider: string; model: string; text: string; usage: unknown } | { ok: false; provider?: string; model?: string; error: string }> {
    const started = Date.now();
    const exclude = new Set([...(input.exclude || []), state.lastProvider || ""].filter(Boolean));
    const rank = (grade?: string | null): number => (grade === "A" ? 0 : grade === "B" ? 1 : grade === "C" ? 2 : 3);
    const order = new Map(opts.registry.chain.map((id, index) => [id, index]));
    // The best grade first; then a cloud model before a local one, which is slower at reading and
    // more easily led from the agreed line; then the order of the chain, then the registry's own.
    const candidates = opts.registry.models
      .map((m, index) => ({ model: m, target: resolveModel(opts.registry, m.id), index }))
      .filter((c) => c.target && !exclude.has(c.target.provider.id) && opts.credentials.available(c.target.provider).ok && !circuitOpen(c.target.provider.id))
      .sort(
        (a, b) =>
          rank(a.model.grade) - rank(b.model.grade) ||
          Number(!!a.model.local) - Number(!!b.model.local) ||
          (order.get(a.model.id) ?? Infinity) - (order.get(b.model.id) ?? Infinity) ||
          a.index - b.index,
      );
    if (!candidates.length) return { ok: false, error: input.noneAvailable };
    const target = candidates[0].target!;
    const log = (extra: Record<string, unknown>): void => {
      // The shape of a reply is logged, never its text: it holds the project's own records.
      const shape = typeof extra.text === "string" ? (/^ANSWERED\b/.test(String(extra.text).trim()) ? "answered" : /^OPEN\b/.test(String(extra.text).trim()) ? "open" : "other") : undefined;
      const { text: _text, ...rest } = extra;
      opts.log.write({ event: input.event, session: state.sessionId, provider: target.provider.id, model: target.model.id, latencyMs: Date.now() - started, ...(shape ? { shape } : {}), ...rest });
    };
    try {
      const sink = makeSink();
      const ask = { model: target.model.id, max_tokens: (input.maxTokens ?? 0) > 0 ? (input.maxTokens as number) : 2000, system: input.system, messages: [{ role: "user", content: input.prompt }] };
      const ready = prepare(ask, target, true, false);
      const opened = await openCandidate(target, ready, ask, true, "", false, req, sink.response);
      if (!opened) return { ok: false, error: redactText(sink.text()).slice(0, 400) || "the second vendor refused the request" };
      const outcome = await pipe(opened.up, sink.response, target, ready.tools, false, target.model.id, estimateTokens(input.prompt), newRepairCounter());
      recordOutcome(target.provider.id, outcome.status < 400, outcome.status);
      let text = "";
      try {
        text = ((JSON.parse(sink.text()).content || []) as any[]).filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("");
      } catch {
        text = "";
      }
      log({ status: outcome.status, usage: outcome.usage, ...(input.event === "extract" ? { text } : {}) });
      if (outcome.status >= 400) return { ok: false, provider: target.provider.id, model: target.model.id, error: `the second vendor answered HTTP ${outcome.status}` };
      if (!text.trim()) return { ok: false, provider: target.provider.id, model: target.model.id, error: "the second vendor returned an empty reply" };
      return { ok: true, provider: target.provider.id, model: target.model.id, text, usage: outcome.usage };
    } catch (err) {
      log({ error: safeMessage(err) });
      return { ok: false, provider: target.provider.id, model: target.model.id, error: safeMessage(err) };
    }
  }

  /**
   * The outbound firewall (R139) scans what the conversation carries — message text, tool
   * inputs, tool results — and leaves the system prompt and tool definitions as the harness
   * wrote them. Those are static harness content; a match there would only corrupt them.
   */
  function prepare(body: any, target: Target, switched: boolean, steward: boolean = true): Prepared {
    const stripThinking = target.provider.protocol !== "anthropic" || switched;
    const { body: clean, report } = sanitizeAnthropicMessages(body, { stripThinking });
    // FLAUDE's registry id routes; the vendor's own model name travels.
    clean.model = target.model.upstream;
    // Steward Core (R131): keep the user's own words, and pin them back when the request has lost
    // any. A request the router makes itself (verification) is not the user speaking.
    // A measurement (certification) is judged on each probe's own words: no contract, no identity note.
    const session = steward && opts.measure !== true;
    const texts = session ? userTexts(clean) : [];
    const fresh = session ? observeGoal(goal, texts) : 0;
    if (fresh) {
      try {
        writeJsonAtomic(goalFile, goal);
      } catch {
        /* the goal record is rebuilt from the next request */
      }
      opts.log.write({ event: "goal", session: state.sessionId, added: fresh, messages: 1 + goal.rest.length });
    }
    // The harness interface calls itself Claude whatever the vendor; each model is told what it is,
    // so it can say so accurately. Constant per vendor and model, so prompt caching is unaffected.
    if (session) {
      appendSystem(clean, `FLAUDE session note: this conversation runs in FLAUDE, a vendor-agnostic harness. The model generating your replies is "${target.model.upstream}", served by the provider "${target.provider.name}". If asked which model or company you are, answer with this, accurately.`);
    }
    if (session && goal.first && (contractPinned || needsContract(goal, texts, switched))) {
      contractPinned = true;
      // The user's words, then what they have decided and what is still open (R131).
      const tail = contractTail(
        ledger.slice(-12).map((entry) => ({ question: entry.question, answer: entry.answer })),
        openRows(),
      );
      appendSystem(clean, tail ? `${contractText(goal)}\n\n${tail}` : contractText(goal));
      report.contract = true;
    }
    if (target.provider.protocol === "anthropic" && learned.get(target.model.id)?.thinkingBlocks) addThinkingPlaceholders(clean);
    const scan = firewall.redactJson(clean.messages);
    clean.messages = scan.value;
    // The governor sends a smaller view when the session has outgrown this model's window (R123).
    const window = governor.windowFor(target.model, target.provider);
    const fit = window.tokens ? governor.fit(clean, window.tokens, body.max_tokens) : null;
    const base = {
      tools: clean.tools || [],
      report,
      scan: { count: scan.count, kinds: scan.kinds },
      governor: { window: window.tokens, source: window.source, budget: fit?.budget ?? null, estimated: fit?.estimated ?? null, trimmed: fit?.trimmed ?? 0, overflow: fit?.overflow ?? false },
    };
    if (target.provider.protocol === "anthropic") return { body: clean, ...base };
    const { request } = anthropicToOpenAI(clean, target.model.upstream, {
      includeUsage: target.provider.protocol === "openai",
      maxTokensField: learned.get(target.model.id)?.maxTokensField,
    });
    const payload =
      target.provider.protocol === "ollama"
        ? toOllamaChat(request, target.provider.options)
        : target.provider.protocol === "openai" && learned.get(target.model.id)?.api === "responses"
          ? chatToResponses(request)
          : request;
    return { body: payload, ...base };
  }

  // ---- Continuity Plane (R115–R119) ----
  interface Health {
    requests: number;
    errors: number;
    consecutiveErrors: number;
    openedAt: number;
    lastStatus: number | null;
    lastErrorAt: string | null;
  }
  const CIRCUIT_THRESHOLD = 3;
  const CIRCUIT_COOL_MS = 60_000;
  const FAILOVER_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
  const health = new Map<string, Health>();

  function healthOf(providerId: string): Health {
    let entry = health.get(providerId);
    if (!entry) {
      entry = { requests: 0, errors: 0, consecutiveErrors: 0, openedAt: 0, lastStatus: null, lastErrorAt: null };
      health.set(providerId, entry);
    }
    return entry;
  }

  function circuitOpen(providerId: string): boolean {
    const entry = health.get(providerId);
    return !!entry && entry.consecutiveErrors >= CIRCUIT_THRESHOLD && Date.now() - entry.openedAt < CIRCUIT_COOL_MS;
  }

  function recordOutcome(providerId: string, ok: boolean, status: number | null): void {
    const entry = healthOf(providerId);
    entry.requests++;
    entry.lastStatus = status;
    if (ok) {
      entry.consecutiveErrors = 0;
      return;
    }
    entry.errors++;
    entry.consecutiveErrors++;
    entry.lastErrorAt = new Date().toISOString();
    if (entry.consecutiveErrors === CIRCUIT_THRESHOLD) {
      entry.openedAt = Date.now();
      opts.log.write({ event: "circuit-open", session: state.sessionId, provider: providerId, coolMs: CIRCUIT_COOL_MS });
    }
  }

  /** The rest of the chain, in the user's order: open circuits and missing credentials are skipped. */
  function failoverCandidates(current: Target): Target[] {
    const ids = opts.registry.chain.length ? opts.registry.chain : opts.registry.models.map((m) => m.id);
    const start = ids.indexOf(current.model.id);
    const ordered = start >= 0 ? [...ids.slice(start + 1), ...ids.slice(0, start)] : ids;
    const seen = new Set<string>([current.model.id]);
    const out: Target[] = [];
    for (const id of ordered) {
      if (seen.has(id)) continue;
      seen.add(id);
      const candidate = resolveModel(opts.registry, id);
      if (!candidate || circuitOpen(candidate.provider.id) || !opts.credentials.available(candidate.provider).ok) continue;
      if (nearest(refreshResidency(), candidate, [candidate]).refused) continue;
      out.push(candidate);
    }
    return out;
  }

  /**
   * A local model this session started is stopped once the session routes elsewhere (R144), so
   * its memory is not held by a model nobody is talking to. Never a server another session uses.
   */
  function retireUnusedLocalServers(active: Target): void {
    if (!opts.stateDir) return;
    try {
      const mine = listLocalServers({ stateDir: opts.stateDir }).filter(
        (server) => server.sessions.some((s) => s.sessionId === state.sessionId) && `local-${server.slug}` !== active.provider.id,
      );
      for (const server of mine) {
        opts.log.write({ event: "local-server-retired", session: state.sessionId, slug: server.slug, port: server.port });
        void stopLocalServer({ entryId: server.entryId, sessionId: state.sessionId }, { stateDir: opts.stateDir, registryFile: opts.registryFile });
      }
    } catch {
      /* retiring is housekeeping; it must not touch the request */
    }
  }

  function remember(modelId: string, patch: Learned): void {
    learned.set(modelId, { ...(learned.get(modelId) || {}), ...patch });
    try {
      writeJsonAtomic(learnedFile, Object.fromEntries(learned));
    } catch (err) {
      opts.log.write({ event: "learned-write-failed", session: state.sessionId, message: errorText(err) });
    }
  }

  /** A local model loads gigabytes before its first byte; a cloud vendor that stays silent is down. */
  function firstByteMs(target: Target): number {
    const custom = Number(target.provider.options?.firstByteMs);
    if (Number.isFinite(custom) && custom > 0) return custom;
    return target.provider.local ? 600_000 : 120_000;
  }

  /** Open upstream for one candidate, learning what the vendor needs and refreshing a lease once. */
  async function openCandidate(
    target: Target,
    ready: Prepared,
    original: any,
    switched: boolean,
    search: string,
    stream: boolean,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<{ up: http.IncomingMessage; body: any } | null> {
    let body = ready.body;
    let up = await openUpstream(target, search, body, stream, req.headers, res);
    // A rejected lease gets one fresh lease before the failure reaches the session (R116).
    if ((up.statusCode === 401 || up.statusCode === 403) && target.provider.auth.type === "broker") {
      await collect(up, 64 * 1024).catch(() => "");
      opts.credentials.invalidate(target.provider.id);
      opts.log.write({ event: "lease-refresh", session: state.sessionId, provider: target.provider.id, status: up.statusCode });
      up = await openUpstream(target, search, body, stream, req.headers, res);
    }
    // Vendors teach FLAUDE their surface once per model: which token field, which API.
    for (let attempt = 0; up.statusCode === 400 && attempt < 2; attempt++) {
      const text = await collect(up, MAX_ERROR_BODY).catch(() => "");
      const info = learned.get(target.model.id) || {};
      let capability: string | null = null;
      let patch: Learned = {};
      if (target.provider.protocol === "anthropic" && !info.thinkingBlocks && /thinking/i.test(text) && /passed back|must be|requires?/i.test(text)) {
        patch = { thinkingBlocks: true };
        capability = "thinking-blocks";
      } else if (target.provider.protocol === "openai" && !info.maxTokensField && /max_completion_tokens/.test(text)) {
        patch = { maxTokensField: "max_completion_tokens" };
        capability = "max_completion_tokens";
      } else if (target.provider.protocol === "openai" && info.api !== "responses" && /\/v1\/responses|responses api/i.test(text)) {
        patch = { api: "responses" };
        capability = "responses";
      }
      if (!capability) {
        const mapped = mapOpenAIError(400, safeJson(text));
        sendError(res, mapped.status, mapped.type, `${target.provider.id}: ${mapped.message}`);
        opts.log.write({
          event: "request",
          session: state.sessionId,
          requestedModel: String(original?.model ?? ""),
          provider: target.provider.id,
          model: target.model.id,
          protocol: target.provider.protocol,
          stream,
          outcome: "error",
          status: 400,
          error: mapped.message,
        });
        return null;
      }
      remember(target.model.id, patch);
      opts.log.write({ event: "capability-learned", session: state.sessionId, model: target.model.id, capability });
      body = prepare(original, target, switched).body;
      up = await openUpstream(target, search, body, stream, req.headers, res);
    }
    return { up, body };
  }

  async function messages(req: http.IncomingMessage, res: http.ServerResponse, search: string): Promise<void> {
    const started = Date.now();
    let body: any;
    try {
      body = JSON.parse((await readBody(req, MAX_BODY)).toString("utf8"));
    } catch (err) {
      if (!res.headersSent) sendError(res, 400, "invalid_request_error", err instanceof SyntaxError ? "request body is not valid JSON" : safeMessage(err));
      return;
    }
    const requested = typeof body?.model === "string" ? body.model : "";
    const stream = body?.stream === true;
    let target: Target;
    const activeBefore = state.activeModel;
    try {
      target = pickTarget(requested);
    } catch (err) {
      sendError(res, 500, "api_error", safeMessage(err));
      return;
    }
    if (state.activeModel !== activeBefore) retireUnusedLocalServers(target);
    let residencyNote: { refused: string; reason: string } | null = null;
    if (loadPolicy(opts.projectDir).policy) {
      const routed = withinResidency(target);
      if (routed.refused) {
        residencyNote = { refused: routed.refused.model.id, reason: routed.reason || "" };
        target = routed.target;
        opts.log.write({ event: "residency", session: state.sessionId, refused: residencyNote.refused, routedTo: target.model.id, reason: residencyNote.reason });
      }
    }
    const previousProvider = state.lastProvider;
    const switchedFor = (candidate: Target): boolean => previousProvider !== null && previousProvider !== candidate.provider.id;
    // Steward Core (R132): every question the model asked, with the answer the user gave.
    const asked = askAnswers(body);
    if (asked.length) {
      const merged = addLedger(
        ledger,
        asked.map((item) => ({ ...item, project: opts.projectDir })),
        "observed",
      );
      if (merged.added) {
        ledger = merged.entries;
        saveLedger(ledgerFile, ledger);
        ledgerLines(path.join(opts.stateDir || opts.sessionDir, "ledger.jsonl"), ledger.slice(-merged.added));
        opts.log.write({ event: "ledger", session: state.sessionId, added: merged.added, total: ledger.length });
      }
    }
    state.requests++;
    if (!state.activeModel) state.activeModel = target.model.id;
    persist();
    const counter = newRepairCounter();
    const messageCount = Array.isArray(body?.messages) ? body.messages.length : 0;
    const event = (chosen: Target, attempts: number): Record<string, unknown> => ({
      event: "request",
      session: state.sessionId,
      requestedModel: requested,
      provider: chosen.provider.id,
      model: chosen.model.id,
      protocol: chosen.provider.protocol,
      stream,
      switched: switchedFor(chosen),
      messages: messageCount,
      attempts,
      residency: residencyNote || undefined,
      failover: chosen.model.id !== target.model.id ? { from: target.model.id, to: chosen.model.id } : undefined,
    });

    const first = prepare(body, target, switchedFor(target));
    if (process.env.FLAUDE_DEBUG === "1") {
      try {
        fs.writeFileSync(path.join(opts.sessionDir, "last-request.json"), JSON.stringify(first.body, null, 1));
      } catch {
        /* debug capture only */
      }
    }
    // Try the chosen model, then the rest of the chain, until a vendor takes the request.
    // A vendor whose circuit is open is not tried until it cools.
    const primaryDown = circuitOpen(target.provider.id);
    const rest = failoverCandidates(target);
    const candidates = primaryDown ? rest : [target, ...rest];
    if (primaryDown && rest.length) {
      opts.log.write({ event: "failover", session: state.sessionId, from: target.model.id, to: rest[0].model.id, reason: "circuit-open" });
    }
    let chosen = rest[0] && candidates.length ? candidates[0] : target;
    let ready = first;
    let preparedBody: any = first.body;
    let up: http.IncomingMessage | null = null;
    let attempts = 0;
    let failure: { status: number | null; message: string } | null = null;
    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      attempts = index + 1;
      const candidateReady = index === 0 ? first : prepare(body, candidate, switchedFor(candidate));
      try {
        const opened = await openCandidate(candidate, candidateReady, body, switchedFor(candidate), search, stream, req, res);
        if (!opened) {
          state.errors++;
          persist();
          return;
        }
        if (FAILOVER_STATUSES.has(opened.up.statusCode || 0) && index < candidates.length - 1) {
          const status = opened.up.statusCode || 0;
          await collect(opened.up, 64 * 1024).catch(() => "");
          recordOutcome(candidate.provider.id, false, status);
          opts.log.write({ event: "failover", session: state.sessionId, from: candidate.model.id, to: candidates[index + 1].model.id, status });
          failure = { status, message: `${candidate.provider.id} answered HTTP ${status}` };
          continue;
        }
        up = opened.up;
        preparedBody = opened.body;
        chosen = candidate;
        ready = candidateReady;
        break;
      } catch (err) {
        recordOutcome(candidate.provider.id, false, null);
        failure = { status: null, message: safeMessage(err) };
        if (index < candidates.length - 1) {
          opts.log.write({ event: "failover", session: state.sessionId, from: candidate.model.id, to: candidates[index + 1].model.id, error: safeMessage(err) });
        }
      }
    }
    state.lastProvider = chosen.provider.id;
    state.lastModel = chosen.model.id;
    persist();
    if (!up) {
      state.errors++;
      persist();
      opts.log.write({ ...event(chosen, attempts), outcome: "error", latencyMs: Date.now() - started, error: failure?.message || "no provider answered" });
      if (!res.headersSent) sendError(res, 502, "api_error", failure?.message || "no provider answered");
      else res.end();
      return;
    }
    try {
      let estimateIn = estimateTokens(JSON.stringify(preparedBody.messages || preparedBody.input || []));
      let outcome = await pipe(up, res, chosen, ready.tools, stream, requested, estimateIn, counter);
      let emptyReasked = false;
      if (outcome.empty) {
        // A reply with nothing in it is re-asked once, invisibly to the session (R135).
        emptyReasked = true;
        opts.log.write({ event: "empty-reply", session: state.sessionId, provider: chosen.provider.id, model: chosen.model.id, action: "re-ask" });
        body = withNudge(body);
        preparedBody = prepare(body, chosen, switchedFor(chosen)).body;
        estimateIn = estimateTokens(JSON.stringify(preparedBody.messages || preparedBody.input || []));
        const again = await openCandidate(chosen, { body: preparedBody, tools: ready.tools, report: ready.report, scan: ready.scan, governor: ready.governor }, body, switchedFor(chosen), search, stream, req, res);
        if (!again) {
          state.errors++;
          persist();
          return;
        }
        outcome = await pipe(again.up, res, chosen, ready.tools, stream, requested, estimateIn, counter);
        if (outcome.empty) {
          finishEmpty(res, stream, requested, outcome.usage);
          opts.log.write({ event: "empty-reply", session: state.sessionId, provider: chosen.provider.id, model: chosen.model.id, action: "gave an empty reply twice" });
        }
      }
      recordOutcome(chosen.provider.id, outcome.status < 400, outcome.status);
      if (outcome.status >= 400) state.errors++;
      if (outcome.usage) state.lastUsage = outcome.usage;
      persist();
      opts.log.write({
        ...event(chosen, attempts),
        outcome: outcome.status >= 400 ? "error" : "ok",
        status: outcome.status,
        latencyMs: Date.now() - started,
        usage: outcome.usage,
        repairs: counter,
        redactions: ready.scan.count,
        redactionKinds: ready.scan.kinds,
        sanitize: ready.report,
        governor: ready.governor,
        emptyReasked: emptyReasked || undefined,
        cost: outcome.usage ? costOf(outcome.usage, chosen.provider.pricing) : undefined,
      });
      // The governor learns from what the vendor actually did (R121).
      if (outcome.usage) governor.observeSuccess(chosen.model, outcome.usage.input_tokens + outcome.usage.cache_read_input_tokens + outcome.usage.cache_creation_input_tokens);
      if (outcome.status === 400 && ready.governor.estimated) governor.observeOverflow(chosen.model, ready.governor.estimated);
    } catch (err) {
      recordOutcome(chosen.provider.id, false, null);
      state.errors++;
      persist();
      opts.log.write({ ...event(chosen, attempts), outcome: "error", latencyMs: Date.now() - started, error: safeMessage(err) });
      if (!res.headersSent) sendError(res, 502, "api_error", safeMessage(err));
      else res.end();
    }
  }

  async function control(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (!sameSecret(req.headers["x-flaude-control"], controlToken)) {
      sendJson(res, 403, { error: "invalid control token" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/flaude/status") {
      sendJson(res, 200, {
        ...state,
        models: opts.registry.models.map((m) => ({
          id: m.id,
          providerId: m.providerId,
          displayName: m.displayName || m.id,
          protocol: opts.registry.providers.find((p) => p.id === m.providerId)?.protocol,
          context: m.context,
          grade: m.grade ?? null,
          local: !!m.local,
          cloud: !!m.cloud,
          active: m.id === state.activeModel,
        })),
        providers: opts.registry.providers.map((p) => ({
          id: p.id,
          auth: opts.credentials.describe(p.auth),
          available: opts.credentials.available(p),
          health: { ...healthOf(p.id), circuitOpen: circuitOpen(p.id) },
        })),
        chain: opts.registry.chain,
        learned: Object.fromEntries(learned),
        windows: Object.fromEntries(opts.registry.models.map((m) => [m.id, governor.windowFor(m, opts.registry.providers.find((p) => p.id === m.providerId))])),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/use") {
      const raw = await readBody(req, 1_000_000);
      let payload: any = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        sendJson(res, 400, { error: "body is not JSON" });
        return;
      }
      const name = typeof payload.model === "string" ? payload.model : "";
      const target = resolveModel(opts.registry, name);
      if (!target) {
        sendJson(res, 404, { error: `unknown model '${redactText(name)}'`, models: opts.registry.models.map((m) => m.id) });
        return;
      }
      const from = state.activeModel;
      const routed = withinResidency(target);
      state.activeModel = routed.target.model.id;
      persist();
      retireUnusedLocalServers(routed.target);
      opts.log.write({
        event: "use",
        session: state.sessionId,
        from,
        to: routed.target.model.id,
        provider: routed.target.provider.id,
        refused: routed.refused?.model.id,
        reason: routed.reason,
      });
      if (routed.refused) {
        sendJson(res, 200, { ok: false, refused: routed.refused.model.id, reason: routed.reason, activeModel: state.activeModel, provider: routed.target.provider.id });
        return;
      }
      sendJson(res, 200, { ok: true, activeModel: state.activeModel, provider: target.provider.id });
      return;
    }
    if (req.method === "GET" && url.pathname === "/flaude/models") {
      const last = state.lastUsage ? state.lastUsage.input_tokens + state.lastUsage.cache_read_input_tokens + state.lastUsage.cache_creation_input_tokens : null;
      // Grades as they are on disk now: a re-certification in another process shows without a restart.
      const measured = freshGrades(opts.registryFile);
      sendJson(res, 200, {
        activeModel: state.activeModel,
        lastInputTokens: last,
        models: opts.registry.models.map((m) => {
          const window = governor.windowFor(m, opts.registry.providers.find((p) => p.id === m.providerId));
          const reprocessTokens = last;
          let fits: "yes" | "no" | "unknown";
          if (!window.tokens || last === null) fits = "unknown";
          else fits = last + Math.min(32000, Math.floor(window.tokens / 4)) <= window.tokens ? "yes" : "no";
          return {
            id: m.id,
            providerId: m.providerId,
            protocol: opts.registry.providers.find((p) => p.id === m.providerId)?.protocol,
            grade: measured.get(m.id)?.grade ?? m.grade ?? null,
            certifiedAt: measured.get(m.id)?.certifiedAt ?? (typeof m.certified?.certifiedAt === "string" ? m.certified.certifiedAt : null),
            local: !!m.local,
            cloud: !!m.cloud,
            active: m.id === state.activeModel,
            window: { tokens: window.tokens, source: window.source },
            preview: { reprocessTokens, fits },
          };
        }),
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/flaude/ledger") {
      sendJson(res, 200, { entries: ledger });
      return;
    }
    if (req.method === "GET" && url.pathname === "/flaude/goal") {
      sendJson(res, 200, { goal, ledger });
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/preanswer") {
      // The pre-answer pass (R134): what the project's records hold for a question. Passages, never a verdict.
      const raw = await readBody(req, 100_000);
      let payload: any = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        sendJson(res, 400, { error: "body is not JSON" });
        return;
      }
      const question = typeof payload?.question === "string" ? payload.question.trim() : "";
      if (!question) {
        sendJson(res, 400, { error: "a question is needed" });
        return;
      }
      // Passages given by the caller (the end-of-turn hook) are used as they are; otherwise the project is searched.
      const given = Array.isArray(payload.passages) ? payload.passages.filter((p: any) => p && typeof p.file === "string" && typeof p.text === "string").map((p: any) => ({ file: p.file, line: Number(p.line) || 0, text: String(p.text).slice(0, 500), score: 1 })) : null;
      const found = given ? { passages: given, searched: 0 } : lookupRecords(question, opts.projectDir);
      const wanted = new Set(terms(question));
      const named = opts.registry.models.some((m) => m.id.toLowerCase().split(/[^a-z0-9]+/).some((word) => word.length >= 3 && wanted.has(word)));
      const aboutModels = named || wanted.has("model") || wanted.has("models") || wanted.has("vendor") || wanted.has("provider");
      const environment: string[] = [];
      if (aboutModels) {
        environment.push(
          `registered models: ${opts.registry.models
            .map((m) => `${m.id} (${m.local ? "local" : m.cloud ? "cloud" : "-"}, grade ${m.grade || "-"}, window ${governor.windowFor(m, opts.registry.providers.find((p) => p.id === m.providerId)).tokens ?? "unknown"})`)
            .join("; ")}`,
        );
        environment.push(`this session's active model: ${state.activeModel || "(none)"}`);
      }
      // A second vendor reads the passages: when they answer the question, its answer is returned
      // to be applied. The working vendor never reads its own way past a question.
      let applied: { answer: string; file: string; line: number; provider: string; model: string } | null = null;
      let extractError: string | null = null;
      if (found.passages.length) {
        const second = await askAnother(
          {
            system: EXTRACT_SYSTEM,
            prompt: `Question: ${question}\n\nRecords:\n${found.passages.map((p) => `${p.file}:${p.line}  ${p.text}`).join("\n")}`,
            exclude: [String(payload.excludeProvider || "")],
            // Room for a reasoning model to think before it answers.
            maxTokens: 600,
            event: "extract",
            noneAvailable: "no second vendor is registered and available to read the records",
          },
          req,
        );
        if (second.ok) {
          const read = extractedAnswer(second.text);
          if (read) applied = { ...read, provider: second.provider, model: second.model };
          else extractError = "the second vendor left the question open";
        } else extractError = second.error;
      }
      opts.log.write({ event: "preanswer", session: state.sessionId, passages: found.passages.length, environment: environment.length, searched: found.searched, applied: !!applied });
      sendJson(res, 200, { question, passages: found.passages, environment, searched: found.searched, applied, extractError });
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/ledger") {
      const raw = await readBody(req, 1_000_000);
      let payload: any = {};
      try {
        payload = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        sendJson(res, 400, { error: "body is not JSON" });
        return;
      }
      if (typeof payload.question !== "string" || typeof payload.answer !== "string" || !payload.question.trim() || !payload.answer.trim()) {
        sendJson(res, 400, { error: "a ledger entry needs a question and an answer" });
        return;
      }
      const merged = addLedger(
        ledger,
        [{ question: payload.question, header: String(payload.header || payload.question.split(":")[0] || ""), answer: payload.answer, project: opts.projectDir }],
        payload.source === "record" ? "record" : "recorded",
      );
      ledger = merged.entries;
      saveLedger(ledgerFile, ledger);
      ledgerLines(path.join(opts.stateDir || opts.sessionDir, "ledger.jsonl"), ledger.slice(-merged.added || -1));
      sendJson(res, 200, { ok: true, entry: merged.entries[merged.entries.length - 1] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/discover") {
      const payload = await jsonBody(req, res);
      if (!payload) return;
      if (typeof payload.url !== "string" || !payload.url.trim()) {
        sendJson(res, 400, { error: "url is required" });
        return;
      }
      const result = await discover(payload.url, typeof payload.protocol === "string" ? payload.protocol : undefined, typeof payload.key === "string" ? payload.key : undefined);
      opts.log.write({ event: "discover", session: state.sessionId, ok: result.ok, protocol: result.protocol, models: result.models.length });
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/add") {
      const payload = await jsonBody(req, res);
      if (!payload) return;
      try {
        const result = registerProvider(opts.registry, {
          id: String(payload.id || ""),
          name: payload.name ? String(payload.name) : undefined,
          url: String(payload.url || ""),
          protocol: payload.protocol || "",
          models: Array.isArray(payload.models) ? payload.models.map(String) : [],
          auth: payload.auth === "key" || payload.auth === "broker" ? payload.auth : "none",
          key: typeof payload.key === "string" ? payload.key : undefined,
          brokerServer: payload.brokerServer ? String(payload.brokerServer) : undefined,
          consumerId: payload.consumerId ? String(payload.consumerId) : undefined,
          context: Number(payload.context) || null,
          numCtx: Number(payload.numCtx) || null,
          alias: payload.alias === undefined ? null : String(payload.alias) || null,
        });
        if (payload.auth === "key") {
          if (typeof payload.key !== "string" || !payload.key.trim()) throw new Error("a key is required for key authentication");
          if (!opts.paths || !opts.fingerprintFile) throw new Error("this session cannot store keys; run: flaude-admin key");
          storeKey({ secretsDir: opts.paths.secretsDir, fingerprintFile: opts.fingerprintFile }, result.provider.id, payload.key.trim(), firewall);
        }
        if (opts.registryFile) {
          const { saveRegistry: save } = await import("../core/registry");
          save(opts.registryFile, opts.registry);
        }
        state.activeModel = state.activeModel || result.models[0]?.id || null;
        persist();
        opts.log.write({ event: "provider-added", session: state.sessionId, provider: result.provider.id, models: result.models.map((m) => m.upstream), auth: result.provider.auth.type });
        sendJson(res, 200, { ok: true, provider: { id: result.provider.id, protocol: result.provider.protocol, auth: result.provider.auth.type }, models: result.models.map((m) => m.id), created: result.created });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? redactText(err.message) : "could not register the provider" });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/verify") {
      // One read-only request to a different vendor: the completion gate's second opinion (R135).
      const payload = await jsonBody(req, res);
      if (!payload) return;
      const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
      if (!prompt.trim()) {
        sendJson(res, 400, { ok: false, error: "prompt is required" });
        return;
      }
      const reply = await askAnother(
        {
          system: String(payload.system || ""),
          prompt,
          exclude: String(payload.excludeProvider || "").split(",").map((name) => name.trim()),
          maxTokens: Number(payload.maxTokens) > 0 ? Number(payload.maxTokens) : 2000,
          event: "verify",
          noneAvailable: "no second vendor is registered and available for verification",
        },
        req,
      );
      sendJson(res, 200, reply.ok ? { ...reply, ok: true } : { ok: false, provider: reply.provider ?? null, model: reply.model ?? null, error: reply.error });
      return;
    }
    // Certification can take minutes on a cold local model, so it runs as a job and is polled.
    if (req.method === "POST" && url.pathname === "/flaude/test") {
      const payload = await jsonBody(req, res);
      if (!payload) return;
      if (!opts.paths) {
        sendJson(res, 503, { ok: false, error: "certification is not available from this session; run: flaude-admin test <model>" });
        return;
      }
      const job = crypto.randomBytes(6).toString("hex");
      const paths = opts.paths;
      const entry: CertJob = { job, done: false, ok: false, startedAt: Date.now(), lines: [], grade: null, metrics: null, error: null };
      certJobs.set(job, entry);
      if (certJobs.size > 20) certJobs.delete(certJobs.keys().next().value as string);
      void (async () => {
        try {
          const { certify } = await import("../cli/certify");
          const report = await certify({ paths, registry: opts.registry, modelId: String(payload.model || "") });
          Object.assign(entry, { ok: true, grade: report.grade, lines: report.lines, metrics: report.metrics });
        } catch (err) {
          entry.error = err instanceof Error ? redactText(err.message) : "certification failed";
        } finally {
          entry.done = true;
          entry.finishedAt = Date.now();
          // The certified copy is the session's own registry object, mutated in place by certify.
          if (opts.registryFile) {
            try {
              const { saveRegistry: save } = await import("../core/registry");
              save(opts.registryFile, opts.registry);
            } catch {
              /* the grade is kept in memory for this session */
            }
          }
          persist();
        }
      })();
      sendJson(res, 200, { ok: true, job, done: false, startedAt: entry.startedAt });
      return;
    }
    if (req.method === "GET" && url.pathname === "/flaude/test") {
      const job = url.searchParams.get("job") || "";
      const entry = certJobs.get(job);
      if (!entry) {
        sendJson(res, 404, { ok: false, error: "no such certification job" });
        return;
      }
      sendJson(res, 200, { ...entry, elapsedMs: (entry.finishedAt || Date.now()) - entry.startedAt });
      return;
    }
    if (req.method === "POST" && url.pathname === "/flaude/stop") {
      sendJson(res, 200, { ok: true });
      closing = true;
      setImmediate(() => void handle.close());
      return;
    }
    sendJson(res, 404, { error: `no control route for ${req.method} ${url.pathname}` });
  }

  /** Read a JSON object from a control request; answers the client itself when it is not one. */
  async function jsonBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<any | null> {
    const raw = await readBody(req, 4_000_000);
    try {
      const parsed = JSON.parse(raw.toString("utf8") || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      return parsed;
    } catch {
      sendJson(res, 400, { error: "body is not a JSON object" });
      return null;
    }
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/flaude/")) return control(req, res, url);
    const auth = req.headers.authorization;
    const presented =
      typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7) : (req.headers["x-api-key"] as string | undefined) || "";
    if (!sameSecret(presented, sessionKey)) {
      sendError(res, 401, "authentication_error", "invalid FLAUDE session key");
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/models") {
      const data = opts.registry.models.map((m) => ({ type: "model", id: m.id, display_name: m.displayName || m.id, created_at: "2026-12-04T00:00:00Z" }));
      sendJson(res, 200, { data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
      const raw = await readBody(req, MAX_BODY);
      sendJson(res, 200, { input_tokens: estimateTokens(raw.toString("utf8")) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/messages") {
      await messages(req, res, url.search.slice(1));
      return;
    }
    sendError(res, 404, "not_found_error", `the FLAUDE router has no route for ${req.method} ${url.pathname}`);
  }

  const handle: RouterHandle = {
    get port() {
      return state.port;
    },
    get baseUrl() {
      return state.baseUrl;
    },
    sessionKey,
    controlToken,
    stateFile,
    state: () => ({ ...state }),
    isListening: (): boolean => !!server && server.listening,
    recover: async (): Promise<number> => {
      if (server && server.listening) return state.port;
      state.port = await listen(state.port);
      state.baseUrl = `http://127.0.0.1:${state.port}`;
      persist();
      return state.port;
    },
    close: () =>
      new Promise<void>((done) => {
        closing = true;
        const current = server;
        if (!current) return done();
        current.closeAllConnections?.();
        current.close(() => done());
      }),
  };

  return listen(0).then((port) => {
    state.port = port;
    state.baseUrl = `http://127.0.0.1:${port}`;
    persist();
    opts.log.write({ event: "router-start", session: state.sessionId, port, pid: process.pid, models: opts.registry.models.length });
    return handle;
  });
}

/** One certification started from the control API; polled until `done`. */
export interface CertJob {
  job: string;
  done: boolean;
  ok: boolean;
  startedAt: number;
  finishedAt?: number;
  lines: string[];
  grade: "A" | "B" | "C" | null;
  metrics: unknown;
  error: string | null;
}

export interface SessionFile extends SessionState {
  controlToken: string;
}

/** Each model's grade and when it was measured, read from the registry file rather than from memory. */
function freshGrades(file?: string): Map<string, { grade: Model["grade"]; certifiedAt: string | null }> {
  const out = new Map<string, { grade: Model["grade"]; certifiedAt: string | null }>();
  for (const m of readJson<Registry>(file || "", null)?.models ?? []) {
    if (!m?.id) continue;
    out.set(m.id, { grade: m.grade ?? null, certifiedAt: typeof m.certified?.certifiedAt === "string" ? m.certified.certifiedAt : null });
  }
  return out;
}

const EXTRACT_SYSTEM = [
  "You decide whether a project's own written records answer a question that an assistant is about to put to the user.",
  "Answer from the records only. Reply with exactly OPEN when they do not state the answer, or when the question asks for the user's own preference, approval, money or an irreversible step.",
  "Otherwise reply with one line and nothing else:",
  "ANSWERED <file>:<line> — <the answer, in one sentence, in the words of the record>",
].join("\n");
const EXTRACTED = /^ANSWERED\s+([^\s:]+):(\d+)\s*[—–-]\s*(.+)$/;

/** The answer a second vendor read in the records, or null. Anything but the one agreed line is no answer. */
export function extractedAnswer(text: string): { answer: string; file: string; line: number } | null {
  const match = EXTRACTED.exec(text.trim());
  if (!match || match[3].length > 400) return null;
  return { answer: match[3].trim(), file: match[1], line: Number(match[2]) };
}

/** Stands in for the client when the router makes a request of its own. */
function makeSink(): { response: http.ServerResponse; text: () => string } {
  const chunks: Buffer[] = [];
  const response: any = {
    headersSent: false,
    writableEnded: false,
    statusCode: 200,
    writeHead(status: number): http.ServerResponse {
      response.statusCode = status;
      response.headersSent = true;
      return response;
    },
    write(chunk: unknown): boolean {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk?: unknown): http.ServerResponse {
      if (chunk) response.write(chunk);
      response.writableEnded = true;
      return response;
    },
    on(): http.ServerResponse {
      return response;
    },
  };
  return { response, text: () => Buffer.concat(chunks).toString("utf8") };
}

/** Live routers on this machine, newest first. */
export function listSessions(sessionsDir: string): SessionFile[] {
  const out: SessionFile[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(sessionsDir);
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(sessionsDir, name, "router.json"), "utf8")) as SessionFile;
      if (!parsed || !parsed.pid || !parsed.port) continue;
      try {
        process.kill(parsed.pid, 0);
      } catch {
        continue;
      }
      out.push(parsed);
    } catch {
      /* not a session directory */
    }
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
}
