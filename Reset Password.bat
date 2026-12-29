@echo off
title Blob - Reset password
cd /d "%~dp0server"
set "PATH=%ProgramFiles%\nodejs;%PATH%"
node --no-warnings src\reset-password.js
echo.
pause
