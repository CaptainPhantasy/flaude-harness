#!/usr/bin/env node
/**
 * `flaude`: the harness launcher. Starts this session's router, scrubs inherited provider keys,
 * points Claude Code at the router, and runs it in FLAUDE's own config dir.
 * Portable by construction: no fd passing, no process groups, no POSIX-only calls.
 */
import { ChildProcess, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadBrokerConfig, SafeError } from "../core/broker";
import { CERTIFY_LOCK_MS, staleModels } from "../cli/certify";
import { Credentials } from "../core/credentials";
import { lockHeld } from "../core/lock";
import { FlightRecorder } from "../core/log";
import { resolvePaths } from "../core/paths";
import { loadRegistry, Provider, readJson, Registry, resolveModel, writeJsonAtomic } from "../core/registry";
import { FingerprintStore, SecretFirewall } from "../core/redact";
import { stopLocalServer } from "../local";
import { RouterHandle, startRouter } from "../router/server";

const TIERS = ["OPUS", "SONNET", "HAIKU", "FABLE"] as const;
const PROVIDER_PREFIXES =
  "ANTHROPIC|OPENAI|DEEPSEEK|ZAI|Z_AI|ZHIPU|GEMINI|GOOGLE|MINIMAX|OPENROUTER|GROQ|MISTRAL|MENLO|XAI|COHERE|TOGETHER|FIREWORKS|PERPLEXITY|REPLICATE|HF_|HUGGINGFACE|AZURE|BEDROCK|VERTEX|OLLAMA|CEREBRAS|SAMBANOVA|NVIDIA|QWEN|DASHSCOPE|MOONSHOT|KIMI|BAIDU|STEPFUN|GLM";
const SECRET_SUFFIX = "(?:_API_KEY|_AUTH_TOKEN|_ACCESS_TOKEN|_SECRET_KEY|_SECRET|_PASSWORD|_TOKEN|_KEY)$";

/** Remove every inherited provider credential and model pin (R103). */
export function scrubEnv(env: NodeJS.ProcessEnv, registry?: Registry): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  const suffix = new RegExp(`^(?:${PROVIDER_PREFIXES})[A-Z0-9_]*${SECRET_SUFFIX}`, "i");
  const pins = new Set(["CLAUDE_CODE_MAX_CONTEXT_TOKENS", "CLAUDE_CODE_AUTO_COMPACT_WINDOW"]);
  const extra = new Set<string>();
  for (const provider of registry?.providers || []) {
    for (const name of (provider as Provider & { env?: string[] }).env || []) extra.add(name);
  }
  for (const key of Object.keys(out)) {
    if (key.startsWith("ANTHROPIC_") || suffix.test(key) || pins.has(key) || extra.has(key)) delete out[key];
  }
  return out;
}

/**
 * Management words that cannot begin a prompt. Each runs the matching `flaude-admin` command, so
 * `flaude doctor`, `flaude update` and the rest work without a second program name.
 */
export const ADMIN_WORDS: ReadonlySet<string> = new Set([
  "doctor", "update", "rollback", "uninstall", "install-doctor", "export", "log", "cost", "status", "sessions", "models", "ledger", "goal",
]);
const USE_FLAGS = ["--dry-run", "--json", "--session", "--session-only"];

/** True when every argument is a flag or a flag's value: nothing in the list can be a prompt. */
function onlyFlags(args: string[]): boolean {
  let wantsValue = false;
  for (const arg of args) {
    if (wantsValue) wantsValue = false;
    else if (arg.startsWith("-")) wantsValue = !arg.includes("=");
    else return false;
  }
  return true;
}

/**
 * The arguments to hand to `flaude-admin`, or null when this is a launch of Claude Code. A word
 * followed by other words is a prompt ("log the results to a file"), not a command.
 */
export function adminArgs(argv: string[], registry: Registry | null): string[] | null {
  const [word, ...rest] = argv;
  if (!word || word.startsWith("-")) return null;
  if (ADMIN_WORDS.has(word)) return onlyFlags(rest) ? argv : null;
  if (word === "import") return rest.length === 1 && fs.existsSync(rest[0]) ? argv : null;
  if (word !== "use") return null;
  // Forwarded when a registered model or one of the command's flags is named, so a prompt that
  // begins with "use" still reaches Claude Code.
  if (registry && rest[0] && !rest[0].startsWith("-") && resolveModel(registry, rest[0])) return argv;
  return rest.some((arg) => USE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) ? argv : null;
}

/** Drop FLAUDE's own launch flags so the caller's values never fight the overlay. */
export function passthroughArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--settings" || arg === "--setting-sources") {
      i++;
      continue;
    }
    if (arg.startsWith("--settings=") || arg.startsWith("--setting-sources=")) continue;
    out.push(arg);
  }
  return out;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Locate the Claude Code entry point: FLAUDE_CLAUDE_BIN, then PATH. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): { command: string; viaShell: boolean } | null {
  if (env.FLAUDE_CLAUDE_BIN && fs.existsSync(env.FLAUDE_CLAUDE_BIN)) {
    return { command: env.FLAUDE_CLAUDE_BIN, viaShell: false };
  }
  const windows = process.platform === "win32";
  const names = windows ? ["claude.exe", "claude.cmd", "claude.bat", "claude"] : ["claude"];
  for (const dir of (env.PATH || "").split(windows ? ";" : ":")) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return { command: candidate, viaShell: windows && /\.(cmd|bat)$/i.test(candidate) };
    }
  }
  return null;
}

/**
 * True when `claude` on PATH already appends the steward prompt. The steward launcher is known by
 * what it does, not by a word in its first bytes: it writes a `system-prompt.md` and passes it with
 * `--append-system-prompt`. Anything else is treated as plain Claude Code, and FLAUDE appends the
 * prompt itself, so no machine silently runs without the steward rules.
 */
export function isStewardWrapped(command: string): boolean {
  try {
    if (/steward[/\\]bin[/\\]claude-launcher/i.test(fs.realpathSync(command))) return true;
    const handle = fs.openSync(command, "r");
    const buffer = Buffer.alloc(8192);
    const read = fs.readSync(handle, buffer, 0, 8192, 0);
    fs.closeSync(handle);
    const head = buffer.subarray(0, read).toString("utf8");
    return head.startsWith("#!") && /steward/i.test(head) && /--append-system-prompt/.test(head) && /system-prompt\.md/.test(head);
  } catch {
    return false;
  }
}

function supportsFlag(command: string, flag: string, viaShell: boolean): boolean {
  const probe = path.join(os.tmpdir(), `flaude-probe-${process.pid}.txt`);
  try {
    fs.writeFileSync(probe, "probe\n");
    const result = viaShell
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", command, flag, probe, "--version"], { stdio: "ignore", timeout: 15_000 })
      : spawnSync(command, [flag, probe, "--version"], { stdio: "ignore", timeout: 15_000 });
    // A `claude` that does not answer `--version` within 15 s is not probed further: the prompt then travels as text, which every build accepts.
    return result.status === 0;
  } catch {
    return false;
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      /* the probe file is ours and temporary */
    }
  }
}

/** Where the steward prompt comes from on this machine: the steward install, or FLAUDE's bundled copy. */
export function stewardPromptFile(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.STEWARD_PROMPT === "0") return null;
  const installed = path.join(env.STEWARD_ROOT || path.join(os.homedir(), ".local", "share", "steward"), "system-prompt.md");
  if (fs.existsSync(installed)) return installed;
  const bundled = path.join(__dirname, "..", "..", "..", "steward", "system-prompt.md");
  return fs.existsSync(bundled) ? bundled : null;
}

function quoteCmd(arg: string): string {
  if (!/[\s"^&|<>()%!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/** What the launcher tells Claude Code about the window: a known value, or nothing (never a guess). */
export function contextEnv(window: number | null): Record<string, string> {
  return window && window > 0 ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(window), CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window) } : {};
}

/**
 * The window the harness is told about: the active model's known window, else the smallest known
 * window of the chain, so a failover never lands on a model smaller than what was promised. On a
 * model with a smaller window than the one the session grew into, the router sends a trimmed view.
 */
export function governorWindow(registry: Registry, model: string): number | null {
  const chain = registry.chain.length ? registry.chain : registry.models.map((m) => m.id);
  const windows = chain.map((id) => registry.models.find((m) => m.id === id)?.context?.tokens ?? null).filter((n): n is number => typeof n === "number" && n > 0);
  const chosen = registry.models.find((m) => m.id === model);
  const provider = chosen ? registry.providers.find((p) => p.id === chosen.providerId) : undefined;
  const numCtx = Number(provider?.options?.num_ctx);
  const advertised = chosen?.context?.tokens ?? null;
  // A server asked for a smaller context than its model advertises truncates silently beyond it.
  const active = advertised !== null && provider?.protocol === "ollama" && numCtx > 0 ? Math.min(advertised, numCtx) : advertised;
  if (active && active > 0) return active;
  return windows.length ? Math.min(...windows) : null;
}

/** Start `flaude-admin certify --stale` detached. It takes its own lock, so sessions that start together share one run. */
export function scheduleCertification(stateDir: string, env: NodeJS.ProcessEnv): boolean {
  if (lockHeld(path.join(stateDir, "certify.lock"), CERTIFY_LOCK_MS)) return false;
  const child = spawn(process.execPath, [path.join(__dirname, "..", "cli", "flaude-admin.js"), "certify", "--stale", "--quiet"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();
  return true;
}

function newSessionId(): string {
  return `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${crypto.randomBytes(3).toString("hex")}`;
}

export async function main(argv: string[]): Promise<number> {
  const paths = resolvePaths();
  const registryFile = paths.registryFile;
  const handOff = adminArgs(argv, null) ?? (argv[0] === "use" ? adminArgs(argv, loadRegistry(registryFile)) : null);
  if (handOff) {
    // Required here, at call time: the control plane imports this module's helpers.
    const admin = require("../cli/flaude-admin") as typeof import("../cli/flaude-admin");
    return admin.main(handOff);
  }
  for (const dir of [paths.flaudeHome, paths.stateDir, paths.sessionsDir, paths.secretsDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const claude = findClaude();
  if (!claude) {
    process.stderr.write("flaude: Claude Code (`claude`) was not found on PATH; set FLAUDE_CLAUDE_BIN to its full path.\n");
    return 127;
  }
  const registry = loadRegistry(paths.registryFile);
  const has = (id: string | undefined | null): string | null => (id && registry.models.some((m) => m.id === id) ? id : null);
  const active = has(readJson<{ model: string }>(paths.activeModelFile, null)?.model);
  const model = active || has(registry.alias.flaude) || registry.models[0]?.id || "flaude";

  const firewall = new SecretFirewall(readJson<FingerprintStore>(paths.fingerprintFile, null));
  const sessionId = process.env.FLAUDE_SESSION || newSessionId();
  const sessionDir = path.join(paths.sessionsDir, sessionId);
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const log = new FlightRecorder([paths.flightLog, path.join(sessionDir, "router.log")]);
  const credentials = new Credentials(loadBrokerConfig(), paths.secretsDir, (event) => log.write({ ...event, session: sessionId }));
  const revokeLeases = async (): Promise<void> => {
    const result = await credentials.revokeAll(`flaude-session-end:${sessionId}`);
    log.write({ event: "lease-revoked", session: sessionId, ...result });
  };
  const router: RouterHandle = await startRouter({ sessionId, registry, credentials, log, sessionDir, stateDir: paths.stateDir, registryFile: paths.registryFile, paths, fingerprintFile: paths.fingerprintFile, projectDir: process.cwd(), firewall, activeModel: active });
  // A fault in the router must not take the session down with it: log it, put the listener back
  // on the same port, and let Claude Code's own retry reach it (R113).
  const survive = (where: string, err: unknown): void => {
    log.write({ event: "router-fault", session: sessionId, where, message: String((err as Error)?.stack || err).slice(0, 600) });
    if (!router.isListening()) void router.recover().catch(() => undefined);
  };
  process.on("uncaughtException", (err) => survive("uncaughtException", err));
  process.on("unhandledRejection", (err) => survive("unhandledRejection", err));

  const env = scrubEnv(process.env, registry);
  env.CLAUDE_CONFIG_DIR = paths.flaudeHome;
  env.FLAUDE_SESSION = sessionId;
  env.FLAUDE_HOME = paths.flaudeHome;
  env.FLAUDE_STATE_DIR = paths.stateDir;
  // What the mod and the hooks need to reach the control plane without assuming anything about PATH.
  env.FLAUDE_NODE = process.execPath;
  env.FLAUDE_ADMIN = path.join(__dirname, "..", "cli", "flaude-admin.js");
  env.FLAUDE_APP = path.join(__dirname, "..", "..", "..");
  try {
    writeJsonAtomic(path.join(paths.stateDir, "current.json"), { sessionId, pid: process.pid, startedAt: new Date().toISOString() });
  } catch {
    /* a convenience pointer for the newest session */
  }
  env.ANTHROPIC_BASE_URL = router.baseUrl;
  env.ANTHROPIC_AUTH_TOKEN = router.sessionKey;
  env.ANTHROPIC_MODEL = model;
  const tiers = Object.fromEntries(TIERS.map((tier) => [`ANTHROPIC_DEFAULT_${tier}_MODEL`, model]));
  Object.assign(env, tiers);
  env.API_TIMEOUT_MS = env.API_TIMEOUT_MS || "3000000";
  if (env.HERDR_AGENT === undefined) env.HERDR_AGENT = "claude";
  if (env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === undefined) env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  // Auto mode's safety check is a vendor-side classifier the router cannot carry; without this it
  // stalls on every action. The other routed harnesses on this machine set the same switch.
  env.CLAUDE_CODE_AUTO_MODE_SERVER = env.FLAUDE_AUTO_MODE_SERVER === "1" ? "1" : "0";
  // The harness's own compaction point follows the active model's known window (R124).
  const window = governorWindow(registry, model);
  const windowEnv = contextEnv(window);
  Object.assign(env, windowEnv);

  // A flag-tier settings overlay outranks anything a user settings file pins.
  const overlay = path.join(sessionDir, "settings.json");
  writeJsonAtomic(overlay, {
    env: { ANTHROPIC_BASE_URL: router.baseUrl, ANTHROPIC_AUTH_TOKEN: router.sessionKey, ANTHROPIC_MODEL: model, ...tiers, ...windowEnv, CLAUDE_CODE_AUTO_MODE_SERVER: env.CLAUDE_CODE_AUTO_MODE_SERVER },
  });

  const args: string[] = [];
  const promptFile = isStewardWrapped(claude.command) ? null : stewardPromptFile();
  if (promptFile) {
    if (supportsFlag(claude.command, "--append-system-prompt-file", claude.viaShell)) args.push("--append-system-prompt-file", promptFile);
    else args.push("--append-system-prompt", fs.readFileSync(promptFile, "utf8"));
  }
  const pluginDir = path.join(__dirname, "..", "..", "..", "plugin");
  if (fs.existsSync(path.join(pluginDir, ".claude-plugin", "plugin.json"))) args.push("--plugin-dir", pluginDir);
  args.push("--settings", overlay, "--setting-sources", "user", ...passthroughArgs(argv));

  log.write({ event: "session-start", session: sessionId, pid: process.pid, router: router.port, claude: path.basename(claude.command), model, stewardPrompt: promptFile ? "appended" : isStewardWrapped(claude.command) ? "launcher" : "none" });

  // Certification on a schedule (R126): a cloud model whose result is due is measured again in the
  // background. A local model is never loaded there.
  const due = staleModels(registry).filter((m) => m.local !== true);
  if (due.length) log.write({ event: "certify-scheduled", session: sessionId, models: due.map((m) => m.id), started: scheduleCertification(paths.stateDir, env) });

  const child: ChildProcess = claude.viaShell
    ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", [claude.command, ...args].map(quoteCmd).join(" ")], { env, stdio: "inherit" })
    : spawn(claude.command, args, { env, stdio: "inherit" });

  let shuttingDown = false;
  const shutdown = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    void router
      .close()
      .then(revokeLeases)
      // A local model this session started is stopped with the session (R144).
      .then(() => stopLocalServer({ sessionId }, { stateDir: paths.stateDir, registryFile: paths.registryFile }))
      .catch(() => undefined)
      .finally(() => {
      try {
        fs.rmSync(overlay, { force: true });
      } catch {
        /* the overlay is ours and per-session */
      }
      log.write({ event: "session-end", session: sessionId, code, signal: signal ?? null, requests: router.state().requests });
      process.exit(code ?? (signal ? 128 : 1));
    });
  };
  child.on("error", (err) => {
    process.stderr.write(`flaude: could not start Claude Code (${(err as NodeJS.ErrnoException).code || "error"}).\n`);
    shutdown(126, null);
  });
  child.on("exit", (code, signal) => shutdown(code, signal));
  // Ctrl-C reaches the child through the terminal's foreground group; forwarding it would cancel twice.
  process.on("SIGINT", () => undefined);
  for (const signal of ["SIGTERM", "SIGHUP", "SIGBREAK"] as NodeJS.Signals[]) {
    try {
      process.on(signal, () => child.kill(signal));
    } catch {
      /* not available on this platform */
    }
  }
  return new Promise<number>(() => undefined);
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`flaude: ${err instanceof SafeError ? err.message : (err as Error)?.message || "could not start"}\n`);
      process.exit(1);
    },
  );
}
