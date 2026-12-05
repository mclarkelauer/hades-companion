@echo off
REM Runs ModImporter for Hades. GameNative mounts the game at the root of a
REM drive (e.g. A:\), so ModImporter cannot guess the game from the folder
REM name. Put this file next to modimporter.exe in Hades\Content and run it.
cd /d "%~dp0"
modimporter.exe --game Hades
pause
