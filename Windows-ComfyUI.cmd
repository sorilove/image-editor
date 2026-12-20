@echo off
setlocal
cd /d "%~dp0" || exit /b 1
call scripts\node-path.cmd
call npm.cmd run comfy
if errorlevel 1 pause
