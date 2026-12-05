#!/usr/bin/env node
/**
 * The installer's command line. `install.sh` and `install.ps1` hand over to it once Node is
 * found, so the work itself is the same code on macOS, Ubuntu and Windows.
 *
 *   install   [--dry-run] [--no-providers] [--source DIR]   first install; also the default
 *   update    [--dry-run] [--source DIR]                    replace the program; keep the old one to roll back to
 *   rollback  [--dry-run]                                   return to the previous program
 *   uninstall [--dry-run]                                   remove what the installer wrote, to quarantine
 *   doctor                                                  probe the machine and report; change nothing
 */
import { runDoctor, runInstall, runRollback, runUninstall, runUpdate } from "./install";

export type InstallCommand = "install" | "update" | "rollback" | "uninstall" | "doctor";

export interface InstallFlags {
  command: InstallCommand;
  dryRun: boolean;
  providers: boolean;
  sourceDir?: string;
  help: boolean;
}

const COMMANDS: InstallCommand[] = ["install", "update", "rollback", "uninstall", "doctor"];

export const USAGE = [
  "flaude-install — put FLAUDE on this machine, or take it off",
  "  install   [--dry-run] [--no-providers] [--source DIR]   install; the default command",
  "  update    [--dry-run] [--source DIR]                    replace the program, keeping the previous one",
  "  rollback  [--dry-run]                                   return to the previous program",
  "  uninstall [--dry-run]                                   remove what the installer wrote (to quarantine)",
  "  doctor                                                  probe the machine; change nothing",
  "",
  "  --dry-run        show what would happen and change nothing",
  "  --no-providers   skip registering Ollama and the broker providers",
  "  --source DIR     the folder holding the compiled program (default: where this was built)",
  "",
  "Environment: FLAUDE_HOME, FLAUDE_DATA_DIR, XDG_CONFIG_HOME, APPDATA, LOCALAPPDATA place the",
  "config and state; FLAUDE_CLAUDE_BIN, STEWARD_ROOT, FLAUDE_OLLAMA_URL, FLAUDE_LLAMA_SERVER and",
  "FLAUDE_MLX_SERVER name what the probe should look for.",
].join("\n");

export function parseInstallArgs(argv: string[]): InstallFlags {
  const flags: InstallFlags = { command: "install", dryRun: false, providers: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--no-providers") flags.providers = false;
    else if (arg === "--source") flags.sourceDir = argv[++i];
    else if (arg.startsWith("--source=")) flags.sourceDir = arg.slice("--source=".length);
    else if (arg === "--help" || arg === "-h") flags.help = true;
    else if (COMMANDS.includes(arg as InstallCommand)) flags.command = arg as InstallCommand;
    else throw new Error(`unknown argument '${arg}'`);
  }
  return flags;
}

export async function installCli(argv: string[]): Promise<number> {
  // Checked here too: install.cmd has no shell of its own to check it.
  if (Number(process.versions.node.split(".")[0]) < 22) {
    process.stderr.write(`flaude-install: Node.js ${process.version} is running this. FLAUDE needs Node.js 22 or newer.\n`);
    return 1;
  }
  let flags: InstallFlags;
  try {
    flags = parseInstallArgs(argv);
  } catch (err) {
    process.stderr.write(`flaude-install: ${(err as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  if (flags.help) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  const options = { dryRun: flags.dryRun, providers: flags.providers, sourceDir: flags.sourceDir };
  switch (flags.command) {
    case "update":
      return runUpdate(options);
    case "rollback":
      return runRollback(options);
    case "uninstall":
      return runUninstall(options);
    case "doctor":
      return runDoctor(options);
    default:
      return runInstall(options);
  }
}

if (require.main === module) {
  installCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`flaude-install: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
