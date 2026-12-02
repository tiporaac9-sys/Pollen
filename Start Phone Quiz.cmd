@echo off
setlocal
title Topic to Test - Phone
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Phone Access.ps1"
echo.
pause
endlocal
