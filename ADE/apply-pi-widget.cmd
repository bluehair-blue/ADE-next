@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoLogo -NoProfile -File "%~dp0scripts\Apply-PiWidget.ps1" -Apply
if errorlevel 1 (
  echo.
  echo Apply did not finish. Review the error above; existing work was not retried.
  pause
  exit /b 1
)
echo.
pause
