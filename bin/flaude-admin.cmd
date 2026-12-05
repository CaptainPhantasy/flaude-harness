@echo off
REM FLAUDE shim: the .cmd does the launching so PowerShell execution policy is not in the path.
setlocal
set "NODE=%FLAUDE_NODE%"
if "%NODE%"=="" set "NODE=node"
where "%NODE%" >nul 2>nul || (echo flaude-admin: Node.js 22 or newer is required, or set FLAUDE_NODE. 1>&2 & exit /b 127)
"%NODE%" "%~dp0..\dist\src\cli\flaude-admin.js" %*
