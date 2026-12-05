import fs from "node:fs";
import path from "node:path";
import { redactText } from "./redact";

export type FlightEvent = Record<string, unknown>;

function scrub(node: unknown): unknown {
  if (typeof node === "string") return redactText(node);
  if (Array.isArray(node)) return node.map(scrub);
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = scrub(v);
    return out;
  }
  return node;
}

/**
 * Flight recorder: one redacted JSON line per event, in the global log and in the session log.
 * Logging never throws.
 */
export class FlightRecorder {
  constructor(private readonly files: string[] = []) {}

  write(event: FlightEvent): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...(scrub(event) as object) }) + "\n";
    for (const file of this.files) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.appendFileSync(file, line, { mode: 0o600 });
      } catch {
        /* a full disk must not take the session down */
      }
    }
  }
}

export function errorText(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { cause?: { code?: string } })?.cause?.code;
    return code ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}
