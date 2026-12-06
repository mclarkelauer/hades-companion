@echo off
REM Starts 64-bit Hades and saves its console output, where the HadesLive mod
REM prints the run state (the 64-bit game cannot write files itself).
REM Put this file in the Hades folder (the one containing x64 and Content)
REM and point GameNative at it instead of x64\Hades.exe.
set "OUT=D:\HadesLive"
if not exist "%OUT%" mkdir "%OUT%"
cd /d "%~dp0x64"
Hades.exe %* > "%OUT%\console.log" 2>&1
