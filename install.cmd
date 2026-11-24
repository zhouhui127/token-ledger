@echo off
rem Token Ledger one-click installer (double-click me)
rem If PowerShell script policy blocks it, see README-FRIEND.md troubleshooting
rem (run once yourself: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned)
powershell -NoProfile -File "%~dp0install.ps1"
pause