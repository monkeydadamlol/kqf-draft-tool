@echo off
REM KQF Draft Tool companion WATCHDOG — keeps the companion alive forever.
REM If the companion stops for ANY reason (code update reload, crash, kill),
REM this loop restarts it in 5 seconds with the latest code on disk.
REM To stop it for real: create a file named "companion.stop" in this folder
REM (or just close this window if it's visible).
cd /d "%~dp0"
title KQF Draft Tool - companion watchdog (keep open)
:loop
if exist companion.stop (
  del companion.stop
  exit
)
node companion.js > companion.log 2>&1
timeout /t 5 /nobreak >nul
goto loop
