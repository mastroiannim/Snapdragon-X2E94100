<#
.SYNOPSIS
    Launcher dedicato per Qwen4-35B-A3B-Uncensored-Q4_0 con i due profili certificati per Kilo Code.

.PARAMETER Profile
    "Default" (Race-to-Idle: b13171, 100% GPUOpenCL, no MTP) oppure "Quiet" (Thermal-Cap: b13041, 100% HTP0 + MTP).

.PARAMETER DebugReasoning
    Omette --reasoning-budget 0 sul profilo Default per abilitare il thinking su debugging/audit estesi.

.PARAMETER DryRun
    Stampa il comando risolto senza avviare llama-server.exe.
#>

param(
    [ValidateSet("Default", "Quiet")]
    [string]$Profile = "Default",
    [string]$BindHost = "127.0.0.1",
    [int]$Port = 18803,
    [int]$CtxSize = 65536,
    [switch]$DebugReasoning,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$ModelPath = Join-Path $env:USERPROFILE ".cache\geniex\models\bartowski\OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF\Qwen4-35B-A3B-Uncensored-Q4_0.gguf"
if (-not (Test-Path -LiteralPath $ModelPath -PathType Leaf)) {
    throw "Modello non trovato: $ModelPath"
}

if ($Profile -eq "Default") {
    $ServerExe = Join-Path $env:USERPROFILE "llama-cpp\llama-b13171-bin-win-opencl-adreno-arm64\llama-server.exe"
    $ArgsList = @(
        "-m", $ModelPath,
        "--host", $BindHost,
        "--port", "$Port",
        "-dev", "GPUOpenCL",
        "-ngl", "99",
        "-fa", "on",
        "-fit", "off",
        "-ot", "^(per_layer_token_embd|token_embd)\.weight$=CPU",
        "-ctk", "f16",
        "-ctv", "f16",
        "-c", "$CtxSize",
        "-np", "1",
        "--cache-prompt",
        "-b", "4096",
        "-ub", "512",
        "-t", "12",
        "-tb", "12"
    )
    if (-not $DebugReasoning) {
        $ArgsList += @("--reasoning-budget", "0")
    }
} else {
    $ServerExe = Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64\llama-server.exe"
    $ArgsList = @(
        "-m", $ModelPath,
        "--host", $BindHost,
        "--port", "$Port",
        "-dev", "HTP0",
        "-ngl", "99",
        "-fa", "on",
        "-fit", "off",
        "-ot", "^(per_layer_token_embd|token_embd)\.weight$=CPU",
        "-ctk", "f16",
        "-ctv", "f16",
        "-c", "$CtxSize",
        "-np", "1",
        "--cache-prompt",
        "--spec-type", "draft-mtp",
        "--spec-draft-n-max", "2",
        "--poll", "100"
    )
}

if (-not (Test-Path -LiteralPath $ServerExe -PathType Leaf)) {
    throw "Eseguibile llama-server.exe non trovato: $ServerExe"
}

if ($DryRun) {
    Write-Host "Profile : $Profile" -ForegroundColor Cyan
    Write-Host "Exe     : $ServerExe" -ForegroundColor Green
    Write-Host "Args    : $($ArgsList -join ' ')" -ForegroundColor Gray
    exit 0
}

Write-Host "Avvio Qwen4-35B-A3B-Uncensored-Q4_0 [Profile=$Profile, Ctx=$CtxSize] su http://${BindHost}:${Port}" -ForegroundColor Cyan
& $ServerExe @ArgsList
