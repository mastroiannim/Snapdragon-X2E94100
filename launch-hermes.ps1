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

.PARAMETER BinPath
    Directory dei binari llama.cpp ARM64 (default: HEXAGON_BIN_PATH, macro llama-bin di llama-swap.yaml
    o %USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64).

.PARAMETER GenieXDir
    Directory di installazione di Qualcomm GenieX CLI (default: %LOCALAPPDATA%\GenieX CLI).

.PARAMETER SkipSync
    Salta il controllo e l'allineamento automatico del runtime GenieX prima dell'avvio.

.PARAMETER WorkDir
    Cartella di lavoro in cui avviare Hermes Agent (passa `--in <WorkDir>` a hermes.exe).
    Supporta autocompletamento con Tab (directory del filesystem). Se omessa al lancio
    interattivo, si apre il picker di selezione cartella.

.PARAMETER PickWorkDir
    Forza l'apertura del picker per scegliere la cartella di lavoro, anche se -WorkDir
    e' specificato. Picker primario: dialog grafico nativo Windows (FolderBrowserDialog,
    processo STA). Fallback: picker console con navigazione numerica e filtro per prefisso.

.PARAMETER Message
    Esegue una query singola non interattiva con `hermes chat -q <Message>` ed esce.

.PARAMETER NoAutoStart
    Non avvia automaticamente llama-swap.exe se l'endpoint e' offline.

.PARAMETER CheckOnly
    Verifica endpoint, modelli e configurazione senza avviare Hermes.

.PARAMETER ExtraArgs
    Argomenti aggiuntivi passati direttamente a hermes.exe.
#>

[CmdletBinding()]
param(
    [int]$Port = 8080,
    [string]$BindHost = "127.0.0.1",
    [string]$VenvDir = "",
    [string]$SwapConfig = "",
    [string]$BinPath = "",
    [string]$GenieXDir = "",
    [switch]$SkipSync,
    [ArgumentCompleter({
        param($commandName, $parameterName, $wordToComplete, $commandAst, $fakeBoundParameters)
        try {
            $word = ([string]$wordToComplete).Trim().Trim('"').Trim("'")
            $parent = Split-Path -Parent $word -ErrorAction SilentlyContinue
            $leaf = Split-Path -Leaf $word -ErrorAction SilentlyContinue
            if ([string]::IsNullOrEmpty($parent)) { $parent = '.' }
            if (-not (Test-Path -LiteralPath $parent -PathType Container -ErrorAction SilentlyContinue)) { return }
            Get-ChildItem -LiteralPath $parent -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like ([string]$leaf + '*') } |
                ForEach-Object {
                    $completed = Join-Path $parent $_.Name
                    [System.Management.Automation.CompletionResult]::new($completed, $_.Name, 'ProviderContainer', $_.FullName)
                }
        } catch { }
    })]
    [string]$WorkDir = "",
    [string]$Message = "",
    [switch]$PickWorkDir,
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

function Select-WorkingDirectory {
    <#
    .SYNOPSIS
        Picker console interattivo per scegliere la cartella di lavoro di Hermes Agent.
    .DESCRIPTION
        Naviga le sottocartelle con selezione numerica, autocompletamento per prefisso,
        salto a percorso assoluto/relativo e risalita alla cartella padre.
        Invio conferma la cartella corrente; 'q' annulla (ritorna $null).
    #>
    param([string]$StartPath = (Get-Location).Path)

    if (-not (Test-Path -LiteralPath $StartPath -PathType Container)) {
        $StartPath = (Get-Location).Path
    }
    $current = (Resolve-Path -LiteralPath $StartPath).Path

    while ($true) {
        Write-Host ""
        Write-Host "  Cartella: $current" -ForegroundColor Cyan
        $dirs = @(Get-ChildItem -LiteralPath $current -Directory -ErrorAction SilentlyContinue | Sort-Object Name)
        if ($dirs.Count -gt 0) {
            for ($i = 0; $i -lt $dirs.Count; $i++) {
                Write-Host ("    [{0,2}] {1}" -f ($i + 1), $dirs[$i].Name)
            }
        } else {
            Write-Host "    (nessuna sottocartella)" -ForegroundColor DarkGray
        }
        Write-Host "  Invio=usa questa | n.=scendi | nome=filtra/autocomplete | ..=su | percorso=vai | q=annulla" -ForegroundColor DarkGray
        $choice = (Read-Host "  Selezione").Trim()

        if ($choice -eq 'q' -or $choice -eq 'Q') { return $null }
        if ($choice -eq '') { return $current }
        if ($choice -eq '..') {
            $parent = Split-Path -Parent $current
            if ($parent) { $current = $parent }
            continue
        }
        if ($choice -match '^\d+$') {
            $idx = [int]$choice - 1
            if ($idx -ge 0 -and $idx -lt $dirs.Count) { $current = $dirs[$idx].FullName }
            else { Write-Host "  Numero fuori range." -ForegroundColor Yellow }
            continue
        }
        $candidate = if ([System.IO.Path]::IsPathRooted($choice)) { $choice } else { Join-Path $current $choice }
        if (Test-Path -LiteralPath $candidate -PathType Container) {
            $current = (Resolve-Path -LiteralPath $candidate).Path
            continue
        }
        $found = @($dirs | Where-Object { $_.Name -like "$choice*" })
        if ($found.Count -eq 1) { $current = $found[0].FullName; continue }
        if ($found.Count -gt 1) {
            Write-Host "  Corrispondenze:" -ForegroundColor Yellow
            foreach ($m in $found) { Write-Host "    $($m.Name)" }
            continue
        }
        Write-Host "  Nessuna corrispondenza per '$choice'." -ForegroundColor Yellow
    }
}

function Select-WorkingDirectoryGui {
    <#
    .SYNOPSIS
        Picker grafico nativo (FolderBrowserDialog) per scegliere la cartella di lavoro.
    .DESCRIPTION
        Esegue il dialog in un processo PowerShell STA separato (EncodedCommand) e
        ritorna il percorso scelto. Ritorna $null se l'utente annulla; solleva un
        errore se il picker GUI non e' disponibile (per fallback al picker console).
        Exit code del child: 0=OK, 3=annullato, 2=errore GUI.
    #>
    param(
        [string]$StartPath = (Get-Location).Path,
        [scriptblock]$ChildRunner = $null
    )
    if (-not (Test-Path -LiteralPath $StartPath -PathType Container)) {
        $StartPath = (Get-Location).Path
    }
    $startEsc = ((Resolve-Path -LiteralPath $StartPath).Path).Replace("'", "''")
    $dialogCode = @"
`$ErrorActionPreference = 'Stop'
try {
    Add-Type -AssemblyName System.Windows.Forms
    `$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    `$dlg.Description = 'Seleziona la cartella di lavoro per Hermes Agent'
    `$dlg.ShowNewFolderButton = `$true
    `$dlg.SelectedPath = '$startEsc'
    if (`$dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::Out.Write(`$dlg.SelectedPath)
        exit 0
    }
    exit 3
} catch {
    exit 2
}
"@
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($dialogCode))
    if ($ChildRunner) {
        $r = & $ChildRunner $encoded
        $out = $r.Output
        $exit = $r.Exit
    } else {
        $out = & powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -EncodedCommand $encoded
        $exit = $LASTEXITCODE
    }
    if ($exit -eq 0 -and $out) { return ([string]$out).Trim() }
    if ($exit -eq 3) { return $null }
    throw "Picker GUI non disponibile (exit $exit)."
}

function Resolve-SwapLlamaBinDir {
    param(
        [string]$ConfigPath,
        [string]$OverrideBinPath
    )
    if (-not [string]::IsNullOrWhiteSpace($OverrideBinPath)) {
        return $OverrideBinPath.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BIN_PATH)) {
        return $env:HEXAGON_BIN_PATH.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($ConfigPath) -and (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        $yaml = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
        $yaml = [regex]::Replace($yaml, '\$\{env\.([A-Za-z_][A-Za-z0-9_]*)\}', {
            param($m)
            $val = [Environment]::GetEnvironmentVariable($m.Groups[1].Value)
            if ($null -ne $val) { return $val }
            return $m.Value
        })
        $binMatch = [regex]::Match($yaml, '(?m)^\s*"?llama-bin"?\s*:\s*[''"]?([^\r\n''"]+)')
        if ($binMatch.Success) {
            $exePath = $binMatch.Groups[1].Value.Trim()
            $dir = Split-Path -Parent $exePath
            if (-not [string]::IsNullOrWhiteSpace($dir)) { return $dir }
        }
    }
    return (Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64")
}

function Sync-GenieXRuntimeIfNeeded {
    param(
        [string]$WorkspaceDir,
        [string]$ConfigPath,
        [string]$OverrideBinPath,
        [string]$OverrideGenieXDir,
        [switch]$ReadOnly,
        [switch]$BypassSync,
        [bool]$SwapOnline = $false
    )
    if ($BypassSync) {
        Write-Host " * Runtime GenieX:    Controllo saltato (-SkipSync)" -ForegroundColor Yellow
        return
    }
    $syncScript = Join-Path $WorkspaceDir "sync-geniex.ps1"
    if (-not (Test-Path -LiteralPath $syncScript -PathType Leaf)) {
        Write-Host " * Runtime GenieX:    Controllo saltato (sync-geniex.ps1 non presente)" -ForegroundColor Yellow
        return
    }
    $defaultGenieXDir = Join-Path $env:LOCALAPPDATA "GenieX CLI"
    $effectiveGenieXDir = if (-not [string]::IsNullOrWhiteSpace($OverrideGenieXDir)) {
        $OverrideGenieXDir.Trim()
    } else {
        $defaultGenieXDir
    }
    $normDefault = [IO.Path]::GetFullPath($defaultGenieXDir).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $normEffective = [IO.Path]::GetFullPath($effectiveGenieXDir).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $hasGenieX = Test-Path -LiteralPath (Join-Path $effectiveGenieXDir "geniex.exe") -PathType Leaf
    if (-not $hasGenieX -and $normEffective -eq $normDefault) {
        $hasGenieX = $null -ne (Get-Command "geniex.exe" -ErrorAction SilentlyContinue | Select-Object -First 1)
    }
    if (-not $hasGenieX) {
        Write-Host " * Runtime GenieX:    Controllo saltato (GenieX CLI non trovato in $effectiveGenieXDir)" -ForegroundColor Yellow
        return
    }

    $resolvedBinDir = Resolve-SwapLlamaBinDir -ConfigPath $ConfigPath -OverrideBinPath $OverrideBinPath
    $baseArgs = @{
        BinPath   = $resolvedBinDir
        GenieXDir = $effectiveGenieXDir
    }
    $rawCheck = & $syncScript @baseArgs -CheckOnly -Json
    $checkExit = $LASTEXITCODE
    $checkLines = @($rawCheck | ForEach-Object { "$_" })
    $checkText = ($checkLines -join "`n").Trim()
    $lastLine = ($checkLines | Where-Object { $_.Trim() } | Select-Object -Last 1)
    $status = $null
    if ($lastLine) {
        try { $status = $lastLine | ConvertFrom-Json } catch { $status = $null }
    }
    if ($checkExit -ne 0 -or $null -eq $status -or ($status.PSObject.Properties['Error'] -and $status.Error)) {
        $errDetail = if ($status -and $status.PSObject.Properties['Error'] -and $status.Error) {
            [string]$status.Error
        } else {
            $checkText
        }
        if ([string]::IsNullOrWhiteSpace($errDetail)) { $errDetail = "exit $checkExit" }
        throw "Verifica allineamento GenieX fallita: $errDetail"
    }

    $genieCommit = [string]$status.GenieXCommit
    $frontendCommit = if ($status.FrontendCommit) { [string]$status.FrontendCommit } else { "assente" }
    $missingCount = @($status.MissingFiles).Count
    $staleCount = @($status.StaleFiles).Count
    if ([bool]$status.Aligned) {
        Write-Host " * Runtime GenieX:    Allineato (GenieX=$genieCommit, Frontend=$frontendCommit)" -ForegroundColor Green
        return
    }

    $driftDetails = "GenieX=$genieCommit, Frontend=$frontendCommit, mancanti=$missingCount, obsoleti=$staleCount"
    if ($ReadOnly) {
        Write-Host " * Runtime GenieX:    Disallineato ($driftDetails)" -ForegroundColor Yellow
        return
    }
    if ($SwapOnline -and [bool]$status.ServerRunning) {
        Write-Host " * Runtime GenieX:    Disallineato ($driftDetails) - llama-server.exe attivo sotto llama-swap: scarica il modello o riavvia llama-swap (oppure esegui .\sync-geniex.ps1 -Apply)." -ForegroundColor Yellow
        return
    }

    Write-Host " * Runtime GenieX:    Disallineato ($driftDetails) - sincronizzazione in corso..." -ForegroundColor Yellow
    $applyArgs = @{
        BinPath   = $resolvedBinDir
        GenieXDir = $effectiveGenieXDir
        Apply     = $true
    }
    if ($SwapOnline) {
        $applyArgs['NoStopServer'] = $true
    }
    & $syncScript @applyArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Allineamento runtime GenieX fallito (exit $LASTEXITCODE). Usa -SkipSync per avviare con il runtime esistente."
    }
}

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

if ($IsOnline -or $CheckOnly -or -not $NoAutoStart) {
    Sync-GenieXRuntimeIfNeeded -WorkspaceDir $ScriptDir -ConfigPath $SwapConfig -OverrideBinPath $BinPath -OverrideGenieXDir $GenieXDir -ReadOnly:$CheckOnly -BypassSync:$SkipSync -SwapOnline:$IsOnline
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
    $modelsD = Join-Path $env:LOCALAPPDATA "Hexagon\models.d"
    if (Test-Path -LiteralPath $modelsD -PathType Container) {
        $swapArgs += @("--config-dir", "`"$modelsD`"")
    }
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

# Selezione della cartella di lavoro: picker grafico nativo (fallback console) + autocompletamento Tab.
# Si apre automaticamente al lancio interattivo senza -WorkDir; -PickWorkDir lo forza.
# Passare -WorkDir <percorso> (anche ".") bypassa il picker automatico.
$isInteractive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
if ($PickWorkDir -or ([string]::IsNullOrWhiteSpace($WorkDir) -and $isInteractive -and [string]::IsNullOrWhiteSpace($Message))) {
    $startPath = if (-not [string]::IsNullOrWhiteSpace($WorkDir)) { $WorkDir } else { $ScriptDir }
    if (-not (Test-Path -LiteralPath $startPath -PathType Container)) { $startPath = $ScriptDir }
    $pickedDir = $null
    $usedGui = $false
    if ($isInteractive) {
        try {
            $pickedDir = Select-WorkingDirectoryGui -StartPath $startPath
            $usedGui = $true
        } catch {
            Write-Host " * Picker GUI non disponibile: fallback su picker console." -ForegroundColor Yellow
        }
    }
    if (-not $usedGui) {
        $pickedDir = Select-WorkingDirectory -StartPath $startPath
    }
    if ($null -eq $pickedDir) {
        Write-Host " * Selezione cartella annullata: uscita." -ForegroundColor Yellow
        exit 0
    }
    $WorkDir = $pickedDir
    Write-Host " * Cartella di lavoro:    $WorkDir" -ForegroundColor Green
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
