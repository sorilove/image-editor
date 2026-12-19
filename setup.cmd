@echo off
cd /d "%~dp0" || exit /b 1
call npm.cmd run setup
if errorlevel 1 (
  echo Setup failed. Check Node.js, npm and uv.
  pause
  exit /b 1
)
echo Run dev.cmd to start the development server.
pause
