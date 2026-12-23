@echo off
cd /d "%~dp0"
if not exist "cache" mkdir "cache"
if exist "cache\server.log" (
  for %%F in ("cache\server.log") do if %%~zF GTR 2097152 move /y "cache\server.log" "cache\server.log.1" >nul
)
node "%~dp0server.mjs" >> "cache\server.log" 2>&1
