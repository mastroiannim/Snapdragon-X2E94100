@echo off
setlocal EnableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
set "PLUGIN_CLI=%SCRIPT_DIR%plugins\hexagon-runtime\dist\cli.js"
set "SWAP_CFG=%LOCALAPPDATA%\Hexagon\llama-swap.yaml"
set "SWAP_EXE="

if defined HEXAGON_LLAMA_SWAP_EXE (
    if exist "%HEXAGON_LLAMA_SWAP_EXE%" set "SWAP_EXE=%HEXAGON_LLAMA_SWAP_EXE%"
)
if not defined SWAP_EXE (
    if exist "%LOCALAPPDATA%\Hexagon\llama-swap.exe" set "SWAP_EXE=%LOCALAPPDATA%\Hexagon\llama-swap.exe"
)
if not defined SWAP_EXE (
    for /f "delims=" %%I in ('where llama-swap.exe 2^>nul') do (
        if not defined SWAP_EXE set "SWAP_EXE=%%I"
    )
)

if defined SWAP_EXE (
    if exist "%PLUGIN_CLI%" (
        node "%PLUGIN_CLI%" llama-swap --workspace "%SCRIPT_DIR%." --write >nul 2>&1
    )
    if exist "%SWAP_CFG%" (
        echo [llama-server-all] Avvio orchestratore llama-swap ^(%SWAP_EXE%^) su 127.0.0.1:18803
        "%SWAP_EXE%" --config "%SWAP_CFG%" --listen 127.0.0.1:18803 %*
        goto :check_err
    )
)

echo [llama-server-all] llama-swap.exe non trovato; avvio fallback launch-hexagon.ps1 -Mode Router...
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%launch-hexagon.ps1" -Mode Router %*

:check_err
if %ERRORLEVEL% neq 0 (
    echo.
    echo Server terminato o interrotto.
    pause
)
