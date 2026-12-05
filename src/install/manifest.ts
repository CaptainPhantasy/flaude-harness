/**
 * What the installer created. Uninstall works only from this record, so it removes the
 * installer's own output and nothing else.
 */
import fs from "node:fs";
import path from "node:path";
import { writeOwnerOnly } from "./layout";

export interface InstallManifest {
  version: 1;
  createdAt: string;
  updatedAt: string;
  flaudeHome: string;
  /** Files the installer wrote outside the program directory. */
  files: string[];
  /** Directories the installer created, in creation order; removed on uninstall when empty. */
  directories: string[];
  /** Trees the installer owns wholly: moved to quarantine on uninstall. */
  trees: string[];
  /** Trees the installer uses but did not create: never removed. */
  external: string[];
  /** Links the installer made. The link goes; its target never does. */
  links: string[];
  /** Environment keys FLAUDE sets in settings.json. */
  envKeys: string[];
  /** What those keys held before FLAUDE set them; null when they were absent. */
  envBackup: Record<string, string | null>;
  settingsExisted: boolean;
  claudeMdExisted: boolean;
  /** Windows: the user's PATH, as it was before the installer added its entry. */
  userPath: { bin: string | null; changed: boolean; before: string | null };
  registered: string[];
  stewardWired: "steward" | "bundled" | "none";
  /** The folder whose four hooks were wired; an uninstall takes exactly those out. */
  stewardHooksDir: string | null;
}

export function emptyManifest(flaudeHome: string, now = new Date().toISOString()): InstallManifest {
  return {
    version: 1,
    createdAt: now,
    updatedAt: now,
    flaudeHome,
    files: [],
    directories: [],
    trees: [],
    external: [],
    links: [],
    envKeys: [],
    envBackup: {},
    settingsExisted: false,
    claudeMdExisted: false,
    userPath: { bin: null, changed: false, before: null },
    registered: [],
    stewardWired: "none",
    stewardHooksDir: null,
  };
}

export function loadManifest(file: string): InstallManifest | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== 1 || typeof parsed.flaudeHome !== "string") return null;
    const base = emptyManifest(parsed.flaudeHome);
    for (const key of Object.keys(base)) {
      if (parsed[key] !== undefined) (base as unknown as Record<string, unknown>)[key] = parsed[key];
    }
    for (const list of ["files", "directories", "trees", "external", "links", "envKeys", "registered"] as const) {
      if (!Array.isArray(base[list])) base[list] = [];
    }
    return base;
  } catch {
    return null;
  }
}

export function saveManifest(file: string, manifest: InstallManifest): void {
  manifest.updatedAt = new Date().toISOString();
  writeOwnerOnly(file, JSON.stringify(manifest, null, 2) + "\n");
}

/** Everything any install into this home created, so a later uninstall removes all of it. */
export function mergeManifest(previous: InstallManifest | null, current: InstallManifest): InstallManifest {
  if (!previous || previous.flaudeHome !== current.flaudeHome) return current;
  const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];
  return {
    ...current,
    createdAt: previous.createdAt,
    files: union(previous.files, current.files),
    directories: union(previous.directories, current.directories),
    trees: union(previous.trees, current.trees),
    external: union(previous.external, current.external),
    links: union(previous.links, current.links),
    envBackup: { ...previous.envBackup, ...current.envBackup },
    userPath: {
      bin: current.userPath.bin || previous.userPath.bin,
      // The earliest state is the one an uninstall restores to.
      changed: current.userPath.changed || previous.userPath.changed,
      before: previous.userPath.changed ? previous.userPath.before : current.userPath.before,
    },
    registered: union(previous.registered, current.registered),
  };
}
