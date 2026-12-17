@echo off
rem Runs the Currents Desk command without changing PowerShell's script policy.
rem One line on purpose: uninstall removes this file while it runs.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0currents-desk.ps1" %* && exit /b 0 || exit /b 1
