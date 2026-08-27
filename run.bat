@echo off
setlocal
cd /d "%~dp0"
title E-Reader Screenshot Transcriber GUI

echo ==========================================================
echo  Starting E-Reader Screenshot Transcriber GUI...
echo ==========================================================
echo.

:: Verify Node.js is available
where node >nul 2>nul
if %errorlevel% neq 0 (
    echo Error: Node.js is not installed or not in your PATH.
    echo Please install Node.js from https://nodejs.org/
    echo.
    pause
    exit /b 1
)

:: Auto-install dependencies if missing
if not exist "node_modules\express" (
    echo Express package not found. Bootstrapping project dependencies...
    call npm install
    echo.
)

:: Reclaim port 3301 if an orphaned background process is holding it
for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":3301" ^| findstr "LISTENING"') do (
    echo Port 3301 is currently held by background PID %%a. Reclaiming port...
    taskkill /F /PID %%a >nul 2>nul
)

:: Run the local GUI Express Server
node gui/server.js

if %errorlevel% neq 0 (
    echo.
    echo Server stopped with an error (exit code %errorlevel%).
) else (
    echo.
    echo Server stopped.
)

echo.
pause
exit /b %errorlevel%
