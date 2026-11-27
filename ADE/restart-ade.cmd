@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -File "%~dp0scripts\Restart-Ade.ps1" -Apply
if errorlevel 1 (
 echo Review the error above. No active task was forcibly stopped.
 pause
 exit /b 1
)
pause
