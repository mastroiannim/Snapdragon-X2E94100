@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "SWAP_CFG=%SCRIPT_DIR%llama-swap.yaml"
set "SWAP_EXE=%LOCALAPPDATA%\Hexagon\llama-swap.exe"
set "MODELS_D=%LOCALAPPDATA%\Hexagon\models.d"
set "CFG_DIR_ARG="
if exist "%MODELS_D%" set "CFG_DIR_ARG=--config-dir "%MODELS_D%""
set "SYNC_SCRIPT=%SCRIPT_DIR%sync-geniex.ps1"
if not defined HEXAGON_PORT set "HEXAGON_PORT=8080"

where powershell.exe >nul 2>&1
if errorlevel 1 (
    echo [ERRORE] powershell.exe non trovato nel PATH.
    goto :fail
)

if not exist "%SWAP_EXE%" (
    echo [ERRORE] Prerequisito mancante: "%SWAP_EXE%"
    goto :fail
)

if not exist "%SWAP_CFG%" (
    echo [ERRORE] Configurazione mancante: "%SWAP_CFG%"
    goto :fail
)

"%SWAP_EXE%" -validate -config "%SWAP_CFG%" %CFG_DIR_ARG%
if errorlevel 1 (
    echo [ERRORE] Configurazione llama-swap non valida: "%SWAP_CFG%" %CFG_DIR_ARG%
    goto :fail
)

powershell -NoProfile -ExecutionPolicy Bypass -Command "try { $ErrorActionPreference='Stop'; $yaml = (Get-Content -LiteralPath $env:SWAP_CFG -Raw -Encoding UTF8) -replace '\$\{env\.USERPROFILE\}', $env:USERPROFILE; $binMatch = [regex]::Match($yaml, '(?m)^\s*\x22?llama-bin\x22?\s*:\s*[\x27\x22]?([^\r\n\x27\x22]+)'); if (-not $binMatch.Success) { throw 'Macro llama-bin non trovata in llama-swap.yaml.' }; $llamaBin = $binMatch.Groups[1].Value.Trim(); if (-not (Test-Path -LiteralPath $llamaBin -PathType Leaf)) { throw ('Binario llama-server.exe mancante: ' + $llamaBin) }; Write-Host ('[OK] Prerequisito binario: ' + $llamaBin); $mDirMatch = [regex]::Match($yaml, '(?m)^\s*\x22?models-dir\x22?\s*:\s*[\x27\x22]?([^\r\n\x27\x22]+)'); if (-not $mDirMatch.Success) { throw 'Macro models-dir non trovata in llama-swap.yaml.' }; $modelsDir = $mDirMatch.Groups[1].Value.Trim(); if (-not (Test-Path -LiteralPath $modelsDir -PathType Container)) { throw ('Cartella cache modelli assente: ' + $modelsDir) }; $yaml = $yaml -replace '\$\{models-dir\}', $modelsDir; $refs = [regex]::Matches($yaml, '(?:^|\s)(?:-m|--mmproj)\s+\x22([^\x22]+)\x22'); if ($refs.Count -eq 0) { throw 'Nessun modello GGUF trovato in llama-swap.yaml.' }; $checked = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase); foreach ($m in $refs) { $p = $m.Groups[1].Value.Trim(); if ($checked.Add($p) -and -not (Test-Path -LiteralPath $p -PathType Leaf)) { throw ('Modello/mmproj mancante in cache: ' + $p) } }; Write-Host ('[OK] Verificati ' + $checked.Count + ' file GGUF/mmproj in cache (' + $modelsDir + ').'); $genieExe = Join-Path $env:LOCALAPPDATA 'GenieX CLI\geniex.exe'; if ((Test-Path -LiteralPath $env:SYNC_SCRIPT -PathType Leaf) -and (Test-Path -LiteralPath $genieExe -PathType Leaf)) { $binDir = Split-Path -Parent $llamaBin; $raw = & $env:SYNC_SCRIPT -BinPath $binDir -CheckOnly -Json; if ($LASTEXITCODE -ne 0) { throw 'Verifica allineamento GenieX fallita.' }; $st = $raw | ConvertFrom-Json; Write-Host ('[INFO] Stato runtime: GenieX=' + $st.GenieXCommit + ' Frontend=' + $st.FrontendCommit + ' Aligned=' + $st.Aligned + ' Missing=' + $st.MissingFiles.Count + ' Stale=' + $st.StaleFiles.Count); if (-not $st.Aligned) { Write-Host '[INFO] Allineamento runtime GenieX in corso...'; & $env:SYNC_SCRIPT -BinPath $binDir -Apply; if ($LASTEXITCODE -ne 0) { throw 'Allineamento runtime GenieX fallito.' } } } else { Write-Host '[AVVISO] GenieX CLI o sync-geniex.ps1 non presente: controllo allineamento saltato.' } } catch { Write-Host ('[ERRORE] ' + $_.Exception.Message); exit 1 }"
if errorlevel 1 goto :fail

echo [llama-server-all] Avvio orchestratore llama-swap su 127.0.0.1:%HEXAGON_PORT%...
"%SWAP_EXE%" --config "%SWAP_CFG%" %CFG_DIR_ARG% --listen 127.0.0.1:%HEXAGON_PORT% --watch-config %*
if errorlevel 1 goto :fail
exit /b 0

:fail
echo.
echo Avvio interrotto o server terminato con errore.
if not defined HEXAGON_NO_PAUSE pause
exit /b 1
