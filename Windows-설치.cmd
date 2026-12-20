@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
call npm.cmd run setup:auto -- %*
if errorlevel 1 (
  echo Setup failed. Check Node.js, npm and uv.
  pause
  exit /b 1
)
echo Setup complete. Use the Windows start file to launch Atelier.
pause
