@echo off
cd /d "%~dp0"
if "%~1"=="" (
  node mcp-share.js status
  echo.
  echo Usage: mcp-share.bat start ^| stop ^| restart ^| status ^| test ^| autostart on^|off^|status
  pause
  exit /b 0
)
node mcp-share.js %*
