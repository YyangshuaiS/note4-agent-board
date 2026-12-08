@echo off
cd /d "%~dp0"
if not exist "cache" mkdir "cache"
node server.mjs >> "cache\server.log" 2>&1
