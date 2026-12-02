@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Phone Access.ps1" -StopSharing
echo.
pause
endlocal
