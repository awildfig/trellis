@echo off
rem Runs the Trellis command without changing PowerShell's script policy.
rem One line on purpose: uninstall removes this file while it runs.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0trellis.ps1" %* && exit /b 0 || exit /b 1
