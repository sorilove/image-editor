@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
call npm.cmd run check:training
if errorlevel 1 (
  echo Training check failed. Check the installed engine, disk and GPU.
  pause
  exit /b 1
)
echo Training check passed. You can start Atelier.
pause
