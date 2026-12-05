@echo off
REM FLAUDE installer for Windows: the same commands as install.ps1, as a .cmd.
REM A .cmd is not a script, so no script policy applies to it.
REM   install.cmd            install (the default)
REM   install.cmd update ^| rollback ^| uninstall ^| doctor ^| --help
setlocal
if not exist "%~dp0dist\src\install\cli.js" (
  echo FLAUDE install: this folder holds no compiled program ^(dist\src\install\cli.js^). 1>&2
  exit /b 1
)
if defined FLAUDE_NODE (set "NODE=%FLAUDE_NODE%") else (set "NODE=node")
where "%NODE%" >nul 2>nul
if errorlevel 1 (
  echo FLAUDE install: Node.js was not found. FLAUDE needs Node.js 22 or newer: winget install OpenJS.NodeJS.LTS 1>&2
  exit /b 1
)
"%NODE%" "%~dp0dist\src\install\cli.js" %*
exit /b %ERRORLEVEL%
