/**
 * Context Governor (R120–R125). It never edits the local transcript. It keeps what each model
 * actually accepted, and when a session is larger than the target's window it sends a smaller
 * view on the wire, trimming the oldest tool results first.
 */
import { Model, readJson, writeJsonAtomic } from "../core/registry";

export interface Bound {
  /** The largest input this model is known to have accepted. */
  floor: number | null;
  /** The smallest input this model is known to have rejected. */
  ceiling: number | null;
  updatedAt: string | null;
}

export interface FitReport {
  window: number;
  budget: number;
  estimated: number;
  trimmed: number;
  overflow: boolean;
}

type Block = Record<string, any>;

const STUB_NOTE = (removed: number): string => `\n[FLAUDE: ${removed} characters of this tool result were trimmed so the request fits the model's context window]\n`;

function textLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) return content.map((b) => (typeof b === "string" ? b : String(b?.text ?? ""))).join("").length;
  return 0;
}

function replaceText(content: unknown, make: (text: string) => string): unknown {
  if (typeof content === "string") return make(content);
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (typeof b === "string") return make(b);
      if (b && b.type === "text") return { ...b, text: make(String(b.text ?? "")) };
      return b;
    });
  }
  return content;
}

/** A deliberately cheap estimate (about four characters per token), used for budgeting only. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export class Governor {
  private bounds = new Map<string, Bound>();

  constructor(private readonly file: string) {
    const stored = readJson<Record<string, Partial<Bound>>>(file, null) || {};
    for (const [id, b] of Object.entries(stored)) {
      if (b && typeof b === "object") {
        this.bounds.set(id, { floor: typeof b.floor === "number" ? b.floor : null, ceiling: typeof b.ceiling === "number" ? b.ceiling : null, updatedAt: b.updatedAt ?? null });
      }
    }
  }

  bound(modelId: string): Bound {
    return this.bounds.get(modelId) || { floor: null, ceiling: null, updatedAt: null };
  }

  /** A measured rejection beats any catalog value; a catalog value stands until measured. */
  window(model: Model): { tokens: number | null; source: "measured" | "catalog" | "unknown"; note?: string } {
    const bound = this.bound(model.id);
    const catalog = model.context?.tokens ?? null;
    if (bound.ceiling !== null && (catalog === null || bound.ceiling < catalog)) {
      return { tokens: bound.ceiling, source: "measured", note: `rejected above ${bound.ceiling} tokens` };
    }
    if (catalog !== null) return { tokens: catalog, source: model.context?.source === "measured" ? "measured" : "catalog", note: model.context?.note };
    return { tokens: null, source: "unknown" };
  }

  /**
   * The window a request can really use on this provider. A server asked for a smaller context
   * than its model advertises (Ollama's `num_ctx`) truncates silently beyond it, so the smaller
   * number is the truth whatever the metadata says.
   */
  windowFor(model: Model, provider?: { protocol?: string; options?: Record<string, unknown> } | null): { tokens: number | null; source: "measured" | "catalog" | "unknown"; note?: string } {
    const window = this.window(model);
    const requested = Number(provider?.options?.num_ctx);
    if (provider?.protocol === "ollama" && Number.isFinite(requested) && requested > 0 && (window.tokens === null || requested < window.tokens)) {
      return { tokens: requested, source: "catalog", note: `the window FLAUDE requests from the server (num_ctx ${requested}); the model advertises ${window.tokens ?? "unknown"}` };
    }
    return window;
  }

  observeSuccess(model: Model, inputTokens: number): void {
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) return;
    const bound = this.bound(model.id);
    if (bound.floor !== null && bound.floor >= inputTokens) return;
    this.bounds.set(model.id, { ...bound, floor: inputTokens, updatedAt: new Date().toISOString() });
    this.save();
  }

  observeOverflow(model: Model, attemptedTokens: number): void {
    const bound = this.bound(model.id);
    const next = bound.ceiling === null ? attemptedTokens : Math.min(bound.ceiling, attemptedTokens);
    if (bound.ceiling === next && bound.updatedAt) return;
    this.bounds.set(model.id, { ...bound, ceiling: next, updatedAt: new Date().toISOString() });
    this.save();
  }

  private save(): void {
    try {
      writeJsonAtomic(this.file, Object.fromEntries(this.bounds));
    } catch {
      /* a state file must never take a session down */
    }
  }

  /** Trim oldest tool results until the request fits the window. Pairing is never broken. */
  fit(body: any, windowTokens: number, maxOutputTokens: number | undefined): FitReport {
    const requested = typeof maxOutputTokens === "number" && maxOutputTokens > 0 ? maxOutputTokens : 4096;
    const reserve = Math.min(requested, Math.floor(windowTokens / 4));
    const budget = windowTokens - reserve - Math.floor(windowTokens * 0.02);
    const estimate = (): number =>
      estimateTokens(
        JSON.stringify(body.system ?? "") + JSON.stringify(body.tools ?? []) + JSON.stringify(body.messages ?? []),
      );
    const report: FitReport = { window: windowTokens, budget, estimated: estimate(), trimmed: 0, overflow: false };
    if (report.estimated <= budget) return report;
    const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    for (const limit of [4000, 400]) {
      for (const message of messages) {
        const blocks: Block[] = Array.isArray(message?.content) ? message.content : [];
        for (const block of blocks) {
          if (block?.type !== "tool_result") continue;
          const length = textLength(block.content);
          if (length <= limit + 200) continue;
          const keep = Math.floor(limit / 2);
          block.content = replaceText(block.content, (text) => text.slice(0, keep) + STUB_NOTE(length - keep * 2) + text.slice(-keep));
          report.trimmed++;
          report.estimated = estimate();
          if (report.estimated <= budget) return report;
        }
      }
    }
    report.overflow = true;
    return report;
  }
}
