@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
call npm.cmd run start:auto
if errorlevel 1 (
  echo Could not start. Check the error above or run the Windows setup file.
  pause
  exit /b 1
)
