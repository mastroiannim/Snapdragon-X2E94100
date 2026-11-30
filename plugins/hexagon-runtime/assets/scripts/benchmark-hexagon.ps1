param(
    [string]$BinPath = (Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64"),
    [string]$ModelsDir = (Join-Path $env:USERPROFILE ".cache\geniex\models"),
    [string[]]$Models = @(
        "Qwen3.5-0.8B-WSP-Q4_0.gguf",
        "Spark-X2.5-4B-Q4_K_M.gguf",
        "Ornith-1.5-9B-Q4_0.gguf",
        "LFM2.5-24B-A2B-QAD-Q4_0.gguf",
        "Qwen3.8-27B-Q4_0.gguf",
        "Qwen_Qwen3.6-35B-A3B-Q4_0.gguf"
    ),
    [string]$Device = "",
    [string]$TensorSplit = "",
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
$env:ADSP_LIBRARY_PATH = $BinPath
$benchExe = Join-Path $BinPath "llama-bench.exe"

if (-not (Test-Path $benchExe)) {
    throw "Impossibile trovare '$benchExe'. Esegui prima sync-geniex.ps1."
}

# Protezione rigorosa contro esecuzioni parallele di benchmark che saturano la memoria di sistema (99% RAM)
$existingBench = Get-Process -Name "llama-bench" -ErrorAction SilentlyContinue
if ($existingBench) {
    throw "Un'altra istanza di llama-bench.exe è già in esecuzione (PID $($existingBench.Id -join ', ')). I benchmark paralleli sono bloccati per prevenire la saturazione della memoria."
}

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
        if ($leaf -match '^mmproj') { return $null }
        return $candidate
    }

    if (-not ($ModelRef -match '[\\/]')) {
        $found = Get-ChildItem -LiteralPath $modelsRootFull -Filter $ModelRef -File -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch '^mmproj' } |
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
        [int]$Depth = 0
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

    $argStr = "-m `"$fullModelPath`" -ngl 999 -sm layer -fa on -b 4096 -ub 512 -t $Threads -p $PromptTokens -n $GenTokens -d $Depth -r $Repetitions $DevArgs -v -o json"

    $samples = @()
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $prevSnap = Get-RailSnapshot
    $prevTime = $sw.Elapsed.TotalSeconds

    $proc = $null
    try {
        $proc = Start-Process -FilePath $benchExe -ArgumentList $argStr -WorkingDirectory $BinPath -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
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
        $benchWallMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)
    } finally {
        if ($proc -and -not $proc.HasExited) {
            Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        }
    }
    Start-Sleep -Milliseconds 100

    if ($proc.ExitCode -ne 0) {
        Write-Warning "llama-bench exit code $($proc.ExitCode); stderr: $errFile"
        return $null
    }

    try {
        $jsonText = Get-Content -LiteralPath $outFile -Raw -ErrorAction Stop
        $result = Get-ValidatedBenchResult -JsonText $jsonText -DevArgs $DevArgs -PromptTokens $PromptTokens -GenTokens $GenTokens -Depth $Depth
        $tokPerSec = [math]::Round([double]$result.avg_ts, 2)
        $stdDev = [math]::Round([double]$result.stddev_ts, 2)
    } catch {
        Write-Warning "Risultato rifiutato: $ModelFile | $ProfileName ($testType): $($_.Exception.Message) JSON: $outFile; stderr: $errFile"
        return $null
    }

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
        [string]$RequestedTensorSplit = ""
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

    $pName = if ($normDev -eq "HTP0") {
        "HTP0 (100% NPU)"
    } elseif ($normDev -eq "GPUOpenCL") {
        "GPUOpenCL (100% GPU)"
    } else {
        $normDev
    }
    return @(@{ Name = $pName; Args = "-dev $normDev" })
}

$profiles = @(Resolve-BenchmarkProfiles -RequestedDevice $Device -RequestedTensorSplit $TensorSplit)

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
    foreach ($p in $profiles) {
        Write-Host "  -> [$($p.Name)] Prompt Processing (pp512$depthTag)..." -ForegroundColor Gray
        $rPP = Invoke-BenchWithPower -ModelFile $m -ProfileName $p.Name -DevArgs $p.Args -PromptTokens 512 -GenTokens 0 -Depth $Depth
        if ($rPP) { $allResults += $rPP }

        Write-Host "  -> [$($p.Name)] Token Generation (tg128$depthTag)..." -ForegroundColor Gray
        $rTG = Invoke-BenchWithPower -ModelFile $m -ProfileName $p.Name -DevArgs $p.Args -PromptTokens 0 -GenTokens 128 -Depth $Depth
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
    [System.IO.File]::WriteAllText($ReportPath, $sb.ToString(), [System.Text.Encoding]::UTF8)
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
    [System.IO.File]::WriteAllText($telemetryPath, ($telemetryPayload | ConvertTo-Json -Depth 8), [System.Text.Encoding]::UTF8)
    Write-Host "[OK] Telemetria offload/warm-up salvata in: $telemetryPath" -ForegroundColor Green
} elseif (-not $SkipReportWrite -and $allResults.Count -eq 0) {
    $errMsg = "[ERRORE] Nessun risultato benchmark valido prodotto: verificare modello, profili hardware e output JSON di llama-bench."
    [Console]::Error.WriteLine($errMsg)
    Write-Host $errMsg -ForegroundColor Red
    exit 1
}

