@echo off
rem Runs the Currents Desk command without changing PowerShell's script policy.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0currents-desk.ps1" %*
