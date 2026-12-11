@echo off
cd /d "%~dp0"
if "%~1"=="" (
  node mcp-tunnel.js status
  echo.
  echo Usage: mcp-tunnel.bat start ^| stop ^| restart ^| status ^| autostart on^|off^|status
  pause
  exit /b 0
)
node mcp-tunnel.js %*
