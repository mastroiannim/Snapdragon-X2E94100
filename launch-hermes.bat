@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "LAUNCH_PS1=%SCRIPT_DIR%launch-hermes.ps1"

where powershell.exe >nul 2>&1
if errorlevel 1 (
    echo [ERRORE] powershell.exe non trovato nel PATH.
    goto :fail
)

if not exist "%LAUNCH_PS1%" (
    echo [ERRORE] Launcher mancante: "%LAUNCH_PS1%"
    goto :fail
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%LAUNCH_PS1%" %*
if errorlevel 1 goto :fail
exit /b 0

:fail
echo.
echo Avvio di Hermes Agent interrotto o terminato con errore.
if not defined HEXAGON_NO_PAUSE pause
exit /b 1
