import crypto from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const NAMED: Array<{ name: string; re: RegExp }> = [
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[A-Za-z0-9+/=\s]*-----END [A-Z ]*PRIVATE KEY-----|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: "provider-key", re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { name: "aws-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: "slack-token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "stripe-key", re: /\b[ps]k_live_[A-Za-z0-9]{16,}\b/g },
  { name: "google-key", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: "id-secret", re: /\b[0-9a-f]{32}\.[A-Za-z0-9]{12,}\b/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/gi },
];

/** `api_key=…`, `"authToken": "…"`: the name itself says the value is a credential. */
const STRONG = /((?:[A-Za-z0-9_-]*(?:api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|passwd|lease[_-]?token))\s*[=:]\s*)(["']?)([^\s"',;}\]]{8,})\2/gi;
/** `token=…`, `"key": "…"`: a credential only when the value also looks like one. */
const WEAK = /(\b(?:token|key|apikey|auth|authorization)\s*[=:]\s*)(["']?)([^\s"',;}\]]{8,})\2/gi;
const HEADER = /(x-api-key\s*:\s*)([^\s"']{8,})/gi;
const GENERIC = /\b[A-Za-z0-9_-]{40,}\b/g;
const HEX_ONLY = /^[0-9a-f]+$/i;
const CANDIDATE = /[A-Za-z0-9._~+\/=-]{16,}/g;

export interface RedactionResult<T> {
  value: T;
  count: number;
  kinds: Record<string, number>;
}

export interface FingerprintStore {
  salt: string;
  entries: Array<{ provider: string; fingerprint: string }>;
}

function bump(kinds: Record<string, number>, name: string): void {
  kinds[name] = (kinds[name] || 0) + 1;
}

function fingerprint(value: string, salt: string): string {
  return crypto.createHmac("sha256", salt).update(value).digest("hex").slice(0, 16);
}

export function fingerprintSecret(value: string, salt: string, provider = "unknown"): { provider: string; fingerprint: string } {
  return { provider, fingerprint: fingerprint(value, salt) };
}

function classes(text: string): number {
  return [/[a-z]/.test(text), /[A-Z]/.test(text), /[0-9]/.test(text)].filter(Boolean).length;
}

/** Long, mixed-case, varied: the shape of a key, not of a hash or a word. */
export function looksLikeSecret(text: string): boolean {
  if (text.length < 20) return false;
  if (HEX_ONLY.test(text)) return false;
  if (/^[A-Za-z0-9_.-]+$/.test(text) && classes(text) < 3) return false;
  if (/^[\w.-]+$/.test(text) && new Set(text).size / text.length <= 0.45) return false;
  return true;
}

/**
 * Paths, URLs and package specifiers are long and varied too. A token that contains a slash is
 * left alone unless it is a registered key: redacting a path would corrupt what the model reads.
 */
function isGenericSecret(token: string): boolean {
  if (token.length < 40 || token.includes("/")) return false;
  if (/^[A-Za-z0-9_.-]+\.[A-Za-z]{2,}$/.test(token) && !/[A-Z]/.test(token)) return false; // a bare host name
  return looksLikeSecret(token) && new Set(token).size / token.length > 0.3;
}

const PLACEHOLDER = /^(?:true|false|null|none|undefined|\$\{?[\w}]*\}?|<[^\s]*>|\{\{?[\w}]*\}?\}?)$/i;

export class SecretFirewall {
  private known = new Map<string, string>();
  readonly salt: string;

  constructor(store?: FingerprintStore | null) {
    this.salt = store?.salt || crypto.randomBytes(16).toString("hex");
    for (const entry of store?.entries || []) this.known.set(entry.fingerprint, entry.provider);
  }

  /** Register a secret by fingerprint only; the value is never retained. */
  register(value: string, provider: string): { provider: string; fingerprint: string } {
    const entry = fingerprintSecret(value, this.salt, provider);
    this.known.set(entry.fingerprint, entry.provider);
    return entry;
  }

  providerOf(value: string): string | null {
    return this.known.get(fingerprint(value, this.salt)) || null;
  }

  redactText(input: string): RedactionResult<string> {
    let count = 0;
    const kinds: Record<string, number> = {};
    const hit = (name: string): string => {
      count++;
      bump(kinds, name);
      return `[REDACTED:${name}]`;
    };
    let text = input.replace(STRONG, (whole: string, lead: string, _q: string, value: string) => {
      if (PLACEHOLDER.test(value)) return whole;
      count++;
      bump(kinds, "assignment");
      return `${lead}[REDACTED]`;
    });
    text = text.replace(WEAK, (whole: string, lead: string, _q: string, value: string) => {
      if (PLACEHOLDER.test(value) || !looksLikeSecret(value.replace(/^[=.]+/, ""))) return whole;
      count++;
      bump(kinds, "assignment");
      return `${lead}[REDACTED]`;
    });
    text = text.replace(HEADER, (_whole: string, lead: string) => {
      count++;
      bump(kinds, "header");
      return `${lead}[REDACTED]`;
    });
    for (const { name, re } of NAMED) {
      text = text.replace(re, () => hit(name));
    }
    text = text.replace(CANDIDATE, (token) => {
      const provider = this.providerOf(token);
      if (provider) return hit(`registered:${provider}`);
      if (isGenericSecret(token)) return hit("generic");
      return token;
    });
    return { value: text, count, kinds };
  }

  /** Walk any JSON value and redact every string in place, leaving image payloads intact. */
  redactJson<T>(input: T): RedactionResult<T> {
    let count = 0;
    const kinds: Record<string, number> = {};
    const walk = (node: Json, parent?: { [key: string]: Json }, key?: string): Json => {
      if (typeof node === "string") {
        if (key === "image_url" || node.startsWith("data:") || (key === "data" && parent && parent.type === "base64")) return node;
        const result = this.redactText(node);
        count += result.count;
        for (const [name, hits] of Object.entries(result.kinds)) bump(kinds, name);
        return result.value;
      }
      if (Array.isArray(node)) return node.map((item) => walk(item, undefined, key)) as Json;
      if (node && typeof node === "object") {
        const out: { [key: string]: Json } = {};
        for (const [k, v] of Object.entries(node)) out[k] = k === "image_url" ? v : walk(v as Json, node as { [key: string]: Json }, k);
        return out;
      }
      return node;
    };
    return { value: walk(input as unknown as Json) as unknown as T, count, kinds };
  }
}

/** Mask a value for display: four leading characters and its length, never the middle. */
export function mask(value: string | null | undefined): string {
  if (!value) return "(none)";
  return `${value.slice(0, 4)}…(${value.length} chars)`;
}

export function redactText(text: string): string {
  return new SecretFirewall().redactText(text).value;
}
