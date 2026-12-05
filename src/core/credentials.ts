import fs from "node:fs";
import path from "node:path";
import { acquireLease, BrokerConfig, Lease, revokeLease, SafeError } from "./broker";
import { Provider, ProviderAuth } from "./registry";

export const LEASE_TTL_SECONDS = 4 * 3600;

export interface UpstreamCredential {
  token: string | null;
  scheme: "authorization" | "x-api-key";
  source: "broker" | "key" | "none";
}

export interface LeaseEvent {
  event: "lease";
  provider: string;
  consumer: string;
  server: string;
  ttlSeconds: number;
}

function modeOnly(pathname: string): string {
  return pathname.split(path.sep).slice(-1)[0];
}

/**
 * One credential per upstream hop, by construction: a provider's token is handed only to the
 * code building that provider's request. Values are never logged.
 */
export class Credentials {
  private leases = new Map<string, Lease>();

  constructor(
    private readonly broker: BrokerConfig | null,
    private readonly secretsDir: string,
    private readonly onEvent: (event: LeaseEvent) => void = () => {},
  ) {}

  static keyFile(secretsDir: string, providerId: string): string {
    return path.join(secretsDir, `${providerId.replace(/[^A-Za-z0-9_.-]/g, "_")}.key`);
  }

  /** Store a direct key in an owner-only file; returns only a mask. */
  static storeKey(secretsDir: string, providerId: string, value: string): void {
    const clean = value.trim();
    if (!clean || /\s/.test(clean)) throw new SafeError("a key cannot be empty or contain whitespace");
    fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
    const file = Credentials.keyFile(secretsDir, providerId);
    fs.writeFileSync(file, clean, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ACLs replace modes on Windows */
    }
  }

  describe(auth: ProviderAuth): string {
    if (auth.type === "none") return "none";
    if (auth.type === "key") return "key file";
    return `broker lease (${auth.consumerId || "flaude"} → ${auth.brokerServer || "?"})`;
  }

  available(provider: Provider): { ok: boolean; reason?: string } {
    const auth = provider.auth || { type: "none" };
    if (auth.type === "none") return { ok: true };
    if (auth.type === "key") {
      const file = Credentials.keyFile(this.secretsDir, provider.id);
      return fs.existsSync(file) ? { ok: true } : { ok: false, reason: `no key file (${modeOnly(file)}); add one with: flaude-admin key ${provider.id}` };
    }
    return this.broker ? { ok: true } : { ok: false, reason: "no broker credentials on this machine" };
  }

  /** Revoke every lease this session holds (R118). Leases are short-lived, so a failed revoke only costs time. */
  async revokeAll(reason = "flaude-session-end"): Promise<{ revoked: number; failed: number }> {
    const held = [...this.leases.values()];
    this.leases.clear();
    let revoked = 0;
    let failed = 0;
    if (!this.broker) return { revoked, failed };
    for (const lease of held) {
      if (!lease.leaseId) continue;
      const ok = await revokeLease(this.broker, lease.leaseId, reason);
      if (ok) revoked++;
      else failed++;
    }
    return { revoked, failed };
  }

  /** Drop a cached lease so the next request mints a fresh one. */
  invalidate(providerId: string): void {
    this.leases.delete(providerId);
  }

  async tokenFor(provider: Provider): Promise<UpstreamCredential> {
    const auth = provider.auth || { type: "none" };
    const scheme = auth.header || "authorization";
    if (auth.type === "none") return { token: null, scheme, source: "none" };
    if (auth.type === "key") {
      const file = Credentials.keyFile(this.secretsDir, provider.id);
      let value: string;
      try {
        value = fs.readFileSync(file, "utf8").trim();
      } catch {
        throw new SafeError(`provider '${provider.id}' has no key file (${modeOnly(file)}); add one with: flaude-admin key ${provider.id}`);
      }
      if (!value) throw new SafeError(`the key file for '${provider.id}' is empty`);
      return { token: value, scheme, source: "key" };
    }
    if (!this.broker) {
      throw new SafeError("this machine has no broker credentials (MCP_SECRET_BROKER_ADMIN_TOKEN or ~/.config/clitools/broker.env)");
    }
    const consumerId = auth.consumerId || "flaude";
    const serverId = auth.brokerServer || provider.id;
    const held = this.leases.get(provider.id);
    if (held && held.expiresAt - Date.now() > (held.ttlSeconds * 1000) / 2) {
      return { token: held.token, scheme, source: "broker" };
    }
    const lease = await acquireLease(this.broker, consumerId, serverId, LEASE_TTL_SECONDS);
    this.leases.set(provider.id, lease);
    this.onEvent({ event: "lease", provider: provider.id, consumer: consumerId, server: serverId, ttlSeconds: Math.round(lease.ttlSeconds) });
    return { token: lease.token, scheme, source: "broker" };
  }
}
