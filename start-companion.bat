@echo off
REM KQF Draft Tool — LIVE companion launcher (visible window).
REM Double-click this file to start the local server, then open http://localhost:5500
REM Keep this window OPEN while you draft. Close it to stop.
REM Auto-restarts the companion if it ever stops (e.g. after a code update).
cd /d "%~dp0"
title KQF Draft Tool - companion (keep open)
echo Starting KQF Draft Tool companion...
echo Open http://localhost:5500 in your browser.
echo Keep this window open while you use the tool. Close it to stop.
echo.
:loop
if exist companion.stop (
  del companion.stop
  echo Stop requested. Press any key to close.
  pause >nul
  exit
)
node companion.js
echo.
echo Companion stopped - restarting in 5s with the latest code (close this window to stop for real)...
timeout /t 5 /nobreak >nul
goto loop
