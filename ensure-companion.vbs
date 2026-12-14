' KQF Draft Tool - SAFETY NET for the companion watchdog.
' Run by the Windows scheduled task "KQF Draft Tool - keep helper running" at log-on and every
' 5 minutes. If the watchdog (companion-loop.bat) isn't running, it starts it hidden, exactly
' like the Startup-folder shortcut does. If it's already running, it does nothing.
' Respects companion.stop: while that file exists, it won't start anything.
' To remove: Task Scheduler -> delete "KQF Draft Tool - keep helper running".
Dim fso, sh, wmi, procs, dir
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
If fso.FileExists(dir & "\companion.stop") Then WScript.Quit
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name='cmd.exe' AND CommandLine LIKE '%companion-loop.bat%'")
If procs.Count > 0 Then WScript.Quit
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = dir
sh.Run """" & dir & "\companion-loop.bat""", 0, False
