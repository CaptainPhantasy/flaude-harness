/**
 * Tool-call argument repair (R127): make what a model emitted valid JSON, then coerce simple
 * type mismatches against the tool's schema. Nothing is invented: a value that cannot be
 * repaired becomes an explicit error object the harness returns to the model.
 */
export type RepairStatus = "none" | "parsed" | "coerced" | "failed";

export interface RepairResult {
  value: any;
  status: RepairStatus;
  detail?: string;
}

export interface RepairCounter {
  repaired: number;
  coerced: number;
  failed: number;
}

export function newRepairCounter(): RepairCounter {
  return { repaired: 0, coerced: 0, failed: 0 };
}

function stripFences(text: string): string {
  const t = text.trim();
  const m = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```\s*$/.exec(t);
  return m ? m[1].trim() : t;
}

/** The first balanced object or array in the string, or null when nothing closes. */
function extractBalanced(text: string): string | null {
  const start = text.search(/[{[]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Close what a truncated argument string left open: strings, arrays, objects, dangling keys. */
function autoClose(text: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (stack[stack.length - 1] === ch) stack.pop();
    }
  }
  let out = text;
  if (escaped) out = out.slice(0, -1);
  if (inString) out += '"';
  let tail = out.trimEnd();
  if (tail.endsWith(",")) tail = tail.slice(0, -1);
  if (/:$/.test(tail)) tail += " null";
  const literal = /:\s*([A-Za-z]*)$/.exec(tail);
  if (literal && literal[1] && !/^(true|false|null)$/.test(literal[1])) {
    tail = tail.slice(0, tail.length - literal[1].length) + "null";
  }
  while (stack.length) tail += stack.pop();
  return tail;
}

export function repairJson(raw: unknown, counter?: RepairCounter): RepairResult {
  if (raw === undefined || raw === null) {
    if (counter) counter.repaired++;
    return { value: {}, status: "parsed", detail: "empty arguments" };
  }
  if (typeof raw === "object") return { value: raw, status: "none" };
  const text = String(raw).trim();
  if (!text) {
    if (counter) counter.repaired++;
    return { value: {}, status: "parsed", detail: "empty arguments" };
  }
  try {
    return { value: JSON.parse(text), status: "none" };
  } catch {
    /* fall through to repairs */
  }
  const attempts: string[] = [];
  const unfenced = stripFences(text);
  if (unfenced !== text) attempts.push(unfenced);
  const balanced = extractBalanced(unfenced);
  if (balanced) attempts.push(balanced);
  const firstStructure = unfenced.search(/[{[]/);
  if (firstStructure >= 0) {
    const closed = autoClose(unfenced.slice(firstStructure));
    if (closed) attempts.push(closed);
  }
  for (const attempt of attempts) {
    try {
      const value = JSON.parse(attempt);
      if (counter) counter.repaired++;
      return { value, status: "parsed", detail: "syntax" };
    } catch {
      /* try the next form */
    }
  }
  if (counter) counter.failed++;
  return {
    value: {
      _flaude_error: "The tool arguments were not valid JSON. Call the tool again with valid JSON arguments.",
      raw: text.slice(0, 500),
    },
    status: "failed",
    detail: "unparseable",
  };
}

function includesType(schema: any, name: string): boolean {
  const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
  return types.includes(name);
}

/** Coerce simple primitive mismatches; never add or remove properties. */
export function coerceToSchema(value: any, schema: any, counter?: RepairCounter): { value: any; coerced: boolean } {
  let coerced = false;
  const walk = (node: any, s: any): any => {
    if (!s || typeof s !== "object") return node;
    if (s.type === "object" && node && typeof node === "object" && !Array.isArray(node)) {
      const out: any = {};
      for (const [k, child] of Object.entries(node)) {
        out[k] = s.properties && s.properties[k] ? walk(child, s.properties[k]) : child;
      }
      return out;
    }
    if (s.type === "array" && Array.isArray(node)) {
      return s.items ? node.map((item) => walk(item, s.items)) : node;
    }
    if (typeof node === "string" && (includesType(s, "number") || includesType(s, "integer"))) {
      const trimmed = node.trim();
      const n = Number(trimmed);
      if (trimmed !== "" && Number.isFinite(n)) {
        coerced = true;
        return includesType(s, "integer") ? Math.trunc(n) : n;
      }
    }
    if (typeof node === "number" && includesType(s, "string") && !includesType(s, "number") && !includesType(s, "integer")) {
      coerced = true;
      return String(node);
    }
    if (typeof node === "string" && includesType(s, "boolean")) {
      const t = node.trim().toLowerCase();
      if (t === "true") {
        coerced = true;
        return true;
      }
      if (t === "false") {
        coerced = true;
        return false;
      }
    }
    if (typeof node === "boolean" && includesType(s, "string")) {
      coerced = true;
      return String(node);
    }
    if (typeof node === "string" && s.type === "object" && /^[{[]/.test(node.trim())) {
      try {
        const parsed = JSON.parse(node);
        if (parsed && typeof parsed === "object") {
          coerced = true;
          return walk(parsed, s);
        }
      } catch {
        /* leave as text */
      }
    }
    return node;
  };
  const value2 = walk(value, schema);
  if (coerced && counter) counter.coerced++;
  return { value: value2, coerced };
}

export function parseToolArguments(raw: unknown, toolName: string, schemas: Map<string, any>, counter: RepairCounter): RepairResult {
  const result = repairJson(raw, counter);
  if (result.status === "failed") return result;
  const schema = schemas.get(toolName);
  if (!schema) return result;
  const coerced = coerceToSchema(result.value, schema, counter);
  return { ...result, value: coerced.value, status: coerced.coerced ? "coerced" : result.status };
}
