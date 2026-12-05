import fs from "node:fs";
import path from "node:path";

export type Protocol = "anthropic" | "openai" | "ollama";

export interface ProviderAuth {
  type: "broker" | "key" | "none";
  brokerServer?: string;
  consumerId?: string;
  header?: "authorization" | "x-api-key";
}

export interface Provider {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  auth: ProviderAuth;
  local?: boolean;
  notes?: string;
  /** Vendor-specific request options, e.g. Ollama's `num_ctx`. */
  options?: Record<string, unknown>;
  /** Prices per million tokens with their source; absent means the cost is unknown, never estimated. */
  pricing?: { inputPerMillion: number; outputPerMillion: number; currency: string; source: string; date: string };
}

export interface ContextInfo {
  tokens: number | null;
  source: "measured" | "catalog" | "unknown";
  date?: string;
  note?: string;
}

export interface Model {
  id: string;
  providerId: string;
  upstream: string;
  displayName?: string;
  context: ContextInfo;
  grade?: "A" | "B" | "C" | null;
  /** Set by `flaude-admin test`: when the model was certified and what was measured. */
  certified?: Record<string, unknown>;
  local?: boolean;
  cloud?: boolean;
}

export interface Registry {
  version: 1;
  /** Names Claude Code may send; each resolves to a model id. */
  alias: Record<string, string>;
  /** Failover order of model ids for sessions that have not chosen one. */
  chain: string[];
  providers: Provider[];
  models: Model[];
  /** Re-certify a cloud model when its result is this many days old (default 7; 0 turns the schedule off). */
  certifyEveryDays?: number;
}

export function emptyRegistry(): Registry {
  return { version: 1, alias: {}, chain: [], providers: [], models: [] };
}

export function modelId(providerId: string, upstream: string): string {
  return `${providerId}/${upstream}`;
}

export function readJson<T>(file: string, fallback: T | null = null): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    /* ACLs replace modes on Windows */
  }
  fs.renameSync(tmp, file);
}

export function loadRegistry(file: string): Registry {
  const raw: Partial<Registry> = readJson<Partial<Registry>>(file, null) || {};
  const reg: Registry = {
    version: 1,
    alias: raw.alias && typeof raw.alias === "object" ? raw.alias : {},
    chain: Array.isArray(raw.chain) ? raw.chain : [],
    providers: Array.isArray(raw.providers) ? raw.providers : [],
    models: Array.isArray(raw.models) ? raw.models : [],
    ...(typeof raw.certifyEveryDays === "number" ? { certifyEveryDays: raw.certifyEveryDays } : {}),
  };
  reg.models = reg.models.filter((m) => m && m.id && m.providerId && m.upstream);
  // Anything not on this machine is served by someone's cloud (R145); older registrations predate the flag.
  for (const model of reg.models) if (model.local !== true && model.cloud === undefined) model.cloud = true;
  return reg;
}

export function saveRegistry(file: string, reg: Registry): void {
  writeJsonAtomic(file, reg);
}

export interface Target {
  provider: Provider;
  model: Model;
}

/** Resolve what Claude Code sent: a model id, an alias, or null. */
export function resolveModel(reg: Registry, name: string | undefined | null): Target | null {
  if (!name) return null;
  const id = reg.alias[name] || name;
  const model = reg.models.find((m) => m.id === id);
  if (!model) return null;
  const provider = reg.providers.find((p) => p.id === model.providerId);
  if (!provider) return null;
  return { provider, model };
}

export function contextLabel(model: Model): string {
  const c = model.context;
  if (!c || c.tokens == null) return `unknown${c?.source && c.source !== "unknown" ? ` (${c.source})` : ""}`;
  const k = c.tokens >= 1000 ? `${Math.round(c.tokens / 1000)}K` : String(c.tokens);
  return `${c.source} ${k}`;
}
