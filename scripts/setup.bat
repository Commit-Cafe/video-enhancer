@echo off
chcp 65001 >nul
echo ============================================================
echo   VideoEnhancer - Setup Script
echo ============================================================
echo.

:: Create resources/bin directory
if not exist "resources\bin" mkdir "resources\bin"
if not exist "resources\bin\models" mkdir "resources\bin\models"

echo [1/3] Installing npm dependencies...
call npm install
if errorlevel 1 (
    echo ERROR: npm install failed
    pause
    exit /b 1
)
echo.

echo [2/3] Checking environment...
node scripts\check-env.js
echo.

echo [3/3] Setup complete!
echo.
echo To start development:
echo   npm run dev
echo.
echo Required external tools (place in resources\bin\):
echo   - ffmpeg.exe (FFmpeg 6.0+)
echo   - ffprobe.exe
echo   - realesrgan-ncnn-vulkan.exe (with models)
echo   - rife-ncnn-vulkan.exe (with models)
echo.
echo Download links:
echo   FFmpeg: https://ffmpeg.org/download.html
echo   Real-ESRGAN: https://github.com/xinntao/Real-ESRGAN
echo   RIFE: https://github.com/nihui/rife-ncnn-vulkan
echo.
pause
