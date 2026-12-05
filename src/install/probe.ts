/**
 * The destination probe (R149): what is on this machine before anything is changed. Read-only;
 * it never prints a credential and never writes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_OLLAMA_URL, defaultRoots, loadLibraryConfig } from "../local/scan";
import { findOnPath } from "../local/serve";
import { InstallPaths, isWindows, otherHarnessDirs } from "./layout";
import { isStewardWrapped as launcherIsStewardWrapped } from "../launcher/flaude";

export interface ProbeReport {
  platform: string;
  shell: string;
  node: { path: string; version: string };
  claude: { path: string | null; version: string | null; stewardLauncher: boolean };
  python: { path: string | null; version: string | null };
  steward: { root: string; present: boolean; hooks: boolean; systemPrompt: boolean; fromEnv: boolean };
  broker: { envFile: string; present: boolean };
  servers: { ollamaUrl: string | null; ollamaReachable: boolean; ollamaModels: number; llamaServer: string | null; mlxServer: string | null; mlxSupported: boolean };
  roots: Array<{ path: string; exists: boolean; saved: boolean }>;
  hints: Array<{ volume: string; gguf: number }>;
  harnesses: Array<{ name: string; dir: string; present: boolean; endpoint: string | null; models: string[] }>;
  warnings: string[];
  blockers: string[];
}

const pad = (text: string, width: number): string => (text.length >= width ? text : text + " ".repeat(width - text.length));

function osDescription(): string {
  if (process.platform === "darwin") return `macOS ${os.release()} (${os.version()})`;
  if (process.platform === "win32") return `Windows ${os.release()}`;
  try {
    const release = fs.readFileSync("/etc/os-release", "utf8");
    const pretty = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(release);
    if (pretty) return pretty[1];
  } catch {
    /* not a distribution with os-release */
  }
  return `${os.type()} ${os.release()}`;
}

/** Claude Code's entry point: FLAUDE_CLAUDE_BIN, then PATH. Read-only. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FLAUDE_CLAUDE_BIN && fs.existsSync(env.FLAUDE_CLAUDE_BIN)) return env.FLAUDE_CLAUDE_BIN;
  const windows = process.platform === "win32";
  const names = windows ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  for (const dir of (env.PATH || "").split(windows ? ";" : ":")) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* not on this PATH entry */
      }
    }
  }
  return null;
}

/** True when the entry point is the steward launcher, which appends the steward prompt itself. One test, shared with the launcher. */
export const isStewardWrapped: (command: string) => boolean = launcherIsStewardWrapped;

export function findPython(env: NodeJS.ProcessEnv = process.env): { path: string | null; version: string | null } {
  let executable: string | null = null;
  if (isWindows()) {
    const launcher = spawnSync("py", ["-3", "-c", "import sys;print(sys.executable)"], { encoding: "utf8", timeout: 15000, env });
    if (launcher.status === 0 && launcher.stdout.trim()) executable = launcher.stdout.trim();
  }
  executable = executable || findOnPath("python3", env) || findOnPath("python", env);
  if (!executable && !isWindows()) {
    for (const candidate of ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"]) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        executable = candidate;
        break;
      } catch {
        /* not here */
      }
    }
  }
  if (!executable) return { path: null, version: null };
  const run = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 15000, env });
  return { path: executable, version: run.status === 0 ? (run.stdout || run.stderr).trim().replace(/^Python\s+/, "") : null };
}

/** The address a harness talks to, without anything a URL might carry in it. */
export function endpointOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return "(set, not a URL)";
  }
}

function describeHarness(dir: string): { present: boolean; endpoint: string | null; models: string[] } {
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
  } catch {
    return { present: fs.existsSync(dir), endpoint: null, models: [] };
  }
  const env = (settings.env || {}) as Record<string, unknown>;
  const models = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (/^ANTHROPIC_(DEFAULT_[A-Z]+_MODEL|MODEL)$/.test(key) && typeof value === "string" && value) models.add(value);
  }
  return { present: true, endpoint: endpointOf(env.ANTHROPIC_BASE_URL), models: [...models] };
}

/**
 * On macOS, external volumes often hold models. A glance two folders deep says where; it is a
 * hint for the person, not a scan, and it gives up after a couple of seconds.
 */
function volumeHints(budgetMs = 2000): Array<{ volume: string; gguf: number }> {
  if (process.platform !== "darwin") return [];
  const hints: Array<{ volume: string; gguf: number }> = [];
  const until = Date.now() + budgetMs;
  let volumes: string[];
  try {
    volumes = fs.readdirSync("/Volumes");
  } catch {
    return hints;
  }
  for (const volume of volumes) {
    if (Date.now() > until) break;
    const root = path.join("/Volumes", volume);
    let count = 0;
    let top: fs.Dirent[];
    try {
      top = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of top.slice(0, 500)) {
      if (entry.isFile() && /\.gguf$/i.test(entry.name)) count++;
      else if (entry.isDirectory() && !entry.name.startsWith(".")) {
        try {
          count += fs.readdirSync(path.join(root, entry.name)).filter((name) => /\.gguf$/i.test(name) && !/vocab|tokenizer/i.test(name)).length;
        } catch {
          /* an unreadable folder holds nothing we can point at */
        }
      }
      if (Date.now() > until) break;
    }
    if (count) hints.push({ volume: root, gguf: count });
  }
  return hints;
}

async function ollamaStatus(url: string | null): Promise<{ reachable: boolean; models: number }> {
  if (!url) return { reachable: false, models: 0 };
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/api/tags`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return { reachable: false, models: 0 };
    const body = (await res.json()) as { models?: unknown[] };
    return { reachable: true, models: Array.isArray(body.models) ? body.models.length : 0 };
  } catch {
    return { reachable: false, models: 0 };
  }
}

export async function probeDestination(paths: InstallPaths, env: NodeJS.ProcessEnv = process.env): Promise<ProbeReport> {
  const windows = isWindows(paths.platform);
  const ollamaUrl = env.FLAUDE_OLLAMA_URL === "" ? null : env.FLAUDE_OLLAMA_URL || DEFAULT_OLLAMA_URL;
  const saved = loadLibraryConfig(paths.stateDir).roots.map((p) => path.resolve(p));
  const claude = findClaude(env);
  let claudeVersion: string | null = null;
  if (claude) {
    // Ten seconds, not thirty: an entry point that does not answer is reported as unknown and the install moves on.
    const run = spawnSync(claude, ["--version"], { encoding: "utf8", timeout: 10000, env });
    claudeVersion = run.status === 0 ? (run.stdout || run.stderr).trim().split("\n")[0] || null : null;
  }
  const stewardRoot = env.STEWARD_ROOT || path.join(paths.home, ".local", "share", "steward");
  const stewardHooks = ["session_start.sh", "pre_bash.sh", "post_write.sh", "stop.sh", "steward_lib.py"];
  const python = findPython(env);
  const ollama = await ollamaStatus(ollamaUrl);
  const report: ProbeReport = {
    platform: osDescription(),
    shell: windows ? "PowerShell" : env.SHELL || "(unknown)",
    node: { path: process.execPath, version: process.version },
    claude: { path: claude, version: claudeVersion, stewardLauncher: claude ? isStewardWrapped(claude) : false },
    python,
    steward: {
      root: stewardRoot,
      present: fs.existsSync(stewardRoot),
      hooks: stewardHooks.every((name) => fs.existsSync(path.join(stewardRoot, "hooks", name))),
      systemPrompt: fs.existsSync(path.join(stewardRoot, "system-prompt.md")),
      fromEnv: !!env.STEWARD_ROOT,
    },
    broker: { envFile: path.join(paths.home, ".config", "clitools", "broker.env"), present: false },
    servers: {
      ollamaUrl,
      ollamaReachable: ollama.reachable,
      ollamaModels: ollama.models,
      llamaServer: env.FLAUDE_LLAMA_SERVER || findOnPath("llama-server", env),
      mlxServer: env.FLAUDE_MLX_SERVER || findOnPath("mlx_lm.server", env),
      mlxSupported: process.platform === "darwin" && /^(arm64|aarch64)$/.test(os.arch()),
    },
    roots: defaultRoots(env, paths.platform).map((p) => ({ path: p, exists: fs.existsSync(p), saved: false })),
    hints: volumeHints(),
    harnesses: otherHarnessDirs(env, paths.home).map((h) => ({ name: h.name, dir: h.dir, ...describeHarness(h.dir) })),
    warnings: [],
    blockers: [],
  };
  // Presence only. The file's contents are never read here.
  report.broker.present = fs.existsSync(report.broker.envFile);
  for (const root of saved) {
    const known = report.roots.find((r) => r.path === root);
    if (known) known.saved = true;
    else report.roots.push({ path: root, exists: fs.existsSync(root), saved: true });
  }
  if (!claude) report.blockers.push("Claude Code (`claude`) was not found on PATH; FLAUDE launches it. Install it, or set FLAUDE_CLAUDE_BIN to its full path.");
  if (!report.steward.present) report.warnings.push("No steward install on this machine: FLAUDE uses its bundled copy of the steward hooks and prompt.");
  else if (!report.steward.hooks) report.warnings.push(`The steward install at ${report.steward.root} lacks one of the four hooks; FLAUDE uses its bundled copy.`);
  if (windows && !python.path) report.warnings.push("Python 3 was not found: the four steward hooks need it (python.org or `winget install Python.Python.3.12`). FLAUDE's own hooks do not.");
  if (!windows && !python.path) report.warnings.push("python3 was not found on PATH: the four steward hooks look for it there, then in /opt/homebrew/bin, /usr/local/bin and /usr/bin.");
  if (!report.servers.llamaServer) report.warnings.push("llama-server (llama.cpp) was not found: GGUF files in the library cannot be served until it is installed, or FLAUDE_LLAMA_SERVER points to it.");
  if (report.servers.mlxSupported && !report.servers.mlxServer) report.warnings.push("mlx_lm.server was not found: MLX folders cannot be served until `pip install mlx-lm`, or FLAUDE_MLX_SERVER points to it.");
  if (ollamaUrl && !ollama.reachable) report.warnings.push(`Ollama is not answering at ${ollamaUrl}; start it, or set FLAUDE_OLLAMA_URL to its address.`);
  return report;
}

/** The probe as a person reads it. One finding per line; nothing secret can appear here. */
export function formatProbe(report: ProbeReport): string[] {
  const lines: string[] = [];
  const row = (label: string, value: string): void => {
    lines.push(`  ${pad(label, 12)} ${value}`);
  };
  lines.push(`Destination probe`);
  row("system", `${report.platform}; shell ${report.shell}`);
  row("node", `${report.node.version} (${report.node.path})`);
  row("claude", report.claude.path ? `${report.claude.version || "version unknown"} (${report.claude.path}${report.claude.stewardLauncher ? ", the steward launcher" : ""})` : "not found on PATH");
  row("python", report.python.path ? `${report.python.version || "version unknown"} (${report.python.path})` : "not found");
  row("steward", report.steward.present ? `${report.steward.root}${report.steward.hooks ? "" : " (hooks incomplete)"}${report.steward.fromEnv ? " (from STEWARD_ROOT)" : ""}` : "not installed; FLAUDE uses its bundled copy");
  row("broker", report.broker.present ? `credentials file present (${report.broker.envFile}); its contents are never read by the installer` : "no broker credentials on this machine; broker-leased providers are not registered");
  row("ollama", report.servers.ollamaUrl ? (report.servers.ollamaReachable ? `${report.servers.ollamaUrl} (${report.servers.ollamaModels} model(s))` : `${report.servers.ollamaUrl} (not answering)`) : "skipped (FLAUDE_OLLAMA_URL is empty)");
  row("llama.cpp", report.servers.llamaServer || "not found");
  row("mlx", report.servers.mlxSupported ? report.servers.mlxServer || "supported here, mlx_lm.server not found" : "Apple Silicon only; not on this machine");
  if (!report.roots.some((r) => r.exists)) row("model roots", "none of the usual folders exist yet");
  for (const root of report.roots) row("", `${root.exists ? "present" : "absent "} ${root.path}${root.saved ? " (saved)" : ""}`);
  for (const hint of report.hints) row("volume hint", `${hint.volume}: ${hint.gguf} GGUF file(s) two folders deep or less`);
  row("harnesses", report.harnesses.filter((h) => h.present).map((h) => h.name).join(", ") || "none found (read-only; FLAUDE never changes them)");
  for (const harness of report.harnesses) {
    if (!harness.present) continue;
    row("", `${harness.name}: ${harness.endpoint || "no endpoint in its settings"}${harness.models.length ? ` (${harness.models.join(", ")})` : ""}`);
  }
  for (const warning of report.warnings) lines.push(`  note        ${warning}`);
  for (const blocker of report.blockers) lines.push(`  BLOCKED     ${blocker}`);
  return lines;
}
