$ErrorActionPreference = "Stop"
"pwsh " + $PSVersionTable.PSVersion + " on " + ((Get-Content /etc/os-release | Select-String PRETTY_NAME).Line -replace 'PRETTY_NAME=', '')
$fake = @'
#!/usr/bin/env node
const e = process.env;
const pick = {};
for (const k of Object.keys(e).sort()) if (/^(ANTHROPIC_|FLAUDE_|CLAUDE_CONFIG_DIR|OPENAI_API_KEY)/.test(k)) pick[k] = e[k];
process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: pick }) + "\n");
process.exit(7);
'@
Set-Content -Path /tmp/fake.js -Value $fake -NoNewline
chmod 755 /tmp/fake.js
$env:OPENAI_API_KEY = "inherited-key"
$raw = & /work/bin/flaude.ps1 --continue 2>&1
"flaude.ps1 exit: $LASTEXITCODE"
$text = ($raw | ForEach-Object { "$_" }) -join "`n"
$line = ($text -split "`n" | Where-Object { $_.StartsWith("{") } | Select-Object -First 1)
$r = $line | ConvertFrom-Json
"  argv: " + ($r.argv -join " ")
"  CLAUDE_CONFIG_DIR=" + $r.env.CLAUDE_CONFIG_DIR
"  base url is loopback router: " + ($r.env.ANTHROPIC_BASE_URL -match '^http://127\.0\.0\.1:\d+$')
"  inherited OPENAI_API_KEY scrubbed: " + ($null -eq $r.env.PSObject.Properties['OPENAI_API_KEY'])
"  FLAUDE_NODE set: " + ($null -ne $r.env.PSObject.Properties['FLAUDE_NODE'])
$a = & /work/bin/flaude-admin.ps1 list 2>&1
"flaude-admin.ps1 exit: $LASTEXITCODE  first line: " + ($a | Select-Object -First 1)
