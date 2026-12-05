/**
 * Where FLAUDE lives on each platform, and what is already on the machine.
 *
 *   macOS, Ubuntu   config  ~/.config/flaude          state  ~/.config/flaude/state
 *   Windows         config  %APPDATA%\flaude          state  %LOCALAPPDATA%\flaude
 *
 * Overridden by FLAUDE_HOME, FLAUDE_DATA_DIR, XDG_CONFIG_HOME, APPDATA and LOCALAPPDATA.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectPlatform, Platform, resolvePaths } from "../core/paths";

export interface InstallPaths {
  platform: Platform;
  home: string;
  /** FLAUDE's own directory; also the Claude Code config dir for this harness. */
  flaudeHome: string;
  /** The program: dist, bin, plugin, steward, docs. Replaced as a unit by an update. */
  app: string;
  /** The program as it was before the last update; what a rollback returns to. */
  previous: string;
  /** The shims as shipped; they resolve `dist/` relative to themselves. */
  appBin: string;
  /** Where the launcher entries on the user's PATH live. */
  pathBin: string;
  /** FLAUDE's own copy of the steward hooks and prompt, used when no steward install exists. */
  stewardHome: string;
  skills: string;
  settings: string;
  /** Claude Code's own state file for this config dir: onboarding, history, per-project trust. */
  globalState: string;
  claudeMd: string;
  stateDir: string;
  secretsDir: string;
  registryFile: string;
  manifest: string;
  quarantine: string;
}

export function isWindows(platform: Platform = detectPlatform()): boolean {
  return platform === "windows";
}

/** Harnesses this package must never write into, on any machine. `MACHINE.local.json` may add more. */
const DEFAULT_RESERVED_HOMES = ["zlaude", "dlaude", "claudx"];

/** Config folder names of further harnesses on this machine; the defaults always stay protected. */
let reservedHomes: string[] = [...DEFAULT_RESERVED_HOMES];

/** Name extra harnesses installed on this machine; the installer calls it before it resolves any path. */
export function setReservedHomes(names: readonly string[] | undefined): void {
  const valid = (names || []).filter((name) => typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== "..");
  reservedHomes = [...new Set([...DEFAULT_RESERVED_HOMES, ...valid])];
}

/** Directories that belong to other harnesses; FLAUDE never writes inside them. */
export function otherHarnessDirs(env: NodeJS.ProcessEnv = process.env, home: string = env.HOME || os.homedir()): Array<{ name: string; dir: string }> {
  const config = env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(home, ".config");
  // A name that starts with a dot sits in the home folder; any other in the config folder.
  return [{ name: "claude", dir: path.join(home, ".claude") }, ...reservedHomes.map((name) => ({ name, dir: name.startsWith(".") ? path.join(home, name) : path.join(config, name) }))];
}

export function installPaths(env: NodeJS.ProcessEnv = process.env): InstallPaths {
  // A caller that names another HOME (a test, a dry run) gets that home's defaults too, on
  // POSIX: otherwise the config folder would resolve to the real one.
  const home = env.HOME || os.homedir();
  const effective = home !== os.homedir() && !env.FLAUDE_HOME && !env.XDG_CONFIG_HOME && !env.FLAUDE_DATA_DIR && detectPlatform() !== "windows" ? { ...env, XDG_CONFIG_HOME: path.join(home, ".config") } : env;
  const paths = resolvePaths(effective);
  const platform = detectPlatform();
  const flaudeHome = paths.flaudeHome;
  const app = path.join(flaudeHome, "app");
  return {
    platform,
    home,
    flaudeHome,
    app,
    previous: `${flaudeHome}/app.previous`,
    appBin: path.join(app, "bin"),
    pathBin: isWindows(platform) ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "flaude", "bin") : path.join(home, ".local", "bin"),
    stewardHome: path.join(flaudeHome, "steward"),
    skills: path.join(flaudeHome, "skills"),
    settings: path.join(flaudeHome, "settings.json"),
    globalState: path.join(flaudeHome, ".claude.json"),
    claudeMd: path.join(flaudeHome, "CLAUDE.md"),
    stateDir: paths.stateDir,
    secretsDir: paths.secretsDir,
    registryFile: paths.registryFile,
    manifest: path.join(paths.stateDir, "install-manifest.json"),
    quarantine: path.join(paths.stateDir, "quarantine"),
  };
}

/** A FLAUDE_HOME that would put FLAUDE inside another harness, or inside a home directory itself. */
export function unsafeFlaudeHome(paths: InstallPaths): string | null {
  const target = path.resolve(paths.flaudeHome);
  const home = path.resolve(paths.home);
  if (target === home || target === path.parse(target).root) {
    return `FLAUDE_HOME (${target}) is a home or root directory; it must be a directory of its own`;
  }
  if (home.startsWith(target + path.sep)) {
    return `FLAUDE_HOME (${target}) contains the home directory`;
  }
  for (const harness of otherHarnessDirs(process.env, paths.home)) {
    const dir = path.resolve(harness.dir);
    if (target === dir || target.startsWith(dir + path.sep) || dir.startsWith(target + path.sep)) {
      return `FLAUDE_HOME (${target}) overlaps the '${harness.name}' harness directory (${dir}); choose a different FLAUDE_HOME`;
    }
  }
  return null;
}

export const stamp = (): string => new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15);

export function mkdirOwnerOnly(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeOwnerOnly(file: string, text: string): void {
  mkdirOwnerOnly(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    /* ACLs replace modes on Windows */
  }
  fs.renameSync(tmp, file);
}

export function modeOf(target: string): string | null {
  try {
    return (fs.statSync(target).mode & 0o777).toString(8).padStart(3, "0");
  } catch {
    return null;
  }
}
