@echo off
chcp 65001 >nul
powershell -ExecutionPolicy Bypass -File "%~dp0migrate-to-git-layout.ps1" %*

