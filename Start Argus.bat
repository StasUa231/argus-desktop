@echo off
cd /d "%~dp0"
title Argus

if not exist "node_modules" (
    echo First time setup - installing dependencies, this takes a minute...
    call npm install
    if errorlevel 1 (
        echo.
        echo Install failed. Make sure Node.js is installed: https://nodejs.org
        pause
        exit /b 1
    )
)

echo Starting Argus...
call npm start
pause
