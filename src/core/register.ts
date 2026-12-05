/**
 * Provider registration and endpoint discovery, shared by the command line and the control API.
 */
import { Credentials } from "./credentials";
import { Model, modelId, Protocol, Provider, ProviderAuth, readJson, Registry, writeJsonAtomic } from "./registry";

export interface RegisterInput {
  id: string;
  name?: string;
  url: string;
  protocol?: Protocol | "";
  models: string[];
  auth: "none" | "key" | "broker";
  key?: string;
  brokerServer?: string;
  consumerId?: string;
  context?: number | null;
  numCtx?: number | null;
  alias?: string | null;
}

export interface RegisterResult {
  provider: Provider;
  models: Model[];
  created: boolean;
}

export function guessProtocol(url: string, hint?: string): Protocol {
  if (hint === "anthropic" || hint === "openai" || hint === "ollama") return hint;
  if (/ollama/i.test(url) || /:11434/.test(url)) return "ollama";
  if (/anthropic/i.test(url)) return "anthropic";
  return "openai";
}

/** Register or replace one provider and its models. Never invents a context window. */
export function registerProvider(registry: Registry, input: RegisterInput): RegisterResult {
  const id = input.id.trim();
  const url = input.url.trim().replace(/\/+$/, "");
  if (!id || !/^https?:\/\//.test(url)) throw new Error("a provider needs an id and an http(s) url");
  if (!input.models.length) throw new Error("a provider needs at least one model");
  const protocol = guessProtocol(url, input.protocol);
  const local = /127\.0\.0\.1|localhost|\[::1\]/.test(url);
  const auth: ProviderAuth =
    input.auth === "broker"
      ? { type: "broker", brokerServer: input.brokerServer || id, consumerId: input.consumerId || "flaude" }
      : input.auth === "key"
        ? { type: "key" }
        : { type: "none" };
  const created = !registry.providers.some((p) => p.id === id);
  const provider: Provider = {
    id,
    name: input.name || id,
    protocol,
    baseUrl: url,
    auth,
    local: local || undefined,
    options: protocol === "ollama" && input.numCtx && input.numCtx > 0 ? { num_ctx: input.numCtx } : undefined,
  };
  registry.providers = registry.providers.filter((p) => p.id !== id).concat(provider);
  const context = input.context && input.context > 0 ? input.context : null;
  const date = new Date().toISOString().slice(0, 10);
  // Only this provider's own models are replaced; another provider may serve the same model name.
  const kept = registry.models.filter((m) => m.providerId !== id);
  const added: Model[] = input.models.map((upstream) => ({
    id: modelId(id, upstream),
    providerId: id,
    upstream,
    context: {
      tokens: context,
      source: context ? "catalog" : "unknown",
      date,
      note: context ? (protocol === "ollama" ? "window FLAUDE requests from the server (num_ctx)" : "value supplied at registration") : undefined,
    },
    local: local || undefined,
    cloud: !local,
  }));
  registry.models = kept.concat(added);
  const alias = input.alias === undefined ? (Object.keys(registry.alias).length ? null : "flaude") : input.alias;
  if (alias) registry.alias[alias] = added[0].id;
  registry.chain = registry.models.map((m) => m.id);
  return { provider, models: added, created };
}

/** A direct key is written once, owner-only, and its fingerprint joins the outbound firewall. */
export function storeKey(
  files: { secretsDir: string; fingerprintFile: string },
  providerId: string,
  value: string,
  firewall: { salt: string; register(value: string, provider: string): { provider: string; fingerprint: string } },
): void {
  Credentials.storeKey(files.secretsDir, providerId, value);
  const entry = firewall.register(value, providerId);
  const store = readJson<{ salt: string; entries: Array<{ provider: string; fingerprint: string }> }>(files.fingerprintFile, null);
  writeJsonAtomic(files.fingerprintFile, {
    salt: store?.salt || firewall.salt,
    entries: [...(store?.entries || []).filter((e) => e.provider !== providerId), entry],
  });
}

export interface DiscoverStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DiscoverResult {
  ok: boolean;
  protocol: Protocol;
  models: string[];
  steps: DiscoverStep[];
}

function modelsUrl(baseUrl: string, protocol: Protocol): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (protocol === "ollama") return `${base.replace(/\/v1$/, "")}/api/tags`;
  if (protocol === "anthropic") return `${base}${/\/v\d+$/.test(base) ? "" : "/v1"}/models`;
  return `${base}/models`;
}

function headersFor(protocol: Protocol, key?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (key) {
    if (protocol === "anthropic") headers["x-api-key"] = key;
    else headers.authorization = `Bearer ${key}`;
  }
  if (protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
  return headers;
}

async function getJson(url: string, headers: Record<string, string>, timeoutMs = 15000): Promise<{ status: number; json: any; text: string; code: string | null }> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text, code: null };
  } catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code || (err as Error)?.name || "error";
    return { status: 0, json: null, text: "", code };
  }
}

function listOf(json: any, protocol: Protocol): string[] {
  const items = protocol === "ollama" ? json?.models : json?.data;
  if (!Array.isArray(items)) return [];
  return items.map((item: any) => String(item?.id ?? item?.name ?? "")).filter(Boolean).sort();
}

/** Ask an endpoint which models it serves, step by step, without ever printing the credential. */
export async function discover(baseUrl: string, protocolHint?: string, key?: string): Promise<DiscoverResult> {
  const base = baseUrl.trim().replace(/\/+$/, "");
  const steps: DiscoverStep[] = [];
  let protocol: Protocol;
  try {
    protocol = guessProtocol(base, protocolHint);
  } catch {
    return { ok: false, protocol: "openai", models: [], steps: [{ name: "address", ok: false, detail: "the url is not a valid http(s) address" }] };
  }
  steps.push({ name: "address", ok: true, detail: base });

  const attempts: Protocol[] = protocolHint ? [protocol] : protocol === "ollama" ? ["ollama"] : ["openai", "anthropic"];
  let result: { status: number; json: any; text: string; code: string | null } | null = null;
  for (const candidate of attempts) {
    result = await getJson(modelsUrl(base, candidate), headersFor(candidate, key));
    if (result.status !== 404 || candidate === attempts[attempts.length - 1]) {
      protocol = candidate;
      break;
    }
  }
  const reached = result!;
  if (reached.status === 0) {
    steps.push({ name: "reach", ok: false, detail: `the endpoint did not answer (${reached.code})` });
    return { ok: false, protocol, models: [], steps };
  }
  steps.push({ name: "reach", ok: true, detail: `HTTP ${reached.status} from ${modelsUrl(base, protocol).replace(/\/\/[^@/]+@/, "//<credentials>@")}` });
  if (reached.status === 401 || reached.status === 403) {
    steps.push({ name: "authentication", ok: false, detail: reached.status === 401 ? "the endpoint rejected the credential" : "the credential is not allowed to list models" });
    return { ok: false, protocol, models: [], steps };
  }
  steps.push({ name: "authentication", ok: true, detail: key ? "credential accepted" : "no credential needed" });
  if (reached.status === 404) {
    steps.push({ name: "discovery", ok: false, detail: "this endpoint does not list its models; enter the model names by hand" });
    return { ok: false, protocol, models: [], steps };
  }
  const models = listOf(reached.json, protocol);
  steps.push({ name: "discovery", ok: models.length > 0, detail: models.length ? `${models.length} model(s)` : `the answer was not a model list (HTTP ${reached.status})` });
  return { ok: models.length > 0, protocol, models, steps };
}
