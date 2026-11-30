@echo off
rem Stops the helper, measures how fast this computer renders with different settings (about a minute), saves the best, restarts the helper.
taskkill /F /T /IM speaksharp-render.exe >nul 2>&1
"%~dp0bin\speaksharp-render.exe" "%~dp0app\agent\launch.mjs" --tune
wscript.exe "%~dp0start-helper.vbs"
echo.
echo Done. The helper is running again.
pause
