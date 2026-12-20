@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
node scripts\manage.mjs stop
if errorlevel 1 (
  echo If the server is still running, press Ctrl+C in its window.
  pause
  exit /b 1
)
