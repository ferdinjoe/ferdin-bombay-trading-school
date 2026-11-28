@echo off
setlocal EnableExtensions
cd /d "%~dp0" || (echo Could not enter "%~dp0" & pause & exit /b 1)

rem A double-clicked launcher inherits only the system PATH, so resolve python by
rem absolute candidates first and fail with a named reason, never a blank window.
set "PY="
for %%P in ("D:\Python312\python.exe" "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" "C:\Python312\python.exe") do if not defined PY if exist %%P set "PY=%%~P"
if not defined PY for /f "delims=" %%A in ('where python 2^>nul') do if not defined PY set "PY=%%A"
if not defined PY (
  echo Python 3 was not found on this machine.
  echo Install Python 3.11-3.12, or edit the candidate list in this file to point at python.exe.
  pause
  exit /b 1
)
echo Using %PY%

"%PY%" -c "import yfinance, tensorflow, notebook" 1>nul 2>nul
if errorlevel 1 (
  echo First run: installing the notebook dependencies. This takes a few minutes.
  "%PY%" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo Dependency install failed. Run this by hand to read the error:
    echo   "%PY%" -m pip install -r requirements.txt
    pause
    exit /b 1
  )
)

start "" "%PY%" -m jupyter notebook stock_lstm_forecaster.ipynb
exit /b 0
