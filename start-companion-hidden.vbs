' KQF Draft Tool companion — launches the WATCHDOG hidden (no console window).
' A shortcut to this file lives in the Windows Startup folder so the companion
' auto-runs every time you log in — and the watchdog restarts it in 5s if it
' ever stops (code updates, crashes). To DISABLE: delete "KQF Draft Tool
' (auto-start)" from your Startup folder (Win+R -> shell:startup). To STOP a
' running watchdog: create a file named "companion.stop" in this folder.
Set sh = CreateObject("WScript.Shell")
sh.Run """C:\Users\adaml\.claude\CCLOL\companion-loop.bat""", 0, False
