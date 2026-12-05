/**
 * History sanitizer (R110): make a conversation valid for whichever vendor receives it next.
 * The local transcript is never touched; this only shapes the request on the wire.
 */
export interface SanitizeOptions {
  /** Remove thinking blocks, which carry another vendor's signature. */
  stripThinking: boolean;
}

export interface SanitizeReport {
  droppedThinking: number;
  droppedOrphanResults: number;
  synthesizedResults: number;
  droppedEmpty: number;
  merged: number;
  /** The Goal Contract was pinned into this request (R131). */
  contract?: boolean;
}

type Block = Record<string, any>;

const MISSING_RESULT = "[FLAUDE] No result was recorded for this tool call.";

function asBlocks(content: any): Block[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === "object");
  return [];
}

export function sanitizeAnthropicMessages(body: any, opts: SanitizeOptions): { body: any; report: SanitizeReport } {
  const report: SanitizeReport = { droppedThinking: 0, droppedOrphanResults: 0, synthesizedResults: 0, droppedEmpty: 0, merged: 0 };
  const messages: any[] = [];

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) {
      report.droppedEmpty++;
      continue;
    }
    const kept: Block[] = [];
    for (const b of asBlocks(msg.content)) {
      if (b.type === "thinking" || b.type === "redacted_thinking") {
        if (opts.stripThinking) report.droppedThinking++;
        else kept.push(b);
      } else if (b.type === "text") {
        if (typeof b.text === "string" && b.text.length) kept.push(b);
        else report.droppedEmpty++;
      } else if (b.type === "tool_use") {
        if (b.id && b.name) kept.push(b);
        else report.droppedEmpty++;
      } else {
        kept.push(b);
      }
    }
    if (!kept.length) {
      report.droppedEmpty++;
      continue;
    }
    const last = messages[messages.length - 1];
    if (last && last.role === msg.role) {
      report.merged++;
      last.content = asBlocks(last.content).concat(kept);
    } else {
      messages.push({ ...msg, content: kept });
    }
  }

  // Pair tool_use with tool_result: every call gets exactly one result, orphans go.
  const open = new Set<string>();
  const fixed: any[] = [];
  for (const msg of messages) {
    if (msg.role === "assistant") {
      for (const b of msg.content) if (b.type === "tool_use") open.add(b.id);
      fixed.push(msg);
      continue;
    }
    const results: Block[] = [];
    const others: Block[] = [];
    const seen = new Set<string>();
    for (const b of msg.content) {
      if (b.type !== "tool_result") {
        others.push(b);
        continue;
      }
      if (open.has(b.tool_use_id) && !seen.has(b.tool_use_id)) {
        results.push(b);
        seen.add(b.tool_use_id);
      } else {
        report.droppedOrphanResults++;
      }
    }
    for (const id of open) {
      if (!seen.has(id)) {
        results.push({ type: "tool_result", tool_use_id: id, content: MISSING_RESULT });
        report.synthesizedResults++;
      }
    }
    open.clear();
    const content = results.concat(others);
    if (!content.length) {
      report.droppedEmpty++;
      continue;
    }
    fixed.push({ ...msg, content });
  }
  if (open.size) {
    const content = [...open].map((id) => ({ type: "tool_result", tool_use_id: id, content: MISSING_RESULT }));
    report.synthesizedResults += open.size;
    fixed.push({ role: "user", content });
  }
  if (fixed.length && fixed[0].role !== "user") {
    fixed.unshift({ role: "user", content: [{ type: "text", text: "[FLAUDE] Continue." }] });
  }
  return { body: { ...body, messages: fixed }, report };
}

export function hasToolCalls(body: any): boolean {
  return (Array.isArray(body.messages) ? body.messages : []).some((m: any) =>
    asBlocks(m?.content).some((b) => b.type === "tool_use"),
  );
}
