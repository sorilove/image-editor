@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
call npm.cmd run dev
if errorlevel 1 (
  echo Could not start. Run npm.cmd run setup first.
  pause
  exit /b 1
)
