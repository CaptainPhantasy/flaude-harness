import os from "node:os";
import path from "node:path";

export type Platform = "macos" | "linux" | "windows";

export function detectPlatform(p: string = process.platform): Platform {
  if (p === "win32") return "windows";
  if (p === "darwin") return "macos";
  return "linux";
}

export interface Paths {
  platform: Platform;
  /** FLAUDE's own directory; also the Claude Code config dir for this harness. */
  flaudeHome: string;
  /** Runtime state: registry, sessions, logs, owner-only key files. */
  stateDir: string;
  sessionsDir: string;
  secretsDir: string;
  registryFile: string;
  fingerprintFile: string;
  flightLog: string;
  activeModelFile: string;
}

function absolute(p: string): string {
  return path.isAbsolute(p) ? path.normalize(p) : path.resolve(p);
}

/**
 * Per-platform layout.
 *   macOS, Ubuntu: ~/.config/flaude            state: ~/.config/flaude/state
 *   Windows:       %APPDATA%\flaude            state: %LOCALAPPDATA%\flaude
 * Overrides: FLAUDE_HOME, FLAUDE_DATA_DIR.
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const platform = detectPlatform();
  const home = os.homedir();
  let flaudeHome: string;
  if (env.FLAUDE_HOME) {
    flaudeHome = absolute(env.FLAUDE_HOME);
  } else if (platform === "windows") {
    flaudeHome = path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "flaude");
  } else {
    flaudeHome = path.join(env.XDG_CONFIG_HOME ? absolute(env.XDG_CONFIG_HOME) : path.join(home, ".config"), "flaude");
  }
  let stateDir: string;
  if (env.FLAUDE_DATA_DIR) {
    stateDir = absolute(env.FLAUDE_DATA_DIR);
  } else if (platform === "windows") {
    stateDir = path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "flaude");
  } else {
    stateDir = path.join(flaudeHome, "state");
  }
  const sessionsDir = path.join(stateDir, "sessions");
  return {
    platform,
    flaudeHome,
    stateDir,
    sessionsDir,
    secretsDir: path.join(stateDir, "secrets"),
    registryFile: path.join(stateDir, "registry.json"),
    fingerprintFile: path.join(stateDir, "secret-fingerprints.json"),
    flightLog: path.join(stateDir, "flight.jsonl"),
    activeModelFile: path.join(stateDir, "active-model.json"),
  };
}
