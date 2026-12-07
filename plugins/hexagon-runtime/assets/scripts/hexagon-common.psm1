# Shared PowerShell helpers for Hexagon runtime scripts and launchers.

$script:CachedHardwarePolicy = $null

function Get-HexagonHardwarePolicy {
    param([string]$PolicyPath = "")
    if ($null -ne $script:CachedHardwarePolicy -and [string]::IsNullOrWhiteSpace($PolicyPath)) {
        return $script:CachedHardwarePolicy
    }
    $resolvedPath = if (-not [string]::IsNullOrWhiteSpace($PolicyPath)) {
        $PolicyPath
    } else {
        Join-Path (Split-Path $PSScriptRoot -Parent) 'hardware-policy.json'
    }
    if (Test-Path -LiteralPath $resolvedPath -PathType Leaf) {
        $parsed = Get-Content -LiteralPath $resolvedPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]::IsNullOrWhiteSpace($PolicyPath)) {
            $script:CachedHardwarePolicy = $parsed
        }
        return $parsed
    }
    $fallback = [PSCustomObject]@{
        memoryBandsGb = [PSCustomObject]@{
            denseCompactMax = 6.0
            openclGuardMax  = 13.5
            moeGpuMax       = 22.5
            heavyMoeMax     = 31.0
        }
        primeCpuRange = [PSCustomObject]@{
            minCores = 18
            arch     = 'arm64'
            range    = '6-17'
        }
        quirks = [PSCustomObject]@{
            noHybridSplitArchs    = @('lfm2moe', 'lfm3')
            preTokenizerOverrides = [PSCustomObject]@{ qwen4 = 'tokenizer.ggml.pre=str:qwen35' }
        }
    }
    if ([string]::IsNullOrWhiteSpace($PolicyPath)) {
        $script:CachedHardwarePolicy = $fallback
    }
    return $fallback
}

function Resolve-PrimeCpuAffinity {
    param(
        [string]$RequestedRange = '',
        [string]$RequestedStrict = ''
    )
    $rawRange = if (-not [string]::IsNullOrWhiteSpace($RequestedRange)) {
        $RequestedRange
    } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_RANGE)) {
        $env:HEXAGON_CPU_RANGE
    } else {
        ''
    }
    $range = $rawRange.Trim().ToLowerInvariant()
    if ($range -in @('none', 'off')) {
        return [PSCustomObject]@{ CpuRange = $null; CpuStrict = $null }
    }
    if (-not $range) {
        $policy = Get-HexagonHardwarePolicy
        $minCores = [int]$policy.primeCpuRange.minCores
        $targetArch = [string]$policy.primeCpuRange.arch
        $arch = $env:PROCESSOR_ARCHITECTURE
        $cores = [Environment]::ProcessorCount
        if ($cores -ge $minCores -and $arch -match "(?i)$([regex]::Escape($targetArch))|aarch64") {
            $range = [string]$policy.primeCpuRange.range
        }
    }
    if ($range -and $range -notmatch '^\d+(?:-\d+)?$') {
        throw "Valore CpuRange non valido '$range': atteso 'lo-hi' (es. '6-17'), indice singolo o 'none'."
    }
    $strict = $null
    if ($range) {
        $rawStrict = if (-not [string]::IsNullOrWhiteSpace($RequestedStrict)) {
            $RequestedStrict
        } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_STRICT)) {
            $env:HEXAGON_CPU_STRICT
        } else {
            '1'
        }
        $normStrict = $rawStrict.Trim().ToLowerInvariant()
        if ($normStrict -in @('1', 'true', 'on')) { $strict = '1' }
        elseif ($normStrict -in @('0', 'false', 'off')) { $strict = '0' }
        else { throw "Valore CpuStrict non valido '$rawStrict': atteso 0 o 1." }
    }
    return [PSCustomObject]@{
        CpuRange  = if ($range) { $range } else { $null }
        CpuStrict = $strict
    }
}

function Test-AuxiliaryGguf {
    param([string]$FileName)
    if ([string]::IsNullOrWhiteSpace($FileName)) { return $false }
    if ($FileName -match '(?i)(?:^mmproj|-mmproj)') { return $true }
    if ($FileName -match '-(\d+)-of-(\d+)\.gguf$') {
        return ([int]$Matches[1] -gt 1)
    }
    return $false
}

function Invoke-CliCaptured {
    param(
        [string]$NodePath,
        [string]$ScriptPath,
        [string[]]$CliArgs
    )
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $NodePath $ScriptPath @CliArgs 2>&1 | ForEach-Object { "$_" }
        return @{
            Code  = $LASTEXITCODE
            Lines = @($output)
            Text  = ($output -join "`n")
        }
    } finally {
        $ErrorActionPreference = $prevEAP
    }
}

# Rimuove i path moduli di PowerShell 7 (pwsh) prima di lanciare powershell.exe 5.1,
# evitando lo shadowing di Microsoft.PowerShell.Utility (Get-FileHash) e Security.
function Get-WindowsPowerShellModulePath {
    param([string]$ModulePath)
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

function Format-RuntimeStatusLine {
    param($StatusObj)
    if (-not $StatusObj -or -not $StatusObj.runtime) { return $null }
    $rt = $StatusObj.runtime
    $rtBackend = if ($StatusObj.backend) { [string]$StatusObj.backend } elseif ($rt.backend) { [string]$rt.backend } else { 'geniex-graft' }
    if ($rtBackend -eq 'llamacpp-native') {
        $ok = [bool]$rt.llamaServerInstalled
        return [PSCustomObject]@{
            Text  = " * Runtime llama.cpp: $(if ($ok) { 'Pronto' } else { 'Assente' }) ($($rt.binPath))"
            Color = $(if ($ok) { 'Green' } else { 'Yellow' })
        }
    }
    if ($rtBackend -eq 'geniex-native') {
        $ok = [bool]$rt.endpointReady
        $cliLabel = if ($rt.geniexInstalled) { 'CLI presente' } else { 'CLI assente' }
        $epLabel = if ($ok) { 'endpoint pronto' } else { 'endpoint non pronto' }
        return [PSCustomObject]@{
            Text  = " * Runtime GenieX:    Backend geniex-native ($cliLabel, $epLabel)"
            Color = $(if ($ok) { 'Green' } else { 'Yellow' })
        }
    }
    $aligned = [bool]$rt.commitAligned
    $filesOk = if ($null -ne $rt.allFilesAligned) { [bool]$rt.allFilesAligned } else { $true }
    $ok = $aligned -and $filesOk
    $sigPart = if ($rt.catalogSignature) { ", firma=$($rt.catalogSignature)" } else { '' }
    return [PSCustomObject]@{
        Text  = " * Runtime GenieX:    $(if ($ok) { 'Allineato' } else { 'Disallineato' }) (GenieX=$($rt.geniexHash), llama=$($rt.llamaCommit)$sigPart)"
        Color = $(if ($ok) { 'Green' } else { 'Yellow' })
    }
}

Export-ModuleMember -Function @(
    'Get-HexagonHardwarePolicy',
    'Resolve-PrimeCpuAffinity',
    'Test-AuxiliaryGguf',
    'Invoke-CliCaptured',
    'Get-WindowsPowerShellModulePath',
    'Format-RuntimeStatusLine'
)
