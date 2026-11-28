@echo off
rem =========================================================================
rem  Quant Platform launcher  --  double-click to open the desk in a browser tab.
rem
rem  Starts the loopback desk server in its own minimized window, waits for
rem  the port to answer, then opens http://127.0.0.1:<port>/ in the browser
rem  you already use. A second double-click is harmless: if the port is
rem  already serving, this opens the tab and starts nothing.
rem
rem  The port comes from config/settings.toml (QP__WEB__PORT overrides it),
rem  so this file cannot open a tab that points somewhere the server is not.
rem
rem  Secrets: none are needed. ALPHAVANTAGE_API_KEY in .env next to this file
rem  is picked up by the server process; nothing else is read from disk.
rem =========================================================================

setlocal ENABLEDELAYEDEXPANSION
set "APP_DIR=%~dp0"
set "MISS=0"
cd /d "%APP_DIR%"

set "PY="
where python.exe >nul 2>nul
if not errorlevel 1 set "PY=python.exe"
if not defined PY if exist "D:\Python312\python.exe" set "PY=D:\Python312\python.exe"
if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" set "PY=%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
if not defined PY if exist "C:\Windows\py.exe" set "PY=C:\Windows\py.exe -3"
if not defined PY goto :nopython

rem Ask the app what port it configured, rather than assuming the number in this file.
set "PORT="
for /f "usebackq delims=" %%P in (`%PY% -c "from app.config.settings import Settings; print(Settings.load().web.port)" 2^>nul`) do set "PORT=%%P"
if not defined PORT set "PORT=8961"
set "URL=http://127.0.0.1:%PORT%/"
echo.
echo   Quant Platform  -  Phase 1 data desk
echo   folder %APP_DIR%
echo   desk   %URL%
echo.

call :probe_port
if not errorlevel 1 goto :open_tab

start "Quant Platform desk" /min %PY% main.py serve --no-browser
set "TRY=0"
:wait
call :probe_port
if not errorlevel 1 goto :open_tab
set /a TRY+=1
if %TRY% geq 25 goto :no_desk
ping -n 2 127.0.0.1 >nul
goto :wait

:probe_port
%PY% -c "import socket,sys; s=socket.socket(); s.settimeout(0.4); sys.exit(0 if s.connect_ex(('127.0.0.1',%PORT%))==0 else 1)" 2>nul
exit /b %errorlevel%

:open_tab
echo   the desk answered on port %PORT%, opening a tab
start "" "%URL%"
echo   leave the minimized "Quant Platform desk" window open while you use the tab;
echo   closing that window is what stops the server.
goto :menu

:no_desk
echo.
echo   The desk did not answer on port %PORT% within about ten seconds, so no tab was opened.
echo   That is a startup failure, not an empty database. Look at the minimized "Quant Platform
echo   desk" window and at the log under data\logs, or run the console path below and read
echo   what it prints.
echo.
goto :menu

:menu
echo.
echo   the tab is the app. this console is the same app without a browser:
echo.
echo   b  reopen the desk tab       6 ingest one symbol   ^*
echo   1 status                     7 ingest a universe   ^*
echo   2 selftest  (prints its own count)  8 manual CSV tape
echo   3 migrate                    9 ingest into a scratch tree
echo   4 quality report             0 quit
echo   5 validate stored bars
echo.
echo   ^* touches the network. closing the server window stops the desk.
echo.
set "CHOICE="
set /p CHOICE=  run: 
if not defined CHOICE (
  set /a MISS+=1
  if !MISS! geq 30 goto :eofin
  goto :menu
)
set "MISS=0"
if /i "%CHOICE%"=="b" goto :c_tab
if "%CHOICE%"=="1" goto :c_status
if "%CHOICE%"=="2" goto :c_selftest
if "%CHOICE%"=="3" goto :c_migrate
if "%CHOICE%"=="4" goto :c_quality
if "%CHOICE%"=="5" goto :c_validate
if "%CHOICE%"=="6" goto :c_symbol
if "%CHOICE%"=="7" goto :c_universe
if "%CHOICE%"=="8" goto :c_manual
if "%CHOICE%"=="9" goto :c_scratch
if "%CHOICE%"=="0" goto :quit
echo   That is not a menu number.
goto :menu

:c_tab
echo.
echo   opening %URL% again. if the tab says it cannot connect, the server window was closed.
start "" "%URL%"
goto :menu

:c_status
echo.
%PY% main.py status
goto :menu

:c_selftest
echo.
%PY% main.py selftest
goto :menu

:c_migrate
echo.
%PY% main.py migrate
goto :menu

:c_quality
echo.
%PY% main.py quality
goto :menu

:c_validate
echo.
%PY% main.py validate
goto :menu

:c_symbol
echo.
set "SYM="
set /p SYM=  symbol, RELIANCE or NSE:RELIANCE: 
if not defined SYM goto :menu
set "DAYS=40"
set /p DAYS=  lookback days, enter keeps 40: 
echo.
%PY% main.py ingest --symbol "%SYM%" --days %DAYS%
goto :menu

:c_universe
echo.
set "UNI=NIFTY50"
set /p UNI=  universe, NIFTY50 SENSEX SP500 STI INDICES FX: 
set "LIM=10"
set /p LIM=  how many names, enter keeps 10: 
set "DAYS=90"
set /p DAYS=  lookback days, enter keeps 90: 
echo.
%PY% main.py ingest --universe "%UNI%" --limit %LIM% --days %DAYS%
echo.
echo   Exit code tells you the rest: 0 clean, 2 some names failed, 1 nothing stored.
goto :menu

:c_manual
echo.
set "FILE=tests\fixtures\sample_bars.csv"
set /p FILE=  csv tape, enter keeps the sample: 
echo.
%PY% main.py manual --file "%FILE%"
goto :menu

:c_scratch
echo.
set "ROOT=%TEMP%\quant-scratch"
set /p ROOT=  scratch folder, enter keeps %%TEMP%%\quant-scratch: 
set "QP__PATHS__ROOT=%ROOT%"
echo.
echo   Everything below writes into %ROOT% instead of the data folder.
echo.
set "SYM=NSE:RELIANCE"
set /p SYM=  symbol: 
set "DAYS=60"
set /p DAYS=  lookback days, enter keeps 60: 
%PY% main.py ingest --symbol "%SYM%" --days %DAYS%
set "QP__PATHS__ROOT="
goto :menu

:eofin
echo.
echo   No keypress came through, so this console closes. The desk tab keeps working
echo   until the minimized server window is closed.
goto :end

:quit
echo.
echo   closing the minimized "Quant Platform desk" window stops the tab from updating.
echo   Nothing was left running from this window.
goto :end

:nopython
echo.
echo   No Python interpreter found. The launcher tried PATH, D:\Python312,
echo   your AppData Python folder and C:\Windows\py.exe.
echo.
echo   This is not a credentials problem and the app has not failed: nothing
echo   ran. Install Python 3.11 or newer, or edit the PY= lines above to the
echo   absolute path of your python.exe.
echo.

:end
pause
endlocal
