@echo off
setlocal
title Topic to Test
set "QUIZ_APP_DIR=%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install the current LTS version from https://nodejs.org/
  pause
  exit /b 1
)
echo Topic to Test
echo.
echo Choose your AI provider:
echo 1. NVIDIA NIM
echo 2. OpenAI
echo 3. OpenCode
echo 4. OpenRouter
echo 5. Forget saved keys
echo.
set "QUIZ_PROVIDER=nvidia"
choice /C 12345 /N /M "Choose [1-5]: "
if errorlevel 6 exit /b 1
if errorlevel 5 goto forget
if errorlevel 4 (
  set "QUIZ_PROVIDER=openrouter"
) else if errorlevel 3 (
  set "QUIZ_PROVIDER=opencode"
) else if errorlevel 2 (
  set "QUIZ_PROVIDER=openai"
)
echo.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start Quiz.ps1"
echo.
echo Quiz server stopped.
pause
endlocal
exit /b

:forget
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start Quiz.ps1" -ForgetSavedKeys
pause
endlocal
