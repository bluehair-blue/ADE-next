@echo off
setlocal
cd /d "%~dp0"
node "%~dp0src\launch-pi.mjs" %*
exit /b %errorlevel%
