<#
.SYNOPSIS
    Launcher nativo Windows ARM64 per Hermes Agent su llama-swap + GenieX.

.DESCRIPTION
    Verifica l'endpoint locale di llama-swap (default: http://127.0.0.1:8080/v1),
    avvia opzionalmente llama-swap.exe con llama-swap.yaml se offline, verifica la presenza
    di %USERPROFILE%\.hermes\.env e config.yaml, ed esegue hermes.exe dal virtual environment .venv.

.PARAMETER Port
    Porta HTTP locale di llama-swap (default: 8080).

.PARAMETER BindHost
    Indirizzo loopback locale (default: 127.0.0.1).

.PARAMETER VenvDir
    Directory del virtual environment ARM64 (default: .venv).

.PARAMETER SwapConfig
    Percorso del file llama-swap.yaml (default: .\llama-swap.yaml).

.PARAMETER WorkDir
    Cartella di lavoro in cui avviare Hermes Agent (passa `--in <WorkDir>` a hermes.exe).

.PARAMETER Message
    Esegue una query singola non interattiva con `hermes chat -q <Message>` ed esce.

.PARAMETER NoAutoStart
    Non avvia automaticamente llama-swap.exe se l'endpoint e' offline.

.PARAMETER CheckOnly
    Verifica endpoint, modelli e configurazione senza avviare Hermes.

.PARAMETER ExtraArgs
    Argomenti aggiuntivi passati direttamente a hermes.exe.
#>

param(
    [int]$Port = 8080,
    [string]$BindHost = "127.0.0.1",
    [string]$VenvDir = "",
    [string]$SwapConfig = "",
    [string]$WorkDir = "",
    [string]$Message = "",
    [switch]$NoAutoStart,
    [switch]$CheckOnly,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ExtraArgs = @()
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if ([string]::IsNullOrWhiteSpace($VenvDir)) {
    $VenvDir = Join-Path $ScriptDir ".venv"
}
if ([string]::IsNullOrWhiteSpace($SwapConfig)) {
    $SwapConfig = Join-Path $ScriptDir "llama-swap.yaml"
}

$AllowedLoopback = @("127.0.0.1", "localhost", "::1")
if ($AllowedLoopback -notcontains $BindHost.Trim().ToLowerInvariant()) {
    throw "BindHost '$BindHost' non consentito: usare esclusivamente un indirizzo loopback (127.0.0.1, localhost, ::1)."
}

$BaseUrl = "http://${BindHost}:${Port}/v1"

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " HEXAGON + HERMES AGENT (Windows 11 ARM64 nativo)" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " * Endpoint llama-swap: $BaseUrl" -ForegroundColor Green

# 1. Verifica configurazione Hermes in %USERPROFILE%\.hermes
$HermesHome = Join-Path $env:USERPROFILE ".hermes"
$EnvFile = Join-Path $HermesHome ".env"
$CfgFile = Join-Path $HermesHome "config.yaml"
if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf) -or -not (Test-Path -LiteralPath $CfgFile -PathType Leaf)) {
    Write-Host " * Configurazione Hermes mancante in ${HermesHome}: esecuzione setup-hermes.ps1..." -ForegroundColor Yellow
    & (Join-Path $ScriptDir "setup-hermes.ps1") -Port $Port -BindHost $BindHost -VenvDir $VenvDir
    if ($LASTEXITCODE -ne 0) { throw "setup-hermes.ps1 fallito (exit $LASTEXITCODE)." }
}

# 2. Verifica stato endpoint llama-swap
$IsOnline = $false
try {
    $resp = Invoke-RestMethod -Uri "$BaseUrl/models" -Method Get -TimeoutSec 2 -ErrorAction SilentlyContinue
    if ($resp -and $null -ne $resp.data) {
        $IsOnline = $true
        Write-Host " * Stato llama-swap:    Online ($($resp.data.Count) modelli registrati)" -ForegroundColor Green
    }
} catch {
    $IsOnline = $false
}

if (-not $IsOnline) {
    if ($CheckOnly -or $NoAutoStart) {
        Write-Host " * Stato llama-swap:    Offline" -ForegroundColor Yellow
        if ($CheckOnly) { exit 0 }
        throw "llama-swap offline su $BaseUrl e -NoAutoStart specificato."
    }

    $SwapExe = Join-Path $env:LOCALAPPDATA "Hexagon\llama-swap.exe"
    if (-not (Test-Path -LiteralPath $SwapExe -PathType Leaf)) {
        throw "llama-swap.exe non trovato in $SwapExe."
    }
    if (-not (Test-Path -LiteralPath $SwapConfig -PathType Leaf)) {
        throw "Configurazione llama-swap non trovata in $SwapConfig."
    }

    Write-Host " * Avvio llama-swap in background su ${BindHost}:${Port}..." -ForegroundColor Cyan
    $swapArgs = @("--config", "`"$SwapConfig`"", "--listen", "${BindHost}:${Port}", "--watch-config")
    Start-Process -FilePath $SwapExe -ArgumentList $swapArgs -WindowStyle Minimized | Out-Null

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $probe = Invoke-RestMethod -Uri "$BaseUrl/models" -Method Get -TimeoutSec 2 -ErrorAction SilentlyContinue
            if ($probe -and $null -ne $probe.data) {
                $ready = $true
                Write-Host " * Stato llama-swap:    Online ($($probe.data.Count) modelli registrati)" -ForegroundColor Green
                break
            }
        } catch { }
    }
    if (-not $ready) {
        throw "Timeout avvio llama-swap su $BaseUrl."
    }
}

if ($CheckOnly) {
    Write-Host " * Verifica completata." -ForegroundColor Green
    exit 0
}

# 3. Avvio Hermes Agent nativo dal .venv ARM64
$HermesExe = Join-Path $VenvDir "Scripts\hermes.exe"
if (-not (Test-Path -LiteralPath $HermesExe -PathType Leaf)) {
    throw "Eseguibile hermes.exe non trovato in $HermesExe. Esegui .\setup-hermes.ps1 -HermesRepoDir <percorso-hermes-agent>."
}

$env:HERMES_HOME = $HermesHome
$env:OPENAI_BASE_URL = $BaseUrl
if ([string]::IsNullOrWhiteSpace($env:OPENAI_API_KEY)) {
    $env:OPENAI_API_KEY = "sk-local"
}

$hermesArgs = @()
if (-not [string]::IsNullOrWhiteSpace($WorkDir)) {
    $resolvedWorkDir = (Resolve-Path -LiteralPath $WorkDir).Path
    if (-not (Test-Path -LiteralPath $resolvedWorkDir -PathType Container)) {
        throw "Cartella di lavoro non trovata: $WorkDir"
    }
    $hermesArgs += @("--in", $resolvedWorkDir)
    Set-Location -LiteralPath $resolvedWorkDir
}
if (-not [string]::IsNullOrWhiteSpace($Message)) {
    $hermesArgs += @("chat", "-q", $Message)
}
if ($ExtraArgs -and $ExtraArgs.Count -gt 0) {
    $hermesArgs += $ExtraArgs
}

Write-Host " * Avvio Hermes Agent:  $HermesExe $($hermesArgs -join ' ')" -ForegroundColor Cyan
& $HermesExe @hermesArgs
exit $LASTEXITCODE
