$ErrorActionPreference = 'Stop'
$source = Join-Path (Split-Path $PSScriptRoot -Parent) 'benchmark-hexagon.ps1'
$testRoot = Join-Path ([IO.Path]::GetTempPath()) ('hexagon-profile-tests-' + [guid]::NewGuid().ToString('N'))
$savedAdsp = $env:ADSP_LIBRARY_PATH
New-Item -ItemType Directory -Path $testRoot | Out-Null

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}

function Assert-Rejected([scriptblock]$Action, [string]$Message) {
    $rejected = $false
    try { & $Action | Out-Null } catch { $rejected = $true }
    Assert-True $rejected $Message
}

function New-Result([string]$DevArgs, [int]$Prompt = 512, [int]$Gen = 0, [int]$Depth = 0) {
    $device = [regex]::Match($DevArgs, '(?:^|\s)-dev\s+(\S+)').Groups[1].Value
    $splitMatch = [regex]::Match($DevArgs, '(?:^|\s)-ts\s+(\S+)')
    $split = ''
    if ($splitMatch.Success) {
        $weights = @($splitMatch.Groups[1].Value.Split('/') | ForEach-Object {
            ([double]::Parse($_, [Globalization.CultureInfo]::InvariantCulture)).ToString('F2', [Globalization.CultureInfo]::InvariantCulture)
        })
        $split = $weights -join '/'
    }
    return [pscustomobject]@{
        devices = $device; tensor_split = $split; split_mode = 'layer'
        n_prompt = $Prompt; n_gen = $Gen; n_depth = $Depth
        avg_ts = 123.45; stddev_ts = 2.0
    }
}

try {
    $testSource = Join-Path $testRoot 'benchmark-hexagon.ps1'
    Copy-Item -LiteralPath $source -Destination $testSource
    $source = $testSource
    # Load the real entry point with no models; never execute the placeholder binary.
    Set-Content -LiteralPath (Join-Path $testRoot 'llama-bench.exe') -Value ''
    Set-Content -LiteralPath (Join-Path $testRoot 'fixture.gguf') -Value ''
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models @() -SkipReportWrite

    $expectedArgs = @(
        '-dev HTP0',
        '-dev HTP0/GPUOpenCL -ts 75/25',
        '-dev HTP0/GPUOpenCL -ts 50/50',
        '-dev HTP0/GPUOpenCL -ts 25/75',
        '-dev GPUOpenCL'
    )
    Assert-True ($profiles.Count -eq $expectedArgs.Count) 'Unexpected number of profiles'
    for ($i = 0; $i -lt $expectedArgs.Count; $i++) {
        Assert-True ($profiles[$i].Args -ceq $expectedArgs[$i]) 'Profile arguments changed or use comma-separated test variants'
        foreach ($counts in @(@{ P = 512; G = 0 }, @{ P = 0; G = 128 })) {
            $json = ConvertTo-Json -InputObject @(New-Result $profiles[$i].Args $counts.P $counts.G)
            $accepted = Get-ValidatedBenchResult $json $profiles[$i].Args $counts.P $counts.G
            Assert-True ($accepted.avg_ts -eq 123.45) 'Matching result rejected or modified'
        }
    }

    $devArgs = $expectedArgs[2]
    $valid = New-Result $devArgs
    $multiple = ConvertTo-Json -InputObject @($valid, $valid, $valid, $valid)
    Assert-Rejected { Get-ValidatedBenchResult $multiple $devArgs 512 0 } 'Four benchmark variants silently reduced to the first result'
    Assert-Rejected { Get-ValidatedBenchResult '[]' $devArgs 512 0 } 'Empty result accepted'
    Assert-Rejected { Get-ValidatedBenchResult '{broken' $devArgs 512 0 } 'Malformed JSON accepted'
    # llama-bench (build 93cf736a8) omette la ']' finale: testo trimmato che inizia con '[' e termina con '}' viene chiuso e validato.
    $unclosedValid = "[`r`n" + ($valid | ConvertTo-Json)
    $acceptedUnclosed = Get-ValidatedBenchResult $unclosedValid $devArgs 512 0
    Assert-True ($acceptedUnclosed.avg_ts -eq 123.45) 'Valid unclosed array JSON from llama-bench rejected'
    $unclosedMultiple = "[`r`n" + ($valid | ConvertTo-Json) + ",`r`n" + ($valid | ConvertTo-Json)
    Assert-Rejected { Get-ValidatedBenchResult $unclosedMultiple $devArgs 512 0 } 'Unclosed multi-result JSON accepted'
    Assert-Rejected { Get-ValidatedBenchResult '[{"devices":"HTP0"' $devArgs 512 0 } 'Truncated JSON not ending with } accepted'
    foreach ($case in @(
        @{ Field = 'devices'; Value = 'HTP0' },
        @{ Field = 'devices'; Value = 'GPUOpenCL/HTP0' },
        @{ Field = 'tensor_split'; Value = '75.00/25.00' },
        @{ Field = 'tensor_split'; Value = '50.00' },
        @{ Field = 'tensor_split'; Value = 'NaN/50.00' },
        @{ Field = 'split_mode'; Value = 'none' },
        @{ Field = 'n_prompt'; Value = 128 },
        @{ Field = 'n_gen'; Value = 128 },
        @{ Field = 'n_depth'; Value = 4096 },
        @{ Field = 'avg_ts'; Value = 0 },
        @{ Field = 'avg_ts'; Value = 'NaN' },
        @{ Field = 'stddev_ts'; Value = -1 }
    )) {
        $bad = New-Result $devArgs
        $bad.PSObject.Properties[$case.Field].Value = $case.Value
        $json = ConvertTo-Json -InputObject @($bad)
        Assert-Rejected { Get-ValidatedBenchResult $json $devArgs 512 0 } ('Mismatched field accepted: ' + $case.Field)
    }
    $bad = New-Result $devArgs
    $bad.PSObject.Properties.Remove('stddev_ts')
    $json = ConvertTo-Json -InputObject @($bad)
    Assert-Rejected { Get-ValidatedBenchResult $json $devArgs 512 0 } 'Missing statistics accepted'

    # Exercise the complete report path without PMIC, drivers, models, or a native executable.
    function Get-CimInstance { param($ClassName, $ErrorAction) return $null }
    function Start-Sleep { param($Milliseconds) }
    $script:benchCalls = @()
    $script:multipleResults = $false
    function Start-Process {
        param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$NoNewWindow,
              [switch]$PassThru, $RedirectStandardOutput, $RedirectStandardError)
        $script:benchCalls += $ArgumentList
        $p = [int][regex]::Match($ArgumentList, '(?:^|\s)-p\s+(\d+)').Groups[1].Value
        $g = [int][regex]::Match($ArgumentList, '(?:^|\s)-n\s+(\d+)').Groups[1].Value
        $dMatch = [regex]::Match($ArgumentList, '(?:^|\s)-d\s+(\d+)')
        $d = if ($dMatch.Success) { [int]$dMatch.Groups[1].Value } else { 0 }
        $result = New-Result $ArgumentList $p $g $d
        $rows = @($result)
        if ($script:multipleResults) { $rows = @($result, $result, $result, $result) }
        ConvertTo-Json -InputObject $rows | Set-Content -LiteralPath $RedirectStandardOutput
        $mockStderr = @(
            'ggml-hex: Hexagon Arch version v81, DMA64 enabled',
            'load_tensors: layer 0 assigned to device HTP0',
            'load_tensors: offloaded 24/24 layers to GPU',
            'load_tensors: HTP0 model buffer size = 1200.00 MiB',
            'llama_kv_cache: HTP0 KV buffer size = 128.00 MiB',
            'llama_perf_context_print: load time = 842.50 ms'
        ) -join "`r`n"
        Set-Content -LiteralPath $RedirectStandardError -Value $mockStderr
        $process = [pscustomobject]@{ HasExited = $true; ExitCode = 0 }
        $process | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {}
        return $process
    }

    $report = Join-Path $testRoot 'report.md'
    $logDir = Join-Path $testRoot 'logs'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Repetitions 1 -ReportPath $report -LogDir $logDir
    Assert-True ($script:benchCalls.Count -eq 10) 'Expected prefill and decode for each of five profiles'
    Assert-True ($script:benchCalls[0] -match '(?:^|\s)-v(?:\s|$)') 'llama-bench call missing verbose flag -v for offload telemetry'
    $table = @(Get-Content -LiteralPath $report | Where-Object { $_.StartsWith('|') })
    Assert-True ($table.Count -eq 12) 'Report lost results'
    foreach ($line in $table) {
        Assert-True ($line.Trim('|').Split('|').Count -eq 11) 'Markdown table column counts differ'
    }
    $reportText = Get-Content -LiteralPath $report -Raw
    Assert-True ($reportText.Contains('`fixture.gguf`') -and $reportText.Contains('`pp512`') -and $reportText.Contains('`tg128`')) 'Report prints PowerShell expressions instead of values'
    Assert-True ($reportText.Contains('N/D') -and -not $reportText.Contains('| J/tok')) 'Missing PMIC misrepresented'
    $telemetryPath = "$report.telemetry.json"
    Assert-True (Test-Path -LiteralPath $telemetryPath) 'Missing sidecar telemetry JSON report'
    $telemetryJson = Get-Content -LiteralPath $telemetryPath -Raw | ConvertFrom-Json
    Assert-True (@($telemetryJson.results).Count -eq 10) 'Sidecar telemetry results count mismatch'
    Assert-True ($telemetryJson.results[0].loadTimeMs -eq 842.5 -and $telemetryJson.results[0].warmUpMs -eq 842.5) 'Warm-up time missing from sidecar telemetry'
    Assert-True ($telemetryJson.results[0].offload.layersOffloaded -eq 24 -and $telemetryJson.results[0].offload.offloadPercent -eq 100) 'Offload layer telemetry missing from sidecar'

    # A successful process returning several variants must not publish a misleading report.
    $script:multipleResults = $true
    $rejectedReport = Join-Path $testRoot 'rejected.md'
    $global:LASTEXITCODE = 0
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Repetitions 1 -ReportPath $rejectedReport -LogDir $logDir
    Assert-True ($LASTEXITCODE -eq 1) 'Expected exit code 1 when all benchmark results are rejected'
    $global:LASTEXITCODE = 0
    Assert-True (-not (Test-Path -LiteralPath $rejectedReport)) 'Rejected JSON was published'
    Assert-True (-not (Test-Path -LiteralPath "$rejectedReport.telemetry.json")) 'Rejected telemetry JSON was published'

    # Specific -Device and -TensorSplit must execute ONLY that single profile.
    $script:multipleResults = $false
    $script:benchCalls = @()
    $scopedReport = Join-Path $testRoot 'scoped-hybrid.md'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Device 'HTP0,GPUOpenCL' -TensorSplit '85,15' -Repetitions 1 -ReportPath $scopedReport -LogDir $logDir
    Assert-True ($profiles.Count -eq 1) 'Expected single scoped profile'
    Assert-True ($profiles[0].Args -ceq '-dev HTP0/GPUOpenCL -ts 85/15') 'Scoped hybrid profile arguments mismatch'
    Assert-True ($script:benchCalls.Count -eq 2) 'Expected only pp512 and tg128 for scoped profile'
    $scopedText = Get-Content -LiteralPath $scopedReport -Raw
    Assert-True ($scopedText.Contains('**HTP0/GPUOpenCL (85/15)**')) 'Scoped report missing expected hybrid profile label'

    $script:benchCalls = @()
    $npuReport = Join-Path $testRoot 'scoped-npu.md'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Device 'HTP0' -Repetitions 1 -ReportPath $npuReport -LogDir $logDir
    Assert-True ($profiles.Count -eq 1 -and $profiles[0].Args -ceq '-dev HTP0') 'Scoped HTP0 profile mismatch'
    Assert-True ($script:benchCalls.Count -eq 2) 'Expected only pp512 and tg128 for scoped HTP0 profile'

    Assert-Rejected { . $source -BinPath $testRoot -ModelsDir $testRoot -Models @() -TensorSplit '80,20' -SkipReportWrite } 'TensorSplit without Device was accepted'
    Assert-Rejected { . $source -BinPath $testRoot -ModelsDir $testRoot -Models @() -Device 'HTP0' -TensorSplit '80,20' -SkipReportWrite } 'Mismatched TensorSplit weight count was accepted'
    Assert-Rejected { . $source -BinPath $testRoot -ModelsDir $testRoot -Models @() -Device 'HTP0;rm -rf' -SkipReportWrite } 'Invalid Device characters were accepted'
    Assert-Rejected { . $source -BinPath $testRoot -ModelsDir $testRoot -Models @() -Depth -1 -SkipReportWrite } 'Negative Depth was accepted'

    # Verifica discovery dinamica $Models senza lista hardcodata, esclusioni mmproj/shard, dir vuota e pre-check singolo su modelli assenti
    $script:hostMessages = @()
    function Write-Host {
        param([object]$Object, [ConsoleColor]$ForegroundColor, [switch]$NoNewline)
        $script:hostMessages += [string]$Object
    }
    try {
        $discoverDir = Join-Path $testRoot 'discover-models'
        $nestedDir = Join-Path $discoverDir 'nested'
        New-Item -ItemType Directory -Path $nestedDir -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $discoverDir 'alpha-primary.gguf') -Value ''
        Set-Content -LiteralPath (Join-Path $nestedDir 'beta-subdir.gguf') -Value ''
        Set-Content -LiteralPath (Join-Path $discoverDir 'split-00001-of-00002.gguf') -Value ''
        Set-Content -LiteralPath (Join-Path $discoverDir 'split-00002-of-00002.gguf') -Value ''
        Set-Content -LiteralPath (Join-Path $discoverDir 'mmproj-vision.gguf') -Value ''
        Set-Content -LiteralPath (Join-Path $discoverDir 'vision-mmproj.gguf') -Value ''

        $script:benchCalls = @()
        . $source -BinPath $testRoot -ModelsDir $discoverDir -Device 'HTP0' -Repetitions 1 -SkipReportWrite
        Assert-True ($Models.Count -eq 3) "Expected 3 discovered primary GGUFs, got $($Models.Count): $($Models -join ', ')"
        Assert-True ($Models -contains 'alpha-primary.gguf' -and $Models -contains 'split-00001-of-00002.gguf' -and $Models -contains (Join-Path 'nested' 'beta-subdir.gguf')) 'Discovered $Models missing expected primary/split/nested GGUF'
        Assert-True (-not ($Models -contains 'mmproj-vision.gguf') -and -not ($Models -contains 'vision-mmproj.gguf') -and -not ($Models -contains 'split-00002-of-00002.gguf')) 'Discovered $Models should exclude mmproj and secondary split shards'
        Assert-True ($script:benchCalls.Count -eq 6) "Expected 6 bench calls for 3 discovered models (pp512+tg128 on HTP0), got $($script:benchCalls.Count)"
        Assert-True ($null -eq (Resolve-ModelPath 'mmproj-vision.gguf') -and $null -eq (Resolve-ModelPath 'vision-mmproj.gguf') -and $null -eq (Resolve-ModelPath 'split-00002-of-00002.gguf')) 'Resolve-ModelPath must reject mmproj and secondary split shards'
        Assert-True ($null -ne (Resolve-ModelPath 'split-00001-of-00002.gguf') -and $null -ne (Resolve-ModelPath 'beta-subdir.gguf')) 'Resolve-ModelPath must accept split shard 00001 and nested primary GGUF'

        $emptyDiscoverDir = Join-Path $testRoot 'empty-discover-models'
        New-Item -ItemType Directory -Path $emptyDiscoverDir -Force | Out-Null
        $emptyReport = Join-Path $testRoot 'empty-discover-report.md'
        $script:benchCalls = @()
        . $source -BinPath $testRoot -ModelsDir $emptyDiscoverDir -ReportPath $emptyReport -LogDir $logDir
        Assert-True ($Models.Count -eq 0 -and $script:benchCalls.Count -eq 0) 'Empty ModelsDir without -Models should discover 0 models and run 0 bench calls'
        Assert-True (-not (Test-Path -LiteralPath $emptyReport)) 'Empty ModelsDir run should not emit an empty report'

        $script:hostMessages = @()
        $script:benchCalls = @()
        $mixedReport = Join-Path $testRoot 'mixed.md'
        . $source -BinPath $testRoot -ModelsDir $testRoot -Models @('missing-model.gguf', 'fixture.gguf') -Device 'HTP0' -Repetitions 1 -ReportPath $mixedReport -LogDir $logDir
        $missingMsgs = @($script:hostMessages | Where-Object { $_ -like '*missing-model.gguf*' -and $_ -like '*salto*' })
        Assert-True ($missingMsgs.Count -eq 1 -and $missingMsgs[0] -like '*salto tutti i profili*') 'Missing model warning repeated or malformed'
        Assert-True ($script:benchCalls.Count -eq 2) 'Valid model after missing model did not execute expected 2 bench calls'
    } finally {
        Remove-Item -Path Function:\Write-Host -ErrorAction SilentlyContinue
    }

    # Verifica propagazione parametro -Depth (es. -Depth 16384 per verifica contesto lungo)
    $script:benchCalls = @()
    $depthReport = Join-Path $testRoot 'depth-16384.md'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Device 'HTP0' -Depth 16384 -Repetitions 1 -ReportPath $depthReport -LogDir $logDir
    Assert-True ($script:benchCalls.Count -eq 2) 'Expected 2 bench calls for -Depth 16384'
    Assert-True ($script:benchCalls[0] -match '(?:^|\s)-d\s+16384(?:\s|$)' -and $script:benchCalls[1] -match '(?:^|\s)-d\s+16384(?:\s|$)') '-Depth 16384 not forwarded as -d 16384 to llama-bench'
    $depthText = Get-Content -LiteralPath $depthReport -Raw
    Assert-True ($depthText.Contains('`pp512@d16384`') -and $depthText.Contains('`tg128@d16384`')) 'Report missing @d16384 test suffix'
    $depthTelemetry = Get-Content -LiteralPath "$depthReport.telemetry.json" -Raw | ConvertFrom-Json
    Assert-True ($depthTelemetry.results[0].test -eq 'pp512@d16384' -and $depthTelemetry.results[1].test -eq 'tg128@d16384') 'Sidecar telemetry missing @d16384 test label'

    # Verifica Parse-LlamaBenchStderr su due fixture reali (HTP0 spill vs GPUOpenCL embedding)
    $htpSpillLog = @(
        'ggml-hex: Hexagon Arch version v81, DMA64 enabled',
        'load_tensors: offloaded 42/42 layers to GPU',
        'load_tensors:        CPU model buffer size =    41.25 MiB',
        'load_tensors:       HTP0 model buffer size = 18720.11 MiB',
        'load_tensors:  HTP0-HOST model buffer size =   272.81 MiB',
        'llama_kv_cache:     HTP0 KV buffer size =     5.00 MiB',
        'sched_reserve:      HTP0 compute buffer size =   124.25 MiB',
        'sched_reserve: HTP0-HOST compute buffer size =     3.07 MiB',
        'llama_perf_context_print: load time = 30205.49 ms'
    ) -join "`r`n"
    $parsedSpill = Parse-LlamaBenchStderr -StderrText $htpSpillLog -BenchWallMs 69714.01 -EvalTotalMs 30000 -SourceName 'htp_spill.txt'
    Assert-True ($parsedSpill.Offload.offloadPercent -eq 100) 'Expected 100% layer offload on HTP0 spill fixture'
    Assert-True ($parsedSpill.Offload.cpuFallback -eq $true) 'HTP0 + HTP0-HOST + CPU 41.25 MiB must flag cpuFallback = $true'
    Assert-True ($parsedSpill.Offload.cpuSpillMiB -eq 41.25) "Expected cpuSpillMiB = 41.25, got $($parsedSpill.Offload.cpuSpillMiB)"

    $gpuEmbdLog = @(
        'ggml-hex: Hexagon Arch version v81, DMA64 enabled',
        'load_tensors: layer 0 assigned to device GPUOpenCL',
        'load_tensors: offloaded 42/42 layers to GPU',
        'load_tensors:        CPU model buffer size =   272.81 MiB',
        'load_tensors:  GPUOpenCL model buffer size = 18731.52 MiB',
        'llama_kv_cache: GPUOpenCL KV buffer size =     5.00 MiB',
        'sched_reserve: GPUOpenCL compute buffer size =   125.32 MiB',
        'sched_reserve:       CPU compute buffer size =     4.07 MiB',
        'llama_perf_context_print: load time = 16582.23 ms'
    ) -join "`r`n"
    $parsedGpu = Parse-LlamaBenchStderr -StderrText $gpuEmbdLog -BenchWallMs 37845.6 -EvalTotalMs 20000 -SourceName 'gpu_embd.txt'
    Assert-True ($parsedGpu.Offload.offloadPercent -eq 100) 'Expected 100% layer offload on GPUOpenCL fixture'
    Assert-True ($parsedGpu.Offload.cpuFallback -eq $false) 'Pure GPUOpenCL with CPU embedding table (no HTP*-HOST) must NOT flag cpuFallback'
    Assert-True ($null -eq $parsedGpu.Offload.cpuSpillMiB) "Expected cpuSpillMiB = `$null on pure GPUOpenCL, got $($parsedGpu.Offload.cpuSpillMiB)"

    # Verifica helper fallback --override-kv e parsing llama-batched-bench JSONL
    Assert-True ((Get-FallbackOverrideKvFromStderr "llama_model_load: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'") -eq 'tokenizer.ggml.pre=str:qwen35') 'Expected qwen4 pre-tokenizer fallback override'
    Assert-True ($null -eq (Get-FallbackOverrideKvFromStderr 'OOM FastRPC')) 'Unexpected fallback override on non-tokenizer error'

    $bbPlan = ConvertTo-BatchedBenchArgList `
        -FullModelPath 'C:\models\Model-MoE-35B-Q3_K_S.gguf' `
        -PromptTokens 0 `
        -GenTokens 128 `
        -Depth 16384 `
        -Repetitions 2 `
        -DevArgs '-dev HTP0/GPUOpenCL -ts 95/5' `
        -LoadModeResolved 'mmap' `
        -PollValue 100 `
        -ThreadCount 12 `
        -EffectiveOverrideKv 'tokenizer.ggml.pre=str:qwen35'
    Assert-True ($bbPlan.ArgString -match '-dev HTP0,GPUOpenCL\b') 'Expected comma-separated device list for llama-batched-bench'
    Assert-True ($bbPlan.ArgString -match '-ts 95,5\b') 'Expected comma-separated tensor-split for llama-batched-bench'
    Assert-True ($bbPlan.ArgString -match '--override-kv "tokenizer\.ggml\.pre=str:qwen35"') 'Expected --override-kv in batched-bench args'
    Assert-True ($bbPlan.ArgString -match '-lm mmap\b') 'Expected -lm mmap in batched-bench args'
    Assert-True ($bbPlan.ArgString -match '--poll 100\b') 'Expected --poll 100 in batched-bench args'
    Assert-True ($bbPlan.ArgString -match '-npp 16384\b' -and $bbPlan.ArgString -match '-ntg 128,128\b') 'Expected depth prefill and repeated ntg in batched-bench args'
    Assert-True ($bbPlan.ArgString -match '-c 17024\b') 'Expected scaled context -c for depth + gen'

    Assert-True ((Convert-CpuRangeToHexMask '6-17') -eq '0x3ffc0') 'Expected 6-17 mask 0x3ffc0'
    $bbCpuPlan = ConvertTo-BatchedBenchArgList `
        -FullModelPath 'C:\models\Model-MoE-35B-Q4_0.gguf' `
        -PromptTokens 512 `
        -GenTokens 128 `
        -DevArgs '-dev none' `
        -CpuRangeValue '6-17' `
        -CpuStrictValue '1' `
        -NCpuMoeValue 8 `
        -NoRepackFlag
    Assert-True ($bbCpuPlan.ArgString -match '-ngl 0\b') 'Expected -dev none to default -ngl 0'
    Assert-True ($bbCpuPlan.ArgString -match '-Cr 6-17\b' -and $bbCpuPlan.ArgString -match '--cpu-strict 1\b') 'Expected cpu-range/cpu-strict forwarding'
    Assert-True ($bbCpuPlan.ArgString -match '-ncmoe 8\b' -and $bbCpuPlan.ArgString -match '-nr\b') 'Expected -ncmoe and -nr forwarding'

    $jsonlPp = '{"pp": 512, "tg": 0, "t_pp": 2.0, "speed_pp": 256.0, "t_tg": 0.0, "speed_tg": nan}' + "`r`n" +
               '{"pp": 512, "tg": 0, "t_pp": 1.6, "speed_pp": 320.0, "t_tg": 0.0, "speed_tg": -nan}'
    $parsedBbPp = Get-ValidatedBatchedBenchResult -JsonlText $jsonlPp -ExpectedNpp 512 -ExpectedNtg 0 -ExpectedReps 2 -MeasureGen $false
    Assert-True ([math]::Abs($parsedBbPp.avg_ts - 288.0) -lt 1e-6) "Unexpected batched-bench pp mean: $($parsedBbPp.avg_ts)"
    Assert-True ($parsedBbPp.stddev_ts -gt 45.0) "Unexpected batched-bench pp stddev: $($parsedBbPp.stddev_ts)"

    $jsonlTg = '{"pp": 0, "tg": 128, "t_pp": 0.0001, "speed_pp": 0.0, "t_tg": 6.4, "speed_tg": 20.0}'
    $parsedBbTg = Get-ValidatedBatchedBenchResult -JsonlText $jsonlTg -ExpectedNpp 0 -ExpectedNtg 128 -ExpectedReps 1 -MeasureGen $true
    Assert-True ($parsedBbTg.avg_ts -eq 20.0 -and $parsedBbTg.stddev_ts -eq 0.0) 'Unexpected batched-bench tg parsed stats'
    Assert-Rejected { Get-ValidatedBatchedBenchResult -JsonlText '{"pp": 0, "tg": 128, "speed_tg": nan}' -ExpectedNpp 0 -ExpectedNtg 128 -ExpectedReps 1 -MeasureGen $true } 'NaN batched-bench speed accepted'
    Assert-Rejected { Get-ValidatedBatchedBenchResult -JsonlText $jsonlTg -ExpectedNpp 512 -ExpectedNtg 128 -ExpectedReps 1 -MeasureGen $true } 'Mismatched pp/tg batched-bench row accepted'

    # Test end-to-end: fallback automatico qwen4 -> llama-batched-bench + explicit -OverrideKv
    Set-Content -LiteralPath (Join-Path $testRoot 'llama-batched-bench.exe') -Value ''
    $script:execTrace = @()
    function Start-Process {
        param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$NoNewWindow,
              [switch]$PassThru, $RedirectStandardOutput, $RedirectStandardError)
        $exeName = [IO.Path]::GetFileName($FilePath)
        $script:execTrace += "$exeName :: $ArgumentList"
        if ($exeName -eq 'llama-bench.exe') {
            Set-Content -LiteralPath $RedirectStandardOutput -Value ''
            Set-Content -LiteralPath $RedirectStandardError -Value "llama_model_load: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'"
            $pFail = [pscustomobject]@{ HasExited = $true; ExitCode = 1 }
            $pFail | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {}
            return $pFail
        }
        $nppVal = [int]([regex]::Match($ArgumentList, '-npp\s+(\d+)').Groups[1].Value)
        $ntgVal = [int]([regex]::Match($ArgumentList, '-ntg\s+(\d+)').Groups[1].Value)
        $row = [pscustomobject]@{
            pp = $nppVal; tg = $ntgVal
            t_pp = if ($nppVal -gt 0) { 2.0 } else { 0.0001 }
            speed_pp = if ($nppVal -gt 0) { 256.0 } else { 0.0 }
            t_tg = if ($ntgVal -gt 0) { 6.4 } else { 0.0 }
            speed_tg = if ($ntgVal -gt 0) { 20.0 } else { 0.0 }
        } | ConvertTo-Json -Compress
        if ($ntgVal -eq 0) { $row = $row -replace '"speed_tg":0(\.0)?', '"speed_tg":nan' }
        Set-Content -LiteralPath $RedirectStandardOutput -Value $row
        Set-Content -LiteralPath $RedirectStandardError -Value "load_tensors: HTP0 model buffer size = 20000.00 MiB`r`nllama_perf_context_print: load time = 1500.00 ms"
        $pOk = [pscustomobject]@{ HasExited = $true; ExitCode = 0 }
        $pOk | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {}
        return $pOk
    }

    $autoFallbackReport = Join-Path $testRoot 'qwen4-auto-fallback.md'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Device 'HTP0,GPUOpenCL' -TensorSplit '95,5' -Poll 100 -Repetitions 1 -ReportPath $autoFallbackReport -LogDir $logDir
    # pp512 chiama llama-bench (fallisce qwen4) + llama-batched-bench; tg128 usa cache override -> solo llama-batched-bench (totale 3 chiamate)
    Assert-True ($script:execTrace.Count -eq 3) "Expected 3 exec calls (1 fail llama-bench + 2 batched-bench), got $($script:execTrace.Count)"
    Assert-True ($script:execTrace[0].StartsWith('llama-bench.exe ::')) 'First attempt must probe llama-bench.exe'
    Assert-True ($script:execTrace[1].StartsWith('llama-batched-bench.exe ::') -and $script:execTrace[2].StartsWith('llama-batched-bench.exe ::')) 'Subsequent calls must route via llama-batched-bench.exe'
    Assert-True ($script:execTrace[1].Contains('--override-kv "tokenizer.ggml.pre=str:qwen35"') -and $script:execTrace[2].Contains('--poll 100')) 'Fallback args missing --override-kv or --poll 100'
    $autoText = Get-Content -LiteralPath $autoFallbackReport -Raw
    Assert-True ($autoText.Contains('**256**') -and $autoText.Contains('**20**')) 'Auto-fallback report missing pp/tg speeds'

    $script:execTrace = @()
    $explicitOverrideReport = Join-Path $testRoot 'qwen4-explicit-override.md'
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'fixture.gguf' -Device 'HTP0,GPUOpenCL' -TensorSplit '95,5' -OverrideKv 'tokenizer.ggml.pre=str:qwen35' -LoadMode 'mmap' -Poll 100 -Repetitions 1 -ReportPath $explicitOverrideReport -LogDir $logDir
    Assert-True ($script:execTrace.Count -eq 2 -and ($script:execTrace | Where-Object { $_.StartsWith('llama-bench.exe') }).Count -eq 0) 'Explicit -OverrideKv must bypass llama-bench.exe directly'

    # Verifica profili euristici per metadati GGUF (qwen4exp -> aggiunge 95/5 B1 + HTP0 -ngl 8 L08 --poll 100; lfm2moe/lfm3 -> esclude split ibridi)
    $baseProfiles = @(Resolve-BenchmarkProfiles)
    $qwen4Meta = [pscustomobject]@{
        Architecture = 'qwen4exp'
        ExpertCount = 256
        ExpertUsedCount = 8
        QuantName = 'Q4_0'
        FileType = 2
        SplitNo = 0
        SplitCount = 1
        FileSizeBytes = [int64](29.96 * 1GB)
    }
    $qwen4Resolved = @(Resolve-BenchmarkProfilesForMetadata -Meta $qwen4Meta -BaseProfiles $baseProfiles)
    Assert-True ($qwen4Resolved.Count -eq 7) "Expected 7 profiles (incl. B1 95/5 and L08 -ngl 8) for qwen4exp 29.96GB, got $($qwen4Resolved.Count)"
    Assert-True ($qwen4Resolved[0].Name -eq 'HTP0 (100% NPU)' -and $qwen4Resolved[1].Name -eq 'HTP0/GPUOpenCL (95/5)' -and $qwen4Resolved[1].Poll -eq 100) 'Heuristic B1 95/5 (--poll 100) must follow HTP0 for qwen4exp'
    Assert-True ($qwen4Resolved[2].Name -eq 'HTP0 (-ngl 8)' -and $qwen4Resolved[2].GpuLayers -eq 8 -and $qwen4Resolved[2].Poll -eq 100) 'Heuristic L08 (-ngl 8 --poll 100) must follow B1 for qwen4exp'

    $qwen4SplitMeta = [pscustomobject]@{
        Architecture = 'qwen4exp'; ExpertCount = 256; ExpertUsedCount = 8
        QuantName = 'K-Quants'; FileType = 15; SplitNo = 0; SplitCount = 2
        FileSizeBytes = [int64](26.65 * 1GB)
    }
    Assert-True (@(Resolve-BenchmarkProfilesForMetadata -Meta $qwen4SplitMeta -BaseProfiles $baseProfiles).Count -eq 5) 'Multi-shard qwen4exp should keep 5 standard profiles'

    $lfm3Meta = [pscustomobject]@{
        Architecture = 'lfm3'; ExpertCount = 0; ExpertUsedCount = 0
        QuantName = 'Q4_0'; FileType = 2; SplitNo = 0; SplitCount = 1
        FileSizeBytes = [int64](1.0 * 1GB)
    }
    $lfm3Resolved = @(Resolve-BenchmarkProfilesForMetadata -Meta $lfm3Meta -BaseProfiles $baseProfiles)
    Assert-True ($lfm3Resolved.Count -eq 2 -and $lfm3Resolved[0].Args -ceq '-dev HTP0' -and $lfm3Resolved[1].Args -ceq '-dev GPUOpenCL') 'lfm3 must exclude crashing HTP0/GPUOpenCL hybrid splits'

    # End-to-end con GGUF reali: senza -Device su qwen4exp (sparse 26.65GB) genera HTP0/GPUOpenCL (95/5) --poll 100 nel report; lfm3 salta gli split ibridi
    $inspectSrc = Join-Path (Split-Path $PSScriptRoot -Parent) 'plugins\hexagon-runtime\assets\scripts\inspect-gguf.ps1'
    Copy-Item -LiteralPath $inspectSrc -Destination (Join-Path $testRoot 'inspect-gguf.ps1') -Force

    function Write-TestGgufKvStr([System.IO.BinaryWriter]$bw, [string]$key, [string]$val) {
        $kb = [Text.Encoding]::UTF8.GetBytes($key)
        $bw.Write([uint64]$kb.Length); $bw.Write($kb)
        $bw.Write([uint32]8)
        $vb = [Text.Encoding]::UTF8.GetBytes($val)
        $bw.Write([uint64]$vb.Length); $bw.Write($vb)
    }
    function Write-TestGgufKvU32([System.IO.BinaryWriter]$bw, [string]$key, [uint32]$val) {
        $kb = [Text.Encoding]::UTF8.GetBytes($key)
        $bw.Write([uint64]$kb.Length); $bw.Write($kb)
        $bw.Write([uint32]4)
        $bw.Write([uint32]$val)
    }

    $qwen4SparsePath = Join-Path $testRoot 'sample-moe-27gb.gguf'
    $bw = New-Object System.IO.BinaryWriter([System.IO.File]::Create($qwen4SparsePath))
    try {
        $bw.Write([Text.Encoding]::ASCII.GetBytes('GGUF'))
        $bw.Write([uint32]3); $bw.Write([uint64]0); $bw.Write([uint64]4)
        Write-TestGgufKvStr $bw 'general.architecture' 'qwen4exp'
        Write-TestGgufKvU32 $bw 'general.file_type' 15
        Write-TestGgufKvU32 $bw 'qwen4exp.expert_count' 256
        Write-TestGgufKvU32 $bw 'qwen4exp.expert_used_count' 8
    } finally { $bw.Dispose() }
    fsutil sparse setflag $qwen4SparsePath | Out-Null
    $fs = [System.IO.File]::Open($qwen4SparsePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite)
    try { $fs.SetLength([int64](26.65 * 1GB)) } finally { $fs.Dispose() }

    $lfm3Path = Join-Path $testRoot 'sample-lfm3-1gb.gguf'
    $bw2 = New-Object System.IO.BinaryWriter([System.IO.File]::Create($lfm3Path))
    try {
        $bw2.Write([Text.Encoding]::ASCII.GetBytes('GGUF'))
        $bw2.Write([uint32]3); $bw2.Write([uint64]0); $bw2.Write([uint64]2)
        Write-TestGgufKvStr $bw2 'general.architecture' 'lfm3'
        Write-TestGgufKvU32 $bw2 'general.file_type' 2
    } finally { $bw2.Dispose() }

    # Override Start-Process to emit llama-bench OK for all profiles
    function Start-Process {
        param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$NoNewWindow,
              [switch]$PassThru, $RedirectStandardOutput, $RedirectStandardError)
        $script:execTrace += $ArgumentList
        $p = [int][regex]::Match($ArgumentList, '(?:^|\s)-p\s+(\d+)').Groups[1].Value
        $g = [int][regex]::Match($ArgumentList, '(?:^|\s)-n\s+(\d+)').Groups[1].Value
        $res = New-Result $ArgumentList $p $g 0
        ConvertTo-Json -InputObject @($res) | Set-Content -LiteralPath $RedirectStandardOutput
        Set-Content -LiteralPath $RedirectStandardError -Value "load_tensors: HTP0 model buffer size = 18000.00 MiB`r`nllama_perf_context_print: load time = 1200.00 ms"
        $ok = [pscustomobject]@{ HasExited = $true; ExitCode = 0 }
        $ok | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value {}
        return $ok
    }

    $qwen4SweepReport = Join-Path $testRoot 'qwen4-auto-sweep.md'
    $script:execTrace = @()
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'sample-moe-27gb.gguf' -Repetitions 1 -ReportPath $qwen4SweepReport -LogDir $logDir
    Assert-True ($script:execTrace.Count -eq 14) "Expected 14 bench calls (7 profiles x 2) for qwen4exp sweep, got $($script:execTrace.Count)"
    $calls95 = @($script:execTrace | Where-Object { $_ -match '-ts 95/5\b' })
    Assert-True ($calls95.Count -eq 2 -and ($calls95 | Where-Object { $_ -match '--poll 100\b' }).Count -eq 2) 'Heuristic B1 95/5 calls must carry --poll 100'
    $callsL08 = @($script:execTrace | Where-Object { $_ -match '-ngl 8\b' -and $_ -match '-dev HTP0\b' })
    Assert-True ($callsL08.Count -eq 2 -and ($callsL08 | Where-Object { $_ -match '--poll 100\b' }).Count -eq 2) 'Heuristic L08 (-ngl 8) calls must carry --poll 100'
    $calls75 = @($script:execTrace | Where-Object { $_ -match '-ts 75/25\b' })
    Assert-True ($calls75.Count -eq 2 -and ($calls75 | Where-Object { $_ -match '--poll 100\b' }).Count -eq 0) 'Standard 75/25 profile must NOT inherit 95/5 poll 100'
    $sweepText = Get-Content -LiteralPath $qwen4SweepReport -Raw
    Assert-True ($sweepText.Contains('**HTP0/GPUOpenCL (95/5)**') -and $sweepText.Contains('**HTP0 (-ngl 8)**')) 'Generated sweep report missing B1 (95/5) or L08 (-ngl 8) rows'
    if ([Environment]::ProcessorCount -ge 18 -and $env:PROCESSOR_ARCHITECTURE -match '(?i)arm64|aarch64') {
        Assert-True ($calls95[0] -match '-C 0x3ffc0 --cpu-strict 1') 'Expected auto Prime-core affinity 0x3ffc0 on 18+ core ARM64'
    }

    $script:execTrace = @()
    . $source -BinPath $testRoot -ModelsDir $testRoot -Models 'sample-lfm3-1gb.gguf' -CpuRange 'none' -Repetitions 1 -SkipReportWrite
    Assert-True ($script:execTrace.Count -eq 4) "Expected 4 bench calls (HTP0 + GPUOpenCL) for lfm3, got $($script:execTrace.Count)"
    Assert-True (($script:execTrace | Where-Object { $_ -match '(?:^|\s)-(?:C|Cr)\s' }).Count -eq 0) 'Expected -CpuRange none to suppress CPU affinity flags'

    'BENCHMARK_PROFILE_TESTS=PASS (5 profiles + heuristic 95/5 + lfm2moe/lfm3 guard, dynamic GGUF discovery, single missing pre-check, Depth 16384, cpuSpillMiB detection, batched-bench override-kv fallback, report and rejection path)'
} finally {
    $env:ADSP_LIBRARY_PATH = $savedAdsp
    $resolved = [IO.Path]::GetFullPath($testRoot)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
        [IO.Path]::GetFileName($resolved) -like 'hexagon-profile-tests-*') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
