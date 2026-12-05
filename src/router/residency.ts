/**
 * Residency policy (R141), opt-in and off by default. A project may say which kinds of provider
 * may see its work: `<project>/.flaude/residency.json`, for example
 *   { "allow": ["local"], "note": "client work never leaves this machine" }
 * or `{ "allow": ["broker", "deepseek"] }`. A provider is `local` when its address is loopback,
 * `broker` when it is reached through the secret broker, otherwise `direct`.
 */
import fs from "node:fs";
import path from "node:path";
import { Provider, readJson } from "../core/registry";

export type ProviderClass = "local" | "broker" | "direct";

export interface ResidencyPolicy {
  allow?: Array<ProviderClass | string>;
  note?: string;
}

export interface Decision {
  ok: boolean;
  reason?: string;
}

export function classify(provider: Provider): ProviderClass {
  if (provider.auth.type === "broker") return "broker";
  if (provider.local || /127\.0\.0\.1|localhost|\[::1\]/.test(provider.baseUrl)) return "local";
  return "direct";
}

export function policyFile(projectDir: string | undefined | null): string | null {
  return projectDir ? path.join(projectDir, ".flaude", "residency.json") : null;
}

/** Off by default: no file, or an empty allow list, means every provider is allowed. */
export function loadPolicy(projectDir: string | undefined | null): { file: string | null; policy: ResidencyPolicy | null } {
  const file = policyFile(projectDir);
  if (!file) return { file: null, policy: null };
  const policy = readJson<ResidencyPolicy>(file, null);
  if (!policy || typeof policy !== "object" || !Array.isArray(policy.allow) || !policy.allow.length) return { file, policy: null };
  return { file, policy };
}

export function check(policy: ResidencyPolicy | null, provider: Provider): Decision {
  if (!policy) return { ok: true };
  const allowed = policy.allow || [];
  if (allowed.includes(classify(provider)) || allowed.includes(provider.id)) return { ok: true };
  return { ok: false, reason: `${provider.id} is ${classify(provider)}, and this project's residency policy allows only ${allowed.join(", ")}${policy.note ? ` (${policy.note})` : ""}` };
}

/** The preferred target when it is allowed; otherwise the first allowed model in the user's chain order. */
export function nearest<T extends { provider: Provider }>(policy: ResidencyPolicy | null, preferred: T, order: T[]): { target: T; refused: T | null; reason: string | null } {
  const verdict = check(policy, preferred.provider);
  if (verdict.ok) return { target: preferred, refused: null, reason: null };
  const allowed = order.find((candidate) => check(policy, candidate.provider).ok);
  if (!allowed) return { target: preferred, refused: preferred, reason: `no registered provider satisfies this project's residency policy` };
  return { target: allowed, refused: preferred, reason: verdict.reason || "" };
}

/** True when the policy file changed since it was last read. */
export function policyStamp(file: string | null): number {
  if (!file) return 0;
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
