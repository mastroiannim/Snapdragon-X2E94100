<#
.SYNOPSIS
    Launcher e Auto-Configuratore per llama.cpp su Snapdragon X2 Elite (via cli.js plan).
#>

param(
    [string]$Model = "",
    [int]$Port = 18803,
    [string]$BindHost = "127.0.0.1",
    [switch]$DryRun,
    [ValidateSet("Direct", "Router")]
    [string]$Mode = "Direct",
    [switch]$ListOnly,
    [switch]$CheckRuntime,
    [switch]$SkipSync,
    [switch]$Json,
    [int]$ModelsMax = 2,
    [ValidateSet("", "efficiency", "balanced", "throughput", "b1", "l08")]
    [string]$HeavyMoePolicy = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_HEAVY_MOE_POLICY)) { $env:HEXAGON_HEAVY_MOE_POLICY.Trim().ToLowerInvariant() } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_QWEN4_MODE)) { $env:HEXAGON_QWEN4_MODE.Trim().ToLowerInvariant() } else { "efficiency" }),
    [ValidateSet("", "efficiency", "balanced", "throughput", "b1", "l08")]
    [string]$Qwen4Mode = "",
    [string]$CpuRange = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_RANGE)) { $env:HEXAGON_CPU_RANGE.Trim() } else { "" }),
    [string]$CpuStrict = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_STRICT)) { $env:HEXAGON_CPU_STRICT.Trim() } else { "" }),
    [string]$BinPath = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BIN_PATH)) { $env:HEXAGON_BIN_PATH.Trim() } else { Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64" }),
    [string]$ModelsDir = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_MODELS_DIR)) { $env:HEXAGON_MODELS_DIR.Trim() } else { Join-Path $env:USERPROFILE ".cache\geniex\models" }),
    [string]$GenieXDir = (Join-Path $env:LOCALAPPDATA "GenieX CLI")
)

$ErrorActionPreference = "Stop"
Import-Module (Join-Path $PSScriptRoot "plugins\hexagon-runtime\assets\scripts\hexagon-common.psm1") -Force

if ($PSBoundParameters.ContainsKey('Qwen4Mode') -and -not $PSBoundParameters.ContainsKey('HeavyMoePolicy') -and -not [string]::IsNullOrWhiteSpace($Qwen4Mode)) {
    $HeavyMoePolicy = $Qwen4Mode.Trim().ToLowerInvariant()
}
if ($HeavyMoePolicy -eq "b1" -or [string]::IsNullOrWhiteSpace($HeavyMoePolicy)) { $HeavyMoePolicy = "efficiency" }
elseif ($HeavyMoePolicy -eq "l08") { $HeavyMoePolicy = "balanced" }

if ($Json -and -not ($ListOnly -or $DryRun)) {
    throw "L'output JSON e' disponibile solo con -ListOnly oppure -DryRun."
}
if ($SkipSync -and $CheckRuntime) {
    throw "Specificare -SkipSync oppure -CheckRuntime, non entrambi."
}

$NodeCmd = Get-Command "node" -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $NodeCmd) {
    throw "Node.js ('node') non trovato nel PATH."
}
$PluginCli = Join-Path $PSScriptRoot "plugins\hexagon-runtime\dist\cli.js"
if (-not (Test-Path -LiteralPath $PluginCli -PathType Leaf)) {
    throw "Plugin CLI non trovato in $PluginCli. Eseguire 'npm run build' in plugins\hexagon-runtime."
}

$ServerExe = Join-Path $BinPath "llama-server.exe"
if (-not $ListOnly -and -not $DryRun) {
    if (-not $SkipSync) {
        $syncScript = Join-Path $PSScriptRoot "sync-geniex.ps1"
        & $syncScript -BinPath $BinPath -GenieXDir $GenieXDir -Apply:(-not $CheckRuntime)
        if ($LASTEXITCODE -ne 0) { throw "Preparazione runtime fallita (exit $LASTEXITCODE)." }
    }
    $missingExeMsg = if ($SkipSync) { "llama-server.exe non trovato in $BinPath." } else { "llama-server.exe non trovato dopo il bootstrap." }
    if (-not (Test-Path -LiteralPath $ServerExe -PathType Leaf)) { throw $missingExeMsg }
}

$planArgs = @(
    "plan", "--workspace", $PSScriptRoot,
    "--mode", $Mode, "--port", "$Port", "--host", $BindHost,
    "--models-max", "$ModelsMax", "--models-dir", $ModelsDir, "--bin-path", $BinPath,
    "--heavy-moe-policy", $HeavyMoePolicy, "--json"
)
if ($ListOnly) { $planArgs += "--list-only" }
if (-not [string]::IsNullOrWhiteSpace($Model)) { $planArgs += @("--model", $Model.Trim()) }
if (-not [string]::IsNullOrWhiteSpace($CpuRange)) { $planArgs += @("--cpu-range", $CpuRange.Trim()) }
if (-not [string]::IsNullOrWhiteSpace($CpuStrict)) {
    $normStrict = if ($CpuStrict.Trim().ToLowerInvariant() -in @("1", "true", "on")) { "1" } else { "0" }
    $planArgs += @("--cpu-strict", $normStrict)
}

$planRes = Invoke-CliCaptured $NodeCmd.Source $PluginCli $planArgs
if ($planRes.Code -ne 0) {
    throw "cli.js plan fallito (exit $($planRes.Code)): $($planRes.Text)"
}
if ($Json) {
    Write-Output $planRes.Text
    exit 0
}

$plan = $planRes.Text | ConvertFrom-Json
if ($ListOnly) {
    Write-Host "`n=== MODELLI DISPONIBILI IN $ModelsDir ===" -ForegroundColor Cyan
    $plan.models | Select-Object @{N='NomeFile';E={$_.name}}, @{N='Arch';E={$_.architecture}},
        @{N='Quant';E={$_.quantization}}, @{N='SizeGB';E={$_.size_gb}}, @{N='Backend';E={$_.device}},
        @{N='Split';E={if ($_.tensor_split) { $_.tensor_split } else { '100%' }}},
        @{N='Contesto';E={"$([Math]::Round($_.context_size / 1024))k"}} | Format-Table -AutoSize
    exit 0
}

$env:ADSP_LIBRARY_PATH = [string]$plan.env.ADSP_LIBRARY_PATH
$env:GGML_HEXAGON_OPBATCH = [string]$plan.env.GGML_HEXAGON_OPBATCH
$env:GGML_HEXAGON_VTCM_SIZE = [string]$plan.env.GGML_HEXAGON_VTCM_SIZE
$cliArgs = @($plan.cli_args)

if ($DryRun) {
    Write-Host "[DRY RUN] Comando che verrebbe eseguito:" -ForegroundColor Yellow
    Write-Host "& `"$($plan.server)`" $($cliArgs -join ' ')" -ForegroundColor White
    if ($Mode -eq "Router" -and $plan.ini_content) {
        Write-Host "`nContenuto hexagon-models.ini:" -ForegroundColor Yellow
        ($plan.ini_content -split "`r?`n") | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkGray }
    }
    exit 0
}

if ($Mode -eq "Router" -and $plan.ini_path -and $plan.ini_content) {
    $iniDir = Split-Path -Parent ([string]$plan.ini_path)
    if ($iniDir) { [void][IO.Directory]::CreateDirectory($iniDir) }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText([string]$plan.ini_path, [string]$plan.ini_content, $utf8NoBom)
    Write-Host "Generato: $($plan.ini_path) ($(@($plan.models).Count) modelli)" -ForegroundColor Yellow
}

$logBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE "AppData\Local" } else { [IO.Path]::GetTempPath() }
$serverLogDir = Join-Path $logBase "Hexagon\logs"
[void][IO.Directory]::CreateDirectory($serverLogDir)
$env:LLAMA_ARG_LOG_FILE = Join-Path $serverLogDir "llama-server.log"

Write-Host "Avvio llama-server.exe ($Mode) su http://${BindHost}:${Port}/v1..." -ForegroundColor Green
Push-Location -Path $BinPath
try {
    & ([string]$plan.server) @cliArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
