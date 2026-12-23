<#
.SYNOPSIS
    Setup e verifica prerequisiti per Hermes Agent nativo su Windows 11 ARM64 + llama-swap + GenieX.

.DESCRIPTION
    Verifica piattaforma Windows ARM64, interprete Python nativo ARM64, ambiente virtuale .venv,
    installazione editable di hermes-agent (pip install -e .), orchestratore llama-swap,
    binari GenieX/llama-server.exe, cache modelli GGUF e sincronizza i file di configurazione
    in %USERPROFILE%\.hermes\.env e %USERPROFILE%\.hermes\config.yaml.

.PARAMETER PythonExe
    Percorso opzionale dell'interprete Python ARM64 (default: python nel PATH).

.PARAMETER VenvDir
    Directory del virtual environment dedicato (default: .venv nella root del repo).

.PARAMETER HermesRepoDir
    Percorso opzionale del repository locale hermes-agent per eseguire `pip install -e .`.

.PARAMETER Port
    Porta locale di llama-swap (default: 8080).

.PARAMETER BindHost
    Indirizzo loopback di llama-swap (default: 127.0.0.1).

.PARAMETER CheckOnly
    Esegue solo le verifiche senza creare .venv o scrivere file in %USERPROFILE%\.hermes.

.PARAMETER Force
    Sovrascrive %USERPROFILE%\.hermes\.env e config.yaml anche se gia' presenti.

.PARAMETER VerifyOffline
    Verifica rigorosamente che .env e config.yaml puntino solo a loopback e non usino 0.0.0.0 o endpoint esterni.
#>

param(
    [string]$PythonExe = "python",
    [string]$VenvDir = "",
    [string]$HermesRepoDir = "",
    [int]$Port = 8080,
    [string]$BindHost = "127.0.0.1",
    [switch]$CheckOnly,
    [switch]$Force,
    [switch]$VerifyOffline
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($VenvDir)) {
    $VenvDir = Join-Path $ScriptDir ".venv"
}

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " SETUP HERMES AGENT NATIVO WINDOWS ARM64 (HEXAGON NPU)" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan

$Passed = 0
$Failed = 0
$Warnings = 0

function Report-Check([string]$Name, [bool]$Ok, [string]$Details = "") {
    if ($Ok) {
        Write-Host " [OK]      $Name $(if ($Details) { "($Details)" })" -ForegroundColor Green
        $script:Passed++
    } else {
        Write-Host " [ERRORE]  $Name $(if ($Details) { "($Details)" })" -ForegroundColor Red
        $script:Failed++
    }
}

function Report-Warn([string]$Name, [string]$Details = "") {
    Write-Host " [ATTENZ]  $Name $(if ($Details) { "($Details)" })" -ForegroundColor Yellow
    $script:Warnings++
}

# 1. Verifica Windows 11 ARM64
$IsWin = [System.Environment]::OSVersion.Platform -eq "Win32NT"
$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
Report-Check "Piattaforma Windows ARM64" ($IsWin -and $Arch -eq "Arm64") "OS: Windows, Arch: $Arch"

# 2. Verifica host loopback
$AllowedLoopback = @("127.0.0.1", "localhost", "::1")
$IsLoopback = $AllowedLoopback -contains $BindHost.Trim().ToLowerInvariant()
Report-Check "BindHost loopback valido" $IsLoopback "Host: $BindHost (no 0.0.0.0)"

# 3. Verifica Python nativo ARM64 (preferisce 3.14 ARM64 se disponibile per hermes-agent)
$PyCmd = $null
if ($PythonExe -eq "python") {
    $UvCmd = Get-Command "uv" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($UvCmd) {
        $uvPy = (& $UvCmd.Source python find 3.14 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and $uvPy -and (Test-Path -LiteralPath $uvPy -PathType Leaf)) {
            $PyCmd = Get-Command $uvPy -ErrorAction SilentlyContinue | Select-Object -First 1
        }
    }
}
if (-not $PyCmd) {
    $PyCmd = Get-Command $PythonExe -ErrorAction SilentlyContinue | Select-Object -First 1
}
$PyArm64Ok = $false
$PyDetails = "Non trovato"
if ($PyCmd) {
    try {
        $pyCheck = & $PyCmd.Source -c "import platform, sys; assert platform.machine() == 'ARM64', platform.machine(); print(sys.version.split()[0] + ' | ' + platform.machine())" 2>&1
        if ($LASTEXITCODE -eq 0) {
            $PyArm64Ok = $true
            $PyDetails = ($pyCheck | Out-String).Trim()
        } else {
            $PyDetails = ($pyCheck | Out-String).Trim()
        }
    } catch {
        $PyDetails = $_.Exception.Message
    }
}
Report-Check "Python nativo ARM64" $PyArm64Ok $PyDetails

# 4. Gestione virtual environment (.venv) e installazione hermes-agent
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$VenvHermes = Join-Path $VenvDir "Scripts\hermes.exe"

if (-not $CheckOnly -and $PyArm64Ok -and -not (Test-Path -LiteralPath $VenvPython -PathType Leaf)) {
    Write-Host " * Creazione virtual environment ARM64 in $VenvDir..." -ForegroundColor Cyan
    & $PyCmd.Source -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "Creazione .venv fallita (exit $LASTEXITCODE)." }
}

$VenvOk = Test-Path -LiteralPath $VenvPython -PathType Leaf
Report-Check "Virtual environment (.venv)" $VenvOk $VenvDir

$EffectiveHermesRepo = if (-not [string]::IsNullOrWhiteSpace($HermesRepoDir)) {
    $HermesRepoDir.Trim()
} elseif (-not [string]::IsNullOrWhiteSpace($env:HERMES_REPO_DIR)) {
    $env:HERMES_REPO_DIR.Trim()
} elseif (Test-Path -LiteralPath (Join-Path $ScriptDir "hermes-agent\pyproject.toml") -PathType Leaf) {
    Join-Path $ScriptDir "hermes-agent"
} else {
    ""
}

if (-not $CheckOnly -and $VenvOk -and $EffectiveHermesRepo -ne "") {
    if (-not (Test-Path -LiteralPath (Join-Path $EffectiveHermesRepo "pyproject.toml") -PathType Leaf)) {
        Report-Check "Repository hermes-agent" $false "pyproject.toml non trovato in $EffectiveHermesRepo"
    } else {
        Write-Host " * Installazione editable hermes-agent da $EffectiveHermesRepo..." -ForegroundColor Cyan
        $UvCmd = Get-Command "uv" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($UvCmd) {
            $tmpReqs = Join-Path $env:TEMP "hermes-reqs-raw.txt"
            $tmpArm64 = Join-Path $env:TEMP "hermes-reqs-arm64.txt"
            & $UvCmd.Source export --project $EffectiveHermesRepo --no-dev --no-hashes -o $tmpReqs
            if ($LASTEXITCODE -ne 0) { throw "uv export fallito (exit $LASTEXITCODE)." }
            $reqs = Get-Content -LiteralPath $tmpReqs |
                Where-Object { $_ -notmatch '^\s*-e\s+\.' -and $_ -notmatch '^(httptools|firecrawl-anydoc)==' } |
                ForEach-Object { $_ -replace '^cryptography==50\.0\.2', 'cryptography==51.0.1' }
            [IO.File]::WriteAllLines($tmpArm64, [string[]]$reqs, (New-Object System.Text.UTF8Encoding($false)))
            & $UvCmd.Source pip install --python $VenvPython --no-deps --only-binary :all: -r $tmpArm64
            if ($LASTEXITCODE -ne 0) { throw "uv pip install dipendenze ARM64 fallito (exit $LASTEXITCODE)." }
            & $UvCmd.Source pip install --python $VenvPython --no-deps -e $EffectiveHermesRepo
            if ($LASTEXITCODE -ne 0) { throw "uv pip install -e . fallito (exit $LASTEXITCODE)." }
        } else {
            & $VenvPython -m pip install -e $EffectiveHermesRepo
            if ($LASTEXITCODE -ne 0) { throw "pip install -e . fallito (exit $LASTEXITCODE)." }
        }
    }
}

$HermesInstalled = $false
if ($VenvOk) {
    if (Test-Path -LiteralPath $VenvHermes -PathType Leaf) {
        $HermesInstalled = $true
    } else {
        & $VenvPython -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('hermes_cli') else 1)"
        if ($LASTEXITCODE -eq 0) { $HermesInstalled = $true }
    }
}
if ($HermesInstalled) {
    Report-Check "Hermes Agent installato in .venv" $true $VenvHermes
} else {
    Report-Warn "Hermes Agent non ancora installato in .venv" "Esegui .\setup-hermes.ps1 -HermesRepoDir <percorso-repo-hermes-agent>"
}

# 5. Verifica llama-swap, llama-server.exe, sync-geniex e modelli GGUF
$SwapExe = Join-Path $env:LOCALAPPDATA "Hexagon\llama-swap.exe"
$SwapCfg = Join-Path $ScriptDir "llama-swap.yaml"
$LlamaBin = Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64\llama-server.exe"
$ModelsDir = Join-Path $env:USERPROFILE ".cache\geniex\models"

$SwapOk = Test-Path -LiteralPath $SwapExe -PathType Leaf
Report-Check "Orchestratore llama-swap.exe" $SwapOk $SwapExe

$SwapCfgValid = $false
if ($SwapOk -and (Test-Path -LiteralPath $SwapCfg -PathType Leaf)) {
    $valOut = & $SwapExe -validate -config $SwapCfg 2>&1
    $SwapCfgValid = ($LASTEXITCODE -eq 0)
    Report-Check "Configurazione llama-swap.yaml" $SwapCfgValid (($valOut | Out-String).Trim())
} else {
    Report-Check "Configurazione llama-swap.yaml" (Test-Path -LiteralPath $SwapCfg -PathType Leaf) $SwapCfg
}

Report-Check "Binario llama-server.exe (GenieX)" (Test-Path -LiteralPath $LlamaBin -PathType Leaf) $LlamaBin

$SyncScript = Join-Path $ScriptDir "sync-geniex.ps1"
if (Test-Path -LiteralPath $SyncScript -PathType Leaf) {
    $syncRaw = @(& $SyncScript -CheckOnly -Json | ForEach-Object { "$_" })
    $syncExit = $LASTEXITCODE
    $syncLastLine = ($syncRaw | Where-Object { $_.Trim() } | Select-Object -Last 1)
    if ($syncExit -eq 0 -and $syncLastLine) {
        try {
            $syncObj = $syncLastLine | ConvertFrom-Json
            if ($syncObj.PSObject.Properties['Error'] -and $syncObj.Error) {
                Report-Warn "Verifica GenieX fallita" ([string]$syncObj.Error)
            } else {
                Report-Check "Allineamento runtime GenieX" ([bool]$syncObj.Aligned) "GenieX=$($syncObj.GenieXCommit) Frontend=$($syncObj.FrontendCommit)"
            }
        } catch {
            Report-Warn "Verifica GenieX non parsabile" "$($_.Exception.Message) | output: $syncLastLine"
        }
    } else {
        $syncDetail = ($syncRaw -join " ").Trim()
        if ([string]::IsNullOrWhiteSpace($syncDetail)) { $syncDetail = "exit $syncExit" }
        Report-Warn "Verifica GenieX non eseguita" $syncDetail
    }
}

$PrimaryModelPath = Join-Path $ModelsDir "bartowski\OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF\Qwen4-35B-A3B-Uncensored-Q4_0.gguf"
$HelperModelPath = Join-Path $ModelsDir "bartowski\Spark-X2.6-1.7B-GGUF\Spark-X2.6-1.7B-Q4_0.gguf"
Report-Check "Modello primario Qwen4-35B-A3B-Agent" (Test-Path -LiteralPath $PrimaryModelPath -PathType Leaf) $PrimaryModelPath
Report-Check "Modello secondario Spark-X2.6-1.7B-Helper" (Test-Path -LiteralPath $HelperModelPath -PathType Leaf) $HelperModelPath

# 6. Configurazione %USERPROFILE%\.hermes\.env e config.yaml
$HermesHome = Join-Path $env:USERPROFILE ".hermes"
$EnvTarget = Join-Path $HermesHome ".env"
$CfgTarget = Join-Path $HermesHome "config.yaml"
$EnvTemplate = Join-Path $ScriptDir "hermes\env.template"
$CfgTemplate = Join-Path $ScriptDir "hermes\config.yaml"
$EndpointUrl = "http://${BindHost}:${Port}/v1"

if (-not $CheckOnly) {
    if (-not (Test-Path -LiteralPath $HermesHome -PathType Container)) {
        [void][IO.Directory]::CreateDirectory($HermesHome)
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    if ($Force -or -not (Test-Path -LiteralPath $EnvTarget -PathType Leaf)) {
        $envContent = (Get-Content -LiteralPath $EnvTemplate -Raw -Encoding UTF8) -replace 'http://127\.0\.0\.1:8080/v1', $EndpointUrl
        [IO.File]::WriteAllText($EnvTarget, $envContent, $utf8NoBom)
        Write-Host " * Scritto $EnvTarget" -ForegroundColor Green
    }

    if ($Force -or -not (Test-Path -LiteralPath $CfgTarget -PathType Leaf)) {
        $cfgContent = (Get-Content -LiteralPath $CfgTemplate -Raw -Encoding UTF8) -replace 'http://127\.0\.0\.1:8080/v1', $EndpointUrl
        [IO.File]::WriteAllText($CfgTarget, $cfgContent, $utf8NoBom)
        Write-Host " * Scritto $CfgTarget" -ForegroundColor Green
    }
}

Report-Check "File %USERPROFILE%\.hermes\.env" (Test-Path -LiteralPath $EnvTarget -PathType Leaf) $EnvTarget
Report-Check "File %USERPROFILE%\.hermes\config.yaml" (Test-Path -LiteralPath $CfgTarget -PathType Leaf) $CfgTarget

if ($VerifyOffline) {
    $offlineOk = $true
    if (Test-Path -LiteralPath $EnvTarget -PathType Leaf) {
        $envRaw = Get-Content -LiteralPath $EnvTarget -Raw -Encoding UTF8
        if ($envRaw -match '0\.0\.0\.0' -or $envRaw -notmatch 'OPENAI_BASE_URL=http://(127\.0\.0\.1|localhost|\[::1\]):') {
            $offlineOk = $false
        }
    } else {
        $offlineOk = $false
    }
    if (Test-Path -LiteralPath $CfgTarget -PathType Leaf) {
        $cfgRaw = Get-Content -LiteralPath $CfgTarget -Raw -Encoding UTF8
        if ($cfgRaw -match '0\.0\.0\.0' -or $cfgRaw -notmatch 'Qwen4-35B-A3B-Agent-128K' -or $cfgRaw -notmatch 'Spark-X2\.6-1\.7B-Helper') {
            $offlineOk = $false
        }
    } else {
        $offlineOk = $false
    }
    Report-Check "Verifica offline/loopback Hermes" $offlineOk "Endpoint locale loopback senza 0.0.0.0"
}

Write-Host "--------------------------------------------------------" -ForegroundColor Cyan
Write-Host " Risultato: $Passed OK, $Warnings avvisi, $Failed errori" -ForegroundColor $(if ($Failed -eq 0) { "Green" } else { "Red" })
if ($Failed -gt 0) { exit 1 }
exit 0
