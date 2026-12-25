@echo off
chcp 65001 >nul
cd /d "%~dp0"
start "" /b cmd /c "timeout /t 1 /nobreak >nul && start http://127.0.0.1:8765"
node server.mjs
pause
