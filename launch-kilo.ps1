<#
.SYNOPSIS
    Launcher integrato per Hexagon Local Coding Agent con Kilo Code e runtime Hexagon GGUF.

.DESCRIPTION
    Verifica l'endpoint locale del router Hexagon (default: 127.0.0.1:18803), avvia il router
    se non e' gia' in esecuzione, allinea la configurazione kilo.json tramite @hexagon/kilo-plugin
    (cli.js) e avvia la CLI Kilo Code con provider 100% locale.

.PARAMETER Port
    Porta HTTP del router llama-server (default: 18803).

.PARAMETER BindHost
    Indirizzo bind del router (default: 127.0.0.1, strettamente loopback).

.PARAMETER Model
    Modello principale per Kilo (opzionale; default auto-selezionato dai modelli GGUF locali).

.PARAMETER SmallModel
    Modello compatto ausiliario (opzionale; default auto-selezionato tra i modelli compatti locali).

.PARAMETER Agent
    Ruolo agent iniziale da avviare (es. code, plan, debug, explore, reviewer).

.PARAMETER Message
    Esegue un messaggio singolo non interattivo (kilo run) ed esce.

.PARAMETER ModelsDir
    Directory opzionale contenente i modelli .gguf (default: HEXAGON_MODELS_DIR o %USERPROFILE%\.cache\geniex\models).

.PARAMETER Backend
    Backend runtime opzionale (geniex-graft | llamacpp-native | geniex-native).

.PARAMETER BinPath
    Directory binari llama.cpp opzionale.

.PARAMETER Orchestrator
    Orchestratore opzionale (llama-server | llama-swap).

.PARAMETER LlamaSwapExe
    Percorso opzionale dell'eseguibile llama-swap.

.PARAMETER CheckOnly
    Verifica router, modelli, runtime e configurazione senza avviare Kilo.

.PARAMETER GenerateConfigOnly
    Rigenera kilo.json ed esce.

.PARAMETER NoAutoStart
    Non avviare automaticamente il router se offline.

.PARAMETER Pure
    Esegue Kilo in modalita' pure (senza plugin esterni).
#>

param(
    [int]$Port = 18803,
    [string]$BindHost = "127.0.0.1",
    [string]$Model = "",
    [string]$SmallModel = "",
    [string]$Agent = "",
    [string]$Message = "",
    [string]$ModelsDir = "",
    [string]$Backend = "",
    [string]$BinPath = "",
    [string]$Orchestrator = "",
    [string]$LlamaSwapExe = "",
    [switch]$CheckOnly,
    [switch]$GenerateConfigOnly,
    [switch]$NoAutoStart,
    [switch]$Pure
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginCli = Join-Path $ScriptDir "plugins\hexagon-runtime\dist\cli.js"

function Invoke-CliCaptured([string]$NodePath, [string[]]$CliArgs) {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & $NodePath $PluginCli @CliArgs 2>&1 | ForEach-Object { "$_" }
        return @{
            Code = $LASTEXITCODE
            Lines = @($output)
            Text = ($output -join "`n")
        }
    } finally {
        $ErrorActionPreference = $prevEAP
    }
}

# Rimuove i path moduli di PowerShell 7 (pwsh) prima di lanciare powershell.exe 5.1,
# evitando lo shadowing di Microsoft.PowerShell.Utility (Get-FileHash) e Security.
function Get-WindowsPowerShellModulePath([string]$ModulePath) {
    if ([string]::IsNullOrWhiteSpace($ModulePath)) { return $ModulePath }
    $ps7Pattern = '(?i)(?:^|[\\/])PowerShell[\\/](?:Modules|\d[^\\/]*[\\/]Modules)(?:[\\/]|$)|(?:^|[\\/])Microsoft\.PowerShell(?:Preview)?_[^\\/]*[\\/]Modules(?:[\\/]|$)'
    $entries = @($ModulePath -split ';')
    if (-not ($entries | Where-Object { $_ -match $ps7Pattern })) { return $ModulePath }
    $kept = @($entries | Where-Object { $_ -and $_ -notmatch $ps7Pattern })
    if ($kept.Count -eq 0 -and $env:SystemRoot) {
        $sysModules = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
        if (Test-Path -LiteralPath $sysModules -PathType Container) { $kept = @($sysModules) }
    }
    return ($kept -join ';')
}

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " HEXAGON LOCAL CODING AGENT (Kilo Code + Hexagon GGUF)" -ForegroundColor Cyan
Write-Host " Target: Windows 11 ARM64 (Qualcomm Snapdragon)" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan

# 1. Verifica eseguibile Kilo e Node.js / cli.js
$KiloCmd = Get-Command "kilo.cmd", "kilo" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $KiloCmd) {
    Write-Error "Kilo Code CLI ('kilo' o 'kilo.cmd') non trovato nel PATH. Esegui .\setup-kilo.ps1 per i controlli dei prerequisiti."
    exit 1
}
Write-Host " * Frontend:          Kilo Code CLI ($($KiloCmd.Source))" -ForegroundColor Green

$NodeCmd = Get-Command "node" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $NodeCmd) {
    Write-Error "Node.js ('node') non trovato nel PATH. Esegui .\setup-kilo.ps1 per i controlli dei prerequisiti."
    exit 1
}
if (-not (Test-Path -LiteralPath $PluginCli -PathType Leaf)) {
    Write-Error "Plugin CLI non trovato in $PluginCli. Esegui 'npm run build' in plugins\hexagon-runtime."
    exit 1
}

$BaseUrl = "http://${BindHost}:${Port}/v1"

$EffectiveModelsDir = if (-not [string]::IsNullOrWhiteSpace($ModelsDir)) {
    $ModelsDir.Trim()
} elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_MODELS_DIR)) {
    $env:HEXAGON_MODELS_DIR.Trim()
} else {
    ""
}

$sharedScopeArgs = @("--workspace", $ScriptDir, "--port", "$Port", "--host", $BindHost)
if (-not [string]::IsNullOrWhiteSpace($Backend)) { $sharedScopeArgs += @("--backend", $Backend.Trim()) }
if (-not [string]::IsNullOrWhiteSpace($BinPath)) { $sharedScopeArgs += @("--bin-path", $BinPath.Trim()) }
if (-not [string]::IsNullOrWhiteSpace($Orchestrator)) { $sharedScopeArgs += @("--orchestrator", $Orchestrator.Trim()) }
if (-not [string]::IsNullOrWhiteSpace($LlamaSwapExe)) { $sharedScopeArgs += @("--llama-swap-exe", $LlamaSwapExe.Trim()) }

$setupArgs = @("setup") + $sharedScopeArgs
if ($EffectiveModelsDir -ne "") {
    $setupArgs += @("--models-dir", $EffectiveModelsDir)
}
if ($Model -ne "") {
    $setupArgs += @("--main-model", ($Model -replace '^hexagon/', ''))
}
if ($SmallModel -ne "") {
    $setupArgs += @("--small-model", ($SmallModel -replace '^hexagon/', ''))
}

$statusCliArgs = @("status", "--check-runtime") + $sharedScopeArgs

# Generazione config isolata senza richiedere l'avvio automatico del router
if ($GenerateConfigOnly) {
    Write-Host " * Endpoint Router:   $BaseUrl" -ForegroundColor Green
    Write-Host " * Sincronizzazione:  Aggiornamento kilo.json via plugin TS..." -ForegroundColor Gray
    $setupRes = Invoke-CliCaptured $NodeCmd.Source $setupArgs
    if ($setupRes.Code -ne 0) {
        Write-Error "cli.js setup fallito (exit $($setupRes.Code)): $($setupRes.Text)"
        exit 1
    }
    Write-Host "Configurazione kilo.json generata con successo." -ForegroundColor Green
    exit 0
}

# 2. Verifica Router Hexagon
Write-Host " * Endpoint Router:   $BaseUrl" -ForegroundColor Green

$IsOnline = $false
try {
    $resp = Invoke-RestMethod -Uri "$BaseUrl/models" -Method Get -TimeoutSec 2 -ErrorAction SilentlyContinue
    if ($resp -and $null -ne $resp.data) {
        $IsOnline = $true
        $ModelCount = $resp.data.Count
        Write-Host " * Stato Router:      Online ($ModelCount modelli registrati)" -ForegroundColor Green
    }
} catch {
    $IsOnline = $false
}

$resolvedBackend = if (-not [string]::IsNullOrWhiteSpace($Backend)) { $Backend.Trim().ToLowerInvariant() } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BACKEND)) { $env:HEXAGON_BACKEND.Trim().ToLowerInvariant() } else { "geniex-graft" }
$resolvedOrchestrator = if (-not [string]::IsNullOrWhiteSpace($Orchestrator)) { $Orchestrator.Trim().ToLowerInvariant() } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_ORCHESTRATOR)) { $env:HEXAGON_ORCHESTRATOR.Trim().ToLowerInvariant() } else { "llama-server" }
$resolvedBinPath = if (-not [string]::IsNullOrWhiteSpace($BinPath)) { $BinPath.Trim() } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BIN_PATH)) { $env:HEXAGON_BIN_PATH.Trim() } else { "" }

if (-not $CheckOnly) {
    $preStatusRes = Invoke-CliCaptured $NodeCmd.Source $statusCliArgs
    if ($preStatusRes.Code -eq 0 -and $preStatusRes.Text.Trim()) {
        try {
            $preStatusObj = $preStatusRes.Text | ConvertFrom-Json
            if ($preStatusObj.backend) { $resolvedBackend = [string]$preStatusObj.backend }
            if ($preStatusObj.orchestrator) { $resolvedOrchestrator = [string]$preStatusObj.orchestrator }
            if (-not $resolvedBinPath -and $preStatusObj.runtime -and $preStatusObj.runtime.binPath) {
                $resolvedBinPath = [string]$preStatusObj.runtime.binPath
            }
        } catch { }
    }
}

if ($IsOnline -and -not $CheckOnly -and -not $NoAutoStart -and $resolvedBackend -ne "geniex-native") {
    $syncArgs = @("sync") + $sharedScopeArgs
    if ($EffectiveModelsDir -ne "") { $syncArgs += @("--models-dir", $EffectiveModelsDir) }
    $syncRes = Invoke-CliCaptured $NodeCmd.Source $syncArgs
    if ($syncRes.Code -ne 0) {
        Write-Warning "Sincronizzazione catalogo router non riuscita (exit $($syncRes.Code)): $($syncRes.Text)"
    } else {
        try {
            $postSyncResp = Invoke-RestMethod -Uri "$BaseUrl/models" -Method Get -TimeoutSec 3 -ErrorAction SilentlyContinue
            if ($postSyncResp -and $null -ne $postSyncResp.data -and $postSyncResp.data.Count -ne $ModelCount) {
                $ModelCount = $postSyncResp.data.Count
                Write-Host " * Catalogo Router:   Riallineato ($ModelCount modelli registrati)" -ForegroundColor Green
            }
        } catch { }
    }
}

if (-not $IsOnline) {
    if ($CheckOnly) {
        Write-Host " * Stato Router:      Offline" -ForegroundColor Yellow
        $valRes = Invoke-CliCaptured $NodeCmd.Source @("validate", "--workspace", $ScriptDir)
        if ($valRes.Code -eq 0) {
            Write-Host " * Stato kilo.json:   Valido (offline/loopback)" -ForegroundColor Green
        } else {
            Write-Host " * Stato kilo.json:   Non valido" -ForegroundColor Red
            $valRes.Lines | ForEach-Object { Write-Host "   $_" -ForegroundColor Red }
        }
        $statusRes = Invoke-CliCaptured $NodeCmd.Source $statusCliArgs
        if ($statusRes.Code -eq 0 -and $statusRes.Text.Trim()) {
            try {
                $statusObj = $statusRes.Text | ConvertFrom-Json
                if ($statusObj.runtime) {
                    $rt = $statusObj.runtime
                    $rtBackend = if ($statusObj.backend) { [string]$statusObj.backend } elseif ($rt.backend) { [string]$rt.backend } else { "geniex-graft" }
                    if ($rtBackend -eq "llamacpp-native") {
                        Write-Host " * Runtime llama.cpp: $(if ($rt.llamaServerInstalled) { "Pronto" } else { "Assente" }) ($($rt.binPath))" -ForegroundColor $(if ($rt.llamaServerInstalled) { "Green" } else { "Yellow" })
                    } elseif ($rtBackend -eq "geniex-native") {
                        Write-Host " * Runtime GenieX:    Backend geniex-native ($(if ($rt.geniexInstalled) { "CLI presente" } else { "CLI assente" }))" -ForegroundColor $(if ($rt.geniexInstalled) { "Green" } else { "Yellow" })
                    } else {
                        Write-Host " * Runtime GenieX:    $(if ($rt.commitAligned) { "Allineato" } else { "Disallineato" }) (GenieX=$($rt.geniexHash), llama=$($rt.llamaCommit))" -ForegroundColor $(if ($rt.commitAligned) { "Green" } else { "Yellow" })
                    }
                }
            } catch { }
        }
        Write-Host "Verifica completata: Router Hexagon non in esecuzione su $BaseUrl."
        exit 1
    }

    if ($NoAutoStart) {
        Write-Error "Router Hexagon non attivo su $BaseUrl e -NoAutoStart specificato."
        exit 1
    }

    if ($resolvedBackend -eq "geniex-native") {
        Write-Error "Backend 'geniex-native' configurato ma nessun server GenieX risponde su $BaseUrl. Avvia prima il server OpenAI-compatible di GenieX."
        exit 1
    }

    Write-Host " * Stato Router:      Offline. Avvio automatico router locale in corso ($resolvedOrchestrator)..." -ForegroundColor Yellow
    if ($resolvedOrchestrator -eq "llama-swap") {
        $syncArgs = @("sync") + $sharedScopeArgs
        if ($EffectiveModelsDir -ne "") { $syncArgs += @("--models-dir", $EffectiveModelsDir) }
        $syncRes = Invoke-CliCaptured $NodeCmd.Source $syncArgs
        if ($syncRes.Code -ne 0) {
            Write-Error "Avvio orchestratore llama-swap fallito (exit $($syncRes.Code)): $($syncRes.Text)"
            exit 1
        }
    } else {
        $LaunchHexagon = Join-Path $ScriptDir "launch-hexagon.ps1"
        if (-not (Test-Path $LaunchHexagon)) {
            Write-Error "Script launch-hexagon.ps1 non trovato in $ScriptDir"
            exit 1
        }

        $launchArgs = "-NoExit -NoProfile -ExecutionPolicy Bypass -File `"$LaunchHexagon`" -Mode Router -Port $Port -BindHost $BindHost"
        if ($EffectiveModelsDir -ne "") { $launchArgs += " -ModelsDir `"$EffectiveModelsDir`"" }
        if ($resolvedBinPath -ne "") { $launchArgs += " -BinPath `"$resolvedBinPath`"" }
        if ($resolvedBackend -eq "llamacpp-native") { $launchArgs += " -SkipSync" }

        # Avvio router in background console separata (con -NoExit per ispezione log)
        $prevPSModulePath = $env:PSModulePath
        try {
            $cleanPSModulePath = Get-WindowsPowerShellModulePath $prevPSModulePath
            if ($cleanPSModulePath -ne $prevPSModulePath) {
                $env:PSModulePath = $cleanPSModulePath
            }
            Start-Process powershell -ArgumentList $launchArgs -WorkingDirectory $ScriptDir
        } finally {
            if ($null -eq $prevPSModulePath) {
                Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue
            } else {
                $env:PSModulePath = $prevPSModulePath
            }
        }
    }

    Write-Host " In attesa del router su $BaseUrl (warm-up NPU Hexagon)..." -ForegroundColor Cyan
    $Retries = 45
    while ($Retries -gt 0 -and -not $IsOnline) {
        Start-Sleep -Seconds 1
        try {
            $resp = Invoke-RestMethod -Uri "$BaseUrl/models" -Method Get -TimeoutSec 2 -ErrorAction SilentlyContinue
            if ($resp -and $null -ne $resp.data) {
                $IsOnline = $true
                $ModelCount = $resp.data.Count
                Write-Host " Router attivo con successo! ($ModelCount modelli)" -ForegroundColor Green
                break
            }
        } catch { }
        $Retries--
    }

    if (-not $IsOnline) {
        Write-Error "Impossibile contattare il router Hexagon su $BaseUrl entro il timeout di 45s. Verifica che la porta $Port non sia bloccata."
        exit 1
    }
}

# 3. Sincronizzazione o verifica sola lettura kilo.json + runtime (100% TypeScript via cli.js)
$KiloJsonPath = Join-Path $ScriptDir "kilo.json"
if (-not $CheckOnly) {
    $needsWorkspaceSetup = (
        ($Model -ne "") -or
        ($SmallModel -ne "") -or
        -not [string]::IsNullOrWhiteSpace($Backend) -or
        -not [string]::IsNullOrWhiteSpace($BinPath) -or
        -not [string]::IsNullOrWhiteSpace($Orchestrator) -or
        -not [string]::IsNullOrWhiteSpace($LlamaSwapExe) -or
        -not (Test-Path -LiteralPath $KiloJsonPath -PathType Leaf)
    )
    if (-not $needsWorkspaceSetup) {
        $existingVal = Invoke-CliCaptured $NodeCmd.Source @("validate", "--workspace", $ScriptDir)
        if ($existingVal.Code -ne 0) {
            $needsWorkspaceSetup = $true
        } elseif ($Port -ne 18803 -or $BindHost -ne "127.0.0.1") {
            try {
                $existingCfg = Get-Content -LiteralPath $KiloJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
                $existingBaseUrl = [string]$existingCfg.provider.hexagon.options.baseURL
                if ($existingBaseUrl -ne $BaseUrl) {
                    $needsWorkspaceSetup = $true
                }
            } catch {
                $needsWorkspaceSetup = $true
            }
        }
    }

    if ($needsWorkspaceSetup) {
        Write-Host " * Sincronizzazione:  Aggiornamento kilo.json via plugin TS..." -ForegroundColor Gray
        $setupRes = Invoke-CliCaptured $NodeCmd.Source $setupArgs
        if ($setupRes.Code -ne 0) {
            if (-not (Test-Path -LiteralPath $KiloJsonPath -PathType Leaf)) {
                Write-Error "cli.js setup fallito (exit $($setupRes.Code)) e kilo.json assente: $($setupRes.Text)"
                exit 1
            }
            $valCheck = Invoke-CliCaptured $NodeCmd.Source @("validate", "--workspace", $ScriptDir)
            if ($valCheck.Code -ne 0) {
                Write-Error "cli.js setup fallito (exit $($setupRes.Code)) e kilo.json non valido: $($setupRes.Text)"
                exit 1
            }
            Write-Warning "cli.js setup ha restituito codice $($setupRes.Code) ma kilo.json esistente e' valido: $($setupRes.Text)"
        }
    } else {
        Write-Host " * Configurazione:    kilo.json portabile valido (modelli risolti dinamicamente dal plugin)" -ForegroundColor Green
    }
}

$ExplicitModel = $Model
$DisplayModel = $Model
if (($DisplayModel -eq "" -or $SmallModel -eq "") -and (Test-Path -LiteralPath $KiloJsonPath -PathType Leaf)) {
    try {
        $resolvedCfg = Get-Content -LiteralPath $KiloJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($DisplayModel -eq "") {
            $agentModel = $null
            if ($Agent -and $resolvedCfg.agent) {
                $agentProp = $resolvedCfg.agent.PSObject.Properties[$Agent]
                if ($agentProp -and $agentProp.Value -and $agentProp.Value.model) {
                    $agentModel = [string]$agentProp.Value.model
                }
            }
            if ($agentModel) {
                $DisplayModel = "$agentModel (agente $Agent)"
            } elseif ($resolvedCfg.model) {
                $DisplayModel = [string]$resolvedCfg.model
            }
        }
        if ($SmallModel -eq "" -and $resolvedCfg.small_model) {
            $SmallModel = [string]$resolvedCfg.small_model
        }
    } catch { }
}

if ($CheckOnly) {
    $valRes = Invoke-CliCaptured $NodeCmd.Source @("validate", "--workspace", $ScriptDir)
    if ($valRes.Code -ne 0) {
        Write-Host "`nErrori di validazione rilevati in kilo.json:" -ForegroundColor Red
        $valRes.Lines | ForEach-Object { Write-Host " $_" -ForegroundColor Red }
        exit 1
    }

    $statusRes = Invoke-CliCaptured $NodeCmd.Source $statusCliArgs
    if ($statusRes.Code -ne 0) {
        Write-Error "cli.js status --check-runtime ha restituito codice $($statusRes.Code): $($statusRes.Text)"
        exit 1
    }

    $statusObj = $statusRes.Text | ConvertFrom-Json
    Write-Host "`nControllo stato completato con successo:" -ForegroundColor Green
    Write-Host " * Stato kilo.json:   Valido (offline/loopback)" -ForegroundColor Green
    $routerState = if ($statusObj.router.ready) { "Pronto" } elseif ($statusObj.router.active) { "Warm-up" } else { "Offline" }
    Write-Host " * Router live:       $routerState ($($statusObj.loadedModels.Count) modelli, latenza $($statusObj.latencyMs) ms)" -ForegroundColor Green
    if ($statusObj.runtime) {
        $rt = $statusObj.runtime
        $rtBackend = if ($statusObj.backend) { [string]$statusObj.backend } elseif ($rt.backend) { [string]$rt.backend } else { "geniex-graft" }
        if ($rtBackend -eq "llamacpp-native") {
            Write-Host " * Runtime llama.cpp: $(if ($rt.llamaServerInstalled) { "Pronto" } else { "Assente" }) ($($rt.binPath))" -ForegroundColor $(if ($rt.llamaServerInstalled) { "Green" } else { "Yellow" })
        } elseif ($rtBackend -eq "geniex-native") {
            Write-Host " * Runtime GenieX:    Backend geniex-native ($(if ($rt.endpointReady) { "endpoint pronto" } else { "endpoint non pronto" }))" -ForegroundColor $(if ($rt.endpointReady) { "Green" } else { "Yellow" })
        } else {
            $rtOk = [bool]$rt.commitAligned -and [bool]$rt.allFilesAligned
            Write-Host " * Runtime GenieX:    $(if ($rtOk) { "Allineato" } else { "Disallineato" }) (GenieX=$($rt.geniexHash), llama=$($rt.llamaCommit), firma=$($rt.catalogSignature))" -ForegroundColor $(if ($rtOk) { "Green" } else { "Yellow" })
        }
    }
    $KiloJsonPath = Join-Path $ScriptDir "kilo.json"
    if (Test-Path -LiteralPath $KiloJsonPath -PathType Leaf) {
        $cfgObj = Get-Content -LiteralPath $KiloJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
        Write-Host " * Modello principale: $($cfgObj.model)" -ForegroundColor White
        Write-Host " * Small model:       $($cfgObj.small_model)" -ForegroundColor White
    }
    exit 0
}

# 4. Avvio di Kilo Code
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host " Modello Principale:  $(if ($DisplayModel -ne '') { $DisplayModel } else { '(auto da kilo.json)' })" -ForegroundColor White
Write-Host " Modello Ausiliario:  $(if ($SmallModel -ne '') { $SmallModel } else { '(auto da kilo.json)' })" -ForegroundColor White
if ($Agent) {
    Write-Host " Ruolo Agente:        $Agent" -ForegroundColor White
}
Write-Host "========================================================`n" -ForegroundColor Cyan

if ($Message -ne "") {
    Write-Host "Esecuzione prompt singolo non interattivo..." -ForegroundColor Cyan
    $runArgs = @("run", $Message)
    if ($ExplicitModel -ne "") {
        $runArgs += @("-m", $ExplicitModel)
    }
    if ($Agent) {
        $runArgs += @("--agent", $Agent)
    }
    if ($Pure) {
        $runArgs += "--pure"
    }
    $prevHexModelsDir = $env:HEXAGON_MODELS_DIR
    try {
        if ($EffectiveModelsDir -ne "") {
            $env:HEXAGON_MODELS_DIR = $EffectiveModelsDir
        }
        & $KiloCmd.Source @runArgs
        exit $LASTEXITCODE
    } finally {
        if ($EffectiveModelsDir -ne "") {
            if ($null -eq $prevHexModelsDir) {
                Remove-Item Env:HEXAGON_MODELS_DIR -ErrorAction SilentlyContinue
            } else {
                $env:HEXAGON_MODELS_DIR = $prevHexModelsDir
            }
        }
    }
} else {
    $startArgs = @()
    if ($ExplicitModel -ne "") {
        $startArgs += @("-m", $ExplicitModel)
    }
    if ($Agent) {
        $startArgs += @("--agent", $Agent)
    }
    if ($Pure) {
        $startArgs += "--pure"
    }
    $prevTitle = $null
    try {
        $prevTitle = $Host.UI.RawUI.WindowTitle
        $Host.UI.RawUI.WindowTitle = "Hexagon / Kilo Code - Caricamento in corso..."
    } catch { }
    Write-Host "Avvio TUI Kilo Code (caricamento plugin e indice progetto, attendere qualche secondo)..." -ForegroundColor Cyan

    # kilo.cmd esegue `title %COMSPEC%` prima di lanciare node, azzerando il titolo finestra.
    # Se disponibile, invochiamo direttamente l'entrypoint Node di @kilocode/cli.
    $kiloEntry = Join-Path (Split-Path -Parent $KiloCmd.Source) "node_modules\@kilocode\cli\bin\kilo"
    $prevHexModelsDir = $env:HEXAGON_MODELS_DIR
    try {
        if ($EffectiveModelsDir -ne "") {
            $env:HEXAGON_MODELS_DIR = $EffectiveModelsDir
        }
        if ($NodeCmd -and (Test-Path -LiteralPath $kiloEntry -PathType Leaf)) {
            & $NodeCmd.Source $kiloEntry @startArgs
        } else {
            & $KiloCmd.Source @startArgs
        }
        $kiloExit = $LASTEXITCODE
    } finally {
        if ($EffectiveModelsDir -ne "") {
            if ($null -eq $prevHexModelsDir) {
                Remove-Item Env:HEXAGON_MODELS_DIR -ErrorAction SilentlyContinue
            } else {
                $env:HEXAGON_MODELS_DIR = $prevHexModelsDir
            }
        }
        if ($null -ne $prevTitle) {
            try { $Host.UI.RawUI.WindowTitle = $prevTitle } catch { }
        }
    }
    exit $kiloExit
}
