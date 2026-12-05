/**
 * Anthropic Messages ⇄ OpenAI chat completions (R109).
 * Anthropic-shaped providers never pass through here; they are relayed untouched.
 */
import crypto from "node:crypto";
import { newRepairCounter, parseToolArguments, RepairCounter } from "./repair";

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
}

export function emptyUsage(): Usage {
  return { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
}

const newId = (prefix: string): string => `${prefix}_${crypto.randomBytes(12).toString("hex")}`;

/** A deliberately cheap estimate, used until the vendor reports real usage. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function toolSchemas(tools: any): Map<string, any> {
  const map = new Map<string, any>();
  for (const t of Array.isArray(tools) ? tools : []) {
    if (t && typeof t.name === "string") map.set(t.name, t.input_schema || null);
  }
  return map;
}

type Block = Record<string, any>;

function blocksOf(content: any): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === "object");
  return [];
}

function systemText(system: any): string {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .map((b) => (typeof b === "string" ? b : b?.type === "text" ? String(b.text ?? "") : ""))
      .filter(Boolean)
      .join("\n\n");
  }
  return "";
}

function textOnly(blocks: Block[]): string {
  return blocks
    .map((b) => (b.type === "text" ? String(b.text ?? "") : ""))
    .filter(Boolean)
    .join("\n");
}

function toolResultText(content: any): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content
      .map((b) => {
        if (typeof b === "string") return b;
        if (b?.type === "text") return String(b.text ?? "");
        if (b?.type === "image") return "[image omitted]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return text || "(empty result)";
  }
  if (content && typeof content === "object") {
    if (content.type === "text") return String(content.text ?? "");
    if (content.type === "image") return "[image omitted]";
  }
  return "(empty result)";
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value ?? {});
    return text === undefined ? "{}" : text;
  } catch {
    return "{}";
  }
}

function mergeMessage(out: any[], msg: any): void {
  const last = out[out.length - 1];
  if (
    last &&
    last.role === msg.role &&
    (msg.role === "user" || msg.role === "assistant") &&
    !msg.tool_calls &&
    !last.tool_calls &&
    typeof last.content === "string" &&
    typeof msg.content === "string"
  ) {
    last.content = [last.content, msg.content].filter(Boolean).join("\n\n");
    return;
  }
  out.push(msg);
}

function mapToolChoice(choice: any): any {
  if (!choice || typeof choice !== "object") return undefined;
  if (choice.type === "auto") return "auto";
  if (choice.type === "none") return "none";
  if (choice.type === "any") return "required";
  if (choice.type === "tool" && choice.name) return { type: "function", function: { name: choice.name } };
  return undefined;
}

export interface TranslateReport {
  droppedThinking: number;
  droppedImages: number;
  droppedTools: number;
}

export function anthropicToOpenAI(
  body: any,
  upstreamModel: string,
  opts: { includeUsage: boolean; maxTokensField?: "max_tokens" | "max_completion_tokens" },
): { request: any; report: TranslateReport } {
  const report: TranslateReport = { droppedThinking: 0, droppedImages: 0, droppedTools: 0 };
  const out: any[] = [];
  const sys = systemText(body.system);
  if (sys) out.push({ role: "system", content: sys });

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg) continue;
    const blocks = blocksOf(msg.content);
    if (msg.role === "assistant") {
      let text = "";
      const toolCalls: any[] = [];
      for (const b of blocks) {
        if (b.type === "text") text += (text ? "\n" : "") + String(b.text ?? "");
        else if (b.type === "tool_use") {
          toolCalls.push({
            id: b.id || newId("call"),
            type: "function",
            function: { name: b.name, arguments: safeStringify(b.input) },
          });
        } else if (b.type === "thinking" || b.type === "redacted_thinking") {
          report.droppedThinking++;
        }
      }
      const converted: any = { role: "assistant", content: text };
      if (toolCalls.length) converted.tool_calls = toolCalls;
      if (!text && !toolCalls.length) continue;
      mergeMessage(out, converted);
      continue;
    }
    const parts: any[] = [];
    for (const b of blocks) {
      if (b.type === "text") {
        if (String(b.text ?? "").length) parts.push({ type: "text", text: String(b.text) });
      } else if (b.type === "tool_result") {
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: toolResultText(b.content) });
      } else if (b.type === "image") {
        const src = b.source || {};
        if (src.type === "base64" && src.data) {
          parts.push({ type: "image_url", image_url: { url: `data:${src.media_type || "image/png"};base64,${src.data}` } });
        } else if (src.type === "url" && src.url) {
          parts.push({ type: "image_url", image_url: { url: src.url } });
        } else {
          report.droppedImages++;
        }
      } else if (b.type === "document") {
        const doc = blocksOf(b.content || b.source?.content);
        const text = textOnly(doc);
        if (text) parts.push({ type: "text", text });
      }
    }
    if (parts.length) {
      mergeMessage(out, {
        role: "user",
        content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts,
      });
    }
  }

  const tools: any[] = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (!t || typeof t.name !== "string") {
      if (t) report.droppedTools++;
      continue;
    }
    tools.push({
      type: "function",
      function: {
        name: t.name,
        description: String(t.description ?? ""),
        parameters:
          t.input_schema && typeof t.input_schema === "object" && Object.keys(t.input_schema).length
            ? t.input_schema
            : { type: "object", properties: {}, additionalProperties: true },
      },
    });
  }

  const request: any = { model: upstreamModel, messages: out, stream: body.stream === true };
  if (tools.length) {
    request.tools = tools;
    const choice = mapToolChoice(body.tool_choice);
    if (choice !== undefined) request.tool_choice = choice;
  }
  if (typeof body.max_tokens === "number" && body.max_tokens > 0) request[opts.maxTokensField || "max_tokens"] = body.max_tokens;
  if (typeof body.temperature === "number") request.temperature = body.temperature;
  if (typeof body.top_p === "number") request.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) request.stop = body.stop_sequences;
  if (request.stream && opts.includeUsage) request.stream_options = { include_usage: true };
  return { request, report };
}

function mapStop(finish: string | null | undefined, anyTool: boolean): string {
  switch (finish) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    default:
      return anyTool ? "tool_use" : "end_turn";
  }
}

const num = (value: unknown, fallback: number): number => {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback;
};

function usageFrom(raw: any, estimateIn: number, estimateOut: number): Usage {
  return {
    input_tokens: num(raw?.prompt_tokens, estimateIn),
    output_tokens: num(raw?.completion_tokens, estimateOut),
    cache_read_input_tokens: num(raw?.prompt_tokens_details?.cached_tokens, 0),
    cache_creation_input_tokens: 0,
  };
}

interface ThinkPieces {
  thinking: string;
  text: string;
}

/**
 * llama.cpp, vLLM and Ollama's OpenAI path put a reasoning model's thinking inside the content,
 * between <think> and </think>. It is recognised only where it opens the content, and it is
 * returned apart from the answer.
 */
export function splitThink(text: string): ThinkPieces {
  const start = text.length - text.trimStart().length;
  if (!text.slice(start).startsWith("<think>")) return { thinking: "", text };
  const close = text.indexOf("</think>", start + 7);
  if (close < 0) return { thinking: text.slice(start + 7).trim(), text: "" };
  return { thinking: text.slice(start + 7, close).trim(), text: text.slice(close + 8).replace(/^\s+/, "") };
}

export interface ThinkPiece {
  kind: "thinking" | "text";
  text: string;
}

/** `splitThink` for a stream: content pieces go in, thinking and text come out, as they arrive. */
export class ThinkSplitter {
  private pending = "";
  private inThinking = false;
  private settled = false;
  /** Set once a think block opened: the answer's own leading whitespace is then not sent. */
  private afterThink = false;
  private lead = "";

  push(delta: string): ThinkPiece[] {
    this.pending += delta;
    const out: ThinkPiece[] = [];
    if (!this.inThinking && !this.settled) {
      // Nothing is released until the opening tag is whole, or can no longer be.
      const head = this.pending.trimStart();
      if (head.length < 7 && "<think>".startsWith(head)) return out;
      if (head.startsWith("<think>")) {
        this.inThinking = true;
        this.afterThink = true;
        this.pending = this.pending.slice(this.pending.indexOf("<think>") + 7);
      } else {
        this.settled = true;
        return this.text(this.pending);
      }
    }
    if (!this.inThinking) return this.text(this.pending);
    const close = this.pending.indexOf("</think>");
    if (close >= 0) {
      if (close > 0) out.push({ kind: "thinking", text: this.pending.slice(0, close) });
      this.inThinking = false;
      this.settled = true;
      const rest = this.pending.slice(close + 8);
      this.pending = "";
      out.push(...this.text(rest));
      return out;
    }
    // The end of what is held could be the start of the closing tag: it waits for the next piece.
    let hold = Math.min(this.pending.length, 8);
    while (hold > 0 && !"</think>".startsWith(this.pending.slice(this.pending.length - hold))) hold--;
    const emit = this.pending.slice(0, this.pending.length - hold);
    this.pending = this.pending.slice(this.pending.length - hold);
    if (emit) out.push({ kind: "thinking", text: emit });
    return out;
  }

  /** Answer text. After a think block, whitespace that precedes the first word is held, not sent. */
  private text(delta: string): ThinkPiece[] {
    const out: ThinkPiece[] = [];
    this.pending = "";
    if (!delta) return out;
    if (this.afterThink) {
      const seen = this.lead + delta;
      if (seen.trim().length === 0) {
        this.lead = seen;
        return out;
      }
      delta = seen.trimStart();
      this.afterThink = false;
      this.lead = "";
    }
    out.push({ kind: "text", text: delta });
    return out;
  }

  end(): ThinkPiece[] {
    const out: ThinkPiece[] = [];
    // Thinking that was never closed is still thinking; a short head that was no tag is text.
    if (this.inThinking && this.pending.trim()) out.push({ kind: "thinking", text: this.pending });
    else if (this.pending) out.push(...this.text(this.pending));
    this.pending = "";
    return out;
  }
}

export function openAIResponseToAnthropic(
  resp: any,
  model: string,
  schemas: Map<string, any>,
  counter: RepairCounter,
): { message: any; usage: Usage } {
  const choice = resp?.choices?.[0] || {};
  const msg = choice.message || {};
  const content: Block[] = [];
  const text =
    typeof msg.content === "string"
      ? msg.content
      : Array.isArray(msg.content)
        ? msg.content.map((p: any) => (typeof p === "string" ? p : String(p?.text ?? ""))).join("")
        : "";
  // A reasoning model's thinking: in its own field, or inside the content between think tags.
  const reasoning = typeof msg.reasoning_content === "string" ? msg.reasoning_content : typeof msg.reasoning === "string" ? msg.reasoning : "";
  const split = splitThink(text);
  const thinking = reasoning.trim() || split.thinking;
  if (thinking) content.push({ type: "thinking", thinking });
  if (split.text) content.push({ type: "text", text: split.text });
  for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    const name = tc?.function?.name || "unknown_tool";
    const repaired = parseToolArguments(tc?.function?.arguments, name, schemas, counter);
    content.push({
      type: "tool_use",
      id: tc?.id || newId("toolu"),
      name,
      input: repaired.value,
    });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const outputEstimate = Math.ceil(text.length / 4);
  const usage = usageFrom(resp?.usage, 0, outputEstimate);
  return {
    message: {
      id: resp?.id || newId("msg"),
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: mapStop(choice.finish_reason, content.some((b) => b.type === "tool_use")),
      stop_sequence: null,
      usage,
    },
    usage,
  };
}

interface ToolAcc {
  id: string;
  name: string;
  args: string;
  started: boolean;
  index: number;
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** Turn OpenAI chat-completion chunks into Anthropic Messages events. */
export class OpenAIStreamToAnthropic {
  private started = false;
  private messageId = "";
  private nextIndex = 0;
  private textOpen = false;
  private textIndex = -1;
  private thinkingOpen = false;
  private thinkingIndex = -1;
  private thinkingHeld = "";
  private splitter = new ThinkSplitter();
  private tools = new Map<number, ToolAcc>();
  private nextTool = 0;
  private lastIndex = 0;
  private finish: string | null = null;
  private usage: Usage | null = null;
  private buffer = "";
  private outputChars = 0;
  private pending: string[] = [];
  private failed = false;
  private sawFinish = false;

  constructor(
    private readonly model: string,
    private readonly inputEstimate: number,
    private readonly schemas: Map<string, any>,
    private readonly counter: RepairCounter = newRepairCounter(),
    private readonly onUsage: (usage: Usage) => void = () => {},
  ) {}

  private ensureStart(): void {
    if (this.started) return;
    this.started = true;
    this.messageId = newId("msg");
    this.pending.push(
      sse("message_start", {
        type: "message_start",
        message: {
          id: this.messageId,
          type: "message",
          role: "assistant",
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: this.inputEstimate, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    );
  }

  private openText(): void {
    this.ensureStart();
    if (this.textOpen) return;
    this.textOpen = true;
    this.textIndex = this.nextIndex++;
    this.pending.push(sse("content_block_start", { type: "content_block_start", index: this.textIndex, content_block: { type: "text", text: "" } }));
  }

  private closeText(): void {
    if (!this.textOpen) return;
    this.textOpen = false;
    this.pending.push(sse("content_block_stop", { type: "content_block_stop", index: this.textIndex }));
  }

  private openThinking(): void {
    this.ensureStart();
    if (this.thinkingOpen) return;
    this.thinkingOpen = true;
    this.thinkingIndex = this.nextIndex++;
    this.pending.push(sse("content_block_start", { type: "content_block_start", index: this.thinkingIndex, content_block: { type: "thinking", thinking: "" } }));
  }

  private closeThinking(): void {
    if (!this.thinkingOpen) return;
    this.thinkingOpen = false;
    this.pending.push(sse("content_block_stop", { type: "content_block_stop", index: this.thinkingIndex }));
  }

  private thinkingDelta(text: string): void {
    // Thinking comes first. Once the answer has begun, later reasoning is kept with the answer.
    if (this.textOpen) {
      this.textDelta(text);
      return;
    }
    // Whitespace alone is held back: an empty think block opens no block.
    this.thinkingHeld += text;
    if (!this.thinkingHeld.trim()) return;
    this.openThinking();
    const flush = this.thinkingHeld;
    this.thinkingHeld = "";
    this.outputChars += flush.length;
    this.pending.push(sse("content_block_delta", { type: "content_block_delta", index: this.thinkingIndex, delta: { type: "thinking_delta", thinking: flush } }));
  }

  private content(text: string): void {
    for (const piece of this.splitter.push(text)) {
      if (piece.kind === "thinking") this.thinkingDelta(piece.text);
      else this.textDelta(piece.text);
    }
  }

  private textDelta(text: string): void {
    this.closeThinking();
    this.openText();
    this.outputChars += text.length;
    this.pending.push(
      sse("content_block_delta", { type: "content_block_delta", index: this.textIndex, delta: { type: "text_delta", text } }),
    );
  }

  /**
   * Blocks keep one order, so a tool opens only after every lower-indexed tool has opened.
   * A tool opens once its arguments start arriving: by then its name is whole. Vendors that
   * split a name across chunks would otherwise open a block under half a name.
   */
  private startTools(): void {
    for (;;) {
      const tool = this.tools.get(this.nextTool);
      if (!tool || (!tool.name && !tool.args)) return;
      this.closeThinking();
      this.closeText();
      this.ensureStart();
      tool.started = true;
      tool.index = this.nextIndex++;
      this.pending.push(
        sse("content_block_start", {
          type: "content_block_start",
          index: tool.index,
          content_block: { type: "tool_use", id: tool.id || newId("toolu"), name: tool.name || "unknown_tool", input: {} },
        }),
      );
      this.nextTool++;
    }
  }

  private handle(chunk: any): void {
    for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
      const delta = choice.delta || {};
      if (choice.finish_reason) {
        this.finish = choice.finish_reason;
        this.sawFinish = true;
      }
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === "string" && reasoning.length) this.thinkingDelta(reasoning);
      const content = delta.content;
      if (typeof content === "string" && content.length) this.content(content);
      else if (Array.isArray(content)) {
        for (const part of content) if (typeof part?.text === "string" && part.text.length) this.content(part.text);
      }
      for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
        let index = Number.isInteger(tc.index) ? (tc.index as number) : undefined;
        if (index === undefined) {
          const current = this.tools.get(this.lastIndex);
          index = current && !current.name && !current.args && !current.id ? this.lastIndex : this.lastIndex + 1;
        }
        this.lastIndex = index;
        let tool = this.tools.get(index);
        if (!tool) {
          tool = { id: "", name: "", args: "", started: false, index: -1 };
          this.tools.set(index, tool);
        }
        if (tc.id && !tool.id) tool.id = tc.id;
        if (tc.function?.name) tool.name += tc.function.name;
        if (tc.function?.arguments) tool.args += tc.function.arguments;
      }
    }
    if (chunk?.usage) this.usage = usageFrom(chunk.usage, this.inputEstimate, Math.ceil(this.outputChars / 4));
  }

  private line(text: string): void {
    const trimmed = text.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      this.sawFinish = true;
      return;
    }
    if (this.failed) return;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && parsed.__flaude_error) {
        // A vendor that fails mid-stream gets a clean Anthropic error, not a truncated turn.
        this.failed = true;
        this.pending.push(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message: String(parsed.__flaude_error) } })}\n\n`);
        return;
      }
      this.handle(parsed);
    } catch {
      /* a vendor sending malformed frames must not end the turn */
    }
  }

  /** True once the vendor signalled the end of its reply. */
  get complete(): boolean {
    return this.sawFinish;
  }

  /**
   * The vendor's stream ended without finishing. The client gets an error so the harness
   * retries; a half-received tool call is discarded, never completed by repair.
   */
  prematureEnd(message: string): string[] {
    this.failed = true;
    this.pending = [];
    this.ensureStart();
    const out = this.pending;
    this.pending = [];
    out.push(sse("error", { type: "error", error: { type: "api_error", message } }));
    return out;
  }

  /** Feed upstream bytes; returns the Anthropic events to write to the client. */
  push(text: string): string[] {
    this.buffer += text;
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl < 0) break;
      this.line(this.buffer.slice(0, nl));
      this.buffer = this.buffer.slice(nl + 1);
    }
    // Tool blocks open only once the reply is known to have finished, so a stream that dies
    // mid-call never leaves a started tool block behind.
    const out = this.pending;
    this.pending = [];
    return out;
  }

  end(): string[] {
    if (this.failed) {
      const out = this.pending;
      this.pending = [];
      return out;
    }
    if (this.buffer.trim()) this.line(this.buffer);
    this.buffer = "";
    for (const piece of this.splitter.end()) {
      if (piece.kind === "thinking") this.thinkingDelta(piece.text);
      else this.textDelta(piece.text);
    }
    this.startTools();
    this.closeText();
    this.closeThinking();
    if (!this.started) {
      this.openText();
      this.closeText();
    }
    const anyTool = [...this.tools.values()].some((t) => t.started);
    const indexes = [...this.tools.keys()].sort((a, b) => a - b);
    for (const key of indexes) {
      const tool = this.tools.get(key)!;
      if (!tool.started) continue;
      const repaired = parseToolArguments(tool.args, tool.name, this.schemas, this.counter);
      this.outputChars += tool.args.length;
      this.pending.push(
        sse("content_block_delta", {
          type: "content_block_delta",
          index: tool.index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(repaired.value) },
        }),
      );
      this.pending.push(sse("content_block_stop", { type: "content_block_stop", index: tool.index }));
    }
    const estimate = Math.ceil(this.outputChars / 4) + (anyTool ? 8 : 0);
    const usage: Usage = this.usage || { input_tokens: this.inputEstimate, output_tokens: estimate, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    if (this.usage) usage.output_tokens = this.usage.output_tokens || estimate;
    this.onUsage(usage);
    this.pending.push(
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: mapStop(this.finish, anyTool), stop_sequence: null },
        usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens },
      }),
    );
    this.pending.push(sse("message_stop", { type: "message_stop" }));
    const out = this.pending;
    this.pending = [];
    return out;
  }
}

/**
 * Ollama's native chat API. It is OpenAI-shaped with three differences that matter here: the
 * context size is a per-request option (so FLAUDE sets the effective window, R122), the reply is
 * newline-delimited JSON instead of SSE, and tool-call arguments arrive as objects.
 */
export function toOllamaChat(request: any, options: Record<string, unknown> | undefined): any {
  const out: any = { model: request.model, stream: request.stream === true };
  const toolNames = new Map<string, string>();
  for (const m of Array.isArray(request.messages) ? request.messages : []) {
    for (const call of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
      if (call?.id && call?.function?.name) toolNames.set(String(call.id), String(call.function.name));
    }
  }
  out.messages = (Array.isArray(request.messages) ? request.messages : []).map((m: any) => {
    if (m.role === "tool") {
      const named = toolNames.get(String(m.tool_call_id));
      return named ? { role: "tool", content: m.content, tool_name: named } : { role: "tool", content: m.content };
    }
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      return {
        role: "assistant",
        content: typeof m.content === "string" ? m.content : "",
        tool_calls: m.tool_calls.map((tc: any) => ({ function: { name: tc?.function?.name, arguments: safeParse(tc?.function?.arguments) } })),
      };
    }
    if (m.role === "user" && Array.isArray(m.content)) {
      const text: string[] = [];
      const images: string[] = [];
      for (const part of m.content) {
        if (part?.type === "text") text.push(String(part.text ?? ""));
        else if (part?.type === "image_url" && typeof part.image_url?.url === "string" && part.image_url.url.startsWith("data:")) {
          images.push(part.image_url.url.replace(/^data:[^;]+;base64,/, ""));
        }
      }
      return images.length ? { role: "user", content: text.join("\n"), images } : { role: "user", content: text.join("\n") };
    }
    return { role: m.role, content: m.content };
  });
  if (Array.isArray(request.tools) && request.tools.length) out.tools = request.tools.map((t: any) => ({ type: "function", function: t.function }));
  const opts: Record<string, unknown> = { ...(options || {}) };
  if (typeof request.max_tokens === "number") opts.num_predict = request.max_tokens;
  if (typeof request.temperature === "number") opts.temperature = request.temperature;
  if (typeof request.top_p === "number") opts.top_p = request.top_p;
  if (Array.isArray(request.stop)) opts.stop = request.stop;
  out.options = opts;
  return out;
}

function safeParse(value: unknown): any {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function openAIToolCalls(list: any): any[] {
  return (Array.isArray(list) ? list : []).map((tc: any, index: number) => ({
    index,
    id: `call_${index}_${crypto.randomBytes(3).toString("hex")}`,
    type: "function",
    function: {
      name: tc?.function?.name,
      arguments: typeof tc?.function?.arguments === "string" ? tc.function.arguments : safeStringify(tc?.function?.arguments),
    },
  }));
}

/** One Ollama response object as an OpenAI chat-completion chunk frame. */
export function ollamaLineToFrame(line: string): string | null {
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  if (obj.error) {
    return `data: ${JSON.stringify({ __flaude_error: String(obj.error).slice(0, 400) })}\n\n`;
  }
  const message = obj.message || {};
  let carried = "";
  // Ollama can put the whole tool call on the final line; dropping it would end the turn empty.
  const delta: any = {};
  if (typeof message.content === "string" && message.content.length) delta.content = message.content;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) delta.tool_calls = openAIToolCalls(message.tool_calls);
  if (delta.content || delta.tool_calls) {
    carried = `data: ${JSON.stringify({ id: "ollama", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
  }
  if (obj.done) {
    const usage = { prompt_tokens: obj.prompt_eval_count, completion_tokens: obj.eval_count };
    const finish = obj.done_reason === "length" ? "length" : "stop";
    return `${carried}data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`;
  }
  return carried || null;
}

export function ollamaResponseToOpenAI(resp: any): any {
  const message = resp?.message || {};
  const out: any = {
    id: "ollama",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: typeof message.content === "string" ? message.content : "", tool_calls: undefined },
        finish_reason: resp?.done_reason === "length" ? "length" : Array.isArray(message.tool_calls) && message.tool_calls.length ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: resp?.prompt_eval_count, completion_tokens: resp?.eval_count },
  };
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) out.choices[0].message.tool_calls = openAIToolCalls(message.tool_calls);
  return out;
}
