import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface BrokerConfig {
  url: string;
  adminToken: string;
}

export interface Lease {
  token: string;
  leaseId: string | null;
  ttlSeconds: number;
  acquiredAt: number;
  expiresAt: number;
}

/** An error whose message is safe to print: never a body, a header or a token. */
export class SafeError extends Error {}

function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, "");
  }
  return out;
}

/** Broker admin credentials: environment first, then the existing broker.env. */
export function loadBrokerConfig(env: NodeJS.ProcessEnv = process.env, envFile?: string): BrokerConfig | null {
  let url = env.MCP_SECRET_BROKER_URL || "";
  let adminToken = env.MCP_SECRET_BROKER_ADMIN_TOKEN || "";
  const file = envFile || path.join(os.homedir(), ".config", "clitools", "broker.env");
  if (!adminToken || !url) {
    try {
      const parsed = parseEnvFile(fs.readFileSync(file, "utf8"));
      adminToken = adminToken || parsed.MCP_SECRET_BROKER_ADMIN_TOKEN || "";
      url = url || parsed.MCP_SECRET_BROKER_URL || "";
    } catch {
      /* no file: environment only */
    }
  }
  if (!adminToken) return null;
  return { url: (url || "http://secretbroker").replace(/\/+$/, ""), adminToken };
}

/**
 * Mint a short-lived lease. The admin token travels only in the Authorization header.
 * Renewal is a fresh lease; no revoke endpoint is assumed.
 */
export async function acquireLease(
  cfg: BrokerConfig,
  consumerId: string,
  serverId: string,
  ttlSeconds: number,
  timeoutMs = 20000,
): Promise<Lease> {
  let res: Response;
  try {
    res = await fetch(`${cfg.url}/v1/leases`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ consumerId, serverId, ttlSeconds }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const code = (err as { cause?: { code?: string } })?.cause?.code || (err as Error)?.name || "Error";
    throw new SafeError(`the broker at ${cfg.url} did not answer a lease request (${code})`);
  }
  if (!res.ok) {
    throw new SafeError(`the broker refused a lease for consumer '${consumerId}' / server '${serverId}' (HTTP ${res.status})`);
  }
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new SafeError("the broker returned a lease that is not JSON (body withheld)");
  }
  const p = (payload || {}) as Record<string, unknown>;
  const token = p.token;
  if (typeof token !== "string" || !token || /\s/.test(token)) {
    throw new SafeError("the broker returned an invalid lease (body withheld)");
  }
  let ttl = typeof p.ttlSeconds === "number" ? p.ttlSeconds : ttlSeconds;
  if (p.expiresAt !== undefined) {
    const raw = p.expiresAt;
    let exp = typeof raw === "number" ? raw : Date.parse(String(raw));
    if (Number.isFinite(exp)) {
      if (exp > 1e12) exp /= 1000;
      ttl = Math.min(ttl, exp - Date.now() / 1000);
    }
  }
  ttl = Math.min(ttl, ttlSeconds);
  if (!Number.isFinite(ttl) || ttl <= 0) {
    throw new SafeError("the broker returned an expired lease (body withheld)");
  }
  const leaseId = typeof p.leaseId === "string" && p.leaseId ? p.leaseId : null;
  return { token, leaseId, ttlSeconds: ttl, acquiredAt: Date.now(), expiresAt: Date.now() + ttl * 1000 };
}

/** Revoke a lease by id. Best effort: a lease also simply expires. */
export async function revokeLease(cfg: BrokerConfig, leaseId: string, reason: string, timeoutMs = 8000): Promise<boolean> {
  try {
    const res = await fetch(`${cfg.url}/v1/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ leaseId, reason }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}
