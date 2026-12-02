@echo off
setlocal
title Pollen - Phone
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Phone Access.ps1"
echo.
pause
endlocal
