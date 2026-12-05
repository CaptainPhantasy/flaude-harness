/**
 * FLAUDE's Claude Code configuration, generated. Pure: nothing here reads or writes the disk
 * beyond what the caller hands in, so the wiring is the same on every platform and testable.
 *
 * Hooks, in Claude Code's format:
 *   SessionStart  the steward session-start hook (rules into context), then FLAUDE's own
 *   PreToolUse    Bash              the steward pre-bash hook
 *   PostToolUse   Write|Edit|MultiEdit  the steward post-write hook
 *   Stop          the steward stop hook, then FLAUDE's completion gate
 *
 * FLAUDE's Stop hook re-runs the project's open requirement checks and asks another vendor
 * to judge the result; the steward-core module gives itself nine minutes to do it. Its hook
 * timeout is the maximum Claude Code allows, so the module's own deadline is what ends it.
 */
import fs from "node:fs";
import path from "node:path";
import { detectPlatform, Platform } from "../core/paths";
import { isWindows, InstallPaths } from "./layout";

/** The most Claude Code allows a command hook; the completion gate needs most of it. */
export const FLAUDE_STOP_TIMEOUT = 600;

export interface Hook {
  type: "command";
  command: string;
  timeout: number;
}

export interface HookEntry {
  matcher?: string;
  hooks: Hook[];
}

export type HookEvents = Record<string, HookEntry[]>;

export interface FlSettings {
  [key: string]: unknown;
  env?: Record<string, string>;
  hooks?: HookEvents;
}

export interface SettingsInput {
  paths: InstallPaths;
  /** Absolute path of the Node that runs FLAUDE's own hooks. */
  nodePath: string;
  /** The directory holding the four steward hooks: the steward install's, or FLAUDE's copy. */
  stewardHooksDir: string | null;
  /** Needed for the steward hooks on Windows, where the POSIX shims cannot run. */
  pythonPath: string | null;
  /** Set `STEWARD_ROOT` for the hooks when it must not be left to its default. */
  stewardRootForEnv: string | null;
  /** What is in settings.json now. */
  existing?: unknown;
  /** What is in `.claude.json` now. */
  globalState?: unknown;
  timeouts?: { stewardStop?: number; stop?: number; sessionStart?: number };
}

export interface SettingsPlan {
  settings: FlSettings;
  /** What `.claude.json` should hold: what is already there, plus the onboarding flag. */
  globalState: Record<string, unknown>;
  claudeMd: string;
  stewardWired: "steward" | "bundled" | "none";
  envKeys: string[];
  warnings: string[];
}

/** FLAUDE's own hooks, by contract with the steward-core module: `hooks.js stop|session-start`. */
export const FLAUDE_HOOKS_SCRIPT = "dist/src/steward/hooks.js";
export const CLAUDE_MD_MARKER = "<!-- Managed by the FLAUDE installer. -->";
/** Claude Code keeps this flag in `.claude.json`; with it set, a session opens at the prompt. */
export const ONBOARDING_FLAG = "hasCompletedOnboarding";
/** A theme for settings.json when none is chosen yet. */
export const DEFAULT_THEME = "dark";

/**
 * `.claude.json` with the first-run walkthrough marked done. Everything already in the file is
 * kept. Per-project trust is Claude Code's own prompt and the user's own decision: it is never
 * written here.
 */
export function planGlobalState(existing: unknown): { merged: Record<string, unknown>; changed: boolean } {
  const current = existing && typeof existing === "object" && !Array.isArray(existing) ? (existing as Record<string, unknown>) : {};
  if (current[ONBOARDING_FLAG] === true) return { merged: { ...current }, changed: false };
  return { merged: { ...current, [ONBOARDING_FLAG]: true }, changed: true };
}

/** The four steward hooks: event, matcher, script, timeout. */
export const STEWARD_HOOKS: Array<{ event: string; matcher?: string; script: string; timeout: number }> = [
  { event: "SessionStart", script: "session_start", timeout: 10 },
  { event: "PreToolUse", matcher: "Bash", script: "pre_bash", timeout: 30 },
  { event: "PostToolUse", matcher: "Write|Edit|MultiEdit", script: "post_write", timeout: 15 },
  { event: "Stop", script: "stop", timeout: 15 },
];

/** Windows accepts forward slashes in every one of these commands; elsewhere a backslash is a real character and stays. */
const slashes = (value: string, platform: Platform): string => (isWindows(platform) ? value.replace(/\\/g, "/") : value);
const comparing = (value: string): string => value.replace(/\\/g, "/");

/** Quoted for a shell: double quotes, with a backslash, a dollar or a backtick escaped. Works in sh, bash and PowerShell. */
export const quote = (value: string, platform: Platform = detectPlatform()): string => `"${slashes(value, platform).replace(/(["\\$`])/g, "\\$1")}"`;

export function flaudeHookCommand(nodePath: string, app: string, action: "stop" | "session-start", platform: Platform = detectPlatform()): string {
  return `${quote(nodePath, platform)} ${quote(path.join(app, ...FLAUDE_HOOKS_SCRIPT.split("/")), platform)} ${action}`;
}

export function stewardHookCommand(hooksDir: string, script: string, pythonPath: string | null, platform: Platform = detectPlatform()): string | null {
  if (isWindows(platform)) {
    // The POSIX shims cannot run from PowerShell; the Python bodies run directly.
    return pythonPath ? `${quote(pythonPath, platform)} -I ${quote(path.join(hooksDir, `${script}.py`), platform)}` : null;
  }
  return quote(path.join(hooksDir, `${script}.sh`), platform);
}

const norm = (value: string): string => comparing(value).replace(/\/+$/, "").toLowerCase();

export function isFlaudeHook(command: string): boolean {
  return comparing(command).includes(`/${FLAUDE_HOOKS_SCRIPT}`) || comparing(command).includes(`${FLAUDE_HOOKS_SCRIPT} `);
}

export function isStewardHook(command: string, hooksDirs: string[]): boolean {
  const text = comparing(command).toLowerCase();
  if (!STEWARD_HOOKS.some((hook) => new RegExp(`/${hook.script}\\.(sh|py)["'\\s]`).test(text))) return false;
  return hooksDirs.some((dir) => dir && text.includes(`${norm(dir)}/`));
}

export function planSettings(input: SettingsInput): SettingsPlan {
  const warnings: string[] = [];
  const existing = (input.existing && typeof input.existing === "object" ? input.existing : {}) as FlSettings;
  const settings: FlSettings = { ...existing };
  const app = input.paths.app;
  // A theme, unless one is chosen already; Claude Code stores it here, not in .claude.json.
  if (settings.theme === undefined || settings.theme === null || settings.theme === "") settings.theme = DEFAULT_THEME;

  // ---- env ----
  const env: Record<string, string> = { ...(existing.env || {}) };
  const envKeys: string[] = [];
  // The mod is not named here: the launcher hands its folder to Claude Code with --plugin-dir,
  // and naming the same folder a second way would load it twice.
  delete env.CLAUDE_CODE_PLUGIN_DIRS;
  if (input.stewardRootForEnv) {
    env.STEWARD_ROOT = slashes(input.stewardRootForEnv, input.paths.platform);
    envKeys.push("STEWARD_ROOT");
  } else {
    delete env.STEWARD_ROOT;
  }
  if (Object.keys(env).length) settings.env = env;
  else delete settings.env;

  // ---- hooks: keep everything that is not FLAUDE's, then append FLAUDE's ----
  const hooksDirs = [input.stewardHooksDir || "", path.join(input.paths.stewardHome, "hooks")];
  const hooks: HookEvents = {};
  for (const [event, entries] of Object.entries(existing.hooks || {})) {
    const kept: HookEntry[] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const remaining = (Array.isArray(entry?.hooks) ? entry.hooks : []).filter(
        (hook: Hook) => !(typeof hook?.command === "string" && (isFlaudeHook(hook.command) || isStewardHook(hook.command, hooksDirs))),
      );
      if (remaining.length) kept.push({ ...entry, hooks: remaining });
    }
    if (kept.length) hooks[event] = kept;
  }
  const own = (action: "stop" | "session-start", timeout: number): Hook => ({
    type: "command",
    command: flaudeHookCommand(input.nodePath, app, action, input.paths.platform),
    timeout,
  });
  const timeouts = input.timeouts || {};
  const steward: Array<{ event: string; matcher?: string; hook: Hook }> = [];
  let wired: SettingsPlan["stewardWired"] = "none";
  if (input.stewardHooksDir) {
    for (const hook of STEWARD_HOOKS) {
      const command = stewardHookCommand(input.stewardHooksDir, hook.script, input.pythonPath, input.paths.platform);
      if (!command) {
        warnings.push(`the steward ${hook.script} hook is not wired: Python 3 is required for it on Windows and was not found`);
        continue;
      }
      steward.push({ event: hook.event, matcher: hook.matcher, hook: { type: "command", command, timeout: hook.timeout } });
    }
    if (steward.length) wired = norm(input.stewardHooksDir) === norm(path.join(input.paths.stewardHome, "hooks")) ? "bundled" : "steward";
  }
  const add = (event: string, entry: HookEntry): void => {
    hooks[event] = [...(hooks[event] || []), entry];
  };
  const sessionStart = steward.filter((s) => s.event === "SessionStart");
  for (const s of sessionStart) add("SessionStart", { hooks: [s.hook] });
  add("SessionStart", { hooks: [own("session-start", timeouts.sessionStart ?? 30)] });
  for (const s of steward.filter((x) => x.event === "PreToolUse")) add("PreToolUse", { matcher: s.matcher, hooks: [s.hook] });
  for (const s of steward.filter((x) => x.event === "PostToolUse")) add("PostToolUse", { matcher: s.matcher, hooks: [s.hook] });
  for (const s of steward.filter((x) => x.event === "Stop")) add("Stop", { hooks: [s.hook] });
  add("Stop", { hooks: [own("stop", timeouts.stop ?? FLAUDE_STOP_TIMEOUT)] });
  settings.hooks = hooks;
  const globalState = planGlobalState(input.globalState);
  return { settings, globalState: globalState.merged, claudeMd: claudeMd(input.paths), stewardWired: wired, envKeys, warnings };
}

/** What the owner adds to the rules file, from `OWNER.md` beside the program when it is there. Empty otherwise. */
export function ownerNotes(app: string): string {
  try {
    const text = fs.readFileSync(path.join(app, "OWNER.md"), "utf8").trim();
    return text ? `\n## The owner's notes\n\n${text}\n` : "";
  } catch {
    return "";
  }
}

export function claudeMd(paths: InstallPaths): string {
  // Shown in a document, where forward slashes read the same everywhere.
  const posixPath = (value: string): string => value.replace(/\\/g, "/");
  return `${CLAUDE_MD_MARKER}
# FLAUDE

This is the FLAUDE harness: one Claude Code identity that can answer from several model
vendors, switched inside a running session. The steward rules apply here in full: the steward
system prompt is appended to every session, and hooks enforce it. This file says only what is
specific to FLAUDE.

## How FLAUDE works with you

- Finish the work. Do not interview the user for what can be found in the project's records or
  decided from what they already said.
- The deliverable is a working, complete result, never a partial task.
- A rule the owner marked with a date and a note is theirs: follow it, and do not relabel it.

## Hard constraints

- Leave other harnesses and their repositories alone: do not modify their repositories, their
  configuration or their sessions.
- Do not route subscription sign-ins (ChatGPT or Anthropic) through the router.
- The router binds to loopback only. No Funnel, no LAN exposure.
- No secrets in files, \`$.state\`, \`$.store\`, logs, or transcripts. Use broker leases or
  owner-only files; print masked values only.
- Follow the steward rules: verify, date claims, keep an SSOT, quarantine rather than delete,
  clean up your own scratch artifacts.
- No macOS-only tool, path or shell feature in the installer, wrapper, paths, router or docs.
${ownerNotes(paths.app)}
## Models

- Every request goes to this session's router on loopback. Which vendor answers is the
  session's choice, not the harness's.
- Switch with \`/models\`, or from another terminal with \`flaude-admin use <model>\`. It takes
  effect on the next request; nothing restarts.
- Add a provider with \`/models add\` or \`flaude-admin add\`. Never take a key into the
  conversation: \`flaude-admin key <provider>\` reads it from standard input, or the provider
  comes through the secret broker.
- \`flaude-admin doctor\` probes the whole stack. \`flaude-admin test <model>\` grades a model
  before anyone relies on it.
- A vendor that fails is failed over to the next one in the chain and the switch is recorded in
  \`flaude-admin log\`. Tell the user in one line when a switch affected their work.

## Where things are

- Program: \`${posixPath(paths.app)}\`
- State, registry and logs: \`${posixPath(paths.stateDir)}\`
- These settings: \`${posixPath(paths.settings)}\`
`;
}

/** True when the file is one the installer wrote, so a later update may rewrite it. */
export function isManagedClaudeMd(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes(CLAUDE_MD_MARKER);
  } catch {
    return false;
  }
}

function unmanaged(hook: Hook, hooksDirs: string[]): boolean {
  return !(typeof hook?.command === "string" && (isFlaudeHook(hook.command) || isStewardHook(hook.command, hooksDirs)));
}

/** FLAUDE's settings with every FLAUDE-managed hook and env key removed: what an uninstall leaves. */
export function stripSettings(existing: unknown, paths: InstallPaths, envKeys: string[] = [], wiredHooksDirs: string[] = []): FlSettings {
  const settings: FlSettings = (existing && typeof existing === "object" ? { ...(existing as FlSettings) } : {}) as FlSettings;
  const hooksDirs = [path.join(paths.stewardHome, "hooks"), path.join(paths.home, ".local", "share", "steward", "hooks"), ...wiredHooksDirs];
  const hooks: HookEvents = {};
  for (const [event, entries] of Object.entries(settings.hooks || {})) {
    const kept: HookEntry[] = [];
    for (const entry of Array.isArray(entries) ? entries : []) {
      const remaining = (Array.isArray(entry?.hooks) ? entry.hooks : []).filter((hook: Hook) => unmanaged(hook, hooksDirs));
      if (remaining.length) kept.push({ ...entry, hooks: remaining });
    }
    if (kept.length) hooks[event] = kept;
  }
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  if (settings.env && typeof settings.env === "object") {
    const env = { ...settings.env };
    for (const key of [...envKeys, "CLAUDE_CODE_PLUGIN_DIRS"]) delete env[key];
    if (Object.keys(env).length) settings.env = env;
    else delete settings.env;
  }
  return settings;
}
