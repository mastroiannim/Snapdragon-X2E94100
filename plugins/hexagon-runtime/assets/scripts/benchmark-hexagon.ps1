param(
    [string]$BinPath = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BIN_PATH)) { $env:HEXAGON_BIN_PATH.Trim() } else { Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64" }),
    [string]$ModelsDir = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_MODELS_DIR)) { $env:HEXAGON_MODELS_DIR.Trim() } else { Join-Path $env:USERPROFILE ".cache\geniex\models" }),
    [string[]]$Models = @(),
    [string]$Device = "",
    [string]$TensorSplit = "",
    [string]$OverrideKv = "",
    [ValidateSet("", "auto", "none", "mmap", "mlock", "mmap+mlock", "dio")]
    [string]$LoadMode = "",
    [int]$Poll = -1,
    [string]$CpuRange = "",
    [string]$CpuStrict = "",
    [int]$GpuLayers = -1,
    [int]$NCpuMoe = -1,
    [switch]$NoRepack,
    [switch]$UseBatchedBench,
    [int]$Depth = 0,
    [int]$Repetitions = 5,
    [int]$Threads = 12,
    [string]$ReportPath = (Join-Path $PSScriptRoot "BENCHMARK_AUTO.md"),
    [string]$LogDir = $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Hexagon\logs" } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE "AppData\Local\Hexagon\logs" } else { Join-Path ([IO.Path]::GetTempPath()) "Hexagon\logs" }),
    [switch]$SkipReportWrite
)

$ErrorActionPreference = "Stop"
if ($Depth -lt 0) {
    throw "Valore -Depth non valido: '$Depth' (atteso intero >= 0)."
}
if ($Poll -lt -1 -or $Poll -gt 100) {
    throw "Valore -Poll non valido: '$Poll' (atteso -1 oppure 0..100)."
}
function Resolve-LoadMode([string]$RequestedLoadMode) {
    $raw = if (-not [string]::IsNullOrWhiteSpace($RequestedLoadMode)) {
        $RequestedLoadMode
    } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_LOAD_MODE)) {
        $env:HEXAGON_LOAD_MODE
    } else {
        "mmap"
    }
    $clean = $raw.Trim().ToLowerInvariant()
    if ($clean -notin @("auto", "none", "mmap", "mlock", "mmap+mlock", "dio")) {
        throw "Valore -LoadMode non valido: '$raw' (atteso auto|none|mmap|mlock|mmap+mlock|dio)."
    }
    return $clean
}
$resolvedLoadMode = Resolve-LoadMode $LoadMode

function Resolve-BenchmarkPrimeCpuAffinity([string]$RequestedRange, [string]$RequestedStrict) {
    $rawRange = if (-not [string]::IsNullOrWhiteSpace($RequestedRange)) {
        $RequestedRange
    } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_RANGE)) {
        $env:HEXAGON_CPU_RANGE
    } else {
        ""
    }
    $cleanRange = $rawRange.Trim().ToLowerInvariant()
    if ($cleanRange -in @("none", "off")) {
        return [PSCustomObject]@{ CpuRange = ""; CpuStrict = "" }
    }
    if (-not $cleanRange) {
        $arch = $env:PROCESSOR_ARCHITECTURE
        $cores = [Environment]::ProcessorCount
        if ($cores -ge 18 -and $arch -match '(?i)arm64|aarch64') {
            $cleanRange = "6-17"
        }
    }
    $rawStrict = if (-not [string]::IsNullOrWhiteSpace($RequestedStrict)) {
        $RequestedStrict
    } elseif (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_STRICT)) {
        $env:HEXAGON_CPU_STRICT
    } else {
        ""
    }
    $cleanStrict = if ($cleanRange) {
        $normStrict = if ($rawStrict) { $rawStrict.Trim().ToLowerInvariant() } else { "1" }
        if ($normStrict -in @("1", "true", "on")) { "1" }
        elseif ($normStrict -in @("0", "false", "off")) { "0" }
        else { throw "Valore -CpuStrict non valido '$rawStrict': atteso 0 o 1." }
    } else { "" }
    return [PSCustomObject]@{
        CpuRange  = $cleanRange
        CpuStrict = $cleanStrict
    }
}
$resolvedBenchAffinity = Resolve-BenchmarkPrimeCpuAffinity $CpuRange $CpuStrict
$EffectiveCpuRange = $resolvedBenchAffinity.CpuRange
$EffectiveCpuStrict = $resolvedBenchAffinity.CpuStrict

$env:ADSP_LIBRARY_PATH = $BinPath
if (-not $env:GGML_HEXAGON_OPBATCH) {
    $env:GGML_HEXAGON_OPBATCH = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_OPBATCH)) { $env:HEXAGON_OPBATCH.Trim() } else { "512" }
}
if (-not $env:GGML_HEXAGON_VTCM_SIZE) {
    $env:GGML_HEXAGON_VTCM_SIZE = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_VTCM_SIZE)) { $env:HEXAGON_VTCM_SIZE.Trim() } else { "8M" }
}
$benchExe = Join-Path $BinPath "llama-bench.exe"
$batchedExe = Join-Path $BinPath "llama-batched-bench.exe"

if (-not $OverrideKv -and -not $UseBatchedBench -and -not (Test-Path $benchExe)) {
    throw "Impossibile trovare '$benchExe'. Esegui prima sync-geniex.ps1."
}
if (($OverrideKv -or $UseBatchedBench) -and -not (Test-Path $batchedExe)) {
    throw "Impossibile trovare '$batchedExe'. Esegui prima sync-geniex.ps1."
}

# Protezione rigorosa contro esecuzioni parallele di benchmark che saturano la memoria di sistema (99% RAM)
$existingBench = Get-Process -Name "llama-bench", "llama-batched-bench" -ErrorAction SilentlyContinue
if ($existingBench) {
    throw "Un'altra istanza di benchmark (llama-bench/llama-batched-bench) e' gia' in esecuzione (PID $($existingBench.Id -join ', ')). I benchmark paralleli sono bloccati per prevenire la saturazione della memoria."
}
$script:ModelOverrideKvCache = @{}

function Get-RailSnapshot {
    $raw = Get-CimInstance Win32_PerfRawData_PowerMeterCounter_EnergyMeter -ErrorAction SilentlyContinue
    $map = @{}
    if ($raw) {
        foreach ($r in $raw) {
            $map[$r.Name] = @{ Energy = [double]$r.Energy; Time = [double]$r.Time }
        }
    }
    return $map
}

function Get-RailDeltaWatts($s0, $s1, $dtSec) {
    $res = @{}
    foreach ($k in $s0.Keys) {
        if ($s1.ContainsKey($k)) {
            $dE_pWh = $s1[$k].Energy - $s0[$k].Energy
            $joules = $dE_pWh * 3.6e-9
            $watts = if ($dtSec -gt 0) { $joules / $dtSec } else { 0 }
            $res[$k] = [math]::Round($watts, 2)
        }
    }
    return $res
}

function Get-ValidatedBenchResult {
    param(
        [string]$JsonText,
        [string]$DevArgs,
        [int]$PromptTokens,
        [int]$GenTokens,
        [int]$Depth = 0
    )

    $trimmedJson = if ($null -eq $JsonText) { "" } else { $JsonText.Trim() }
    # llama-bench (es. build 93cf736a8 con backend Hexagon/OpenCL) puo' terminare con exit 0 omettendo la ']' finale su stdout.
    if ($trimmedJson.StartsWith("[") -and $trimmedJson.EndsWith("}")) {
        $trimmedJson += "`n]"
    }
    $parsed = $trimmedJson | ConvertFrom-Json -ErrorAction Stop
    $rows = @($parsed)
    if ($rows.Count -ne 1) {
        throw "Atteso un solo risultato llama-bench, ricevuti $($rows.Count)."
    }
    $row = $rows[0]
    foreach ($field in @('devices', 'split_mode', 'n_prompt', 'n_gen', 'n_depth', 'avg_ts', 'stddev_ts')) {
        if ($null -eq $row.$field) { throw "Campo JSON mancante: $field." }
    }
    $deviceMatch = [regex]::Match($DevArgs, '(?:^|\s)-dev\s+(\S+)')
    if (-not $deviceMatch.Success -or $row.devices -cne $deviceMatch.Groups[1].Value) {
        throw "Device JSON '$($row.devices)' diverso dal profilo richiesto '$DevArgs'."
    }
    if ($row.split_mode -cne 'layer' -or $row.n_prompt -ne $PromptTokens -or
        $row.n_gen -ne $GenTokens -or $row.n_depth -ne $Depth) {
        throw "Split-mode o dimensioni della prova JSON diversi da quelli richiesti."
    }
    $splitMatch = [regex]::Match($DevArgs, '(?:^|\s)-ts\s+(\S+)')
    if ($splitMatch.Success) {
        $expectedSplit = @($splitMatch.Groups[1].Value -split '/')
        $actualSplit = @(([string]$row.tensor_split) -split '/')
        if ($actualSplit.Count -ne $expectedSplit.Count) { throw "Numero di pesi tensor-split inatteso." }
        for ($i = 0; $i -lt $expectedSplit.Count; $i++) {
            $expected = [double]::Parse($expectedSplit[$i], [Globalization.CultureInfo]::InvariantCulture)
            $actual = [double]::Parse($actualSplit[$i], [Globalization.CultureInfo]::InvariantCulture)
            if ([double]::IsNaN($actual) -or [double]::IsInfinity($actual) -or
                [math]::Abs($actual - $expected) -gt 0.000001) {
                throw "Pesi tensor-split JSON diversi dal profilo richiesto."
            }
        }
    }
    $speed = [double]$row.avg_ts
    $spread = [double]$row.stddev_ts
    if ($speed -le 0 -or [double]::IsNaN($speed) -or [double]::IsInfinity($speed) -or
        $spread -lt 0 -or [double]::IsNaN($spread) -or [double]::IsInfinity($spread)) {
        throw "Throughput o dispersione JSON non validi."
    }
    return $row
}

function Get-FallbackOverrideKvFromStderr([string]$StderrText) {
    if ([string]::IsNullOrWhiteSpace($StderrText)) { return $null }
    $preMatch = [regex]::Match($StderrText, "unknown pre-tokenizer type:\s*'([^']+)'", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $preMatch.Success) { return $null }
    $unknownPre = $preMatch.Groups[1].Value.Trim().ToLowerInvariant()
    $knownPreOverrides = @{
        "qwen4" = "tokenizer.ggml.pre=str:qwen35"
    }
    if ($knownPreOverrides.ContainsKey($unknownPre)) {
        return $knownPreOverrides[$unknownPre]
    }
    return $null
}

function Convert-CpuRangeToHexMask([string]$Range) {
    if ([string]::IsNullOrWhiteSpace($Range)) { return "" }
    $clean = $Range.Trim().ToLowerInvariant()
    if ($clean -in @("none", "off")) { return "" }
    if ($clean -notmatch '^(\d+)(?:-(\d+))?$') {
        throw "Formato -CpuRange non valido '$Range': atteso 'lo-hi' (es. '6-17'), indice singolo o 'none'."
    }
    $lo = [int]$Matches[1]
    $hi = if ($Matches[2]) { [int]$Matches[2] } else { $lo }
    if ($lo -gt $hi -or $hi -ge 64) {
        throw "Range CPU fuori limiti (0..63): '$Range'."
    }
    [uint64]$mask = 0
    for ($i = $lo; $i -le $hi; $i++) {
        $mask = $mask -bor ([uint64]1 -shl $i)
    }
    return ("0x{0:x}" -f $mask)
}

function ConvertTo-BatchedBenchArgList {
    param(
        [string]$FullModelPath,
        [int]$PromptTokens,
        [int]$GenTokens,
        [int]$Depth = 0,
        [int]$Repetitions = 1,
        [string]$DevArgs = "",
        [string]$LoadModeResolved = "mmap",
        [int]$PollValue = -1,
        [int]$ThreadCount = 12,
        [string]$EffectiveOverrideKv = "",
        [string]$CpuRangeValue = "",
        [string]$CpuStrictValue = "",
        [int]$GpuLayersValue = -1,
        [int]$NCpuMoeValue = -1,
        [switch]$NoRepackFlag
    )

    $reps = [Math]::Max(1, $Repetitions)
    $ctxSize = if ($Depth -gt 0) {
        [Math]::Max(2048, $Depth + $PromptTokens + $GenTokens + 512)
    } else {
        2048
    }

    if ($PromptTokens -gt 0) {
        $nppVal = (@(1..$reps | ForEach-Object { [string]$PromptTokens }) -join ',')
        $ntgVal = if ($GenTokens -gt 0) { (@(1..$reps | ForEach-Object { [string]$GenTokens }) -join ',') } else { "0" }
        $expectedNpp = $PromptTokens
        $expectedTg = $GenTokens
    } else {
        $nppVal = [string]$Depth
        $ntgVal = (@(1..$reps | ForEach-Object { [string]$GenTokens }) -join ',')
        $expectedNpp = $Depth
        $expectedTg = $GenTokens
    }

    $devMatch = [regex]::Match($DevArgs, '(?:^|\s)-dev\s+(\S+)')
    $isNoneDevice = $devMatch.Success -and ($devMatch.Groups[1].Value.Trim().ToLowerInvariant() -eq "none")
    $nglMatch = [regex]::Match($DevArgs, '(?:^|\s)(?:-ngl|--n-gpu-layers)\s+(\d+)')
    $effectiveNgl = if ($GpuLayersValue -ge 0) {
        $GpuLayersValue
    } elseif ($nglMatch.Success) {
        [int]$nglMatch.Groups[1].Value
    } elseif ($isNoneDevice) {
        0
    } else {
        999
    }

    $parts = New-Object 'System.Collections.Generic.List[string]'
    $parts.Add("-m `"$FullModelPath`"")
    $parts.Add("-ngl $effectiveNgl -fa on -c $ctxSize -b 4096 -ub 512 -t $ThreadCount")
    if ($LoadModeResolved) {
        $parts.Add("-lm $LoadModeResolved")
    }
    if ($NoRepackFlag -or ($DevArgs -match '(?:^|\s)(?:-nr|--no-repack)(?:\s|$)')) {
        $parts.Add("-nr")
    }
    $effCpuRange = if (-not [string]::IsNullOrWhiteSpace($CpuRangeValue) -and $CpuRangeValue.Trim().ToLowerInvariant() -notin @("none", "off")) {
        $CpuRangeValue.Trim()
    } else {
        $crMatch = [regex]::Match($DevArgs, '(?:^|\s)(?:-Cr|--cpu-range)\s+(\S+)')
        if ($crMatch.Success) { $crMatch.Groups[1].Value.Trim() } else { "" }
    }
    if ($effCpuRange) {
        $parts.Add("-Cr $effCpuRange -Crb $effCpuRange")
        $effStrict = if (-not [string]::IsNullOrWhiteSpace($CpuStrictValue)) {
            $CpuStrictValue.Trim()
        } else {
            $csMatch = [regex]::Match($DevArgs, '(?:^|\s)--cpu-strict\s+(\d+)')
            if ($csMatch.Success) { $csMatch.Groups[1].Value.Trim() } else { "1" }
        }
        $parts.Add("--cpu-strict $effStrict --cpu-strict-batch $effStrict")
    }
    if ($devMatch.Success) {
        $bbDev = ($devMatch.Groups[1].Value -replace '/', ',')
        $parts.Add("-dev $bbDev")
    }
    $splitMatch = [regex]::Match($DevArgs, '(?:^|\s)-ts\s+(\S+)')
    if ($splitMatch.Success) {
        $bbSplit = ($splitMatch.Groups[1].Value -replace '/', ',')
        $parts.Add("-ts $bbSplit")
    }
    $ncmoeMatch = [regex]::Match($DevArgs, '(?:^|\s)(?:-ncmoe|--n-cpu-moe)\s+(\d+)')
    $effectiveNcmoe = if ($NCpuMoeValue -ge 0) {
        $NCpuMoeValue
    } elseif ($ncmoeMatch.Success) {
        [int]$ncmoeMatch.Groups[1].Value
    } else {
        -1
    }
    if ($effectiveNcmoe -ge 0) {
        $parts.Add("-ncmoe $effectiveNcmoe")
    }
    if (-not [string]::IsNullOrWhiteSpace($EffectiveOverrideKv)) {
        $parts.Add("--override-kv `"$EffectiveOverrideKv`"")
    }
    if ($PollValue -ge 0) {
        $parts.Add("--poll $PollValue")
    }
    $parts.Add("-npl 1 -npp $nppVal -ntg $ntgVal -v --output-format jsonl")

    return [PSCustomObject]@{
        ArgString    = ($parts -join ' ')
        ExpectedNpp  = $expectedNpp
        ExpectedNtg  = $expectedTg
        ExpectedReps = $reps
    }
}

function Get-ValidatedBatchedBenchResult {
    param(
        [string]$JsonlText,
        [int]$ExpectedNpp,
        [int]$ExpectedNtg,
        [int]$ExpectedReps = 1,
        [bool]$MeasureGen = $false
    )

    $rawText = if ($null -eq $JsonlText) { "" } else { $JsonlText }
    $matching = New-Object 'System.Collections.Generic.List[object]'
    foreach ($line in ($rawText -split "\r?\n")) {
        $trimmed = $line.Trim()
        if (-not ($trimmed.StartsWith("{") -and $trimmed.EndsWith("}"))) { continue }
        # llama-batched-bench emette "speed_tg": nan quando tg == 0: normalizza in null per ConvertFrom-Json.
        $sanitized = [regex]::Replace($trimmed, '(:\s*)(?:-?nan|-?inf(?:inity)?)(?=\s*[,}])', '${1}null', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        $obj = $sanitized | ConvertFrom-Json -ErrorAction Stop
        if ($null -eq $obj.pp -or $null -eq $obj.tg) { continue }
        if ([int]$obj.pp -eq $ExpectedNpp -and [int]$obj.tg -eq $ExpectedNtg) {
            $matching.Add($obj)
        }
    }

    if ($matching.Count -ne $ExpectedReps) {
        throw "Attesi $ExpectedReps risultati JSONL (pp=$ExpectedNpp, tg=$ExpectedNtg), ricevuti $($matching.Count)."
    }

    $speeds = New-Object 'System.Collections.Generic.List[double]'
    $durationsNs = New-Object 'System.Collections.Generic.List[double]'
    foreach ($row in $matching) {
        $speedField = if ($MeasureGen) { 'speed_tg' } else { 'speed_pp' }
        $timeField = if ($MeasureGen) { 't_tg' } else { 't_pp' }
        $rawSpeed = $row.$speedField
        if ($null -eq $rawSpeed) {
            throw "Campo JSONL mancante o non finito: $speedField."
        }
        $sp = [double]$rawSpeed
        if ($sp -le 0 -or [double]::IsNaN($sp) -or [double]::IsInfinity($sp)) {
            throw "Throughput JSONL non valido per ${speedField}: $sp."
        }
        $speeds.Add($sp)
        if ($null -ne $row.$timeField) {
            $tSec = [double]$row.$timeField
            if ($tSec -gt 0 -and -not [double]::IsNaN($tSec) -and -not [double]::IsInfinity($tSec)) {
                $durationsNs.Add($tSec * 1e9)
            }
        }
    }

    $sum = 0.0
    foreach ($s in $speeds) { $sum += $s }
    $avgTs = $sum / $speeds.Count

    $stddevTs = 0.0
    if ($speeds.Count -gt 1) {
        $sqSum = 0.0
        foreach ($s in $speeds) {
            $diff = $s - $avgTs
            $sqSum += ($diff * $diff)
        }
        $stddevTs = [math]::Sqrt($sqSum / ($speeds.Count - 1))
    }

    $avgNs = $null
    if ($durationsNs.Count -gt 0) {
        $nsSum = 0.0
        foreach ($ns in $durationsNs) { $nsSum += $ns }
        $avgNs = $nsSum / $durationsNs.Count
    }

    return [PSCustomObject]@{
        avg_ts     = $avgTs
        stddev_ts  = $stddevTs
        avg_ns     = $avgNs
        samples_ns = @($durationsNs)
    }
}

function Invoke-CapturedProcessWithPmic {
    param(
        [string]$ExecutablePath,
        [string]$ArgumentList,
        [string]$OutFile,
        [string]$ErrFile
    )

    $samples = @()
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $prevSnap = Get-RailSnapshot
    $prevTime = $sw.Elapsed.TotalSeconds

    $proc = $null
    try {
        $proc = Start-Process -FilePath $ExecutablePath -ArgumentList $ArgumentList -WorkingDirectory $BinPath -NoNewWindow -PassThru -RedirectStandardOutput $OutFile -RedirectStandardError $ErrFile
        # In Windows PowerShell 5.1, Start-Process -PassThru senza -Wait rilascia ExitCode ($null) se .Handle non e' letto prima dell'uscita.
        if ($proc -and $proc.PSObject.Properties['Handle']) {
            try { $null = $proc.Handle } catch {}
        }

        while (-not $proc.HasExited) {
            Start-Sleep -Milliseconds 300
            $nowTime = $sw.Elapsed.TotalSeconds
            $nowSnap = Get-RailSnapshot
            $dt = $nowTime - $prevTime
            if ($dt -ge 0.2 -and $nowSnap.Count -gt 0) {
                $w = Get-RailDeltaWatts $prevSnap $nowSnap $dt
                $npuG = ($w["NPU"] + $w["GPU"])
                $cpuW = [math]::Round(($w["CPU_CLUSTER_0"] + $w["CPU_CLUSTER_1"] + $w["CPU_CLUSTER_2"]), 2)
                $samples += [PSCustomObject]@{
                    T        = [math]::Round($nowTime, 2)
                    NPU      = $w["NPU"]
                    GPU      = $w["GPU"]
                    CPU      = $cpuW
                    MEM      = $w["MEMORY"]
                    INFRA    = $w["INFRA"]
                    SOC      = $w["SOC"]
                    SYS      = $w["SYSTEM"]
                    AccelSum = $npuG
                }
                $prevSnap = $nowSnap
                $prevTime = $nowTime
            }
        }
        $proc.WaitForExit()
        $wallMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
    } finally {
        if ($proc -and -not $proc.HasExited) {
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Milliseconds 100

    return [PSCustomObject]@{
        ExitCode = $proc.ExitCode
        WallMs   = $wallMs
        Samples  = @($samples)
    }
}

function Normalize-BackendLabel([string]$Raw) {
    $clean = $Raw.Trim()
    $upper = $clean.ToUpperInvariant()
    if ($upper.StartsWith("HTP")) { return $upper }
    if ($upper -eq "OPENCL" -or $upper -eq "GPUOPENCL") { return "GPUOpenCL" }
    if ($upper.StartsWith("CPU")) { return "CPU" }
    return $clean
}

function Parse-LlamaBenchStderr([string]$StderrText, [double]$BenchWallMs, $EvalTotalMs, [string]$SourceName) {
    $layersByDevice = [ordered]@{}
    $seenLayers = New-Object 'System.Collections.Generic.HashSet[int]'
    $modelBuffers = [ordered]@{}
    $kvBuffers = [ordered]@{}
    $computeBuffers = [ordered]@{}
    $layersOffloaded = $null
    $layersTotal = $null
    $htpArch = $null
    $dma64 = $null
    $loadTimeMs = $null

    foreach ($line in ($StderrText -split "\r?\n")) {
        $t = $line.Trim()
        if (-not $t) { continue }

        if ($t -match 'Hexagon backend.*?arch=([A-Za-z0-9._-]+)') {
            $htpArch = $Matches[1]
            $dma64 = ($t -match 'dma64=1')
        } elseif ($t -match 'ggml-hex:\s*Hexagon Arch version\s+([A-Za-z0-9._-]+)(?:,\s*DMA64\s+(enabled|disabled))?') {
            $htpArch = $Matches[1]
            if ($Matches[2]) {
                $dma64 = ($Matches[2] -ieq 'enabled')
            }
        }
        if ($t -match 'layer\s+(\d+)\s+assigned to device\s+([A-Za-z0-9_-]+)') {
            $idx = [int]$Matches[1]
            if ($seenLayers.Add($idx)) {
                $dev = Normalize-BackendLabel $Matches[2]
                $prev = if ($layersByDevice.Contains($dev)) { [int]$layersByDevice[$dev] } else { 0 }
                $layersByDevice[$dev] = $prev + 1
            }
            continue
        }
        if ($t -match 'load_tensors:\s+offloaded\s+(\d+)/(\d+)\s+layers') {
            $layersOffloaded = [int]$Matches[1]
            $layersTotal = [int]$Matches[2]
            continue
        }
        if ($t -match 'load_tensors:\s+([A-Za-z0-9_-]+)\s+model buffer size\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*MiB') {
            $dev = Normalize-BackendLabel $Matches[1]
            $val = [double]::Parse($Matches[2], [Globalization.CultureInfo]::InvariantCulture)
            $prev = if ($modelBuffers.Contains($dev)) { [double]$modelBuffers[$dev] } else { 0.0 }
            $modelBuffers[$dev] = [math]::Round(($prev + $val), 2)
            continue
        }
        if ($t -match 'llama_kv_cache:\s+([A-Za-z0-9_-]+)\s+KV buffer size\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*MiB') {
            $dev = Normalize-BackendLabel $Matches[1]
            $val = [double]::Parse($Matches[2], [Globalization.CultureInfo]::InvariantCulture)
            if (-not $kvBuffers.Contains($dev) -or $val -gt [double]$kvBuffers[$dev]) {
                $kvBuffers[$dev] = [math]::Round($val, 2)
            }
            continue
        }
        if ($t -match 'sched_reserve:\s+([A-Za-z0-9_-]+)\s+compute buffer size\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*MiB') {
            $dev = Normalize-BackendLabel $Matches[1]
            $val = [double]::Parse($Matches[2], [Globalization.CultureInfo]::InvariantCulture)
            if (-not $computeBuffers.Contains($dev) -or $val -gt [double]$computeBuffers[$dev]) {
                $computeBuffers[$dev] = [math]::Round($val, 2)
            }
            continue
        }
        if ($t -match 'load time\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*ms') {
            $loadTimeMs = [math]::Round([double]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture), 2)
        }
    }

    if ($null -eq $layersTotal -and $layersByDevice.Count -gt 0) {
        $sumAll = 0
        $cpuCount = if ($layersByDevice.Contains("CPU")) { [int]$layersByDevice["CPU"] } else { 0 }
        foreach ($v in $layersByDevice.Values) { $sumAll += [int]$v }
        $layersTotal = $sumAll
        $layersOffloaded = $sumAll - $cpuCount
    }

    $offloadPercent = if ($null -ne $layersTotal -and $layersTotal -gt 0 -and $null -ne $layersOffloaded) {
        [math]::Round(($layersOffloaded * 100.0) / $layersTotal, 2)
    } else { $null }

    $cpuCountVal = if ($layersByDevice.Contains("CPU")) { [int]$layersByDevice["CPU"] } else { 0 }
    $hasHtpHostBuffer = $false
    foreach ($bufKey in $modelBuffers.Keys) {
        if ($bufKey -imatch '^HTP\d+-HOST$') {
            $hasHtpHostBuffer = $true
            break
        }
    }
    $cpuModelMiB = if ($modelBuffers.Contains("CPU")) { [double]$modelBuffers["CPU"] } else { 0.0 }
    $hasCpuTensorSpill = $hasHtpHostBuffer -and ($cpuModelMiB -gt 0.0)
    $cpuSpillMiB = if ($hasCpuTensorSpill) { [math]::Round($cpuModelMiB, 2) } else { $null }

    $totalModelMiB = 0.0
    foreach ($val in $modelBuffers.Values) { $totalModelMiB += [double]$val }
    $accelModelMiB = [math]::Max(0.0, $totalModelMiB - $cpuModelMiB)
    $cpuOnlyModelBuffer = ($totalModelMiB -gt 0.0) -and ($cpuModelMiB -gt 0.0) -and ($accelModelMiB -eq 0.0)
    $cpuOnlyComputeBuffer = $computeBuffers.Contains("CPU") -and ($computeBuffers.Count -eq 1)

    $cpuFallback = ($cpuCountVal -gt 0) -or
        ($null -ne $layersTotal -and $layersTotal -gt 0 -and $null -ne $layersOffloaded -and $layersOffloaded -lt $layersTotal) -or
        $hasCpuTensorSpill -or
        $cpuOnlyModelBuffer -or
        $cpuOnlyComputeBuffer

    $warmUpMs = if ($null -ne $loadTimeMs) {
        $loadTimeMs
    } elseif ($null -ne $EvalTotalMs -and $BenchWallMs -gt $EvalTotalMs) {
        [math]::Round([math]::Max(0.0, $BenchWallMs - [double]$EvalTotalMs), 2)
    } else {
        $null
    }

    $hasOffload = ($layersByDevice.Count -gt 0) -or ($null -ne $layersOffloaded) -or ($modelBuffers.Count -gt 0) -or ($null -ne $htpArch)
    $offloadObj = if ($hasOffload) {
        [ordered]@{
            layersOffloaded   = $layersOffloaded
            layersTotal       = $layersTotal
            offloadPercent    = $offloadPercent
            layersByDevice    = $layersByDevice
            modelBuffersMiB   = $modelBuffers
            kvBuffersMiB      = $kvBuffers
            computeBuffersMiB = $computeBuffers
            cpuFallback       = $cpuFallback
            cpuSpillMiB       = $cpuSpillMiB
            htpArch           = $htpArch
            dma64             = $dma64
            source            = $SourceName
        }
    } else { $null }

    return [PSCustomObject]@{
        LoadTimeMs = $loadTimeMs
        WarmUpMs   = $warmUpMs
        Offload    = $offloadObj
    }
}

function Test-BenchmarkAuxiliaryGguf([string]$FileName) {
    if ($FileName -match '(?i)(?:^mmproj|-mmproj)') { return $true }
    if ($FileName -match '-(\d+)-of-(\d+)\.gguf$') {
        return ([int]$Matches[1] -gt 1)
    }
    return $false
}

function Get-DiscoveredBenchmarkModels([string]$Directory) {
    if ([string]::IsNullOrWhiteSpace($Directory) -or -not (Test-Path -LiteralPath $Directory -PathType Container)) {
        return @()
    }
    $rootFull = [IO.Path]::GetFullPath($Directory)
    $rootPrefix = $rootFull.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    $seenNames = @{}
    $discovered = New-Object 'System.Collections.Generic.List[string]'
    $files = @(Get-ChildItem -LiteralPath $rootFull -Filter "*.gguf" -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { -not (Test-BenchmarkAuxiliaryGguf $_.Name) } |
        Sort-Object @{ Expression = { $_.DirectoryName -ne $rootFull } }, FullName)
    foreach ($file in $files) {
        $key = $file.Name.ToLowerInvariant()
        if ($seenNames.ContainsKey($key)) { continue }
        $seenNames[$key] = $true
        $full = [IO.Path]::GetFullPath($file.FullName)
        if ($full.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $discovered.Add($full.Substring($rootPrefix.Length))
        } else {
            $discovered.Add($file.Name)
        }
    }
    return @($discovered.ToArray())
}

function Resolve-ModelPath([string]$ModelRef) {
    if ([string]::IsNullOrWhiteSpace($ModelRef)) { return $null }
    if (-not (Test-Path -LiteralPath $ModelsDir -PathType Container)) { return $null }

    $modelsRootFull = [IO.Path]::GetFullPath($ModelsDir)
    $sep = [IO.Path]::DirectorySeparatorChar
    $modelsPrefix = $modelsRootFull.TrimEnd('\', '/') + $sep

    $candidate = if ([IO.Path]::IsPathRooted($ModelRef)) {
        [IO.Path]::GetFullPath($ModelRef)
    } else {
        [IO.Path]::GetFullPath((Join-Path $modelsRootFull $ModelRef))
    }

    if (-not $candidate.StartsWith($modelsPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        return $null
    }

    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        $leaf = [IO.Path]::GetFileName($candidate)
        if (Test-BenchmarkAuxiliaryGguf $leaf) { return $null }
        return $candidate
    }

    if (-not ($ModelRef -match '[\\/]')) {
        $found = Get-ChildItem -LiteralPath $modelsRootFull -Filter $ModelRef -File -Recurse -ErrorAction SilentlyContinue |
            Where-Object { -not (Test-BenchmarkAuxiliaryGguf $_.Name) } |
            Select-Object -First 1
        if ($found) {
            return $found.FullName
        }
    }

    return $null
}

function Invoke-BenchWithPower {
    param(
        [string]$ModelFile,
        [string]$ProfileName,
        [string]$DevArgs,
        [int]$PromptTokens,
        [int]$GenTokens,
        [int]$Depth = 0,
        [int]$ProfilePoll = -1,
        [int]$ProfileGpuLayers = -1
    )

    if ($Depth -lt 0) {
        throw "Valore -Depth non valido: '$Depth' (atteso intero >= 0)."
    }

    $fullModelPath = Resolve-ModelPath -ModelRef $ModelFile
    if (-not $fullModelPath) {
        Write-Host "[!] Modello non trovato o non valido in ${ModelsDir}: $ModelFile (salto)" -ForegroundColor Yellow
        return $null
    }

    $testType = if ($PromptTokens -gt 0 -and $GenTokens -eq 0) { "pp$PromptTokens" }
                elseif ($GenTokens -gt 0 -and $PromptTokens -eq 0) { "tg$GenTokens" }
                else { "pp${PromptTokens}+tg${GenTokens}" }
    if ($Depth -gt 0) { $testType += "@d$Depth" }

    $logDir = $LogDir
    New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    $runId = (Get-Date -Format "yyyyMMddHHmmssfff") + "_" + [guid]::NewGuid().ToString("N")
    $outFile = Join-Path $logDir ($runId + "_stdout.json")
    $errFile = Join-Path $logDir ($runId + "_stderr.txt")

    if (-not $script:ModelOverrideKvCache) { $script:ModelOverrideKvCache = @{} }
    $effectiveOverrideKv = if (-not [string]::IsNullOrWhiteSpace($OverrideKv)) {
        $OverrideKv.Trim()
    } elseif ($script:ModelOverrideKvCache.ContainsKey($fullModelPath)) {
        $script:ModelOverrideKvCache[$fullModelPath]
    } else {
        ""
    }
    $useBatchedForRun = $UseBatchedBench -or (-not [string]::IsNullOrWhiteSpace($effectiveOverrideKv))

    $activeErrFile = $errFile
    $activeOutFile = $outFile
    $benchWallMs = 0.0
    $samples = @()
    $result = $null

    $effectivePoll = if ($Poll -ge 0) { $Poll } elseif ($ProfilePoll -ge 0) { $ProfilePoll } else { -1 }
    $effectiveGpuLayers = if ($GpuLayers -ge 0) { $GpuLayers } elseif ($ProfileGpuLayers -ge 0) { $ProfileGpuLayers } else { -1 }

    if (-not $useBatchedForRun) {
        $pollArg = if ($effectivePoll -ge 0) { " --poll $effectivePoll" } else { "" }
        $loadArg = if ($resolvedLoadMode) { " -lm $resolvedLoadMode" } else { "" }
        $benchNgl = if ($effectiveGpuLayers -ge 0) { $effectiveGpuLayers } elseif ($DevArgs -match '(?:^|\s)-dev\s+none(?:\s|$)') { 0 } else { 999 }
        $benchNcmoe = if ($NCpuMoe -ge 0) { " -ncmoe $NCpuMoe" } else { "" }
        $hexMask = Convert-CpuRangeToHexMask $EffectiveCpuRange
        $benchCpuArg = if ($hexMask) {
            $strictVal = if (-not [string]::IsNullOrWhiteSpace($EffectiveCpuStrict)) { $EffectiveCpuStrict.Trim() } else { "1" }
            " -C $hexMask --cpu-strict $strictVal"
        } else { "" }
        $argStr = "-m `"$fullModelPath`" -ngl $benchNgl$benchNcmoe -sm layer -fa on -b 4096 -ub 512 -t $Threads$loadArg$pollArg$benchCpuArg -p $PromptTokens -n $GenTokens -d $Depth -r $Repetitions $DevArgs -v -o json"

        $runRes = Invoke-CapturedProcessWithPmic -ExecutablePath $benchExe -ArgumentList $argStr -OutFile $outFile -ErrFile $errFile
        $samples = @($runRes.Samples)
        $benchWallMs = $runRes.WallMs

        if ($runRes.ExitCode -ne 0) {
            $errText = if (Test-Path -LiteralPath $errFile -PathType Leaf) {
                Get-Content -LiteralPath $errFile -Raw -ErrorAction SilentlyContinue
            } else { "" }
            $fallbackOverride = Get-FallbackOverrideKvFromStderr $errText
            if ($fallbackOverride) {
                Write-Host "  [i] pre-tokenizer incompatibile con llama-bench.exe; fallback automatico su llama-batched-bench.exe (--override-kv $fallbackOverride)..." -ForegroundColor Yellow
                $effectiveOverrideKv = $fallbackOverride
                $script:ModelOverrideKvCache[$fullModelPath] = $fallbackOverride
                $useBatchedForRun = $true
            } else {
                Write-Warning "llama-bench exit code $($runRes.ExitCode); stderr: $errFile"
                return $null
            }
        } else {
            try {
                $jsonText = Get-Content -LiteralPath $outFile -Raw -ErrorAction Stop
                $result = Get-ValidatedBenchResult -JsonText $jsonText -DevArgs $DevArgs -PromptTokens $PromptTokens -GenTokens $GenTokens -Depth $Depth
            } catch {
                Write-Warning "Risultato rifiutato: $ModelFile | $ProfileName ($testType): $($_.Exception.Message) JSON: $outFile; stderr: $errFile"
                return $null
            }
        }
    }

    if ($useBatchedForRun) {
        if (-not (Test-Path $batchedExe)) {
            throw "Impossibile trovare '$batchedExe'. Necessario per --override-kv / llama-batched-bench."
        }
        $bbPlan = ConvertTo-BatchedBenchArgList `
            -FullModelPath $fullModelPath `
            -PromptTokens $PromptTokens `
            -GenTokens $GenTokens `
            -Depth $Depth `
            -Repetitions $Repetitions `
            -DevArgs $DevArgs `
            -LoadModeResolved $resolvedLoadMode `
            -PollValue $effectivePoll `
            -ThreadCount $Threads `
            -EffectiveOverrideKv $effectiveOverrideKv `
            -CpuRangeValue $EffectiveCpuRange `
            -CpuStrictValue $EffectiveCpuStrict `
            -GpuLayersValue $effectiveGpuLayers `
            -NCpuMoeValue $NCpuMoe `
            -NoRepackFlag:$NoRepack

        $activeOutFile = Join-Path $logDir ($runId + "_batched_stdout.jsonl")
        $activeErrFile = Join-Path $logDir ($runId + "_batched_stderr.txt")
        $bbRes = Invoke-CapturedProcessWithPmic -ExecutablePath $batchedExe -ArgumentList $bbPlan.ArgString -OutFile $activeOutFile -ErrFile $activeErrFile
        $samples = @($bbRes.Samples)
        $benchWallMs = $bbRes.WallMs

        if ($bbRes.ExitCode -ne 0) {
            Write-Warning "llama-batched-bench exit code $($bbRes.ExitCode); stderr: $activeErrFile"
            return $null
        }
        try {
            $jsonlText = Get-Content -LiteralPath $activeOutFile -Raw -ErrorAction Stop
            $measureGen = ($GenTokens -gt 0 -and $PromptTokens -eq 0)
            $result = Get-ValidatedBatchedBenchResult -JsonlText $jsonlText -ExpectedNpp $bbPlan.ExpectedNpp -ExpectedNtg $bbPlan.ExpectedNtg -ExpectedReps $bbPlan.ExpectedReps -MeasureGen $measureGen
        } catch {
            Write-Warning "Risultato llama-batched-bench rifiutato: $ModelFile | $ProfileName ($testType): $($_.Exception.Message) JSONL: $activeOutFile; stderr: $activeErrFile"
            return $null
        }
    }

    $tokPerSec = [math]::Round([double]$result.avg_ts, 2)
    $stdDev = [math]::Round([double]$result.stddev_ts, 2)
    $errFile = $activeErrFile

    # La telemetria PMIC puo' essere assente: la misura di throughput resta valida.
    # I campioni coprono caricamento e benchmark: non isolano prefill/decode.
    $active = @($samples)
    $hasPower = ($active.Count -gt 0)
    if (-not $hasPower) {
        Write-Warning "PMIC non disponibile per $ModelFile ($testType): throughput conservato, potenza N/D."
    }

    $avgNPU   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property NPU -Average).Average, 2) } else { $null }
    $avgGPU   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property GPU -Average).Average, 2) } else { $null }
    $avgCPU   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property CPU -Average).Average, 2) } else { $null }
    $avgMEM   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property MEM -Average).Average, 2) } else { $null }
    $avgINFRA = if ($hasPower) { [math]::Round(($active | Measure-Object -Property INFRA -Average).Average, 2) } else { $null }
    $avgSOC   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property SOC -Average).Average, 2) } else { $null }
    $avgSYS   = if ($hasPower) { [math]::Round(($active | Measure-Object -Property SYS -Average).Average, 2) } else { $null }

    # NON calcolare E/token da potenza media dell'intero processo e velocita' di sola inferenza.
    # Intervalli differenti rendono il rapporto fisicamente non interpretabile.
    $jPerTok = $null
    $tokPerJ = $null

    $evalTotalMs = $null
    if ($result.samples_ns -and @($result.samples_ns).Count -gt 0) {
        $sumNs = 0.0
        foreach ($ns in @($result.samples_ns)) { $sumNs += [double]$ns }
        $evalTotalMs = [math]::Round($sumNs / 1e6, 2)
    } elseif ($null -ne $result.avg_ns) {
        $evalTotalMs = [math]::Round(([double]$result.avg_ns * [double]$Repetitions) / 1e6, 2)
    }

    $stderrText = ""
    if (Test-Path -LiteralPath $errFile -PathType Leaf) {
        try {
            $stderrText = Get-Content -LiteralPath $errFile -Raw -ErrorAction Stop
        } catch {
            $stderrText = ""
        }
    }
    $parsedTelemetry = Parse-LlamaBenchStderr -StderrText $stderrText -BenchWallMs $benchWallMs -EvalTotalMs $evalTotalMs -SourceName ([IO.Path]::GetFileName($errFile))

    return [PSCustomObject]@{
        Model       = $ModelFile
        Profile     = $ProfileName
        Test        = $testType
        TokPerSec   = $tokPerSec
        StdDev      = $stdDev
        NPU_W       = $avgNPU
        GPU_W       = $avgGPU
        CPU_W       = $avgCPU
        MEM_W       = $avgMEM
        INFRA_W     = $avgINFRA
        SOC_W       = $avgSOC
        SYS_W       = $avgSYS
        J_per_Tok   = $jPerTok
        Tok_per_J   = $tokPerJ
        LoadTimeMs  = $parsedTelemetry.LoadTimeMs
        WarmUpMs    = $parsedTelemetry.WarmUpMs
        BenchWallMs = $benchWallMs
        Offload     = $parsedTelemetry.Offload
    }
}

function Resolve-BenchmarkProfiles {
    param(
        [string]$RequestedDevice = "",
        [string]$RequestedTensorSplit = "",
        [int]$RequestedGpuLayers = -1
    )

    $devClean = if ($RequestedDevice) { $RequestedDevice.Trim() } else { "" }
    $tsClean = if ($RequestedTensorSplit) { $RequestedTensorSplit.Trim() } else { "" }

    if ($tsClean -and -not $devClean) {
        throw "Il parametro -TensorSplit richiede che -Device sia specificato."
    }

    if (-not $devClean) {
        return @(
            @{ Name = "HTP0 (100% NPU)";        Args = "-dev HTP0" },
            # llama-bench: '/' separa device/pesi nello stesso test; ',' seleziona prove distinte.
            @{ Name = "HTP0/GPUOpenCL (75/25)"; Args = "-dev HTP0/GPUOpenCL -ts 75/25" },
            @{ Name = "HTP0/GPUOpenCL (50/50)"; Args = "-dev HTP0/GPUOpenCL -ts 50/50" },
            @{ Name = "HTP0/GPUOpenCL (25/75)"; Args = "-dev HTP0/GPUOpenCL -ts 25/75" },
            @{ Name = "GPUOpenCL (100% GPU)";   Args = "-dev GPUOpenCL" }
        )
    }

    if ($devClean -notmatch '^[A-Za-z0-9_]+(?:\s*[,/]\s*[A-Za-z0-9_]+)*$') {
        throw "Formato -Device non valido: '$RequestedDevice'."
    }
    $normDev = $devClean -replace '\s*[,/]\s*', '/'
    $devParts = @($normDev -split '/')

    if ($tsClean) {
        if ($tsClean -notmatch '^\d+(?:\.\d+)?(?:\s*[,/]\s*\d+(?:\.\d+)?)*$') {
            throw "Formato -TensorSplit non valido: '$RequestedTensorSplit'."
        }
        $normTs = $tsClean -replace '\s*[,/]\s*', '/'
        $tsParts = @($normTs -split '/')
        if ($tsParts.Count -ne $devParts.Count) {
            throw "Numero di pesi -TensorSplit ($($tsParts.Count)) diverso dal numero di device ($($devParts.Count))."
        }
        $pName = "$normDev ($normTs)"
        $pArgs = "-dev $normDev -ts $normTs"
        return @(@{ Name = $pName; Args = $pArgs })
    }

    $pName = if ($RequestedGpuLayers -ge 0) {
        "$normDev (-ngl $RequestedGpuLayers)"
    } elseif ($normDev -eq "HTP0") {
        "HTP0 (100% NPU)"
    } elseif ($normDev -eq "GPUOpenCL") {
        "GPUOpenCL (100% GPU)"
    } else {
        $normDev
    }
    return @(@{ Name = $pName; Args = "-dev $normDev" })
}

function Import-GgufParserSafe {
    if ('GgufModelMeta' -as [type]) { return $true }
    $candidates = @(
        (Join-Path $PSScriptRoot "inspect-gguf.ps1"),
        (Join-Path $PSScriptRoot "plugins\hexagon-runtime\assets\scripts\inspect-gguf.ps1")
    )
    $inspectScript = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $inspectScript) { return $false }
    try {
        & $inspectScript -TypeOnly
    } catch {
        return $false
    }
    return ([bool]('GgufModelMeta' -as [type]))
}

function Read-GgufMetaForBenchmark([string]$ResolvedModelPath) {
    if ([string]::IsNullOrWhiteSpace($ResolvedModelPath) -or -not (Import-GgufParserSafe)) {
        return $null
    }
    try {
        if ((Get-Item -LiteralPath $ResolvedModelPath -ErrorAction Stop).Length -lt 24) {
            return $null
        }
        return [GgufModelMeta]::Parse($ResolvedModelPath)
    } catch {
        return $null
    }
}

function Resolve-BenchmarkProfilesForMetadata {
    param(
        $Meta,
        [array]$BaseProfiles
    )

    if ($null -eq $Meta -or [string]::IsNullOrWhiteSpace($Meta.Architecture)) {
        return @($BaseProfiles)
    }

    $archLower = $Meta.Architecture.Trim().ToLowerInvariant()
    $sizeGB = [Math]::Round([double]$Meta.FileSizeBytes / 1GB, 2)
    $isMoE = ($Meta.ExpertCount -gt 0 -and $Meta.ExpertUsedCount -gt 0)
    $quantName = if ($Meta.QuantName) { $Meta.QuantName.Trim() } else { "" }
    $fileType = [long]$Meta.FileType
    $isIQ4NL = ($fileType -eq 23 -or $fileType -eq 25 -or $quantName -match 'IQ4_NL')
    $isIQQuant = ($quantName -eq "IQ-Quants" -or $quantName -match '^IQ\d' -or ($fileType -ge 19 -and $fileType -le 31 -and $fileType -ne 21))
    $isSplitMultiShard = ($Meta.SplitCount -gt 1 -or $Meta.SplitNo -gt 0)

    if ($archLower -in @("lfm2moe", "lfm3")) {
        Write-Host "  [i] Architettura $($Meta.Architecture): split ibridi HTP0/GPUOpenCL esclusi dallo sweep automatico (crash noto 0xC0000005)." -ForegroundColor Yellow
        return @($BaseProfiles | Where-Object { $_.Args -notmatch 'HTP0/GPUOpenCL' })
    }

    if ($isMoE -and $archLower -eq "qwen4exp" -and (-not $isIQQuant -or $isIQ4NL) -and (-not $isSplitMultiShard) -and $sizeGB -gt 22.5 -and $sizeGB -le 31.0) {
        $alreadyHas95 = @($BaseProfiles | Where-Object { $_.Args -match '-ts\s+95/5(?:\s|$)' }).Count -gt 0
        $alreadyHasL08 = @($BaseProfiles | Where-Object { $_ -is [hashtable] -and $_.ContainsKey('GpuLayers') -and $_.GpuLayers -eq 8 -and $_.Args -ceq '-dev HTP0' }).Count -gt 0
        if ($alreadyHas95 -and $alreadyHasL08) {
            return @($BaseProfiles)
        }
        $outProfiles = New-Object 'System.Collections.Generic.List[object]'
        $insertedQwen4 = $false
        $heuristicB1 = @{ Name = "HTP0/GPUOpenCL (95/5)"; Args = "-dev HTP0/GPUOpenCL -ts 95/5"; Poll = 100 }
        $heuristicL08 = @{ Name = "HTP0 (-ngl 8)"; Args = "-dev HTP0"; GpuLayers = 8; Poll = 100 }
        foreach ($bp in $BaseProfiles) {
            $outProfiles.Add($bp)
            if (-not $insertedQwen4 -and $bp.Args -ceq "-dev HTP0") {
                if (-not $alreadyHas95) { $outProfiles.Add($heuristicB1) }
                if (-not $alreadyHasL08) { $outProfiles.Add($heuristicL08) }
                $insertedQwen4 = $true
            }
        }
        if (-not $insertedQwen4) {
            if (-not $alreadyHas95) { $outProfiles.Add($heuristicB1) }
            if (-not $alreadyHasL08) { $outProfiles.Add($heuristicL08) }
        }
        return @($outProfiles.ToArray())
    }

    return @($BaseProfiles)
}

function Resolve-BenchmarkProfilesForModel {
    param(
        [string]$ResolvedModelPath,
        [array]$BaseProfiles,
        [string]$ExplicitDevice = "",
        [string]$ExplicitTensorSplit = ""
    )

    if (-not [string]::IsNullOrWhiteSpace($ExplicitDevice) -or -not [string]::IsNullOrWhiteSpace($ExplicitTensorSplit)) {
        return @($BaseProfiles)
    }
    $meta = Read-GgufMetaForBenchmark -ResolvedModelPath $ResolvedModelPath
    return @(Resolve-BenchmarkProfilesForMetadata -Meta $meta -BaseProfiles $BaseProfiles)
}

if (-not $PSBoundParameters.ContainsKey('Models')) {
    $Models = @(Get-DiscoveredBenchmarkModels -Directory $ModelsDir)
}

$profiles = @(Resolve-BenchmarkProfiles -RequestedDevice $Device -RequestedTensorSplit $TensorSplit -RequestedGpuLayers $GpuLayers)

Write-Host "=====================================================================" -ForegroundColor Cyan
Write-Host "  Benchmark Prestazioni & Telemetria PMIC (Hexagon HTP0 vs GPUOpenCL)" -ForegroundColor Cyan
Write-Host "=====================================================================" -ForegroundColor Cyan

$allResults = @()

$depthTag = if ($Depth -gt 0) { "@d$Depth" } else { "" }

foreach ($m in $Models) {
    Write-Host "`n>>> Modello: $m" -ForegroundColor Green
    $resolvedModelPath = Resolve-ModelPath -ModelRef $m
    if (-not $resolvedModelPath) {
        Write-Host "[!] Modello non trovato o non valido in ${ModelsDir}: $m (salto tutti i profili)" -ForegroundColor Yellow
        continue
    }
    $profilesForModel = @(Resolve-BenchmarkProfilesForModel -ResolvedModelPath $resolvedModelPath -BaseProfiles $profiles -ExplicitDevice $Device -ExplicitTensorSplit $TensorSplit)
    foreach ($p in $profilesForModel) {
        $profilePoll = if ($p -is [hashtable] -and $p.ContainsKey('Poll') -and $null -ne $p.Poll) { [int]$p.Poll } else { -1 }
        $profileNgl = if ($p -is [hashtable] -and $p.ContainsKey('GpuLayers') -and $null -ne $p.GpuLayers) { [int]$p.GpuLayers } else { -1 }
        Write-Host "  -> [$($p.Name)] Prompt Processing (pp512$depthTag)..." -ForegroundColor Gray
        $rPP = Invoke-BenchWithPower -ModelFile $m -ProfileName $p.Name -DevArgs $p.Args -PromptTokens 512 -GenTokens 0 -Depth $Depth -ProfilePoll $profilePoll -ProfileGpuLayers $profileNgl
        if ($rPP) { $allResults += $rPP }

        Write-Host "  -> [$($p.Name)] Token Generation (tg128$depthTag)..." -ForegroundColor Gray
        $rTG = Invoke-BenchWithPower -ModelFile $m -ProfileName $p.Name -DevArgs $p.Args -PromptTokens 0 -GenTokens 128 -Depth $Depth -ProfilePoll $profilePoll -ProfileGpuLayers $profileNgl
        if ($rTG) { $allResults += $rTG }
    }
}

Write-Host "`n=== RISULTATI RIEPILOGATIVI ===" -ForegroundColor Cyan
$allResults | Format-Table -AutoSize

# I valori non misurati devono essere espliciti nel report, non zero o stringhe vuote.
function Format-OptionalPower($value) {
    if ($null -eq $value) { return "N/D" }
    return [string]$value
}

if (-not $SkipReportWrite -and $allResults.Count -gt 0) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine("# Benchmark & PMIC Energy Report (Auto-Generated)")
    [void]$sb.AppendLine("**Nota:** potenze PMIC medie indicative dell'intero processo (caricamento incluso); nessuna misura di J/token e' disponibile senza sincronizzazione temporale delle fasi. N/D significa telemetria non disponibile.")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("Generato il: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')")
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("| Modello | Profilo | Test | Velocita' (t/s) | NPU (W) | GPU (W) | CPU (W) | RAM (W) | INFRA (W) | SoC Tot (W) | Sistema (W) |")
    [void]$sb.AppendLine("| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
    foreach ($row in $allResults) {
        [void]$sb.AppendLine("| ``$($row.Model)`` | **$($row.Profile)** | ``$($row.Test)`` | **$($row.TokPerSec)** ± $($row.StdDev) | $(Format-OptionalPower $row.NPU_W) | $(Format-OptionalPower $row.GPU_W) | $(Format-OptionalPower $row.CPU_W) | $(Format-OptionalPower $row.MEM_W) | $(Format-OptionalPower $row.INFRA_W) | **$(Format-OptionalPower $row.SOC_W)** | $(Format-OptionalPower $row.SYS_W) |")
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($ReportPath, $sb.ToString(), $utf8NoBom)
    Write-Host "[OK] Report salvato in: $ReportPath" -ForegroundColor Green

    $telemetryRows = @(
        foreach ($row in $allResults) {
            [ordered]@{
                model       = $row.Model
                profile     = $row.Profile
                test        = $row.Test
                tokPerSec   = $row.TokPerSec
                stdDev      = $row.StdDev
                loadTimeMs  = $row.LoadTimeMs
                warmUpMs    = $row.WarmUpMs
                benchWallMs = $row.BenchWallMs
                offload     = $row.Offload
            }
        }
    )
    $telemetryPayload = [ordered]@{
        generatedAt = (Get-Date -Format "o")
        results     = $telemetryRows
    }
    $telemetryPath = "$ReportPath.telemetry.json"
    [System.IO.File]::WriteAllText($telemetryPath, ($telemetryPayload | ConvertTo-Json -Depth 8), $utf8NoBom)
    Write-Host "[OK] Telemetria offload/warm-up salvata in: $telemetryPath" -ForegroundColor Green
} elseif (-not $SkipReportWrite -and $allResults.Count -eq 0) {
    $errMsg = if ($Models.Count -eq 0) {
        "[ERRORE] Nessun file .gguf valido trovato in ${ModelsDir}: scaricare o copiare un modello .gguf oppure specificare -ModelsDir / -Models."
    } else {
        "[ERRORE] Nessun risultato benchmark valido prodotto: verificare modello, profili hardware e output JSON di llama-bench."
    }
    [Console]::Error.WriteLine($errMsg)
    Write-Host $errMsg -ForegroundColor Red
    exit 1
}

