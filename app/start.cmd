@echo off
rem SpeakSharp Studio launcher for Windows. Installs what is missing, starts the server, opens the browser.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js was not found. Install an LTS release from https://nodejs.org and run this again. & pause & exit /b 1)
where ffmpeg >nul 2>nul || if "%FFMPEG_PATH%"=="" (echo FFmpeg was not found on PATH. Install it, or set FFMPEG_PATH and FFPROBE_PATH. & pause & exit /b 1)
if not exist node_modules (
  echo Installing dependencies...
  call npm ci || (echo npm ci failed & pause & exit /b 1)
)
echo Checking the Chromium used for rendering...
call npx playwright install chromium || (echo Chromium install failed & pause & exit /b 1)
start "" cmd /c "timeout /t 8 /nobreak >nul & start http://127.0.0.1:3000"
echo.
echo Starting SpeakSharp Studio at http://127.0.0.1:3000  (Ctrl+C to stop)
node src\server.js
pause
