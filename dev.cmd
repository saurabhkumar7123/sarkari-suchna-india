@echo off
rem Local dev launcher: works in CMD, PowerShell (.\dev) and the Cursor terminal,
rem including PowerShell sessions where npm.ps1 is blocked by the execution policy.
cd /d "%~dp0"
call npm.cmd run dev %*
