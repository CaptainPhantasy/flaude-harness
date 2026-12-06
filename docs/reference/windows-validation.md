# Windows validation checklist (R153–R155)

**Status: RUN on Windows Server 2025, 2026-12-06.** GitHub Actions `windows-latest` ran the
installer under Windows PowerShell 5.1, PowerShell 7 and `cmd.exe`, then `flaude-admin doctor`
in each. Install, launchers, state, steward and settings all reported `ok`. Evidence:
E-157 and the `windows` workflow run 47605800449. R154 stays open for its model-switch leg.

Target: a clean Windows 10 or Windows 11 machine or VM, x64 or ARM64, with no prior FLAUDE.
Windows Server 2025 (GitHub Actions `windows-latest`) is also in scope after the 2026-12-06 run in E-157.

## Prepare

- Windows PowerShell 5.1 (built in) and, for the second launcher, PowerShell 7
  (`winget install Microsoft.PowerShell`).
- Node.js 22 or newer: `winget install OpenJS.NodeJS.LTS`, then open a new terminal.
- Claude Code on `PATH`: `claude --version`.
- Optional: Python 3 for the four steward hooks: `winget install Python.Python.3.12`.
- The release folder (the one holding `install.ps1`, `install.cmd` and `dist\`), copied to
  `C:\flaude-release`.
- A disposable test provider or a local Ollama. Do not use a production key.

Capture everything in one transcript:

```powershell
Start-Transcript -Path "$env:USERPROFILE\Desktop\flaude-windows-evidence.txt" -Force
Get-ComputerInfo | Select-Object CsName, WindowsProductName, WindowsVersion, OsBuildNumber | Format-List
$PSVersionTable
node --version
claude --version
```

At the end: `Stop-Transcript`. Send the transcript back.

## 1. Install with Windows PowerShell 5.1 (R149)

Open **Windows PowerShell** (not PowerShell 7), then:

```powershell
cd C:\flaude-release
.\install.ps1
"install exit: $LASTEXITCODE"
```

Expected: no questions; a probe block; `ok program`, `ok settings`, `ok launchers`, `ok state`;
`Next:`; exit 0. Record the exact `FLAUDE install into …` line.

## 2. `install.cmd` on a clean machine (R149, R154)

On a separate clean snapshot (or after `uninstall`), run:

```cmd
cd /d C:\flaude-release
install.cmd
echo install.cmd exit: %ERRORLEVEL%
```

Expected: the same install with exit 0, with no script-policy block.

## 3. Doctor

Open a new terminal so the PATH update is present:

```powershell
flaude-admin doctor
"doctor exit: $LASTEXITCODE"
```

Expected: `All checks passed.` and exit 0. Save every line.

## 4. Three launchers (R153)

Each launch must reach the Claude Code prompt; leave it with `/exit`.

```powershell
# Windows PowerShell 5.1
& "$env:LOCALAPPDATA\flaude\bin\flaude.ps1"
"ps5 launcher exit: $LASTEXITCODE"

# PowerShell 7
pwsh -NoProfile -File "$env:LOCALAPPDATA\flaude\bin\flaude.ps1"
"pwsh launcher exit: $LASTEXITCODE"

# cmd
cmd /c "%LOCALAPPDATA%\flaude\bin\flaude.cmd"
"cmd launcher exit: %ERRORLEVEL%"
```

Then the control plane through both entry points:

```powershell
& "$env:LOCALAPPDATA\flaude\bin\flaude-admin.ps1" list
& "$env:LOCALAPPDATA\flaude\bin\flaude-admin.cmd" list
```

Expected: the prompt appears in all three; `list` prints the registry; no “not recognized” error.

## 5. Add a provider and switch models (R154)

```powershell
flaude-admin list
flaude-admin add
flaude-admin use <model-id>
```

Inside a session, `/models` shows the picker and `/models add` adds a provider. A request after the
switch must be answered by the newly selected model. Record the model id before and after.

## 6. Paths and permissions (R152)

```powershell
Get-ChildItem "$env:APPDATA\flaude"
Get-ChildItem "$env:LOCALAPPDATA\flaude"
Get-ChildItem "$env:LOCALAPPDATA\flaude\bin"
icacls "$env:APPDATA\flaude\settings.json"
icacls "$env:LOCALAPPDATA\flaude"
icacls "$env:LOCALAPPDATA\flaude\state"
```

Expected: the config is `%APPDATA%\flaude`, the state and launchers are `%LOCALAPPDATA%\flaude`,
and nothing under `state` or `secrets` is readable by other users. On Windows this is an ACL
check, not a mode check.

## 7. Rollback and uninstall

```powershell
cd C:\flaude-release
.\install.ps1 rollback
.\install.ps1 uninstall
```

Expected: rollback restores the previous program; uninstall moves the program and its files to
quarantine, leaves user files (notes, settings, keys, models) in place, and a second uninstall
exits 1 with “not installed here”.

## Pass criteria

| Row | Passes when | Evidence to attach |
|---|---|---|
| R153 | `flaude.ps1` starts under Windows PowerShell 5.1, PowerShell 7 and `cmd`, each reaching the prompt | three exit codes, three transcript excerpts, `$PSVersionTable` |
| R154 | a clean machine installs with `install.ps1` and, separately, `install.cmd`; a provider is added and a model switched without editing code | install output, `flaude-admin list` before/after, one answered request after the switch |
| R155 | the evidence names the Windows host: `CsName`, `WindowsProductName`, `WindowsVersion`, `OsBuildNumber`, and the PowerShell versions | the transcript header from the Prepare section |

Supporting rows: R149 (no prompts), R152 (ACL), R156 (documentation matches the paths above).

## Known constraints

- The automated matrix runs on GitHub Actions (`windows-latest`), which is a real Windows host.
  For a manual run, use any Windows 10/11 machine, VM or borrowed box.
- A guest that cannot expose a desktop still cannot run this checklist; the automated job drives
  the installer through PowerShell 5.1, PowerShell 7 and `cmd.exe` without one.
- Do not install over an existing FLAUDE; use a clean snapshot for each matrix cell.
