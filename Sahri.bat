@echo off
setlocal
title Sahri
cd /d "%~dp0"

rem Sahri needs Python 3.10 or newer (the "py" launcher on Windows).
where py >nul 2>nul
if errorlevel 1 (
  echo.
  echo Sahri needs Python 3.10 or newer.
  echo Install it from https://www.python.org/downloads/ and run Sahri.bat again.
  echo.
  pause
  exit /b 1
)

rem One dependency: psutil. Installed for the current user the first time only.
py -c "import psutil" >nul 2>nul
if errorlevel 1 (
  echo Installing the one package Sahri needs: psutil...
  py -m pip install --user --disable-pip-version-check psutil
  if errorlevel 1 (
    echo.
    echo Could not install psutil. Check your internet connection and run Sahri.bat again.
    echo.
    pause
    exit /b 1
  )
)

echo Starting Sahri. The window opens by itself; keep this console open while Sahri runs.
echo Close this window or press Ctrl+C to stop the local server.
echo.
py "app\server.py" %*
if errorlevel 1 (
  echo.
  echo Sahri stopped with an error. The message above says why.
  pause
)
endlocal
