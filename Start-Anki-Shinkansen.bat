@echo off
title Anki Shinkansen v2.0 (Local Server)
cd /d "%~dp0"

if not exist "dist\server.cjs" (
  echo Build belum ditemukan. Menjalankan npm.cmd run build...
  call npm.cmd run build
  if errorlevel 1 (
    echo Build gagal. Periksa error di atas.
    pause
    exit /b 1
  )
)

echo.
echo ======================================================
echo   Anki Shinkansen v2.0 berjalan di http://localhost:3000
echo   Biarkan jendela ini tetap terbuka saat belajar.
echo   Tekan Ctrl+C untuk mematikan server.
echo ======================================================
echo.

start "" cmd /c "timeout /t 2 >nul & start http://localhost:3000"
set NODE_ENV=production
node dist\server.cjs
pause
