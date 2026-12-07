@echo off
setlocal
pushd "%~dp0" || exit /b 1
set "SITE_NODE="
for /f "delims=" %%N in ('where node.exe 2^>nul') do if not defined SITE_NODE set "SITE_NODE=%%N"
if not defined SITE_NODE (
  for /f "delims=" %%N in ('powershell.exe -NoProfile -Command "Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime*' ^| Sort-Object Version -Descending ^| ForEach-Object { Join-Path $_.InstallLocation 'dependencies\node\bin\node.exe' } ^| Where-Object { Test-Path -LiteralPath $_ } ^| Select-Object -First 1"') do if not defined SITE_NODE set "SITE_NODE=%%N"
)
if not defined SITE_NODE (
  if exist "%LOCALAPPDATA%\ms-playwright-go\1.50.1\node.exe" set "SITE_NODE=%LOCALAPPDATA%\ms-playwright-go\1.50.1\node.exe"
)
if not defined SITE_NODE (
  echo This website requires Node.js 20 or newer.
  pause
  popd
  exit /b 1
)
"%SITE_NODE%" server.js --open %*
set "SITE_EXIT=%ERRORLEVEL%"
if not "%SITE_EXIT%"=="0" pause
popd
exit /b %SITE_EXIT%
