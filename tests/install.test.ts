import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { loadRegistry } from "../src/core/registry";
import { LibraryEntry, registerOllamaModels } from "../src/local/scan";
import { installPaths, unsafeFlaudeHome } from "../src/install/layout";
import {
  DEFAULT_ALIAS_MODEL,
  defaultBrokerProviders,
  forwarderCmd,
  forwarderSh,
  FORWARDER_MARKER,
  hasBundle,
  mergeBrokerDefaults,
  nextUserPath,
  parseRegPath,
  relocate,
  removeLink,
  runDoctor,
  runInstall,
  runRollback,
  runUninstall,
  runUpdate,
  setDefaultModel,
  sourceRoot,
  withoutUserPath,
} from "../src/install/install";
import { emptyManifest, loadManifest, mergeManifest, saveManifest } from "../src/install/manifest";
import { endpointOf, formatProbe } from "../src/install/probe";
import {
  claudeMd,
  CLAUDE_MD_MARKER,
  DEFAULT_THEME,
  flaudeHookCommand,
  isFlaudeHook,
  isManagedClaudeMd,
  isStewardHook,
  ONBOARDING_FLAG,
  planGlobalState,
  planSettings,
  quote,
  stewardHookCommand,
  STEWARD_HOOKS,
  stripSettings,
} from "../src/install/settings";
import { installCli, parseInstallArgs } from "../src/install/cli";

const made: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaude-install-"));
  made.push(dir);
  return dir;
};
after(() => {
  // These folders are this file's own; nothing in them is wanted afterwards.
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const write = (file: string, content: string | Buffer): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};
const readJson = (file: string): any => JSON.parse(fs.readFileSync(file, "utf8"));
const mode = (file: string): string => (fs.statSync(file).mode & 0o777).toString(8).padStart(3, "0");
const posix = process.platform !== "win32";

/** Paths as the installer sees them for a throwaway home directory. */
function pathsFor(home: string, env: Record<string, string> = {}): ReturnType<typeof installPaths> {
  return installPaths({ HOME: home, ...env } as NodeJS.ProcessEnv);
}

test("settings: with a steward install, the four hooks point at it and FLAUDE's own hooks are wired by contract", { skip: process.platform === "win32" ? "asserts the POSIX hook layout; Windows is covered by the explicit windows assertions" : false }, () => {
  const home = tempDir();
  const paths = { ...pathsFor(home), platform: "macos" as const };
  const hooksDir = path.join(home, "steward-install", "hooks");
  const plan = planSettings({ paths, nodePath: "/opt/node bin/node", stewardHooksDir: hooksDir, pythonPath: "/usr/bin/python3", stewardRootForEnv: null });
  const hooks = plan.settings.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout: number }> }>>;
  assert.equal(plan.stewardWired, "steward");
  assert.deepEqual(hooks.SessionStart.map((entry) => entry.hooks[0].command), [
    `"${hooksDir}/session_start.sh"`,
    flaudeHookCommand("/opt/node bin/node", paths.app, "session-start"),
  ]);
  assert.deepEqual(hooks.SessionStart.map((entry) => entry.hooks[0].timeout), [10, 30]);
  assert.equal(hooks.PreToolUse[0].matcher, "Bash");
  assert.equal(hooks.PreToolUse[0].hooks[0].command, `"${hooksDir}/pre_bash.sh"`);
  assert.equal(hooks.PreToolUse[0].hooks[0].timeout, 30);
  assert.equal(hooks.PostToolUse[0].matcher, "Write|Edit|MultiEdit");
  assert.equal(hooks.PostToolUse[0].hooks[0].command, `"${hooksDir}/post_write.sh"`);
  assert.equal(hooks.PostToolUse[0].hooks[0].timeout, 15);
  assert.deepEqual(
    hooks.Stop.map((entry) => entry.hooks[0]),
    [
      { type: "command", command: `"${hooksDir}/stop.sh"`, timeout: 15 },
      { type: "command", command: flaudeHookCommand("/opt/node bin/node", paths.app, "stop"), timeout: 600 },
    ],
  );
  // The contract with the steward-core module, spelled out.
  assert.equal(flaudeHookCommand("/n", paths.app, "stop"), '"/n" "' + paths.app + '/dist/src/steward/hooks.js" stop');
  assert.equal(flaudeHookCommand("/n", paths.app, "session-start"), '"/n" "' + paths.app + '/dist/src/steward/hooks.js" session-start');
  assert.ok(flaudeHookCommand("/n", paths.app, "session-start").endsWith(`/dist/src/steward/hooks.js" session-start`));
  assert.equal("CLAUDE_CODE_PLUGIN_DIRS" in (plan.settings.env || {}), false, "the launcher loads the mod with --plugin-dir; a variable naming it again would load it twice");
  assert.equal("STEWARD_ROOT" in (plan.settings.env || {}), false, "a steward install found by default needs no STEWARD_ROOT");
  assert.equal(plan.settings.theme, DEFAULT_THEME);
  assert.deepEqual(plan.envKeys, []);
});

test("settings: without a steward install FLAUDE's own copy is wired and named in STEWARD_ROOT; on Windows the Python bodies run directly", () => {
  const home = tempDir();
  const paths = { ...pathsFor(home), platform: "macos" as const };
  const own = path.join(paths.stewardHome, "hooks");
  const plan = planSettings({ paths, nodePath: "/opt/node", stewardHooksDir: own, pythonPath: "/usr/bin/python3", stewardRootForEnv: paths.stewardHome });
  assert.equal(plan.stewardWired, "bundled");
  assert.equal(plan.settings.env?.STEWARD_ROOT, paths.stewardHome);
  assert.deepEqual(plan.envKeys, ["STEWARD_ROOT"]);

  const windows = { ...paths, platform: "windows" as const, app: "C:\\Users\\Ana\\AppData\\Roaming\\flaude\\app", flaudeHome: "C:\\Users\\Ana\\AppData\\Roaming\\flaude" };
  const dir = "C:\\Users\\Ana\\.local\\share\\steward\\hooks";
  assert.equal(stewardHookCommand(dir, "pre_bash", "C:\\Python312\\python.exe", "windows"), `"C:/Python312/python.exe" -I "${dir.replace(/\\/g, "/")}/pre_bash.py"`);
  assert.equal(stewardHookCommand(dir, "pre_bash", null, "windows"), null, "no Python, no steward hook on Windows: the POSIX shims cannot run there");
  if (process.platform !== "win32") {
    assert.equal(stewardHookCommand("/opt/s/hooks", "pre_bash", null, "macos"), '"/opt/s/hooks/pre_bash.sh"', "on macOS and Ubuntu the shims find Python themselves");
  }
  const wired = planSettings({ paths: windows, nodePath: "C:\\Program Files\\nodejs\\node.exe", stewardHooksDir: dir, pythonPath: "C:\\Python312\\python.exe", stewardRootForEnv: null });
  assert.equal(wired.stewardWired, "steward");
  assert.equal(wired.settings.hooks!.PreToolUse![0].hooks[0].command, `"C:/Python312/python.exe" -I "${dir.replace(/\\/g, "/")}/pre_bash.py"`);
  assert.equal(wired.settings.hooks!.Stop![1].hooks[0].command, '"C:/Program Files/nodejs/node.exe" "C:/Users/Ana/AppData/Roaming/flaude/app/dist/src/steward/hooks.js" stop');
  const bare = planSettings({ paths: windows, nodePath: "C:\\n.exe", stewardHooksDir: dir, pythonPath: null, stewardRootForEnv: null });
  assert.equal(bare.stewardWired, "none");
  assert.equal(bare.warnings.length, STEWARD_HOOKS.length);
  assert.equal(bare.settings.hooks!.SessionStart!.length, 1, "FLAUDE's own hooks are wired regardless");
});

test("settings: what is already in settings.json and is not FLAUDE's stays; a second plan is identical; strip takes out only FLAUDE's", { skip: process.platform === "win32" ? "asserts the POSIX hook layout; Windows is covered by the explicit windows assertions" : false }, () => {
  const home = tempDir();
  const paths = { ...pathsFor(home), platform: "macos" as const };
  const input = { paths, nodePath: "/opt/node", stewardHooksDir: path.join(home, "steward", "hooks"), pythonPath: "/usr/bin/python3", stewardRootForEnv: null };
  const existing = {
    theme: "light",
    model: "opus",
    env: { USER_SETTING: "1", CLAUDE_CODE_PLUGIN_DIRS: "/old/plugin" },
    hooks: {
      Notification: [{ hooks: [{ type: "command", command: "notify.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: '"/old/node" "/old/app/dist/src/steward/hooks.js" stop', timeout: 1 }, { type: "command", command: "mine.sh" }] }],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: '"$HOME/other-steward/hooks/pre_bash.sh"' }, { type: "command", command: "/a/different/hooks/pre_bash.sh" }] }],
    },
  };
  const plan = planSettings({ ...input, existing });
  assert.equal(plan.settings.theme, "light", "a chosen theme is not replaced");
  assert.equal(plan.settings.model, "opus");
  assert.equal(plan.settings.env?.USER_SETTING, "1");
  assert.equal("CLAUDE_CODE_PLUGIN_DIRS" in (plan.settings.env || {}), false, "the launcher loads the mod with --plugin-dir; a variable naming it again would load it twice");
  const hooks = plan.settings.hooks as Record<string, any[]>;
  assert.equal(hooks.Notification.length, 1);
  assert.deepEqual(
    hooks.Stop.map((entry) => entry.hooks.map((hook: any) => hook.command)),
    [["mine.sh"], [`"${input.stewardHooksDir}/stop.sh"`], [flaudeHookCommand("/opt/node", paths.app, "stop")]],
    "the previous FLAUDE hook is replaced where it stood; the user's is kept");
  assert.deepEqual(
    hooks.PreToolUse.map((entry) => entry.hooks.map((hook: any) => hook.command)),
    [
      ['"$HOME/other-steward/hooks/pre_bash.sh"', "/a/different/hooks/pre_bash.sh"],
      [`"${input.stewardHooksDir}/pre_bash.sh"`],
    ],
    "another installation's steward hooks are left alone; FLAUDE's own is added once, as its own entry",
  );
  assert.deepEqual(planSettings({ ...input, existing: plan.settings }), plan, "idempotent");
  const stripped = stripSettings(plan.settings, paths, plan.envKeys, [input.stewardHooksDir]);
  assert.deepEqual((stripped.hooks as Record<string, any[]>).Stop, [{ hooks: [{ type: "command", command: "mine.sh" }] }]);
  assert.deepEqual(
    (stripped.hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>).PreToolUse.map((entry) => entry.hooks.map((hook) => hook.command)),
    [['"$HOME/other-steward/hooks/pre_bash.sh"', "/a/different/hooks/pre_bash.sh"]],
    "both hooks that are not FLAUDE's stay",
  );
  assert.deepEqual((stripped.hooks as Record<string, unknown>).Notification, [{ hooks: [{ type: "command", command: "notify.sh" }] }]);
  assert.deepEqual(stripped.env, { USER_SETTING: "1" });
  assert.equal(stripped.theme, "light");
  assert.equal(isFlaudeHook(flaudeHookCommand("/n", paths.app, "stop")), true);
  assert.equal(isFlaudeHook("mine.sh"), false);
  assert.equal(isStewardHook(`"${paths.stewardHome}/hooks/stop.sh"`, [path.join(paths.stewardHome, "hooks")]), true);
  assert.equal(isStewardHook('"$HOME/other-steward/hooks/stop.sh"', [path.join(paths.stewardHome, "hooks")]), false);
});

test("settings: .claude.json gets the onboarding flag merged in, and never a trust decision", () => {
  assert.deepEqual(planGlobalState(undefined), { merged: { hasCompletedOnboarding: true }, changed: true });
  assert.deepEqual(planGlobalState({ a: 1, hasCompletedOnboarding: false }), { merged: { a: 1, hasCompletedOnboarding: true }, changed: true });
  const trusted = { hasCompletedOnboarding: true, projects: { "/work/x": { hasTrustDialogAccepted: true } }, numStartups: 9 };
  assert.deepEqual(planGlobalState(trusted), { merged: trusted, changed: false });
  const fresh = JSON.stringify(planGlobalState({}).merged);
  assert.equal(fresh.includes("projects"), false);
  assert.equal(fresh.includes("hasTrustDialogAccepted"), false);
  assert.equal(ONBOARDING_FLAG, "hasCompletedOnboarding");
  assert.deepEqual(planGlobalState(["not", "an", "object"]).merged, { hasCompletedOnboarding: true });
  const plan = planSettings({ paths: pathsFor(tempDir()), nodePath: "/n", stewardHooksDir: null, pythonPath: null, stewardRootForEnv: null, globalState: { userId: "u1" } });
  assert.deepEqual(plan.globalState, { userId: "u1", hasCompletedOnboarding: true });
});

test("settings: commands quote paths for sh, bash and PowerShell; the rules file is recognisably the installer's", { skip: process.platform === "win32" ? "asserts the POSIX hook layout; Windows is covered by the explicit windows assertions" : false }, () => {
  const home = tempDir();
  const paths = pathsFor(home);
  assert.equal(quote("/a b/c$d\\e", "macos"), '"/a b/c\\$d\\\\e"', "elsewhere a backslash is a real character and is escaped, not turned into a slash; a dollar is escaped too");
  assert.equal(quote("/a b/c`x`", "macos"), '"/a b/c\\`x\\`"');
  assert.equal(quote("C:\\Users\\Ana\\x", "windows"), '"C:/Users/Ana/x"', "Windows takes forward slashes in every one of these commands");
  const command = flaudeHookCommand("/opt/n o d e", "/h o m e/.config/flaude", "stop", "macos");
  assert.equal(command, '"/opt/n o d e" "/h o m e/.config/flaude/dist/src/steward/hooks.js" stop');
  assert.equal(flaudeHookCommand("C:\\P\\n.exe", "C:\\h\\a", "stop", "windows"), '"C:/P/n.exe" "C:/h/a/dist/src/steward/hooks.js" stop');
  // The owner's notes come from OWNER.md beside the installed program.
  fs.mkdirSync(paths.app, { recursive: true });
  write(path.join(paths.app, "OWNER.md"), `# Owner

- "I'm not here to be interviewed. I'm here for you to get work done."
`);
  const text = claudeMd(paths);
  assert.ok(text.startsWith(CLAUDE_MD_MARKER));
  assert.ok(text.includes(paths.app));
  assert.ok(text.includes("I'm not here to be interviewed. I'm here for you to get work done."));
  write(paths.claudeMd, text);
  assert.equal(isManagedClaudeMd(paths.claudeMd), true);
  write(paths.claudeMd, "# My own notes\n");
  assert.equal(isManagedClaudeMd(paths.claudeMd), false);
});

test("manifest: load, merge and round trip; a damaged manifest is not trusted", () => {
  const dir = tempDir();
  const file = path.join(dir, "state", "install-manifest.json");
  const first = emptyManifest("/h");
  first.files.push("/h/.local/bin/flaude");
  first.userPath = { bin: "C:\\flaude\\bin", changed: true, before: "C:\\old" };
  first.directories.push("/h");
  saveManifest(file, first);
  const loaded = loadManifest(file)!;
  assert.deepEqual(loaded.files, ["/h/.local/bin/flaude"]);
  assert.equal(loaded.version, 1);
  const second = emptyManifest("/h");
  second.files.push("/h/.config/flaude/settings.json");
  second.userPath = { bin: "C:\\flaude\\bin", changed: false, before: "C:\\old;C:\\flaude\\bin" };
  second.trees.push("/h/.config/flaude/app");
  const merged = mergeManifest(loaded, second);
  assert.deepEqual(merged.files, ["/h/.local/bin/flaude", "/h/.config/flaude/settings.json"]);
  assert.deepEqual(merged.userPath, { bin: "C:\\flaude\\bin", changed: true, before: "C:\\old" }, "the PATH an uninstall restores to is the one before FLAUDE first touched it");
  assert.equal(merged.createdAt, first.createdAt);
  write(file, "{ not json");
  assert.equal(loadManifest(file), null);
  write(file, JSON.stringify({ version: 9, flaudeHome: "/h" }));
  assert.equal(loadManifest(file), null);
  assert.equal(mergeManifest(emptyManifest("/other"), second).files, second.files);
});

test("windows PATH: read, add, and take out only FLAUDE's entry", () => {
  const query = "\nHKEY_CURRENT_USER\\Environment\n    Path    REG_EXPAND_SZ    C:\\Windows;%USERPROFILE%\\bin\n";
  assert.deepEqual(parseRegPath(query), { type: "REG_EXPAND_SZ", value: "C:\\Windows;%USERPROFILE%\\bin" });
  assert.deepEqual(parseRegPath("    Path    REG_SZ    C:\\tools"), { type: "REG_SZ", value: "C:\\tools" });
  assert.deepEqual(parseRegPath("ERROR: The system was unable to find the specified registry key or value."), { type: null, value: null });
  assert.equal(nextUserPath("C:\\Windows", "C:\\Users\\F\\AppData\\Local\\flaude\\bin"), "C:\\Windows;C:\\Users\\F\\AppData\\Local\\flaude\\bin");
  assert.equal(nextUserPath("C:\\Windows;", "C:\\x"), "C:\\Windows;C:\\x");
  assert.equal(nextUserPath(null, "C:\\x"), "C:\\x");
  assert.equal(nextUserPath("C:\\Windows;c:\\x\\", "C:/x"), null, "already there, whatever the slashes and the case");
  assert.equal(withoutUserPath("C:\\Windows;C:\\x", "c:\\X"), "C:\\Windows");
  assert.equal(withoutUserPath("C:\\x;C:\\Later", "C:\\x"), "C:\\Later", "later additions by the user are kept");
  assert.equal(withoutUserPath("C:\\x", "C:\\x"), null);
  assert.equal(withoutUserPath("C:\\Windows", "C:\\x"), undefined, "nothing to take out");
  assert.equal(withoutUserPath(null, "C:\\x"), undefined);
});

test("forwarders: a two-line sh script and a .cmd that need no script policy", () => {
  const sh = forwarderSh("/home/F L/.config/flaude/app/bin/flaude", "flaude");
  assert.ok(sh.startsWith("#!/bin/sh\n"));
  assert.ok(sh.includes(FORWARDER_MARKER));
  assert.ok(sh.trimEnd().endsWith('exec "/home/F L/.config/flaude/app/bin/flaude" "$@"'));
  const cmd = forwarderCmd("/h/app/bin/flaude-admin.cmd");
  assert.ok(cmd.includes("\r\n"), "CRLF line ends, as cmd expects");
  assert.ok(cmd.includes('call "\\h\\app\\bin\\flaude-admin.cmd" %*'));
  assert.ok(cmd.includes("exit /b %ERRORLEVEL%"));
  assert.ok(cmd.includes(FORWARDER_MARKER));
});

test("files: quarantine moves on one volume and verifies; a link is removed without its target", () => {
  const dir = tempDir();
  const file = write(path.join(dir, "a", "notes.txt"), "keep me");
  const tree = path.join(dir, "a", "tree");
  write(path.join(tree, "x/y/one.bin"), Buffer.alloc(3000, 1));
  const quarantine = path.join(dir, "quarantine");
  const gone = relocate(file, quarantine);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(gone, "utf8"), "keep me");
  const movedTree = relocate(tree, quarantine);
  assert.equal(fs.existsSync(tree), false);
  assert.equal(fs.statSync(path.join(movedTree, "x", "y", "one.bin")).size, 3000);
  assert.throws(() => relocate(path.join(dir, "missing"), quarantine), /ENOENT/);

  const target = path.join(dir, "target");
  write(path.join(target, "SKILL.md"), "skills live here");
  const link = path.join(dir, "link");
  fs.symlinkSync(target, link, posix ? "dir" : "junction");
  assert.equal(removeLink(link), true);
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.readFileSync(path.join(target, "SKILL.md"), "utf8"), "skills live here", "the target is untouched");
  assert.equal(removeLink(target), false, "a real directory is not a link and is left alone");
  assert.ok(fs.existsSync(path.join(target, "SKILL.md")));
});

test("registry: the broker providers are added exactly as specified when missing, and left alone when present", () => {
  const dir = tempDir();
  const registryFile = path.join(dir, "registry.json");
  const added = mergeBrokerDefaults(registryFile);
  assert.deepEqual(added, ["deepseek", "openai"]);
  const registry = loadRegistry(registryFile);
  const deepseek = registry.providers.find((p) => p.id === "deepseek")!;
  assert.equal(deepseek.protocol, "anthropic");
  assert.equal(deepseek.baseUrl, "http://secretbroker/proxy/deepseek/anthropic");
  assert.deepEqual(deepseek.auth, { type: "broker", brokerServer: "deepseek", consumerId: "claude" });
  const openai = registry.providers.find((p) => p.id === "openai")!;
  assert.equal(openai.protocol, "openai");
  assert.equal(openai.baseUrl, "http://secretbroker/proxy/openai");
  assert.deepEqual(openai.auth, { type: "broker", brokerServer: "openai", consumerId: "claudx" });
  assert.deepEqual(
    registry.models.map((m) => [m.id, m.context.tokens]),
    [["deepseek/deepseek-flash", null], ["openai/gpt-6.2-sol", 1050000]],
  );
  assert.equal(registry.alias.flaude, DEFAULT_ALIAS_MODEL);
  assert.deepEqual(registry.chain, registry.models.map((m) => m.id));
  assert.deepEqual(mergeBrokerDefaults(registryFile), [], "a second run adds nothing");

  const mine = tempDir();
  const other = path.join(mine, "registry.json");
  write(other, JSON.stringify({ version: 1, alias: {}, chain: [], providers: [{ id: "deepseek", name: "My DeepSeek", protocol: "openai", baseUrl: "http://127.0.0.1:9999/v1", auth: { type: "none" } }], models: [{ id: "deepseek/mine", providerId: "deepseek", upstream: "mine", context: { tokens: null, source: "unknown" } }] }));
  assert.deepEqual(mergeBrokerDefaults(other), ["openai"], "a provider that is there by id is not replaced");
  const kept = loadRegistry(other);
  assert.equal(kept.providers.find((p) => p.id === "deepseek")!.baseUrl, "http://127.0.0.1:9999/v1");
  assert.equal(kept.alias.flaude, DEFAULT_ALIAS_MODEL);
  assert.equal(defaultBrokerProviders().length, 2);

  // Ollama is registered first because it needs no secret; the broker model is still the default.
  const both = tempDir();
  const file = path.join(both, "registry.json");
  const ollama: LibraryEntry = {
    id: "local-ollama/x",
    kind: "ollama",
    name: "chimera-beta-local:latest",
    family: "x",
    slug: "x",
    local: true,
    cloud: false,
    path: null,
    bytes: null,
    hash: null,
    duplicates: [],
    contextTokens: 262144,
    contextSource: "api",
    parameterCount: null,
    quantization: null,
    architecture: null,
    registration: { protocol: "ollama", providerId: "ollama", upstream: "chimera-beta-local:latest", baseUrl: "http://127.0.0.1:11434/v1" },
    details: {},
  };
  registerOllamaModels(file, [ollama], "http://127.0.0.1:11434");
  assert.equal(loadRegistry(file).alias.flaude, "ollama/chimera-beta-local:latest", "with nothing else, the first model found is the default");
  mergeBrokerDefaults(file);
  assert.equal(setDefaultModel(file, DEFAULT_ALIAS_MODEL), true);
  assert.equal(loadRegistry(file).alias.flaude, DEFAULT_ALIAS_MODEL);
  assert.equal(setDefaultModel(file, "not/registered"), false);
  assert.equal(setDefaultModel(file, DEFAULT_ALIAS_MODEL), false, "already the default");
});

test("cli: arguments", async () => {
  assert.deepEqual(parseInstallArgs([]), { command: "install", dryRun: false, providers: true, help: false });
  assert.deepEqual(parseInstallArgs(["update", "--dry-run", "--source", "/s", "--no-providers"]), { command: "update", dryRun: true, providers: false, sourceDir: "/s", help: false });
  assert.equal(parseInstallArgs(["--source=/x"]).sourceDir, "/x");
  assert.equal(parseInstallArgs(["--help"]).help, true);
  for (const command of ["rollback", "uninstall", "doctor"]) assert.equal(parseInstallArgs([command]).command, command);
  assert.throws(() => parseInstallArgs(["--yes"]), /unknown argument '--yes'/);
  const err: string[] = [];
  const realErr = process.stderr.write;
  (process.stderr as any).write = (chunk: string) => {
    err.push(chunk);
    return true;
  };
  try {
    assert.equal(await installCli(["--nope"]), 2);
    assert.equal(await installCli(["--help"]), 0);
  } finally {
    process.stderr.write = realErr;
  }
  assert.match(err[0], /unknown argument '--nope'/);
});

test("installer: it refuses a FLAUDE_HOME that overlaps another harness, and stops where Claude Code is missing", async () => {
  const home = tempDir();
  const source = repoRoot();
  assert.equal(sourceRoot({ sourceDir: source }), source);
  assert.equal(hasBundle(source), true, `${source} is a built tree`);
  const out: string[] = [];
  const env = { HOME: home, PATH: process.env.PATH || "", FLAUDE_HOME: path.join(home, ".claude") } as NodeJS.ProcessEnv;
  assert.match(unsafeFlaudeHome(installPaths(env)) || "", /overlaps the 'claude' harness/);
  assert.equal(await runInstall({ env, sourceDir: source, out: (text) => out.push(text) }), 2);
  assert.equal(fs.existsSync(path.join(home, ".claude")), false, "nothing was written into the other harness's folder");
  assert.match(unsafeFlaudeHome(installPaths({ HOME: home, FLAUDE_HOME: home } as NodeJS.ProcessEnv)) || "", /home or root directory/);
  assert.equal(unsafeFlaudeHome(installPaths({ HOME: home } as NodeJS.ProcessEnv)), null);

  const bare = tempDir();
  // The interpreter's real folder, which holds node and nothing else that could stand in for Claude Code.
  const nodeDir = path.dirname(fs.realpathSync(process.execPath));
  const envNoClaude = { HOME: bare, PATH: `${nodeDir}${path.delimiter}/usr/bin${path.delimiter}/bin` } as NodeJS.ProcessEnv;
  const lines: string[] = [];
  assert.equal(await runInstall({ env: envNoClaude, sourceDir: source, out: (text) => lines.push(text) }), 1);
  assert.ok(lines.some((text) => text.includes("BLOCKED") && /Claude Code/.test(text)));
  assert.equal(fs.existsSync(path.join(bare, ".config", "flaude", "app")), false, "a blocker stops the install before anything is written");
  assert.equal(await runDoctor({ env: envNoClaude, out: (text) => lines.push(text) }), 1);
});

const REAL_HOME = os.homedir();
/** Claude Code's own binary, when the native install is present: `--version` answers at once, with no shell script in between. */
function claudeBinary(): string | null {
  // FLAUDE_CLAUDE_BIN may name a stand-in, so these tests also run where Claude Code is not installed.
  const named = process.env.FLAUDE_CLAUDE_BIN;
  if (named && fs.existsSync(named)) return named;
  const versions = path.join(REAL_HOME, ".local", "share", "claude", "versions");
  try {
    const newest = fs.readdirSync(versions).filter((name) => fs.statSync(path.join(versions, name)).isFile()).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    if (newest) return path.join(versions, newest);
  } catch {
    /* no native install: PATH next */
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    try {
      if (fs.statSync(path.join(dir, "claude")).isFile()) return path.join(dir, "claude");
    } catch {
      /* not in this folder */
    }
  }
  return null;
}

const NEEDS_CLAUDE = !posix || !claudeBinary() ? "needs a POSIX shell and a Claude Code binary (set FLAUDE_CLAUDE_BIN to a stand-in)" : false;

/** The project folder: walk up from the compiled tests to the folder that holds the installer. */
function repoRoot(): string {
  let dir = path.resolve(__dirname);
  for (let up = 0; up < 8; up++) {
    if (fs.existsSync(path.join(dir, "install.sh")) && fs.existsSync(path.join(dir, "package.json"))) return dir;
    dir = path.dirname(dir);
  }
  throw new Error("the project folder was not found above " + __dirname);
}

/** A throwaway release folder: the shell entry points, the shims, the steward bundle and a compiled program. */
function buildSource(): { source: string; full: boolean } {
  const here = path.resolve(__dirname, "..");
  const root = repoRoot();
  const source = tempDir();
  for (const name of ["install.sh", "install.ps1", "install.cmd"]) fs.copyFileSync(path.join(root, name), path.join(source, name));
  fs.cpSync(path.join(root, "bin"), path.join(source, "bin"), { recursive: true });
  fs.cpSync(path.join(root, "steward"), path.join(source, "steward"), { recursive: true });
  // The whole program when it has been built (launcher, CLI, router); otherwise only what these tests built.
  const whole = path.join(root, "dist", "src");
  if (fs.existsSync(path.join(whole, "cli", "flaude-admin.js")) && fs.existsSync(path.join(whole, "launcher", "flaude.js"))) {
    fs.cpSync(whole, path.join(source, "dist", "src"), { recursive: true });
  } else {
    fs.cpSync(path.join(here, "src"), path.join(source, "dist", "src"), { recursive: true });
  }
  // The installer under test is always the one these tests built.
  for (const part of ["local", "install"]) {
    fs.cpSync(path.join(here, "src", part), path.join(source, "dist", "src", part), { recursive: true });
  }
  return { source, full: fs.existsSync(path.join(source, "dist", "src", "cli", "flaude-admin.js")) };
}

function runSh(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", [script, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function fakeOllama(port: number): http.Server {
  const server = http.createServer((req, res) => {
    const reply = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tags") return reply({ models: [{ name: "chimera-beta-local:latest", model: "chimera-beta-local:latest", size: 6_500_000_000 }] });
    if (req.url === "/api/show") {
      req.on("data", () => undefined);
      req.on("end", () =>
        reply({ parameters: "", details: { family: "qwen35", parameter_size: "9.0B", quantization_level: "Q5_K_M" }, model_info: { "general.architecture": "qwen35", "qwen35.context_length": 262144 }, capabilities: ["completion", "tools"] }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return server.listen(port, "127.0.0.1");
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("installer end to end: install.sh into a temporary home, twice, with a rollback, then uninstall", { skip: NEEDS_CLAUDE, timeout: 180_000 }, async () => {
  const { source, full } = buildSource();
  const home = tempDir();
  const paths = pathsFor(home);
  const ollamaPort = await freePort();
  const ollama = fakeOllama(ollamaPort);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const env = {
    HOME: home,
    PATH: process.env.PATH || "",
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    FLAUDE_OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`,
    ...(claudeBinary() ? { FLAUDE_CLAUDE_BIN: claudeBinary()! } : {}),
  } as NodeJS.ProcessEnv;
  // Asynchronous on purpose: a synchronous child would stall this process, and with it the
  // stand-in Ollama server that lives here and has to answer the installer.
  const run = (args: string[], extra: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    runSh(path.join(source, "install.sh"), args, { ...env, ...extra });
  try {
    // ---------------------------------------------------------------- first install
    const first = await run([]);
    assert.equal(first.status, 0, `${first.stdout}\n${first.stderr}`);
    assert.match(first.stdout, /FLAUDE installer: macOS|FLAUDE installer: Linux/);
    assert.match(first.stdout, /Destination probe/);
    assert.match(first.stdout, /no broker credentials on this machine/);
    assert.match(first.stdout, /ollama at http:\/\/127\.0\.0\.1:\d+: 1 model\(s\) registered/);
    assert.doesNotMatch(first.stdout, /provider  deepseek|provider  openai/, "no broker credentials, so no broker providers");

    assert.equal(fs.existsSync(path.join(paths.app, "dist", "src", "launcher", "flaude.js")), full, "the whole program is in place when it was built");
    assert.equal(fs.existsSync(path.join(paths.app, "dist", "src", "install", "cli.js")), true);
    assert.equal(mode(path.join(paths.app, "bin", "flaude")), "755");
    assert.equal(mode(path.join(paths.app, "steward", "hooks", "stop.sh")), "755", "the bundled hooks stay executable");
    assert.ok(fs.existsSync(path.join(paths.app, "steward", "system-prompt.md")));

    for (const name of ["flaude", "flaude-admin"]) {
      const entry = path.join(paths.pathBin, name);
      assert.equal(mode(entry), "755", `${name} on the PATH is executable`);
      assert.ok(fs.readFileSync(entry, "utf8").includes(FORWARDER_MARKER));
      assert.ok(fs.readFileSync(entry, "utf8").includes(path.join(paths.appBin, name)));
    }
    if (full) {
      const listed = spawnSync(path.join(paths.pathBin, "flaude-admin"), ["list"], { env, encoding: "utf8", timeout: 60_000 });
      assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
      assert.match(listed.stdout, /ollama\/chimera-beta-local:latest/);
    }

    assert.equal(mode(paths.settings), "600");
    const settings = readJson(paths.settings);
    const hooks = settings.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number }> }>>;
    const bundledHooks = path.join(paths.stewardHome, "hooks");
    assert.equal(hooks.SessionStart[0].hooks[0].command, `"${bundledHooks}/session_start.sh"`, "no steward install: FLAUDE's bundled copy");
    assert.equal(hooks.SessionStart[0].hooks[0].timeout, 10);
    assert.equal(hooks.SessionStart[1].hooks[0].command, `"${process.execPath}" "${path.join(paths.app, FLAUDE_HOOKS_SCRIPT)}" session-start`);
    assert.equal(hooks.PreToolUse[0].matcher, "Bash");
    assert.equal(hooks.PreToolUse[0].hooks[0].command, `"${bundledHooks}/pre_bash.sh"`);
    assert.equal(hooks.PostToolUse[0].matcher, "Write|Edit|MultiEdit");
    assert.equal(hooks.PostToolUse[0].hooks[0].command, `"${bundledHooks}/post_write.sh"`);
    assert.equal(hooks.Stop[0].hooks[0].command, `"${bundledHooks}/stop.sh"`);
    assert.equal(hooks.Stop[1].hooks[0].command, `"${process.execPath}" "${path.join(paths.app, FLAUDE_HOOKS_SCRIPT)}" stop`);
    assert.equal(hooks.Stop[1].hooks[0].timeout, 600, "the completion hook's own nine-minute deadline must arrive before Claude Code's timeout");
    assert.equal(settings.env.STEWARD_ROOT, paths.stewardHome);
    assert.equal("CLAUDE_CODE_PLUGIN_DIRS" in settings.env, false, "the launcher loads the mod itself; the settings do not name it a second time");
    assert.equal(settings.theme, DEFAULT_THEME);
    assert.equal(mode(path.join(paths.stewardHome, "hooks", "stop.sh")), "755");
    assert.ok(fs.existsSync(path.join(paths.stewardHome, "system-prompt.md")));

    assert.equal(mode(paths.globalState), "600");
    assert.deepEqual(readJson(paths.globalState), { hasCompletedOnboarding: true }, "past the first-run walkthrough; nothing else is pre-decided");
    assert.ok(fs.readFileSync(paths.claudeMd, "utf8").startsWith(CLAUDE_MD_MARKER));
    assert.equal(mode(paths.stateDir), "700");
    assert.equal(mode(paths.secretsDir), "700");
    const registry = loadRegistry(paths.registryFile);
    assert.equal(registry.models[0].id, "ollama/chimera-beta-local:latest");
    assert.equal(registry.models[0].context.tokens, 262144);
    assert.equal(registry.alias.flaude, "ollama/chimera-beta-local:latest");
    const manifest = loadManifest(paths.manifest)!;
    assert.ok(manifest.trees.includes(paths.app) && manifest.trees.includes(paths.stewardHome));
    assert.ok(manifest.files.includes(paths.settings) && manifest.files.includes(paths.globalState) && manifest.files.includes(paths.claudeMd));
    assert.ok(manifest.files.includes(path.join(paths.pathBin, "flaude")));
    assert.equal(manifest.stewardWired, "bundled");
  assert.equal(manifest.stewardHooksDir, bundledHooks);
    assert.equal(fs.existsSync(paths.previous), false, "nothing to roll back to on a first install");

    // ---------------------------------------------------------------- second install: nothing changes
    const settingsBefore = fs.readFileSync(paths.settings, "utf8");
    const stateBefore = fs.readFileSync(paths.globalState, "utf8");
    const forwarderBefore = fs.readFileSync(path.join(paths.pathBin, "flaude"), "utf8");
    const second = await run([]);
    assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
    assert.equal(fs.readFileSync(paths.settings, "utf8"), settingsBefore, "settings are written once, identically");
    assert.equal(fs.readFileSync(paths.globalState, "utf8"), stateBefore);
    assert.equal(fs.readFileSync(path.join(paths.pathBin, "flaude"), "utf8"), forwarderBefore);
    assert.equal(fs.readdirSync(paths.flaudeHome).filter((name) => name.includes(".bak-flaude-")).length, 0, "no backup is made when nothing changes");
    assert.equal(fs.existsSync(paths.previous), true, "the first program is kept as the rollback point");
    assert.equal(loadRegistry(paths.registryFile).providers.filter((p) => p.id === "ollama").length, 1);
    assert.equal(loadManifest(paths.manifest)!.trees.filter((tree) => tree === paths.stewardHome).length, 1);

    // ---------------------------------------------------------------- an update keeps what is the user's
    const edited = readJson(paths.settings);
    edited.env.USER_SETTING = "keep";
    edited.hooks.Notification = [{ hooks: [{ type: "command", command: "notify-me.sh" }] }];
    write(paths.settings, JSON.stringify(edited, null, 2) + "\n");
    write(path.join(paths.flaudeHome, "my notes.txt"), "not the installer's");
    write(path.join(paths.app, "dist", "src", "VERSION.txt"), "one");
    const changed = buildSource();
    write(path.join(changed.source, "dist", "src", "VERSION.txt"), "two");
    const update = await runSh(path.join(changed.source, "install.sh"), ["update"], env);
    assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`);
    const after = readJson(paths.settings);
    assert.equal(after.env.USER_SETTING, "keep");
    assert.equal(after.hooks.Notification[0].hooks[0].command, "notify-me.sh");
    assert.equal(after.hooks.Stop.length, 2, "FLAUDE's hooks are there exactly once");
    assert.equal(readJson(paths.globalState).hasCompletedOnboarding, true);
    assert.equal(fs.readFileSync(path.join(paths.flaudeHome, "my notes.txt"), "utf8"), "not the installer's");
    assert.equal(fs.readFileSync(path.join(paths.app, "dist", "src", "VERSION.txt"), "utf8"), "two", "the program is replaced as a unit");
    assert.equal(fs.readFileSync(path.join(paths.previous, "dist", "src", "VERSION.txt"), "utf8"), "one");
    assert.ok(fs.readdirSync(paths.flaudeHome).some((name) => name.startsWith("settings.json.bak-flaude-")), "the settings as they were are kept beside");
    assert.ok(loadManifest(paths.manifest)!.files.some((file) => file.includes("settings.json.bak-flaude-")), "and recorded, so an uninstall takes them");

    // ---------------------------------------------------------------- rollback
    const dry = await run(["rollback", "--dry-run"]);
    assert.equal(dry.status, 0);
    assert.equal(fs.readFileSync(path.join(paths.app, "dist", "src", "VERSION.txt"), "utf8"), "two", "a dry run changes nothing");
    const rollback = await run(["rollback"]);
    assert.equal(rollback.status, 0, `${rollback.stdout}\n${rollback.stderr}`);
    assert.equal(fs.readFileSync(path.join(paths.app, "dist", "src", "VERSION.txt"), "utf8"), "one", "back on the previous program");
    assert.equal(readJson(paths.settings).hooks.Stop.length, 2, "configuration is written again, identically");
    assert.ok(fs.readdirSync(paths.quarantine).length > 0, "the newer program is in quarantine, not erased");

    // ---------------------------------------------------------------- uninstall
    const dryUninstall = await run(["uninstall", "--dry-run"]);
    assert.equal(dryUninstall.status, 0, dryUninstall.stdout + dryUninstall.stderr);
    assert.equal(fs.existsSync(paths.app), true, "a dry run changes nothing");
    const uninstall = await run(["uninstall"]);
    assert.equal(uninstall.status, 0, `${uninstall.stdout}\n${uninstall.stderr}`);
    assert.equal(fs.existsSync(paths.app), false);
    assert.equal(fs.existsSync(paths.previous), false, "the rollback point was consumed by the rollback");
    assert.equal(fs.existsSync(paths.stewardHome), false);
    assert.equal(fs.existsSync(paths.claudeMd), false);
    assert.equal(fs.existsSync(path.join(paths.pathBin, "flaude")), false);
    assert.equal(fs.existsSync(path.join(paths.pathBin, "flaude-admin")), false);
    assert.equal(fs.existsSync(paths.pathBin), false, "the launcher folder the installer created is taken away when it is empty");
    assert.equal(fs.existsSync(path.join(paths.flaudeHome, "my notes.txt")), true, "what is the user's stays");
    const left = readJson(paths.settings);
    assert.deepEqual(left.hooks, { Notification: [{ hooks: [{ type: "command", command: "notify-me.sh" }] }] }, "only the user's hooks remain");
    assert.deepEqual(left.env, { USER_SETTING: "keep" });
    assert.equal(fs.existsSync(paths.globalState), false, "`.claude.json` held nothing but the installer's flag, so it goes too");
    assert.equal(fs.existsSync(paths.manifest), false);
    assert.equal(fs.existsSync(paths.stateDir), true, "providers, keys and logs are kept on purpose");
    assert.equal(loadRegistry(paths.registryFile).models.length, 1);
    assert.equal(fs.readdirSync(paths.flaudeHome).filter((name) => name.startsWith("settings.json.bak-flaude-")).length, 0, "the backup the installer made is gone from the home folder (it is in quarantine)");
    assert.equal(fs.existsSync(paths.flaudeHome), true, "the home folder itself stays: it holds the user's notes and settings");
    const again = await run(["uninstall"]);
    assert.equal(again.status, 1);
    assert.match(again.stdout + again.stderr, /not installed here/);
  } finally {
    ollama.close();
  }
});

const FLAUDE_HOOKS_SCRIPT = "dist/src/steward/hooks.js";

test("installer end to end: a steward install on the machine is used as it stands; a refusal and a missing Claude Code stop before any write", { skip: NEEDS_CLAUDE, timeout: 120_000 }, async () => {
  const { source } = buildSource();
  const home = tempDir();
  const stewardRoot = path.join(home, "my-steward");
  fs.cpSync(path.join(source, "steward"), stewardRoot, { recursive: true });
  const paths = pathsFor(home);
  const base = { HOME: home, PATH: process.env.PATH || "", TMPDIR: process.env.TMPDIR || os.tmpdir(), ...(claudeBinary() ? { FLAUDE_CLAUDE_BIN: claudeBinary()! } : {}) } as NodeJS.ProcessEnv;
  const installed = await runSh(path.join(source, "install.sh"), ["--no-providers"], { ...base, STEWARD_ROOT: stewardRoot } as NodeJS.ProcessEnv);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.match(installed.stdout, /steward   hooks from .*my-steward\/hooks/);
  const settings = readJson(paths.settings);
  assert.equal(settings.hooks.Stop[0].hooks[0].command, `"${path.join(stewardRoot, "hooks", "stop.sh")}"`);
  assert.equal(settings.env.STEWARD_ROOT, stewardRoot, "the hooks are told where their root is, since it is not the default");
  assert.equal(fs.existsSync(paths.stewardHome), false, "no second copy is made when a steward install exists");
  assert.equal(loadManifest(paths.manifest)!.stewardWired, "steward");

  const other = tempDir();
  const refused = await runSh(path.join(source, "install.sh"), [], { ...base, HOME: other, FLAUDE_HOME: path.join(other, ".config", "dlaude") } as NodeJS.ProcessEnv);
  assert.equal(refused.status, 2);
  assert.match(refused.stdout + refused.stderr, /REFUSED.*overlaps the 'dlaude' harness/);
  assert.equal(fs.existsSync(path.join(other, ".config", "dlaude")), false);

  const third = tempDir();
  const nodeDir = path.dirname(fs.realpathSync(process.execPath));
  const { FLAUDE_CLAUDE_BIN, ...withoutClaude } = base;
  const blocked = await runSh(path.join(source, "install.sh"), [], { ...withoutClaude, HOME: third, PATH: nodeDir } as NodeJS.ProcessEnv);
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /BLOCKED +Claude Code/);
  assert.equal(fs.existsSync(path.join(third, ".config", "flaude")), false, "a blocker stops the install before anything is written");

  const noNode = await runSh(path.join(source, "install.sh"), [], { HOME: third, PATH: "/usr/bin:/bin" } as NodeJS.ProcessEnv);
  assert.equal(noNode.status, 1);
  assert.match(noNode.stderr, /Node\.js was not found/);
  assert.match(noNode.stderr, /https:\/\/nodejs\.org\//);
  // A stand-in that says 18 when asked and fails the feature check, as an old Node.js would.
  const oldNodeStub = write(path.join(third, "old-node.sh"), "#!/sh-placeholder\n".replace("#!/sh-placeholder", "#!/bin/sh") + 'case "$1" in\n  -e) exit 1 ;;\n  --version) echo v18.20.0 ;;\nesac\nexit 0\n');
  fs.chmodSync(oldNodeStub, 0o755);
  const oldNode = await runSh(path.join(source, "install.sh"), [], { HOME: third, PATH: `${nodeDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, FLAUDE_NODE: oldNodeStub } as NodeJS.ProcessEnv);
  assert.equal(oldNode.status, 1, oldNode.stdout + oldNode.stderr);
  assert.match(oldNode.stderr, /Node.js v18\.20\.0 is installed\. FLAUDE needs Node\.js 22 or newer/);
  const noBundle = tempDir();
  fs.copyFileSync(path.join(source, "install.sh"), path.join(noBundle, "install.sh"));
  const unbuilt = await runSh(path.join(noBundle, "install.sh"), [], base);
  assert.equal(unbuilt.status, 1);
  assert.match(unbuilt.stderr, /no compiled program/);
});

test("probe: the report names what is on the machine and prints nothing a URL might carry", async () => {
  const { probeDestination } = await import("../src/install/probe");
  const home = tempDir();
  const paths = pathsFor(home);
  const report = await probeDestination(paths, { HOME: home, PATH: "", FLAUDE_OLLAMA_URL: "" } as NodeJS.ProcessEnv);
  const text = formatProbe(report).join("\n");
  assert.match(text, /Destination probe/);
  assert.match(text, /node +v?\d+\.\d+\.\d+/);
  assert.match(text, /claude +not found on PATH/);
  assert.ok(report.blockers.length === 1, "Claude Code missing is the one blocker");
  assert.match(text, /BLOCKED +Claude Code/);
  assert.match(text, /broker +no broker credentials/);
  assert.match(text, /ollama +skipped/);
  assert.equal(endpointOf("https://user:secret@host.example/v1?api_key=abc#frag"), "https://host.example/v1");
  assert.equal(endpointOf("not a url"), "(set, not a URL)");
  assert.equal(endpointOf(""), null);
});

test("windows entry points: install.ps1 stays within Windows PowerShell 5.1, install.cmd is a CRLF batch file", () => {
  const ps1 = fs.readFileSync(path.join(repoRoot(), "install.ps1"), "utf8");
  assert.equal(/[^\x00-\x7F]/.test(ps1), false, "ASCII only: PowerShell 5.1 reads a file without a byte-order mark as the system code page");
  for (const [name, pattern] of [
    ["the null-coalescing operator (PowerShell 7)", /\?\?/],
    ["the pipeline chain operators (PowerShell 7)", /&&|\|\|/],
    ["the ternary operator (PowerShell 7)", /\?\s*[^:\n]+\s*:\s*[^\n]+;/],
    ["curl, an alias of Invoke-WebRequest in 5.1", /^\s*curl\s/m],
  ] as Array<[string, RegExp]>) {
    assert.equal(pattern.test(ps1), false, `${name} appears in install.ps1`);
  }
  assert.equal((ps1.match(/\{/g) || []).length, (ps1.match(/\}/g) || []).length, "braces balance");
  assert.ok(ps1.includes("[Parameter(ValueFromRemainingArguments = $true)]"), "every argument after the script reaches the installer");
  assert.ok(ps1.includes("& $node $entry @InstallerArgs"), "the arguments are passed on");
  assert.ok(ps1.includes("exit $LASTEXITCODE"), "the installer's exit code is the script's");
  assert.ok(ps1.includes("$PSVersionTable.PSVersion"));
  assert.ok(ps1.includes("https://nodejs.org/"), "where to get Node.js is in the message, not only the error");

  const cmd = fs.readFileSync(path.join(repoRoot(), "install.cmd"));
  assert.equal(cmd.includes(0x0d), true, "CRLF line ends: cmd.exe mis-reads bracketed blocks in a file with bare LF");
  assert.equal(cmd.toString("latin1").split("\r\n").some((line) => line.includes("\n")), false, "every line ends CRLF");
  assert.equal(/[^\x00-\x7F]/.test(cmd.toString("latin1")), false, "ASCII only");
  const text = cmd.toString("latin1");
  assert.ok(text.indexOf("if not exist") < text.indexOf('"%NODE%" "%~dp0dist'), "the compiled program is checked before anything is run");
  assert.ok(text.includes('"%NODE%" "%~dp0dist\\src\\install\\cli.js" %*'));
  assert.ok(text.includes("exit /b %ERRORLEVEL%"));
});
