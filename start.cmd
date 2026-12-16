@echo off
setlocal
cd /d "%~dp0" || exit /b 1
set "ANTIGRAVITY_EXE=%~dp0src-tauri\target\release-fast\antigravity-tools.exe"

powershell.exe -NoProfile -NonInteractive -Command "if (Get-Process -Name antigravity-tools -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $env:ANTIGRAVITY_EXE }) { exit 1 }; exit 0"
if errorlevel 1 (
  echo Antigravity Tools is already running from this build. Close its window before rebuilding.
  exit /b 1
)

if not exist "node_modules\" (
  echo Run npm ci or npm install in this directory first.
  exit /b 1
)
call npm run build || exit /b 1
cargo build --profile release-fast --manifest-path src-tauri\Cargo.toml --bin antigravity-tools || exit /b 1
start "" "%ANTIGRAVITY_EXE%" %*
exit /b %errorlevel%
