$ErrorActionPreference = "Stop"
# FLAUDE shim for Windows PowerShell 5.1 and PowerShell 7.
$node = $env:FLAUDE_NODE
if (-not $node) { $node = "node" }
if (-not (Get-Command $node -ErrorAction SilentlyContinue)) { Write-Error "flaude-admin: Node.js 22 or newer is required, or set FLAUDE_NODE."; exit 127 }
$entry = Join-Path $PSScriptRoot "..\dist\src\cli\flaude-admin.js"
& $node $entry @args
exit $LASTEXITCODE
