/**
 * OpenAI Responses API. Reasoning models such as gpt-6.2 reject function tools on
 * /chat/completions and require this surface; FLAUDE learns that per model on first contact.
 * Everything here converts to and from the OpenAI chat shape, so the Anthropic translation
 * in translate.ts is written once.
 */
import crypto from "node:crypto";

function safeCallId(id: unknown): string {
  const text = String(id ?? "");
  return /^[A-Za-z0-9_\-]{1,64}$/.test(text) ? text : `call_${crypto.randomBytes(8).toString("hex")}`;
}

export function chatToResponses(chat: any): any {
  const instructions: string[] = [];
  const input: any[] = [];
  for (const m of Array.isArray(chat.messages) ? chat.messages : []) {
    if (!m) continue;
    if (m.role === "system") {
      if (m.content) instructions.push(String(m.content));
      continue;
    }
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: safeCallId(m.tool_call_id), output: String(m.content ?? "") });
      continue;
    }
    if (m.role === "assistant") {
      const text = typeof m.content === "string" ? m.content : "";
      if (text) input.push({ role: "assistant", content: [{ type: "output_text", text }] });
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        input.push({
          type: "function_call",
          call_id: safeCallId(call?.id),
          name: String(call?.function?.name || "unknown_tool"),
          arguments: String(call?.function?.arguments ?? "{}"),
        });
      }
      continue;
    }
    if (typeof m.content === "string") {
      input.push({ role: "user", content: m.content });
    } else if (Array.isArray(m.content)) {
      const parts = m.content
        .map((part: any) =>
          part?.type === "image_url" && part.image_url?.url
            ? { type: "input_image", image_url: String(part.image_url.url) }
            : { type: "input_text", text: String(part?.text ?? "") },
        )
        .filter((part: any) => (part.type === "input_image" ? true : part.text.length > 0));
      input.push({ role: "user", content: parts.length === 1 && parts[0].type === "input_text" ? parts[0].text : parts });
    }
  }
  const out: any = { model: chat.model, input, stream: chat.stream === true, store: false };
  if (instructions.length) out.instructions = instructions.join("\n\n");
  if (Array.isArray(chat.tools) && chat.tools.length) {
    out.tools = chat.tools.map((tool: any) => ({
      type: "function",
      name: String(tool?.function?.name || "tool"),
      description: String(tool?.function?.description ?? ""),
      parameters: tool?.function?.parameters || { type: "object", properties: {} },
      strict: false,
    }));
    const choice = chat.tool_choice;
    if (choice !== undefined) out.tool_choice = typeof choice === "string" ? choice : { type: "function", name: choice?.function?.name };
  }
  const max = chat.max_tokens ?? chat.max_completion_tokens;
  if (typeof max === "number" && max > 0) out.max_output_tokens = max;
  if (typeof chat.temperature === "number") out.temperature = chat.temperature;
  if (typeof chat.top_p === "number") out.top_p = chat.top_p;
  return out;
}

function textOf(error: unknown): string {
  const e = error as { message?: string; error?: { message?: string } } | string | undefined;
  if (typeof e === "string") return e;
  return String(e?.message || e?.error?.message || "the vendor failed mid-stream").slice(0, 400);
}

/** Responses SSE in, OpenAI chat-completion frames out. */
export class ResponsesStreamAdapter {
  private buffer = "";
  private toolIndex = new Map<string, number>();
  private argued = new Set<string>();
  private nextTool = 0;
  private anyTool = false;
  private ended = false;

  private chunk(delta: any, finish: any = null): string {
    return `data: ${JSON.stringify({ id: "resp", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  }

  private done(response: any): string {
    this.ended = true;
    const usage = { prompt_tokens: response?.usage?.input_tokens, completion_tokens: response?.usage?.output_tokens };
    const finish = response?.incomplete_details?.reason === "max_output_tokens" ? "length" : this.anyTool ? "tool_calls" : "stop";
    return `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\ndata: [DONE]\n\n`;
  }

  private frame(text: string): string | null {
    if (this.ended) return null;
    const event = (/^event: (.+)$/m.exec(text) || [])[1] || "";
    const data = (/^data: (.*)$/m.exec(text) || [])[1];
    if (!data) return null;
    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch {
      return null;
    }
    switch (event) {
      case "response.output_text.delta":
        return payload.delta ? this.chunk({ content: String(payload.delta) }) : null;
      case "response.output_item.added": {
        const item = payload.item || {};
        if (item.type !== "function_call") return null;
        const index = this.nextTool++;
        this.toolIndex.set(String(item.id), index);
        this.anyTool = true;
        return this.chunk({
          tool_calls: [
            { index, id: item.call_id || `call_${index}`, type: "function", function: { name: String(item.name || ""), arguments: "" } },
          ],
        });
      }
      case "response.function_call_arguments.delta": {
        const index = this.toolIndex.get(String(payload.item_id));
        if (index === undefined) return null;
        this.argued.add(String(payload.item_id));
        return this.chunk({ tool_calls: [{ index, function: { arguments: String(payload.delta ?? "") } }] });
      }
      case "response.function_call_arguments.done": {
        // Deltas already carry the arguments; the whole is sent only when no delta arrived.
        const id = String(payload.item_id);
        const index = this.toolIndex.get(id);
        if (index === undefined || this.argued.has(id) || !payload.arguments) return null;
        this.argued.add(id);
        return this.chunk({ tool_calls: [{ index, function: { arguments: String(payload.arguments) } }] });
      }
      case "response.completed":
        return this.done(payload.response);
      case "response.incomplete":
        return payload.response ? this.done(payload.response) : null;
      case "response.failed":
      case "error":
        return `data: ${JSON.stringify({ __flaude_error: textOf(payload.response?.error || payload.error || payload.message || payload) })}\n\n` + this.done(null);
      default:
        return null;
    }
  }

  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    for (;;) {
      const separator = this.buffer.indexOf("\n\n");
      if (separator < 0) break;
      const frame = this.frame(this.buffer.slice(0, separator));
      this.buffer = this.buffer.slice(separator + 2);
      if (frame) out.push(frame);
    }
    return out;
  }

  end(): string[] {
    if (this.ended) return [];
    const rest = this.buffer.trim() ? this.frame(this.buffer) : null;
    this.buffer = "";
    return rest ? [rest] : [this.done(null)];
  }
}

/** A Responses object as an OpenAI chat-completion response. */
export function responsesResponseToChat(response: any): any {
  let text = "";
  const toolCalls: any[] = [];
  for (const item of Array.isArray(response?.output) ? response.output : []) {
    if (item?.type === "message") {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part?.type === "output_text") text += String(part.text ?? "");
      }
    } else if (item?.type === "function_call") {
      toolCalls.push({
        id: item.call_id || `call_${crypto.randomBytes(8).toString("hex")}`,
        type: "function",
        function: { name: String(item.name || "unknown_tool"), arguments: String(item.arguments ?? "{}") },
      });
    }
  }
  const message: any = { role: "assistant", content: text };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: response?.id,
    choices: [
      {
        index: 0,
        message,
        finish_reason: response?.incomplete_details?.reason === "max_output_tokens" ? "length" : toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: response?.usage?.input_tokens, completion_tokens: response?.usage?.output_tokens },
  };
}
