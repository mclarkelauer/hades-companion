@echo off
REM Undo ModImporter: restores the original Hades scripts from its backup.
REM Put this file next to modimporter.exe in Hades\Content and run it.
cd /d "%~dp0"
modimporter.exe --game Hades --clean
pause
