# FLAUDE installer for Windows PowerShell 5.1 and PowerShell 7.
#
# It finds Node.js 22 or newer and hands over to dist\src\install\cli.js, which does the
# work the same way on every platform. Nothing here is asked of you: the destination is
# probed first, and the result is printed.
#
#   .\install.ps1                 install (the default)
#   .\install.ps1 update          replace the program, keeping the previous one
#   .\install.ps1 rollback        return to the previous program
#   .\install.ps1 uninstall       remove what the installer wrote (to quarantine)
#   .\install.ps1 doctor          probe this machine; change nothing
#   .\install.ps1 --help          every option
#
# If your script policy stops this file from running, install.cmd runs the same commands
# and is not a script, so no policy applies to it.
param(
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$InstallerArgs
)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
Write-Host ("FLAUDE installer: Windows, PowerShell " + $PSVersionTable.PSVersion.ToString())
Write-Host ("Folder: " + $here)
$entry = Join-Path $here "dist\src\install\cli.js"
$node = $null
if ($env:FLAUDE_NODE) {
  $node = $env:FLAUDE_NODE
} else {
  $found = Get-Command node -ErrorAction SilentlyContinue
  if ($found) { $node = $found.Source }
}
if (-not $node) {
  Write-Error "Node.js was not found. FLAUDE needs Node.js 22 or newer. Install it with: winget install OpenJS.NodeJS.LTS  (or use the Windows installer from https://nodejs.org/). Open a new terminal, then run this installer again."
  exit 1
}
$major = & $node -e "process.stdout.write(process.versions.node.split('.')[0])"
if ([int]$major -lt 22) {
  Write-Error ("Node.js " + $major + " is installed. FLAUDE needs Node.js 22 or newer. Update it (winget upgrade OpenJS.NodeJS.LTS), or set FLAUDE_NODE to the path of node.exe.")
  exit 1
}
# Only the commands that install something may build from source. doctor promises to change
# nothing and --help is a question, so neither may run npm or write node_modules.
$cmd = if ($InstallerArgs -and $InstallerArgs.Count -gt 0) { $InstallerArgs[0] } else { "install" }
$buildOk = ($cmd -eq "install" -or $cmd -eq "update")
if (-not (Test-Path $entry) -and $buildOk -and (Test-Path (Join-Path $here "package.json")) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
  Write-Host "No compiled program yet; building it from source with npm."
  Push-Location $here
  try {
    & npm ci --silent
    if ($LASTEXITCODE -ne 0) { throw "npm ci failed" }
    & npm run build --silent
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
  } finally {
    Pop-Location
  }
}
if (-not (Test-Path $entry)) {
  Write-Error "this folder holds no compiled program (dist\src\install\cli.js). Build FLAUDE first, or run the installer from a release folder."
  exit 1
}
& $node $entry @InstallerArgs
exit $LASTEXITCODE
