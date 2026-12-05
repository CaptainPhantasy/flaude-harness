/**
 * Install, update, rollback and uninstall (R149–R154, R156).
 *
 * The whole job is done here, in one place, for every platform: `install.sh` and `install.ps1`
 * only find Node and hand over. Nothing is asked of the person running it; the destination is
 * probed first and the result printed. Uninstall works only from the manifest the installer
 * wrote, and it quarantines rather than deletes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SafeError } from "../core/broker";
import { Model, Protocol, loadRegistry, Provider, readJson, saveRegistry } from "../core/registry";
import { DEFAULT_OLLAMA_NUM_CTX, registerOllamaModels, scanLibrary } from "../local/scan";
import { InstallPaths, installPaths, isWindows, mkdirOwnerOnly, modeOf, setReservedHomes, stamp, unsafeFlaudeHome, writeOwnerOnly } from "./layout";
import { InstallManifest, emptyManifest, loadManifest, mergeManifest, saveManifest } from "./manifest";
import { ProbeReport, formatProbe, probeDestination } from "./probe";
import { FlSettings, isManagedClaudeMd, ONBOARDING_FLAG, planSettings, SettingsPlan, stripSettings } from "./settings";

export const FORWARDER_MARKER = "written by the FLAUDE installer";
export const LAUNCHER_ENTRY = "dist/src/launcher/flaude.js";
/** The model a fresh registry starts on when the preferred broker model is present. */
export const DEFAULT_ALIAS_MODEL = "openai/gpt-6.2-sol";
const BUNDLE_DIRS = ["dist", "bin", "plugin", "steward", "docs/reference"];
// Only the product reference docs ship. The project's own records (SSOT, plans, evidence,
// handoffs) live elsewhere under docs/ and are not part of the installed program.
// OWNER.md is the owner's own notes for the rules file: copied when it is beside the installers, never required.
const BUNDLE_FILES = ["package.json", "README.md", "OWNER.md", "MACHINE.local.json", "install.sh", "install.ps1", "install.cmd"];

export interface CommandOptions {
  env?: NodeJS.ProcessEnv;
  /** Where the bundle is: the folder holding `dist/`. Default: the folder this program was built in. */
  sourceDir?: string;
  dryRun?: boolean;
  /** Register the providers that can be discovered without a secret. Default true. */
  providers?: boolean;
  out?: (line: string) => void;
}

/** Everything one run wrote, so it can be recorded. */
interface Trace {
  files: string[];
  directories: string[];
  trees: string[];
  links: string[];
  registered: string[];
}

const exists = (target: string): boolean => fs.existsSync(target);

// ---------------------------------------------------------------------------------------------
// what gets registered
// ---------------------------------------------------------------------------------------------

/**
 * What one machine adds to the package, from `MACHINE.local.json` beside the installers.
 * It is never required and never distributed: the package itself names no machine.
 */
export interface MachineConfig {
  /** Config folder names of further harnesses on this machine, which FLAUDE must never write into. */
  reservedHomes?: string[];
  /** Broker-leased providers to register when this machine has broker credentials. */
  brokerProviders?: Array<{ id: string; name?: string; protocol: Protocol; baseUrl: string; brokerServer?: string; consumerId?: string; models: Array<{ upstream: string; context?: number | null }> }>;
}

export function loadMachineConfig(source: string): MachineConfig {
  const parsed = readJson<MachineConfig>(path.join(source, "MACHINE.local.json"), null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

type BrokerEntry = NonNullable<MachineConfig["brokerProviders"]>[number];

/** The broker providers every install may use; a machine's own file can add to or override them by id. */
const BUILTIN_BROKER_PROVIDERS: BrokerEntry[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "anthropic",
    baseUrl: "http://secretbroker/proxy/deepseek/anthropic",
    brokerServer: "deepseek",
    consumerId: "claude",
    models: [{ upstream: "deepseek-flash", context: null }],
  },
  {
    id: "openai",
    name: "OpenAI",
    protocol: "openai",
    baseUrl: "http://secretbroker/proxy/openai",
    brokerServer: "openai",
    consumerId: "claudx",
    models: [{ upstream: "gpt-6.2-sol", context: 1050000 }],
  },
];

/**
 * The broker-leased providers to register: this machine's own entries first, then the built-in
 * defaults. An id named by the machine replaces the built-in one; a malformed entry is skipped.
 */
export function defaultBrokerProviders(today = new Date().toISOString().slice(0, 10), machine: MachineConfig | null = null): Array<{ provider: Provider; models: Model[] }> {
  const seen = new Set<string>();
  const entries: BrokerEntry[] = [];
  for (const entry of [...(machine?.brokerProviders || []), ...BUILTIN_BROKER_PROVIDERS]) {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.baseUrl !== "string" || !Array.isArray(entry.models)) continue;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries.map((entry) => ({
    provider: {
      id: entry.id,
      name: entry.name || entry.id,
      protocol: entry.protocol,
      baseUrl: entry.baseUrl,
      auth: { type: "broker", brokerServer: entry.brokerServer || entry.id, consumerId: entry.consumerId || "flaude" },
    },
    models: entry.models.map((m) => ({
      id: `${entry.id}/${m.upstream}`,
      providerId: entry.id,
      upstream: m.upstream,
      context: m.context ? { tokens: m.context, source: "catalog", date: today, note: "value supplied at registration" } : { tokens: null, source: "unknown" },
    })),
  }));
}

/** Make a model the one new sessions start on, when it is registered. */
export function setDefaultModel(registryFile: string, modelId: string): boolean {
  const registry = loadRegistry(registryFile);
  if (!registry.models.some((m) => m.id === modelId) || registry.alias.flaude === modelId) return false;
  registry.alias.flaude = modelId;
  saveRegistry(registryFile, registry);
  return true;
}

/** Add the broker providers that are missing. A provider already there, by id, is left exactly as it is. */
export function mergeBrokerDefaults(registryFile: string, defaults = defaultBrokerProviders()): string[] {
  const registry = loadRegistry(registryFile);
  const added: string[] = [];
  for (const { provider, models } of defaults) {
    if (registry.providers.some((p) => p.id === provider.id)) continue;
    registry.providers.push(provider);
    registry.models.push(...models);
    added.push(provider.id);
  }
  if (!registry.alias.flaude) {
    const preferred = registry.models.find((m) => m.id === DEFAULT_ALIAS_MODEL) || registry.models[0];
    if (preferred) registry.alias.flaude = preferred.id;
  }
  registry.chain = registry.models.map((m) => m.id);
  saveRegistry(registryFile, registry);
  return added;
}

// ---------------------------------------------------------------------------------------------
// files
// ---------------------------------------------------------------------------------------------

export function sourceRoot(options: CommandOptions): string {
  return path.resolve(options.sourceDir || path.join(__dirname, "..", "..", ".."));
}

export function hasBundle(source: string): boolean {
  return exists(path.join(source, LAUNCHER_ENTRY));
}

function copyBundle(source: string, target: string): void {
  fs.mkdirSync(target, { recursive: true });
  // A cp filter answers true to keep a file; only editor and source-map litter is left out.
  const keep = (file: string): boolean => !file.split(path.sep).includes(".DS_Store") && !file.endsWith(".map");
  for (const name of BUNDLE_DIRS) {
    if (exists(path.join(source, name))) fs.cpSync(path.join(source, name), path.join(target, name), { recursive: true, dereference: false, filter: keep });
  }
  for (const name of BUNDLE_FILES) {
    if (exists(path.join(source, name))) fs.copyFileSync(path.join(source, name), path.join(target, name));
  }
}

function treeSignature(root: string): string {
  const rows: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        rows.push(`d ${path.relative(root, full)}`);
        walk(full);
      } else {
        rows.push(`f ${path.relative(root, full)} ${fs.lstatSync(full).size}`);
      }
    }
  };
  walk(root);
  return rows.join("\n");
}

/** Move a file or tree into quarantine. Renamed on one volume; copied and verified across two. */
export function relocate(target: string, quarantineRoot: string): string {
  const destination = path.join(quarantineRoot, `${path.basename(target)}.${stamp()}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(target, destination);
    return destination;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }
  const wasDirectory = fs.statSync(target).isDirectory();
  if (wasDirectory) fs.cpSync(target, destination, { recursive: true, dereference: false });
  else fs.copyFileSync(target, destination);
  const verified = wasDirectory ? treeSignature(target) === treeSignature(destination) : fs.readFileSync(target).equals(fs.readFileSync(destination));
  if (!verified) throw new Error(`the copy of ${target} into quarantine did not verify; the original was left in place`);
  fs.rmSync(target, { recursive: true, force: true });
  return destination;
}

/** Remove a link FLAUDE made. The link goes; whatever it points at is not touched. */
export function removeLink(link: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(link);
  } catch {
    return false;
  }
  if (!stat.isSymbolicLink()) return false;
  try {
    fs.unlinkSync(link);
  } catch {
    // A Windows junction answers EPERM to unlink; its own removal call is rmdir, which removes only the junction.
    fs.rmdirSync(link);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Windows user PATH: the registry, because `setx` truncates at 1024 characters
// ---------------------------------------------------------------------------------------------

export function parseRegPath(output: string): { type: "REG_SZ" | "REG_EXPAND_SZ" | null; value: string | null } {
  const match = /^\s*Path\s+(REG_SZ|REG_EXPAND_SZ)\s+(.*)$/im.exec(output);
  return match ? { type: match[1] as "REG_SZ" | "REG_EXPAND_SZ", value: match[2].trim() } : { type: null, value: null };
}

const normalEntry = (entry: string): string => entry.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** The PATH to write so that `bin` is on it, or null when it already is. */
export function nextUserPath(before: string | null, bin: string): string | null {
  const entries = (before || "").split(";").filter((entry) => entry.trim());
  if (entries.some((entry) => normalEntry(entry) === normalEntry(bin))) return null;
  return before && before.trim() ? `${before.replace(/;+$/, "")};${bin}` : bin;
}

/** The PATH with only FLAUDE's entry taken out, null when nothing is left, or undefined when it was not there. */
export function withoutUserPath(current: string | null, bin: string): string | null | undefined {
  if (current === null) return undefined;
  const entries = current.split(";").filter((entry) => entry.trim());
  const kept = entries.filter((entry) => normalEntry(entry) !== normalEntry(bin));
  if (kept.length === entries.length) return undefined;
  return kept.length ? kept.join(";") : null;
}

function readUserPath(): { type: "REG_SZ" | "REG_EXPAND_SZ" | null; value: string | null } {
  const query = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "Path"], { encoding: "utf8" });
  return query.status === 0 ? parseRegPath(query.stdout) : { type: null, value: null };
}

function writeUserPath(value: string | null, type: "REG_SZ" | "REG_EXPAND_SZ" | null): void {
  const args =
    value === null
      ? ["delete", "HKCU\\Environment", "/v", "Path", "/f"]
      : ["add", "HKCU\\Environment", "/v", "Path", "/t", type === "REG_SZ" ? "REG_SZ" : "REG_EXPAND_SZ", "/d", value, "/f"];
  const result = spawnSync("reg", args, { encoding: "utf8" });
  if (result.status !== 0) throw new SafeError(`the user PATH could not be updated (reg answered ${result.status}); add ${value || "the launcher folder"} to your PATH by hand`);
}

/** Windows: keep a file or directory to the current user. Elsewhere there is nothing to do. */
function restrictAcl(target: string, directory: boolean): boolean {
  if (!isWindows()) return true;
  const who = spawnSync("whoami", [], { encoding: "utf8" });
  const user = who.status === 0 && who.stdout.trim() ? who.stdout.trim() : os.userInfo().username;
  const result = spawnSync("icacls", [target, "/inheritance:r", "/grant:r", directory ? `${user}:(OI)(CI)F` : `${user}:F`], { encoding: "utf8" });
  return result.status === 0;
}

// ---------------------------------------------------------------------------------------------
// launcher entries on PATH
// ---------------------------------------------------------------------------------------------

const shellQuote = (text: string): string => `"${text.replace(/(["\\$`])/g, "\\$1")}"`;

/** A two-line script that runs the launcher in the program directory, wherever it moves to. */
export function forwarderSh(target: string, name: string): string {
  return `#!/bin/sh
# FLAUDE launcher entry for '${name}', ${FORWARDER_MARKER}. The program is replaced as a unit by updates; this file is not.
exec ${shellQuote(target)} "$@"
`;
}

/** A .cmd that runs the launcher; a .cmd is not a script, so PowerShell's execution policy never sees it. */
export function forwarderCmd(target: string): string {
  return [
    "@echo off",
    `REM FLAUDE launcher entry, ${FORWARDER_MARKER}.`,
    `call "${target.replace(/\//g, "\\")}" %*`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

// ---------------------------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------------------------

interface SettingsFile {
  exists: boolean;
  value: unknown;
  broken: boolean;
}

function readSettings(file: string): SettingsFile {
  if (!exists(file)) return { exists: false, value: undefined, broken: false };
  try {
    return { exists: true, value: JSON.parse(fs.readFileSync(file, "utf8")), broken: false };
  } catch {
    return { exists: true, value: undefined, broken: true };
  }
}

interface Configured {
  plan: SettingsPlan;
  stewardHooksDir: string | null;
  settingsExisted: boolean;
  claudeMdExisted: boolean;
  envBackup: Record<string, string | null>;
}

/** Everything outside the program directory: steward hooks, settings.json, CLAUDE.md, skills, PATH entries, state folders. */
function writeConfiguration(paths: InstallPaths, probe: ProbeReport, out: (text: string) => void, record: Trace, previous: InstallManifest | null): Configured {
  const windows = isWindows(paths.platform);
  const track = (dir: string): boolean => {
    if (exists(dir)) return false;
    mkdirOwnerOnly(dir);
    record.directories.push(dir);
    return true;
  };

  // ---- the four steward hooks: the machine's steward install, or FLAUDE's own copy ----
  let stewardHooksDir: string | null = null;
  let stewardRootForEnv: string | null = null;
  const bundled = path.join(paths.app, "steward");
  if (probe.steward.present && probe.steward.hooks) {
    stewardHooksDir = path.join(probe.steward.root, "hooks");
    stewardRootForEnv = probe.steward.fromEnv ? probe.steward.root : null;
    out(`ok      steward   hooks from ${stewardHooksDir}`);
  } else if (exists(path.join(bundled, "hooks", "stop.sh"))) {
    const created = track(paths.stewardHome);
    if (created) record.trees.push(paths.stewardHome);
    const hooks = path.join(paths.stewardHome, "hooks");
    track(hooks);
    for (const name of fs.readdirSync(path.join(bundled, "hooks"))) {
      const from = path.join(bundled, "hooks", name);
      const to = path.join(hooks, name);
      // What is already there is kept: a file the user changed is not replaced behind them.
      if (exists(to) || !fs.statSync(from).isFile()) continue;
      fs.copyFileSync(from, to);
      if (!created) record.files.push(to);
    }
    const prompt = path.join(paths.stewardHome, "system-prompt.md");
    if (!exists(prompt) && exists(path.join(bundled, "system-prompt.md"))) {
      fs.copyFileSync(path.join(bundled, "system-prompt.md"), prompt);
      if (!created) record.files.push(prompt);
    }
    stewardHooksDir = hooks;
    stewardRootForEnv = paths.stewardHome;
    out(`ok      steward   hooks from FLAUDE's bundled copy (${hooks})`);
  } else {
    out("note    the bundle carries no steward hooks; only FLAUDE's own hooks are wired");
  }

  // ---- settings.json ----
  const current = readSettings(paths.settings);
  const settingsExisted = current.exists;
  if (current.broken) {
    const aside = `${paths.settings}.unparsable.${stamp()}`;
    fs.renameSync(paths.settings, aside);
    record.files.push(aside);
    out(`note    ${path.basename(paths.settings)} was not valid JSON; it was set beside as ${path.basename(aside)} and replaced`);
  }
  const plan = planSettings({
    paths,
    nodePath: process.execPath,
    stewardHooksDir,
    pythonPath: probe.python.path,
    stewardRootForEnv,
    existing: current.broken ? undefined : current.value,
    globalState: readSettings(paths.globalState).value,
  });
  const envBackup: Record<string, string | null> = {};
  const before = ((current.broken ? undefined : current.value) as { env?: Record<string, string> } | undefined)?.env || {};
  for (const key of plan.envKeys) envBackup[key] = previous?.envBackup?.[key] !== undefined ? previous.envBackup[key] : before[key] ?? null;
  if (!settingsExisted) record.files.push(paths.settings);
  const text = JSON.stringify(plan.settings, null, 2) + "\n";
  if (settingsExisted && fs.readFileSync(paths.settings, "utf8") !== text) {
    const backup = `${paths.settings}.bak-flaude-${stamp()}`;
    fs.copyFileSync(paths.settings, backup);
    record.files.push(backup);
  }
  writeOwnerOnly(paths.settings, text);
  if (windows) restrictAcl(paths.settings, false);
  out(`ok      settings  ${paths.settings}${windows ? "" : ` (mode ${modeOf(paths.settings)})`}`);
  for (const warning of plan.warnings) out(`note    ${warning}`);

  // ---- .claude.json: past the first-run walkthrough, straight to the prompt ----
  const state = readSettings(paths.globalState);
  if (state.exists && state.broken) {
    const aside = `${paths.globalState}.unparsable.${stamp()}`;
    fs.renameSync(paths.globalState, aside);
    record.files.push(aside);
    out(`note    ${path.basename(paths.globalState)} was not valid JSON; it was set beside as ${path.basename(aside)} and replaced`);
  }
  if (!state.exists) record.files.push(paths.globalState);
  const stateText = JSON.stringify(state.broken ? { [ONBOARDING_FLAG]: true } : plan.globalState, null, 2) + "\n";
  if (!state.exists || fs.readFileSync(paths.globalState, "utf8") !== stateText) writeOwnerOnly(paths.globalState, stateText);
  if (windows) restrictAcl(paths.globalState, false);
  out(`ok      first run ${path.basename(paths.globalState)}: onboarding marked done, so the first session opens at the prompt${windows ? "" : ` (mode ${modeOf(paths.globalState)})`}`);

  // ---- CLAUDE.md ----
  const claudeMdExisted = exists(paths.claudeMd);
  if (!claudeMdExisted) record.files.push(paths.claudeMd);
  if (!claudeMdExisted || isManagedClaudeMd(paths.claudeMd)) {
    writeOwnerOnly(paths.claudeMd, plan.claudeMd);
    out(`ok      rules     ${paths.claudeMd}`);
  } else {
    out(`kept    ${paths.claudeMd} is yours (it carries no installer marker) and was not written over`);
  }

  // ---- skills: a link to the user's skills, never a change to them ----
  const userSkills = path.join(paths.home, ".claude", "skills");
  if (!exists(userSkills)) {
    out(`note    no skills folder at ${userSkills}; none were linked`);
  } else if (exists(paths.skills)) {
    out(`kept    ${paths.skills} already exists and was left as it is`);
  } else {
    try {
      fs.symlinkSync(userSkills, paths.skills, windows ? "junction" : "dir");
      record.links.push(paths.skills);
      out(`ok      skills    ${paths.skills} -> ${userSkills} (${windows ? "junction" : "symlink"}); the target is not modified`);
    } catch {
      fs.cpSync(userSkills, paths.skills, { recursive: true, dereference: false, filter: (file) => !file.split(path.sep).includes(".DS_Store") });
      record.trees.push(paths.skills);
      out(`ok      skills    copied from ${userSkills}, because a link could not be made`);
    }
  }

  // ---- launcher entries on the user's PATH ----
  track(paths.pathBin);
  let entriesWritten = 0;
  for (const name of ["flaude", "flaude-admin"]) {
    const target = path.join(paths.appBin, windows ? `${name}.cmd` : name);
    const file = path.join(paths.pathBin, path.basename(target));
    if (exists(file) && !fs.readFileSync(file, "utf8").includes(FORWARDER_MARKER)) {
      out(`kept    ${file} exists and was not written by FLAUDE; start with ${target} instead`);
      continue;
    }
    fs.writeFileSync(file, windows ? forwarderCmd(target) : forwarderSh(target, name), { mode: windows ? 0o600 : 0o755 });
    if (!windows) fs.chmodSync(file, 0o755);
    record.files.push(file);
    entriesWritten++;
  }
  out(`ok      launchers ${entriesWritten} entr${entriesWritten === 1 ? "y" : "ies"} on the PATH in ${paths.pathBin}`);

  // ---- state: owner-only, always ----
  track(paths.stateDir);
  track(paths.secretsDir);
  if (windows) {
    const restricted = restrictAcl(paths.stateDir, true) && restrictAcl(paths.secretsDir, true);
    out(restricted ? `ok      state     ${paths.stateDir} (ACL: current user only)` : `FAIL    the ACL could not be restricted on ${paths.stateDir}; restrict it to your user by hand`);
  } else {
    out(`ok      state     ${paths.stateDir} (mode ${modeOf(paths.stateDir)}), secrets (mode ${modeOf(paths.secretsDir)})`);
  }
  return { plan, stewardHooksDir, settingsExisted, claudeMdExisted, envBackup };
}

/**
 * Register what can be found without a secret being read: Ollama's models, then the broker
 * providers. New sessions start on OpenAI through the broker when that is available, and on the
 * first Ollama model otherwise.
 */
async function registerDefaults(paths: InstallPaths, probe: ProbeReport, out: (text: string) => void, machine: MachineConfig | null = null): Promise<string[]> {
  const registered: string[] = [];
  const aliasBefore = loadRegistry(paths.registryFile).alias.flaude;
  if (probe.servers.ollamaReachable && probe.servers.ollamaUrl) {
    const url = probe.servers.ollamaUrl;
    const report = await scanLibrary({ roots: [], skipFiles: true, ollamaUrl: url, ollamaNumCtx: DEFAULT_OLLAMA_NUM_CTX, stateDir: paths.stateDir });
    const result = registerOllamaModels(paths.registryFile, report.entries, url, DEFAULT_OLLAMA_NUM_CTX);
    registered.push("ollama");
    out(`ok      provider  ollama at ${url}: ${result.added.length} model(s) registered, ${result.updated.length} refreshed`);
  }
  if (probe.broker.present) {
    const added = mergeBrokerDefaults(paths.registryFile, defaultBrokerProviders(undefined, machine));
    if (added.length) {
      registered.push(...added);
      out(`ok      provider  ${added.join(", ")} through the secret broker (leases; no key is read or written)`);
    } else {
      out("kept    the registry already holds the broker providers");
    }
    // The choice of default made here must not override a default that was already there.
    if (!aliasBefore && setDefaultModel(paths.registryFile, DEFAULT_ALIAS_MODEL)) {
      out(`ok      default   new sessions start on ${DEFAULT_ALIAS_MODEL}`);
    }
  }
  return registered;
}

function nextSteps(out: (text: string) => void, paths: InstallPaths): void {
  out("");
  out("Next:");
  out("  flaude                      start a session");
  out("  flaude-admin list           see the models");
  out("  flaude-admin doctor         check the whole stack");
  out("  flaude-admin test <model>   grade a model before relying on it");
  out(`Docs: ${path.join(paths.app, "README.md")}`);
}

async function installOrUpdate(mode: "install" | "update", options: CommandOptions): Promise<number> {
  const env = options.env || process.env;
  // What this machine adds comes first: the folders FLAUDE must keep out of depend on it.
  const machine = loadMachineConfig(sourceRoot(options));
  setReservedHomes(machine.reservedHomes);
  const paths = installPaths(env);
  const out = options.out || ((text: string) => process.stdout.write(text + "\n"));
  out(`FLAUDE ${mode} into ${paths.flaudeHome}`);
  const unsafe = unsafeFlaudeHome(paths);
  if (unsafe) {
    out(`REFUSED ${unsafe}`);
    return 2;
  }
  const source = sourceRoot(options);
  if (!hasBundle(source)) {
    out(`REFUSED ${source} holds no compiled program (${LAUNCHER_ENTRY} is missing); build FLAUDE first`);
    return 2;
  }
  const probe = await probeDestination(paths, env);
  for (const text of formatProbe(probe)) out(text);
  if (probe.blockers.length) {
    out("Stopped. Fix what is marked BLOCKED, then run the installer again.");
    return 1;
  }
  const previous = loadManifest(paths.manifest);
  if (options.dryRun) {
    out("");
    out(`Dry run. ${exists(paths.app) ? `The program in ${paths.app} would be kept as the rollback point.` : `The program would go to ${paths.app}.`} Nothing was changed.`);
    return 0;
  }
  const windows = isWindows(paths.platform);
  const pathBefore = windows ? readUserPath() : null;

  const record: Trace = { files: [], directories: [], trees: [], links: [], registered: [] };
  const quarantine = path.join(paths.quarantine, `install-${stamp()}`);
  try {
    // ---- the program, replaced as a unit; the old one becomes the rollback point ----
    if (path.resolve(source) === path.resolve(paths.app)) {
      out(`ok      program   ${paths.app} (unchanged: the installer was run from inside it)`);
    } else {
      trackTop(record, paths.flaudeHome);
      const staging = path.join(paths.flaudeHome, `app.staging-${stamp()}`);
      copyBundle(source, staging);
      if (!hasBundle(staging) || !exists(path.join(staging, "bin", windows ? "flaude.cmd" : "flaude"))) {
        throw new SafeError(`the copy into ${staging} is not a whole program; nothing was replaced`);
      }
      if (exists(paths.app)) {
        if (exists(paths.previous)) out(`note    an older rollback point was moved to ${relocate(paths.previous, quarantine)}`);
        fs.renameSync(paths.app, paths.previous);
        out(`ok      rollback  ${paths.previous} keeps the previous program`);
      }
      fs.renameSync(staging, paths.app);
      record.trees.push(paths.app);
      out(`ok      program   ${paths.app}`);
    }

    const configured = writeConfiguration(paths, probe, out, record, previous);

    // ---- Windows: the launcher folder joins the user's PATH ----
    const userPath: InstallManifest["userPath"] = { bin: windows ? paths.pathBin : null, changed: false, before: null };
    if (windows && pathBefore) {
      const next = nextUserPath(pathBefore.value, paths.pathBin);
      if (next === null) {
        out(`ok      PATH      ${paths.pathBin} is already on the user PATH`);
      } else {
        writeUserPath(next, pathBefore.type);
        userPath.changed = true;
        userPath.before = pathBefore.value;
        out(`ok      PATH      ${paths.pathBin} added to the user PATH (new terminals see it)`);
      }
    }

    if (options.providers !== false) record.registered.push(...(await registerDefaults(paths, probe, out, machine)));

    // ---- the record of everything above ----
    const manifest = emptyManifest(paths.flaudeHome);
    Object.assign(manifest, {
      files: record.files,
      directories: record.directories,
      trees: record.trees,
      links: record.links,
      registered: record.registered,
      stewardWired: configured.plan.stewardWired,
      stewardHooksDir: configured.stewardHooksDir,
      settingsExisted: configured.settingsExisted,
      claudeMdExisted: configured.claudeMdExisted,
      envKeys: configured.plan.envKeys,
      envBackup: configured.envBackup,
      userPath,
    });
    mkdirOwnerOnly(paths.stateDir);
    saveManifest(paths.manifest, mergeManifest(previous, manifest));
  } catch (err) {
    out(`FAIL    ${err instanceof Error ? err.message : String(err)}`);
    out("The installer stopped part-way; what it had written is listed above. Run it again once the cause is fixed.");
    return 1;
  }
  nextSteps(out, paths);
  return 0;
}

function trackTop(record: Trace, dir: string): void {
  if (exists(dir)) return;
  mkdirOwnerOnly(dir);
  record.directories.push(dir);
}

export async function runInstall(options: CommandOptions = {}): Promise<number> {
  return installOrUpdate("install", options);
}

export async function runUpdate(options: CommandOptions = {}): Promise<number> {
  return installOrUpdate("update", options);
}

export async function runRollback(options: CommandOptions = {}): Promise<number> {
  const env = options.env || process.env;
  const paths = installPaths(env);
  const out = options.out || ((text: string) => process.stdout.write(text + "\n"));
  out("FLAUDE rollback");
  const manifest = loadManifest(paths.manifest);
  if (!manifest) {
    out(`Nothing to roll back: FLAUDE is not installed here (no manifest at ${paths.manifest}).`);
    return 1;
  }
  if (!exists(paths.previous)) {
    out(`Nothing to roll back to: ${paths.previous} does not exist. The current program stays.`);
    return 1;
  }
  if (options.dryRun) {
    out(`Dry run. ${paths.app} would move to quarantine and ${paths.previous} would become the program.`);
    return 0;
  }
  const record: Trace = { files: [], directories: [], trees: [], links: [], registered: [] };
  try {
    const gone = relocate(paths.app, path.join(paths.quarantine, `rollback-${stamp()}`));
    fs.renameSync(paths.previous, paths.app);
    out(`ok      program   ${paths.app} is the previous version again; the newer one is at ${gone}`);
    writeConfiguration(paths, await probeDestination(paths, env), out, record, manifest);
    saveManifest(paths.manifest, mergeManifest(manifest, { ...manifest, ...record }));
  } catch (err) {
    out(`FAIL    ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  out("Rolled back. Providers, keys and history are kept.");
  return 0;
}

export async function runUninstall(options: CommandOptions = {}): Promise<number> {
  const env = options.env || process.env;
  const paths = installPaths(env);
  const out = options.out || ((text: string) => process.stdout.write(text + "\n"));
  out("FLAUDE uninstall");
  const manifest = loadManifest(paths.manifest);
  if (!manifest) {
    out(`FLAUDE is not installed here (no manifest at ${paths.manifest}); nothing was changed.`);
    return 1;
  }
  const quarantine = path.join(paths.quarantine, `uninstall-${stamp()}`);
  const plan = [
    ...manifest.links.map((target) => ({ kind: "link", target })),
    ...manifest.trees.map((target) => ({ kind: "tree", target })),
    ...manifest.files.map((target) => ({ kind: "file", target })),
    ...[...manifest.directories].reverse().map((target) => ({ kind: "dir", target })),
  ];
  for (const item of plan) if (exists(item.target)) out(`${options.dryRun ? "would go" : "found   "} ${item.kind.padEnd(5)} ${item.target}`);
  if (options.dryRun) {
    out("Dry run. Nothing was changed. Files and trees go to quarantine, nowhere is anything erased.");
    return 0;
  }
  try {
    // These two are settled here, by content; the manifest's list never carries them off blind,
    // because by now each may hold the user's own settings and history.
    const handled = new Set([paths.settings, paths.globalState]);
    // `.claude.json` goes only while it holds nothing but what the installer wrote: once Claude
    // Code has added history to it, it is the user's.
    const state = readSettings(paths.globalState);
    const stateIsUsers = state.exists && !state.broken && Object.keys(state.value as object).length > 1;
    if (!stateIsUsers && exists(paths.globalState) && manifest.files.includes(paths.globalState)) {
      out(`file    ${relocate(paths.globalState, quarantine).replace(paths.quarantine + path.sep, "quarantine" + path.sep)} (held only the installer's onboarding flag)`);
    }
    for (const item of plan) if (handled.has(item.target)) item.target = "";
    // settings.json: FLAUDE's parts come out; whatever else is in there stays.
    const current = readSettings(paths.settings);
    if (current.exists && current.broken && manifest.files.includes(paths.settings)) {
      relocate(paths.settings, quarantine);
    } else if (current.exists && !current.broken) {
      const stripped = stripSettings(current.value, paths, manifest.envKeys, manifest.stewardHooksDir ? [manifest.stewardHooksDir] : []);
      const env = (stripped.env || {}) as Record<string, string>;
      for (const [key, value] of Object.entries(manifest.envBackup)) if (value !== null) env[key] = value;
      if (Object.keys(env).length) stripped.env = env;
      else delete stripped.env;
      if (Object.keys(stripped).length) writeOwnerOnly(paths.settings, JSON.stringify(stripped, null, 2) + "\n");
      else relocate(paths.settings, quarantine);
    }
    for (const link of manifest.links) if (removeLink(link)) out(`link    ${link} removed; its target is untouched`);
    for (const tree of manifest.trees) if (exists(tree)) out(`tree    ${tree} -> ${relocate(tree, quarantine)}`);
    for (const file of manifest.files) if (exists(file) && !handled.has(file)) relocate(file, quarantine);
    for (const dir of [...manifest.directories].reverse()) {
      try {
        fs.rmdirSync(dir);
      } catch {
        /* not empty: it holds something that is not the installer's */
      }
    }
    if (isWindows(paths.platform) && manifest.userPath.changed) {
      const state = readUserPath();
      const restored = withoutUserPath(state.value, manifest.userPath.bin as string);
      if (restored !== undefined) writeUserPath(restored, state.type);
    }
  } catch (err) {
    out(`FAIL    ${err instanceof Error ? err.message : String(err)}`);
    out("The uninstall stopped part-way; what was already moved is listed above.");
    return 1;
  }
  relocate(paths.manifest, quarantine);
  out(`Removed. What the installer wrote is in ${quarantine}, in case any of it is wanted back.`);
  out(`Kept on purpose: ${paths.stateDir} (providers, sessions, logs) and any key file there.`);
  return 0;
}

export async function runDoctor(options: CommandOptions = {}): Promise<number> {
  const env = options.env || process.env;
  const paths = installPaths(env);
  const out = options.out || ((text: string) => process.stdout.write(text + "\n"));
  const manifest = loadManifest(paths.manifest);
  const probe = await probeDestination(paths, env);
  for (const text of formatProbe(probe)) out(text);
  out("");
  out(
    manifest
      ? `  install     ${manifest.updatedAt}; program ${exists(paths.app) ? "present" : "MISSING"}; rollback point ${exists(paths.previous) ? "present" : "none"}; steward hooks ${manifest.stewardWired}`
      : "  install     not installed",
  );
  out(`  settings    ${exists(paths.settings) ? `present${isWindows(paths.platform) ? "" : ` (mode ${modeOf(paths.settings)})`}` : "absent"}`);
  if (probe.blockers.length) {
    out(`  BLOCKED     ${probe.blockers.join(" ")}`);
    return 1;
  }
  out("");
  out("Run `flaude-admin doctor` for the full check of providers, broker and live sessions.");
  return 0;
}

export { BUNDLE_DIRS, BUNDLE_FILES, FlSettings, exists };
