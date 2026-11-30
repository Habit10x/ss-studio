@echo off
rem Stops the SpeakSharp Render helper (and any browser / FFmpeg it started). Resume with "Start rendering" in the Start menu.
taskkill /F /T /IM speaksharp-render.exe >nul 2>&1
echo SpeakSharp Render is stopped. It will start again when you sign in to Windows,
echo or when you choose "Start rendering" in the Start menu.
timeout /t 4 >nul
