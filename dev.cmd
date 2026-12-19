@echo off
cd /d "%~dp0" || exit /b 1
call npm.cmd run dev
if errorlevel 1 (
  echo Could not start. Run setup.cmd first.
  pause
  exit /b 1
)
