/**
 * On-demand local serving (R144). A GGUF or MLX entry is served by a process FLAUDE started, on
 * an ephemeral loopback port, with an explicit context size. It is stopped when the session that
 * asked for it ends, or when the model is switched away.
 *
 * Portable by construction: a port is handed over, never a file descriptor; no process groups;
 * a process is signalled only after FLAUDE has proved it is the one it started.
 */
import { ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { SafeError } from "../core/broker";
import { resolvePaths } from "../core/paths";
import { loadRegistry, Model, modelId, Provider, saveRegistry } from "../core/registry";
import { LibraryEntry } from "./scan";

export interface RunningServer {
  /** Identifies this run in messages and state. */
  token: string;
  entryId: string;
  slug: string;
  kind: "gguf" | "mlx";
  modelPath: string;
  pid: number;
  port: number;
  baseUrl: string;
  contextTokens: number | null;
  /** What the server reports as its model id; how ownership is verified. */
  marker: string;
  sessions: Array<{ sessionId: string; pid: number }>;
  startedAt: string;
  executable: string;
}

export interface ServeOptions {
  sessionId: string;
  contextTokens?: number;
  readyTimeoutMs?: number;
  stateDir?: string;
  registryFile?: string;
  /** The server program; resolved from PATH or FLAUDE_LLAMA_SERVER / FLAUDE_MLX_SERVER when absent. */
  executable?: string;
  /** Placed before FLAUDE's own arguments: an interpreter given as `executable` takes its script here. */
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  onProgress?: (message: string) => void;
}

export interface StopTarget {
  entryId?: string;
  sessionId?: string;
  token?: string;
}

export interface StopReport {
  stopped: RunningServer[];
  detached: RunningServer[];
  skipped: Array<{ server: RunningServer; reason: string }>;
}

const DEFAULT_CONTEXT = 32768;
const MIN_CONTEXT = 4096;
const DEFAULT_READY_TIMEOUT = 600_000;
const EXIT_TIMEOUT = 15_000;

const handles = new Map<string, ChildProcess>();

function stateFile(options: { stateDir?: string }): string {
  return path.join(options.stateDir || resolvePaths().stateDir, "local-servers.json");
}

function loadState(file: string): RunningServer[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((s) => s && s.token && s.pid && s.port) : [];
  } catch {
    return [];
  }
}

function saveState(file: string, servers: RunningServer[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(servers, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ACLs replace modes on Windows */
  }
  fs.renameSync(tmp, file);
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** A program on PATH; `.cmd` and `.bat` shims are refused because they cannot be spawned without a shell. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const windows = process.platform === "win32";
  const names = windows ? [`${name}.exe`, name] : [name];
  for (const dir of (env.PATH || "").split(windows ? ";" : ":")) {
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      if (isExecutable(full) && !/\.(cmd|bat)$/i.test(full)) return full;
    }
  }
  return null;
}

function resolveServer(kind: "gguf" | "mlx", override?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (override) {
    if (isExecutable(override) && !/\.(cmd|bat)$/i.test(override)) return override;
    throw new SafeError(`the server program '${override}' is not an executable file`);
  }
  if (kind === "gguf") {
    const found = env.FLAUDE_LLAMA_SERVER || findOnPath("llama-server", env);
    if (found && isExecutable(found)) return found;
    throw new SafeError("serving a GGUF model needs llama.cpp's `llama-server` on PATH (brew install llama.cpp, or the llama.cpp release for your platform), or FLAUDE_LLAMA_SERVER set to its full path");
  }
  if (process.platform !== "darwin" || !/^(arm64|aarch64)$/.test(os.arch())) {
    throw new SafeError("MLX models run on Apple Silicon Macs only; on this machine serve a GGUF build of the model instead");
  }
  const found = env.FLAUDE_MLX_SERVER || findOnPath("mlx_lm.server", env);
  if (found && isExecutable(found)) return found;
  throw new SafeError("serving an MLX model needs `mlx_lm.server` on PATH (pip install mlx-lm), or FLAUDE_MLX_SERVER set to its full path");
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // A process of another user answers EPERM: it exists.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ask the server on that port what it serves. Null when nothing answers. */
async function servedModelId(port: number): Promise<string | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ id?: string }> };
    const id = body?.data?.[0]?.id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

async function healthy(port: number): Promise<boolean> {
  for (const route of ["/health", "/v1/models"]) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(2500) });
      if (res.ok) return true;
    } catch {
      /* not up yet */
    }
  }
  return false;
}

const samePath = (a: string, b: string): boolean => a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/**
 * Ownership is proved, never assumed from a PID. The process must exist and the port must
 * answer with the model id FLAUDE asked it to serve.
 */
async function verifyOwnership(server: RunningServer): Promise<{ ok: boolean; reason?: string }> {
  if (handles.has(server.token)) return { ok: true };
  if (!alive(server.pid)) return { ok: false, reason: "the process has already exited" };
  const served = await servedModelId(server.port);
  if (served === null) return { ok: false, reason: `nothing on port ${server.port} answers /v1/models, so the process could not be proved to be FLAUDE's` };
  if (served !== server.marker && !samePath(served, server.marker)) {
    return { ok: false, reason: `port ${server.port} serves '${served}', not '${server.marker}'` };
  }
  return { ok: true };
}

class Ring {
  private lines: string[] = [];
  push(text: string): void {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) this.lines.push(line.trim().slice(0, 200));
    }
    if (this.lines.length > 40) this.lines = this.lines.slice(-40);
  }
  toString(): string {
    return this.lines.join("\n");
  }
}

function buildCommand(server: string, entry: LibraryEntry, port: number, contextTokens: number, extraArgs: string[]): { args: string[]; marker: string } {
  if (entry.kind === "mlx") {
    const model = entry.path as string;
    return { args: [...extraArgs, "--model", model, "--host", "127.0.0.1", "--port", String(port)], marker: model };
  }
  const model = entry.path as string;
  // The alias is both the model id clients see and the proof that the port is FLAUDE's.
  return { args: [...extraArgs, "--model", model, "--alias", entry.slug, "--host", "127.0.0.1", "--port", String(port), "--ctx-size", String(contextTokens), "--parallel", "1"], marker: entry.slug };
}

function register(registryFile: string, server: RunningServer, entry: LibraryEntry): void {
  const registry = loadRegistry(registryFile);
  const providerId = entry.registration.providerId || `local-${server.slug}`;
  const provider: Provider = {
    id: providerId,
    name: entry.name,
    protocol: "openai",
    baseUrl: `${server.baseUrl}/v1`,
    auth: { type: "none" },
    local: true,
    options: { firstByteMs: 900_000 },
  };
  const model: Model = {
    id: modelId(providerId, server.marker),
    providerId,
    upstream: server.marker,
    displayName: entry.name,
    context: { tokens: server.contextTokens, source: "catalog", date: new Date().toISOString().slice(0, 10), note: "the window FLAUDE started the server with" },
    local: true,
  };
  registry.providers = registry.providers.filter((p) => p.id !== providerId).concat(provider);
  registry.models = registry.models.filter((m) => m.providerId !== providerId).concat(model);
  if (!Object.keys(registry.alias).length) registry.alias.flaude = model.id;
  registry.chain = registry.models.map((m) => m.id);
  saveRegistry(registryFile, registry);
}

function unregister(registryFile: string, server: RunningServer): void {
  const registry = loadRegistry(registryFile);
  const served = registry.models.filter((m) => m.id.startsWith("local-") && m.upstream === server.marker);
  if (!served.length) return;
  const gone = new Set(served.map((m) => m.providerId));
  registry.providers = registry.providers.filter((p) => !gone.has(p.id));
  registry.models = registry.models.filter((m) => !gone.has(m.providerId));
  for (const [name, id] of Object.entries(registry.alias)) {
    if (gone.has(id.split("/")[0])) {
      if (registry.models.length) registry.alias[name] = registry.models[0].id;
      else delete registry.alias[name];
    }
  }
  registry.chain = registry.models.map((m) => m.id);
  saveRegistry(registryFile, registry);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function terminate(server: RunningServer): Promise<void> {
  const handle = handles.get(server.token);
  if (!handle && !alive(server.pid)) return;
  try {
    if (handle) handle.kill();
    else process.kill(server.pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    return;
  }
  const gone = (): boolean => (handle ? handle.exitCode !== null || handle.signalCode !== null : !alive(server.pid));
  for (const until = Date.now() + EXIT_TIMEOUT; !gone() && Date.now() < until; ) await sleep(100);
  if (gone()) return;
  try {
    if (handle) handle.kill("SIGKILL");
    else process.kill(server.pid, "SIGKILL");
  } catch {
    /* it left between the check and the signal */
  }
  for (const until = Date.now() + 5000; !gone() && Date.now() < until; ) await sleep(100);
}

/** Servers still recorded. Dead ones are dropped from the state file as they are found. */
export function listLocalServers(options: { stateDir?: string } = {}): RunningServer[] {
  const file = stateFile(options);
  const all = loadState(file);
  const live = all.filter((server) => handles.has(server.token) || alive(server.pid));
  if (live.length !== all.length) saveState(file, live);
  return live;
}

/**
 * Serve an entry for one session. A server already serving that entry is reused; otherwise one
 * is started, waited for, registered, and recorded against the session.
 */
export async function startLocalServer(entry: LibraryEntry, options: ServeOptions): Promise<RunningServer> {
  if (entry.kind !== "gguf" && entry.kind !== "mlx") throw new SafeError(`'${entry.name}' is served by ${entry.kind === "ollama" ? "Ollama" : "another server"}; register it instead of starting one`);
  if (!entry.path || !fs.existsSync(entry.path)) throw new SafeError(`'${entry.path || entry.name}' is not on this machine any more`);
  const file = stateFile(options);
  const registryFile = options.registryFile || resolvePaths().registryFile;
  const note = options.onProgress || (() => undefined);
  const existing = listLocalServers(options).find((server) => server.entryId === entry.id);
  if (existing) {
    const proof = await verifyOwnership(existing);
    if (proof.ok) {
      if (!existing.sessions.some((s) => s.sessionId === options.sessionId)) existing.sessions.push({ sessionId: options.sessionId, pid: process.pid });
      saveState(file, listLocalServers(options).map((server) => (server.token === existing.token ? existing : server)));
      return existing;
    }
    note(`the recorded server for ${entry.name} is gone (${proof.reason}); starting a fresh one`);
  }

  const program = resolveServer(entry.kind, options.executable, options.env);
  const wanted = Number(options.contextTokens || entry.contextTokens || DEFAULT_CONTEXT);
  const contextTokens = Math.max(MIN_CONTEXT, Math.round(Number.isFinite(wanted) ? wanted : DEFAULT_CONTEXT));
  const timeout = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT;
  let lastError = "";

  for (let attempt = 1; attempt <= 3; attempt++) {
    const port = await freePort();
    const token = crypto.randomBytes(6).toString("hex");
    const { args, marker } = buildCommand(program, entry, port, contextTokens, options.extraArgs || []);
    note(`starting ${path.basename(program)} for ${entry.name} on 127.0.0.1:${port} (context ${contextTokens})`);
    const output = new Ring();
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: options.env || process.env });
    child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString("utf8")));
    handles.set(token, child);
    const exit: { value: { code: number | null; signal: string | null } | null } = { value: null };
    child.on("exit", (code, signal) => {
      exit.value = { code, signal };
      handles.delete(token);
    });
    child.on("error", (err) => {
      exit.value = { code: -1, signal: (err as NodeJS.ErrnoException).code || "error" };
      handles.delete(token);
    });

    const until = Date.now() + timeout;
    let ready = false;
    for (;;) {
      const exited = exit.value;
      if (exited) break;
      if (await healthy(port)) {
        ready = true;
        break;
      }
      if (Date.now() > until) break;
      await sleep(400);
    }
    if (ready) {
      // The model id proves the port is the server just started, not a neighbour.
      let served: string | null = null;
      for (let i = 0; i < 10 && served === null; i++) served = await servedModelId(port);
      if (served !== null && served !== marker && !samePath(served, marker)) {
        await terminate({ token, entryId: entry.id, slug: entry.slug, kind: entry.kind, modelPath: entry.path, pid: child.pid || 0, port, baseUrl: ``, contextTokens, marker, sessions: [], startedAt: "", executable: program });
        lastError = `the server reports '${served}' instead of '${marker}'`;
        continue;
      }
      const server: RunningServer = {
        token,
        entryId: entry.id,
        slug: entry.slug,
        kind: entry.kind,
        modelPath: entry.path,
        pid: child.pid as number,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        contextTokens,
        marker,
        sessions: [{ sessionId: options.sessionId, pid: process.pid }],
        startedAt: new Date().toISOString(),
        executable: program,
      };
      register(registryFile, server, entry);
      saveState(file, [...listLocalServers(options), server]);
      note(`${entry.name} is serving on ${server.baseUrl} as ${modelId(server.slug, marker)}`);
      return server;
    }
    const exited = exit.value;
    if (handles.has(token)) {
      await terminate({ token, entryId: entry.id, slug: entry.slug, kind: entry.kind, modelPath: entry.path, pid: child.pid || 0, port, baseUrl: ``, contextTokens, marker, sessions: [], startedAt: "", executable: program });
    }
    // For an interpreter, the script it was given says more than the interpreter's own name.
    const named = [path.basename(program), ...(options.extraArgs && options.extraArgs.length ? [path.basename(options.extraArgs[0])] : [])].join(" ");
    lastError = exited
      ? `${named} exited with ${exited.code !== null ? `code ${exited.code}` : exited.signal}${output.toString() ? `:\n${output.toString()}` : ""}`
      : `${named} did not become ready in ${Math.round(timeout / 1000)} s${output.toString() ? `:\n${output.toString()}` : ""}`;
    if (exited && exited.code !== 0 && !/address already in use|EADDRINUSE|failed to listen/i.test(output.toString())) break;
  }
  throw new SafeError(`could not serve ${entry.name}: ${lastError || "no attempt was made"}`);
}

/**
 * Detach a session from the servers it uses, and stop each server left with no session. A
 * process is signalled only after FLAUDE has proved it started it.
 */
export async function stopLocalServer(target: StopTarget, options: { stateDir?: string; registryFile?: string; onProgress?: (message: string) => void } = {}): Promise<StopReport> {
  const file = stateFile(options);
  const registryFile = options.registryFile || resolvePaths().registryFile;
  const report: StopReport = { stopped: [], detached: [], skipped: [] };
  let servers = listLocalServers(options);
  for (const server of servers) {
    const matches = (!target.token || server.token === target.token) && (!target.entryId || server.entryId === target.entryId) && (!target.sessionId || server.sessions.some((s) => s.sessionId === target.sessionId));
    if (!matches) continue;
    // Named without a session (as `flaude-admin stop <model>` does), the server goes for everyone.
    const sessions = target.sessionId ? server.sessions.filter((s) => target.sessionId !== s.sessionId) : [];
    if (sessions.length) {
      server.sessions = sessions;
      report.detached.push({ ...server });
      continue;
    }
    const proof = await verifyOwnership(server);
    if (!proof.ok) {
      report.skipped.push({ server, reason: proof.reason || "ownership could not be verified" });
      servers = servers.filter((s) => s.token !== server.token);
      continue;
    }
    options.onProgress?.(`stopping ${server.slug} (pid ${server.pid}, port ${server.port})`);
    await terminate(server);
    handles.delete(server.token);
    unregister(registryFile, server);
    servers = servers.filter((s) => s.token !== server.token);
    report.stopped.push(server);
  }
  saveState(file, servers);
  return report;
}

/** Stop servers whose sessions ended without releasing them: a crashed launcher, a killed terminal. */
export async function reapOrphanedServers(options: { stateDir?: string; registryFile?: string; onProgress?: (message: string) => void } = {}): Promise<StopReport> {
  const combined: StopReport = { stopped: [], detached: [], skipped: [] };
  for (const server of listLocalServers(options)) {
    const orphans = server.sessions.filter((s) => s.pid !== process.pid && !alive(s.pid)).map((s) => s.sessionId);
    for (const sessionId of orphans) {
      const result = await stopLocalServer({ token: server.token, sessionId }, options);
      combined.stopped.push(...result.stopped);
      combined.detached.push(...result.detached);
      combined.skipped.push(...result.skipped);
    }
  }
  return combined;
}
