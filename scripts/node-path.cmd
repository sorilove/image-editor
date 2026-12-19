@echo off
set "NODE_ARCH=%PROCESSOR_ARCHITECTURE%"
if /i "%NODE_ARCH%"=="AMD64" set "NODE_ARCH=x64"
for /d %%D in ("%~dp0..\.runtime\node-v24.*-win-%NODE_ARCH%") do if exist "%%D\node.exe" set "PATH=%%D;%PATH%"
