<#
.SYNOPSIS
    Launcher e Auto-Configuratore Intelligente per llama.cpp su Snapdragon X2 Elite Extreme (Qualcomm Oryon / Hexagon NPU / Adreno GPU).

.DESCRIPTION
    Ispeziona direttamente i metadati binari del modello GGUF (architettura, tipo di quantizzazione,
    dimensione, conteggio layer, teste KV, MoE con esperti attivi, Sliding Window Attention)
    e calcola dinamicamente la combinazione ottimale di flag hardware per llama-server.exe
    basandosi sulla telemetria PMIC reale dello Snapdragon X2 Elite.

.PARAMETER Model
    Nome del file .gguf o percorso completo. Se omesso, seleziona automaticamente il miglior modello primario disponibile in -ModelsDir.
    Ignorato in modalita' "Router" (tutti i modelli vengono configurati automaticamente).

.PARAMETER Port
    Porta HTTP del server (default: 18803).

.PARAMETER BindHost
    Indirizzo bind (default: 127.0.0.1; per accesso LAN occorre specificare 0.0.0.0 esplicitamente).

.PARAMETER DryRun
    Mostra i parametri calcolati e il comando CLI senza avviare il processo.

.PARAMETER CheckRuntime
    Verifica soltanto, senza aggiornare. Per default l'avvio installa/allinea il runtime a GenieX.

.PARAMETER SkipSync
    Salta il controllo/sincronizzazione GenieX e avvia direttamente il binario gia' presente in -BinPath.

.PARAMETER Json
    Con ListOnly o DryRun emette un piano JSON senza creare link, scrivere INI o avviare processi.

.PARAMETER Mode
    "Direct" (default): avvia direttamente llama-server sul modello specificato.
    "Router": avvia llama-server con --models-dir e un file INI generato automaticamente
              (--models-preset) contenente i flag ottimali per CIASCUN modello.

.PARAMETER ModelsMax
    In modalita' Router: massimo numero di modelli caricati in RAM contemporaneamente (default: 2).
    Un modello Q4_0 14B + KV cache a 64k occupa ~15 GB: con 2 modelli simultanei si saturano ~30 GB
    dei 48 GB totali, lasciando ~18 GB per Windows 11 e il client locale.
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
    [string]$Qwen4Mode = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_QWEN4_MODE)) { $env:HEXAGON_QWEN4_MODE.Trim().ToLowerInvariant() } else { "efficiency" }),
    [string]$CpuRange = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_RANGE)) { $env:HEXAGON_CPU_RANGE.Trim() } else { "" }),
    [string]$CpuStrict = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_CPU_STRICT)) { $env:HEXAGON_CPU_STRICT.Trim() } else { "" }),
    [string]$BinPath = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_BIN_PATH)) { $env:HEXAGON_BIN_PATH.Trim() } else { Join-Path $env:USERPROFILE "llama-cpp\llama-bin-win-cpu-arm64" }),
    [string]$ModelsDir = $(if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_MODELS_DIR)) { $env:HEXAGON_MODELS_DIR.Trim() } else { Join-Path $env:USERPROFILE ".cache\geniex\models" }),
    [string]$GenieXDir = (Join-Path $env:LOCALAPPDATA "GenieX CLI")
)

$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($Qwen4Mode) -or $Qwen4Mode -eq "b1") { $Qwen4Mode = "efficiency" }
elseif ($Qwen4Mode -eq "l08") { $Qwen4Mode = "balanced" }

function Resolve-PrimeCpuAffinity([string]$RequestedRange, [string]$RequestedStrict) {
    $range = if ($RequestedRange) { $RequestedRange.Trim().ToLowerInvariant() } else { "" }
    if ($range -in @("none", "off")) {
        return [PSCustomObject]@{ CpuRange = $null; CpuStrict = $null }
    }
    if (-not $range) {
        $arch = $env:PROCESSOR_ARCHITECTURE
        $cores = [Environment]::ProcessorCount
        if ($cores -ge 18 -and $arch -match '(?i)arm64|aarch64') {
            $range = "6-17"
        }
    }
    if ($range -and $range -notmatch '^\d+(?:-\d+)?$') {
        throw "Valore CpuRange non valido '$range': atteso 'lo-hi' (es. '6-17'), indice singolo o 'none'."
    }
    $strict = $null
    if ($range) {
        $rawStrict = if ($RequestedStrict) { $RequestedStrict.Trim().ToLowerInvariant() } else { "1" }
        if ($rawStrict -in @("1", "true", "on")) { $strict = "1" }
        elseif ($rawStrict -in @("0", "false", "off")) { $strict = "0" }
        else { throw "Valore CpuStrict non valido '$RequestedStrict': atteso 0 o 1." }
    }
    return [PSCustomObject]@{
        CpuRange = if ($range) { $range } else { $null }
        CpuStrict = $strict
    }
}
$resolvedAffinity = Resolve-PrimeCpuAffinity $CpuRange $CpuStrict
if ($Json -and -not ($ListOnly -or $DryRun)) {
    throw "L'output JSON e' disponibile solo con -ListOnly oppure -DryRun."
}
if ($SkipSync -and $CheckRuntime) {
    throw "Specificare -SkipSync oppure -CheckRuntime, non entrambi."
}

# Percorsi base
$ServerExe = Join-Path $BinPath "llama-server.exe"

# Prima preparazione inclusa: non richiede un llama-server gia' installato.
# Inventario e anteprima non installano il runtime e non richiedono l'eseguibile.
if (-not $ListOnly -and -not $DryRun) {
    if (-not $SkipSync) {
        $syncScript = Join-Path $PSScriptRoot "sync-geniex.ps1"
        & $syncScript -BinPath $BinPath -GenieXDir $GenieXDir -Apply:(-not $CheckRuntime)
        if ($LASTEXITCODE -ne 0) { throw "Preparazione runtime fallita (exit $LASTEXITCODE)." }
    }
    $missingExeMsg = if ($SkipSync) { "llama-server.exe non trovato in $BinPath." } else { "llama-server.exe non trovato dopo il bootstrap." }
    if (-not (Test-Path -LiteralPath $ServerExe -PathType Leaf)) { throw $missingExeMsg }
}

# -------------------------------------------------------------
# Caricamento parser GGUF condiviso (inspect-gguf.ps1)
# -------------------------------------------------------------
$inspectCandidates = @(
    (Join-Path $PSScriptRoot "plugins\hexagon-runtime\assets\scripts\inspect-gguf.ps1"),
    (Join-Path $PSScriptRoot "inspect-gguf.ps1")
)
$inspectScript = $inspectCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $inspectScript) { throw "Parser GGUF non disponibile: inspect-gguf.ps1 non trovato." }
if (-not ('GgufModelMeta' -as [type])) {
    & $inspectScript -TypeOnly
} else {
    Write-Verbose "GgufModelMeta gia' caricato in questa sessione PowerShell; si riusa la versione esistente."
}
if (-not ('GgufModelMeta' -as [type])) { throw "Parser GGUF non disponibile." }

function Read-GgufMetaSafe([string]$FilePath, [switch]$FailOnError) {
    try {
        return [GgufModelMeta]::Parse($FilePath)
    } catch {
        $fileName = [System.IO.Path]::GetFileName($FilePath)
        if ($FailOnError) {
            Write-Error "Impossibile analizzare i metadati GGUF di '$fileName': $($_.Exception.Message)"
            exit 1
        }
        if (-not $Json) {
            Write-Warning "File GGUF ignorato ($fileName): $($_.Exception.Message)"
        }
        return $null
    }
}

# -------------------------------------------------------------
# Motore Decisionale Euristico basato sulla Telemetria Hardware
# -------------------------------------------------------------
function Get-HexagonOptimalConfig([GgufModelMeta]$meta) {
    $sizeGB = [Math]::Round($meta.FileSizeBytes / 1GB, 2)
    $isMoE = ($meta.ExpertCount -gt 0 -and $meta.ExpertUsedCount -gt 0)
    $hasSWA = ($meta.SlidingWindow -gt 0)
    $quantName = if ($meta.QuantName) { $meta.QuantName.Trim() } else { "" }
    $fileType = [long]$meta.FileType
    $blockCount = [long]$meta.BlockCount
    $isKQuant = ($quantName -eq "K-Quants")
    $isIQ4NL = ($fileType -eq 23 -or $fileType -eq 25 -or $quantName -match 'IQ4_NL')
    $isIQQuant = ($quantName -eq "IQ-Quants" -or $quantName -match '^IQ\d' -or ($fileType -ge 19 -and $fileType -le 31 -and $fileType -ne 21))
    $isMXFP4 = ($fileType -eq 38 -or $quantName -match 'MXFP4')
    $isType36PlusOther = (-not $isMXFP4) -and ($fileType -ge 36 -or $quantName -match '^(?:TQ[12]_0|Type_(?:3[6-9]|[4-9]\d|\d{3,}))$')
    $isSubByteCompact = ($isIQQuant -or $isMXFP4 -or $isType36PlusOther)
    $isSplitMultiShard = ($meta.SplitCount -gt 1 -or $meta.SplitNo -gt 0)
    $quantLabel = if ($quantName) { $quantName } else { "Type_$fileType" }

    $dev = "HTP0"
    $ts = $null
    $nglOverride = $null
    $poll = $null
    $strategy = ""
    $ctx = 65536
    $ctxReason = ""

    # Regola 1: Selezione Dispositivo e Split Vettoriale
    if ($isIQQuant -and -not $isIQ4NL) {
        # ggml-opencl.dll implementa kernel nativi IQ1..IQ4; libggml-htp-v81.so supporta solo IQ4_NL
        $dev = "GPUOpenCL"
        $ts = $null
        $strategy = "IQ-Quants ($quantLabel): 100% GPUOpenCL -- kernel IQ nativi su Adreno senza fallback CPU HTP0"
    } elseif ($isMoE) {
        if ($meta.Architecture -eq "lfm2moe") {
            # L'ibrido HTP0+GPUOpenCL va in access violation (0xC0000005) su lfm2moe;
            # GPUOpenCL puro carica senza crash e batte HTP0 su prefill, decode e loadTimeMs.
            $dev = "GPUOpenCL"
            $ts = $null
            $strategy = "MoE lfm2moe: 100% GPUOpenCL (nessun crash su GPU pura; load piu' rapido; l'ibrido HTP0+GPUOpenCL causa 0xC0000005)"
        } elseif ($meta.Architecture -eq "qwen4exp" -and (-not $isIQQuant -or $isIQ4NL) -and (-not $isSplitMultiShard) -and $sizeGB -gt 22.5 -and $sizeGB -le 31.0) {
            if ($Qwen4Mode -eq "throughput") {
                $dev = "none"
                $ts = $null
                $nglOverride = 0
                $strategy = "MoE qwen4exp throughput (${quantLabel} ${sizeGB}GB): CPU pura (none, -ngl 0, repack attivo; massimo tg128 e load ~10s)"
            } elseif ($Qwen4Mode -eq "balanced") {
                $dev = "HTP0"
                $ts = $null
                $nglOverride = 8
                $poll = 100
                $strategy = "MoE qwen4exp L08/balanced (${quantLabel} ${sizeGB}GB): ibrido contiguo HTP0 -ngl 8 (splits 2/4, carico ~19s, alternativa prestazionale short-session; picchi/temp CPU piu' alti)"
            } else {
                # qwen4exp non-split >22.5GB (es. Q4_0 29.96GB, Q3_K_S 26.65GB): B1 (95,5 + OPBATCH=512 + pinning Prime 6-17 + poll=100) massimizza tok/W ed e' sostenuto fino a 64k
                $dev = "HTP0,GPUOpenCL"
                $ts = "95,5"
                $poll = 100
                $strategy = "MoE qwen4exp B1/95-5 (${quantLabel} ${sizeGB}GB): HTP0 + coda output su GPUOpenCL (~0.4-0.5 GiB, 3 splits, OPBATCH=512, riferimento sostenuto tok/W fino a 64k)"
            }
        } elseif (($isKQuant -or $isType36PlusOther) -and $sizeGB -gt 13.5) {
            # K-Quants e Type_36+ non-MXFP4 > 13.5 GB possono superare il limite OpenCL 2 GiB su output.weight BF16/FP16
            $dev = "HTP0"
            $ts = $null
            if ($isType36PlusOther) {
                $strategy = "MoE ${quantLabel} (>13.5GB): 100% NPU HTP0 (guardia buffer OpenCL 2GB per output.weight BF16/FP16 e kernel sub-byte)"
            } else {
                $strategy = "MoE K-Quants (>13.5GB): 100% NPU HTP0 (guardia buffer OpenCL 2GB su output.weight BF16/FP16)"
            }
        } elseif ($sizeGB -le 13.5) {
            $dev = "GPUOpenCL"
            $ts = $null
            $strategy = "MoE <=13.5GB (${quantLabel}): 100% GPUOpenCL (evita split ibridi 80/20, carico ~2x piu' rapido e nessuno spill CPU HTP0)"
        } elseif ($sizeGB -le 22.5) {
            $dev = "GPUOpenCL"
            $ts = $null
            $strategy = "MoE ${quantLabel} (13.5-22.5GB): 100% GPUOpenCL (evita spill CPU per-tensore su HTP0 e rientra nel budget Adreno OpenCL)"
        } else {
            # Oltre ~22.5 GiB (budget OpenCL ~23.3 GiB) GPUOpenCL genera commit privato elevato e cala in decode
            $dev = "HTP0"
            $ts = $null
            $strategy = "MoE ${quantLabel} (>22.5GB): 100% NPU HTP0 (evita saturazione commit OpenCL >22.5GB e massimizza efficienza/decode)"
        }
    } else {
        # Modelli Densi (Full Self-Attention)
        if ($sizeGB -le 6.0) {
            # Modelli densi compatti (<= 6 GB)
            $dev = "HTP0"
            $ts = $null
            if ($isSubByteCompact) {
                $strategy = "Dense Compatto ${quantLabel} (<=6GB): 100% NPU HTP0"
            } else {
                $strategy = "Dense Compatto (<=6GB): 100% NPU HTP0 (prefill >2.3x vs GPU, circa meta' potenza rail)"
            }
        } elseif ($sizeGB -le 13.5) {
            $dev = "HTP0"
            $ts = $null
            if ($isType36PlusOther) {
                $strategy = "Dense Medio ${quantLabel} (6-13.5GB): 100% NPU HTP0 (prefill >2.2x e meta' consumo rail rispetto a GPU/ibridi; ctx prudente 32k)"
            } else {
                $strategy = "Dense Medio ${quantLabel} (6-13.5GB): 100% NPU HTP0 (prefill >2.2x e ~50% potenza rail rispetto a GPU/ibridi)"
            }
        } elseif ($isKQuant -or $isType36PlusOther) {
            # K-Quants e Type_36+ non-MXFP4 mantengono output.weight in BF16/FP16 (>2 GiB OpenCL buffer limit)
            $dev = "HTP0"
            $ts = $null
            if ($isType36PlusOther) {
                $strategy = "Dense Enorme ${quantLabel} (>13.5GB): 100% NPU HTP0 (evita overflow buffer OpenCL 2GB)"
            } else {
                $strategy = "Dense Enorme K-Quants (>13.5GB): 100% NPU HTP0 (evita overflow buffer OpenCL 2GB per output.weight BF16)"
            }
        } else {
            $dev = "HTP0"
            $ts = $null
            $strategy = "Dense Enorme ${quantLabel} (>13.5GB): 100% NPU HTP0 (+67.3% pp512 vs 50/50 a d=0; confermare a contesto lungo -d 16384; qualify mantiene 50,50 / GPUOpenCL come fallback FastRPC)"
        }
    }

    # Regola 2: Limite Buffer FastRPC (1 GiB), OpenCL (2 GiB) e Dimensione Contesto (-c)
    # Il driver Qualcomm qcnspmcdm8480.sys rifiuta singoli descrittori >= 1 GiB (1.073.741.824 byte) con errore 0x200.
    if ($hasSWA) {
        if ($isType36PlusOther) {
            $ctx = [Math]::Min(65536, $meta.ContextLength)
            if ($ctx -eq 0) { $ctx = 65536 }
            $ctxReason = "Sliding Window ($($meta.SlidingWindow)) su ${quantLabel}: 64k conservativo"
        } else {
            # Sliding Window Attention: la cache attiva e' ridotta, 131k e' sicuro
            $ctx = [Math]::Min(131072, $meta.ContextLength)
            if ($ctx -eq 0) { $ctx = 131072 }
            $ctxReason = "Sliding Window attivo (window: $($meta.SlidingWindow)): 131k token sicuro e leggerissimo in RAM"
        }
    } elseif ($isMoE) {
        if ($isType36PlusOther -and $sizeGB -gt 13.5) {
            $ctx = 32768
            $ctxReason = "MoE >13.5GB ${quantLabel}: limitato a 32k per pressione buffer/repack"
        } else {
            $ctx = 65536
            $ctxReason = "MoE: 64k token ottimale (KV Cache nativa f16 senza collo di bottiglia)"
        }
    } elseif ($isSubByteCompact -and $sizeGB -gt 13.5) {
        $ctx = 32768
        $ctxReason = "Dense >13.5GB ${quantLabel}: limitato a 32k per buffer KV/output sotto 1-2 GiB"
    } elseif ($isType36PlusOther -and $sizeGB -ge 4.5) {
        $ctx = 32768
        $ctxReason = "Dense >=4.5GB ${quantLabel}: limitato a 32k per alta densita' layer/FastRPC"
    } elseif ($isSubByteCompact -and ($sizeGB -ge 4.5 -or $blockCount -ge 40)) {
        $ctx = 65536
        $ctxReason = "Dense sub-byte >=4.5GB (${quantLabel}): limitato a 64k per KV cache/FastRPC"
    } elseif ($sizeGB -ge 7.0) {
        # Dense 14B/27B: 128k sfora il limite di 1 GiB sul buffer FastRPC (1026 MB -> crash). 64k consuma 513 MB -> perfetto
        $ctx = 65536
        $ctxReason = "Dense >=7GB: limitato a 64k per rispettare il limite FastRPC NPU < 1 GiB (Error 0x200)"
    } else {
        $ctx = [Math]::Min(65536, $meta.ContextLength)
        if ($ctx -eq 0) { $ctx = 65536 }
        $ctxReason = "Contesto standard per coding agent (64k)"
    }

    # Non superare il limite di contesto GGUF, anche con MoE/dense.
    if ($meta.ContextLength -gt 0) {
        $ctx = [Math]::Min([long]$ctx, [long]$meta.ContextLength)
    }

    $overrideKv = $null
    $tokPre = if ($meta.PSObject.Properties['TokenizerPre'] -and $meta.TokenizerPre) { $meta.TokenizerPre.Trim().ToLowerInvariant() } else { "" }
    if ($tokPre -eq "qwen4") {
        $overrideKv = "tokenizer.ggml.pre=str:qwen35"
    }

    return [PSCustomObject]@{
        Device = $dev
        TensorSplit = $ts
        NGpuLayers = $nglOverride
        ContextSize = $ctx
        ContextReason = $ctxReason
        Strategy = $strategy
        IsMoE = $isMoE
        ActiveParamsEst = if ($isMoE) { "$($meta.ExpertUsedCount) / $($meta.ExpertCount) exp" } else { "100% dense" }
        SizeGB = $sizeGB
        OverrideKv = $overrideKv
        Poll = $poll
        Threads = 12
        ThreadsBatch = 12
        BatchSize = 4096
        UBatchSize = 512
    }
}

# -------------------------------------------------------------
# Scansione Modelli Disponibili
# -------------------------------------------------------------
function Test-MmprojGguf([string]$FileName) {
    return ($FileName -match '(?i)(?:^mmproj|-mmproj)')
}

function Test-NonPrimarySplitGguf([string]$FileName) {
    if ($FileName -match '-(\d+)-of-(\d+)\.gguf$') {
        return ([int]$Matches[1] -gt 1)
    }
    return $false
}

if (-not (Test-Path -LiteralPath $ModelsDir -PathType Container)) {
    throw "Cache modelli assente: $ModelsDir. Scaricare un GGUF con GenieX (geniex pull) oppure indicare -ModelsDir."
}

$seenFileNames = @{}
$allGguf = @(Get-ChildItem -Path $ModelsDir -Filter "*.gguf" -Recurse -File |
    Where-Object { -not (Test-MmprojGguf $_.Name) -and -not (Test-NonPrimarySplitGguf $_.Name) } |
    Sort-Object @{ Expression = { $_.DirectoryName -ne $ModelsDir } }, FullName |
    ForEach-Object {
        $key = $_.Name.ToLowerInvariant()
        if (-not $seenFileNames.ContainsKey($key)) {
            $seenFileNames[$key] = $true
            $_
        }
    })
if (@($allGguf).Count -eq 0) {
    Write-Error "Nessun file .gguf trovato in $ModelsDir"
    exit 1
}

if ($ListOnly) {
    if (-not $Json) { Write-Host "`n=== MODELLI DISPONIBILI IN $ModelsDir ===" -ForegroundColor Cyan }
    $table = foreach ($file in $allGguf) {
        $meta = Read-GgufMetaSafe $file.FullName
        if ($meta -and $meta.SplitNo -eq 0) {
            $cfg = Get-HexagonOptimalConfig $meta
            [PSCustomObject]@{
                name = $file.Name
                path = $file.FullName
                alias = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
                architecture = $meta.Architecture
                model_name = $meta.ModelName
                quantization = $meta.QuantName
                size_gb = $cfg.SizeGB
                device = $cfg.Device
                tensor_split = $cfg.TensorSplit
                context_size = $cfg.ContextSize
                is_moe = $cfg.IsMoE
                active_params = $cfg.ActiveParamsEst
                strategy = $cfg.Strategy
            }
        }
    }
    if ($Json) {
        @{ models_dir = $ModelsDir; models = @($table) } | ConvertTo-Json -Depth 4
    } else {
        $table | Select-Object @{N='NomeFile';E={$_.name}}, @{N='Arch';E={$_.architecture}},
            @{N='Quant';E={$_.quantization}}, @{N='SizeGB';E={$_.size_gb}}, @{N='Backend';E={$_.device}},
            @{N='Split';E={if ($_.tensor_split) { $_.tensor_split } else { '100%' }}},
            @{N='Contesto';E={"$([Math]::Round($_.context_size / 1024))k"}} | Format-Table -AutoSize
    }
    exit 0
}

$loadMode = "mmap"
if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_LOAD_MODE)) {
    $rawLoadMode = $env:HEXAGON_LOAD_MODE.Trim().ToLowerInvariant()
    if ($rawLoadMode -notin @("mmap", "mlock")) {
        Write-Error "Valore HEXAGON_LOAD_MODE non valido '$($env:HEXAGON_LOAD_MODE)': valori ammessi: mmap, mlock."
        exit 1
    }
    $loadMode = $rawLoadMode
}

# =============================================================
# MODALITA' ROUTER: genera il file INI e avvia multi-modello
# =============================================================
if ($Mode -eq "Router") {
    if (-not $Json) {
        Write-Host "`n========================================================" -ForegroundColor Cyan
        Write-Host " MODALITA' ROUTER: Auto-Configurazione per-modello" -ForegroundColor Cyan
        Write-Host "========================================================" -ForegroundColor Cyan
    }

    $iniPath = Join-Path $PSScriptRoot "hexagon-models.ini"
    $iniLines = @()
    $iniLines += "version = 1"
    $iniLines += ""
    $iniLines += "# ============================================"
    $iniLines += "# Generato automaticamente da launch-hexagon.ps1"
    $iniLines += "# Data: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
    $iniLines += "# Piattaforma: Snapdragon X2 Elite Extreme"
    $iniLines += "# ============================================"
    $iniLines += ""
    $iniLines += "# Default globali applicati a tutti i modelli"
    $iniLines += "[*]"
    $iniLines += "flash-attn = on"
    $iniLines += "n-gpu-layers = 999"
    $iniLines += "parallel = 1"
    $iniLines += "load-mode = $loadMode"
    $iniLines += "fit = off"
    $iniLines += "threads = 12"
    $iniLines += "threads-batch = 12"
    $iniLines += "batch-size = 4096"
    $iniLines += "ubatch-size = 512"
    if ($resolvedAffinity.CpuRange) {
        $iniLines += "cpu-range = $($resolvedAffinity.CpuRange)"
        $iniLines += "cpu-range-batch = $($resolvedAffinity.CpuRange)"
        if ($resolvedAffinity.CpuStrict) {
            $iniLines += "cpu-strict = $($resolvedAffinity.CpuStrict)"
            $iniLines += "cpu-strict-batch = $($resolvedAffinity.CpuStrict)"
        }
    }
    $iniLines += "context-shift = true"
    $iniLines += ""

    $modelCount = 0
    $planModels = @()
    $seenAliases = @{}
    foreach ($file in $allGguf) {
        $alias = [System.IO.Path]::GetFileNameWithoutExtension($file.Name)
        if ($seenAliases.ContainsKey($alias)) { continue }
        $seenAliases[$alias] = $true
        $meta = Read-GgufMetaSafe $file.FullName
        if (-not $meta) { continue }
        if ($meta.Architecture -eq "clip" -or $meta.Architecture -eq "" -or $meta.SplitNo -gt 0) {
            # Artefatto non autonomo (es. proiettore multimodale clip o shard split secondario)
            continue
        }

        $cfg = Get-HexagonOptimalConfig $meta
        $planModels += [PSCustomObject]@{
            name = $file.Name; path = $file.FullName; alias = $alias
            architecture = $meta.Architecture; model_name = $meta.ModelName
            quantization = $meta.QuantName; size_gb = $cfg.SizeGB
            device = $cfg.Device; tensor_split = $cfg.TensorSplit; n_gpu_layers = $cfg.NGpuLayers
            context_size = $cfg.ContextSize; override_kv = $cfg.OverrideKv; poll = $cfg.Poll; strategy = $cfg.Strategy
        }

        $iniLines += "# --- $($meta.ModelName) ($($cfg.SizeGB) GB, $($meta.Architecture), $($meta.QuantName)) ---"
        $iniLines += "# Strategia: $($cfg.Strategy)"
        $iniLines += "[$alias]"
        $iniLines += "model = $($file.FullName)"
        $iniLines += "device = $($cfg.Device)"
        if ($cfg.TensorSplit) { $iniLines += "tensor-split = $($cfg.TensorSplit)" }
        if ($null -ne $cfg.NGpuLayers) { $iniLines += "n-gpu-layers = $($cfg.NGpuLayers)" }
        $iniLines += "ctx-size = $($cfg.ContextSize)"
        if ($cfg.OverrideKv) { $iniLines += "override-kv = $($cfg.OverrideKv)" }
        if ($cfg.Poll) { $iniLines += "poll = $($cfg.Poll)" }

        $mmprojPathResolved = $null
        $mmprojCandidates = @(
            "mmproj-$($alias)-f16.gguf",
            "mmproj-$($alias)-BF16.gguf",
            "mmproj-$alias.gguf"
        )
        foreach ($searchDir in @($file.DirectoryName, $ModelsDir) | Select-Object -Unique) {
            foreach ($mp in $mmprojCandidates) {
                $mpPath = Join-Path $searchDir $mp
                if (Test-Path -LiteralPath $mpPath -PathType Leaf) {
                    $mmprojPathResolved = $mpPath
                    break
                }
            }
            if ($mmprojPathResolved) { break }
        }
        if (-not $mmprojPathResolved -and $file.DirectoryName -ne $ModelsDir) {
            $dirMmproj = Get-ChildItem -LiteralPath $file.DirectoryName -Filter "mmproj*.gguf" -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($dirMmproj) { $mmprojPathResolved = $dirMmproj.FullName }
        }
        if ($mmprojPathResolved) {
            $iniLines += "mmproj = $mmprojPathResolved"
        }

        $iniLines += ""
        $modelCount++
        if (-not $Json) {
            Write-Host " [+] $alias" -ForegroundColor Green -NoNewline
            Write-Host " -> $($cfg.Device)$(if ($cfg.TensorSplit) { " [-ts $($cfg.TensorSplit)]" }) | ctx $([Math]::Round($cfg.ContextSize / 1024))k | $($cfg.SizeGB) GB" -ForegroundColor Gray
        }
    }

    $cliArgs = @(
        "--host", $BindHost,
        "--port", $Port,
        "--jinja",
        "--agent",
        "-lv", "3",
        "--models-preset", $iniPath,
        "--models-max", $ModelsMax
    )

    $envOpBatch = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_OPBATCH)) { $env:HEXAGON_OPBATCH.Trim() } else { "512" }
    $envVtcmSize = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_VTCM_SIZE)) { $env:HEXAGON_VTCM_SIZE.Trim() } else { "8M" }
    if ($Json) {
        @{
            mode = "Router"; server = $ServerExe; models_dir = $ModelsDir
            ini_path = $iniPath; ini_content = ($iniLines -join "`n") + "`n"
            models = @($planModels); cli_args = @($cliArgs)
            bind_host = $BindHost; port = $Port; models_max = $ModelsMax
            qwen4_mode = $Qwen4Mode; htp_opbatch = $envOpBatch; htp_vtcm_size = $envVtcmSize
            cpu_range = $resolvedAffinity.CpuRange; cpu_strict = $resolvedAffinity.CpuStrict
        } | ConvertTo-Json -Depth 5
        exit 0
    }

    if (-not $DryRun) {
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllLines($iniPath, $iniLines, $utf8NoBom)
        Write-Host "`n Generato: $iniPath ($modelCount modelli configurati)" -ForegroundColor Yellow
    } else {
        Write-Host "`n [DRY RUN] Generazione INI simulata: $iniPath ($modelCount modelli configurati)" -ForegroundColor Yellow
    }
    Write-Host " Modelli simultanei in RAM: max $ModelsMax" -ForegroundColor Yellow
    Write-Host "========================================================`n" -ForegroundColor Cyan

    $env:ADSP_LIBRARY_PATH = $BinPath
    $env:GGML_HEXAGON_OPBATCH = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_OPBATCH)) { $env:HEXAGON_OPBATCH.Trim() } else { "512" }
    $env:GGML_HEXAGON_VTCM_SIZE = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_VTCM_SIZE)) { $env:HEXAGON_VTCM_SIZE.Trim() } else { "8M" }

    if ($DryRun) {
        Write-Host "[DRY RUN] Comando che verrebbe eseguito:" -ForegroundColor Yellow
        Write-Host "& `"$ServerExe`" $($cliArgs -join ' ')" -ForegroundColor White
        Write-Host "`nContenuto hexagon-models.ini:" -ForegroundColor Yellow
        $iniLines | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkGray }
        exit 0
    }

    $logBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE "AppData\Local" } else { [IO.Path]::GetTempPath() }
    $serverLogDir = Join-Path $logBase "Hexagon\logs"
    [void][IO.Directory]::CreateDirectory($serverLogDir)
    $env:LLAMA_ARG_LOG_FILE = Join-Path $serverLogDir "llama-server.log"

    Write-Host "Avvio llama-server.exe ROUTER su porta $Port con $modelCount modelli..." -ForegroundColor Green
    Write-Host "Endpoint OpenAI compatibile: http://127.0.0.1:$Port/v1" -ForegroundColor Cyan
    Write-Host "I modelli vengono caricati on-demand alla prima richiesta.`n" -ForegroundColor Cyan

    Push-Location -Path $BinPath
    try {
        & $ServerExe @cliArgs
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
}

# =============================================================
# MODALITA' DIRECT: singolo modello con configurazione ottimale
# =============================================================

# Selezione del Modello
$targetModelFile = $null

if ($Model -ne "") {
    # Risolvi se percorso assoluto o nome file
    if (Test-Path $Model) {
        $targetModelFile = Get-Item $Model
    } else {
        $candidate = Join-Path $ModelsDir $Model
        if (Test-Path $candidate) {
            $targetModelFile = Get-Item $candidate
        } else {
            # Ricerca parziale
            $matches = $allGguf | Where-Object { $_.Name -like "*$Model*" }
            if (@($matches).Count -gt 1) {
                throw "Modello ambiguo: $Model. Specifica un nome GGUF esatto."
            }
            if (@($matches).Count -eq 1) {
                $targetModelFile = @($matches)[0]
            } else {
                Write-Error "Modello '$Model' non trovato in $ModelsDir"
                exit 1
            }
        }
    }
} else {
    # Selezione automatica agnostica del modello primario migliore disponibile in -ModelsDir
    $bestFile = $null
    $bestScore = [double]::NegativeInfinity
    foreach ($candidate in $allGguf) {
        $metaCandidate = Read-GgufMetaSafe $candidate.FullName
        if ($metaCandidate -and ($metaCandidate.Architecture -eq "clip" -or $metaCandidate.SplitNo -gt 0)) {
            continue
        }
        $gb = if ($metaCandidate -and $metaCandidate.FileSizeBytes -gt 0) {
            [double]$metaCandidate.FileSizeBytes / 1GB
        } else {
            [double]$candidate.Length / 1GB
        }
        $score = 0.0
        if ($gb -ge 4.0 -and $gb -le 24.0) {
            $score += 80.0
            if ($gb -ge 4.5 -and $gb -le 18.0) { $score += 25.0 }
        } elseif ($gb -gt 24.0) {
            $score += 55.0
        } elseif ($gb -ge 2.0) {
            $score -= 20.0
        } else {
            $score -= 120.0
        }
        if ($candidate.Name -match '(?i)coder|instruct') {
            $score += 10.0
        }
        if ($null -eq $bestFile -or $score -gt $bestScore -or ($score -eq $bestScore -and [string]::CompareOrdinal($candidate.Name, $bestFile.Name) -lt 0)) {
            $bestFile = $candidate
            $bestScore = $score
        }
    }
    $targetModelFile = if ($bestFile) { $bestFile } else { $allGguf[0] }
    if (-not $Json) { Write-Host "Nessun modello specificato. Selezione automatica: $($targetModelFile.Name)" -ForegroundColor Green }
}

$meta = Read-GgufMetaSafe $targetModelFile.FullName -FailOnError
if (-not $meta) {
    Write-Error "Impossibile analizzare i metadati GGUF del file selezionato."
    exit 1
}
if ($meta.SplitNo -gt 0) {
    Write-Error "Impossibile avviare uno shard split secondario ($($targetModelFile.Name), split.no=$($meta.SplitNo)): selezionare il primo shard (00001-of-...)."
    exit 1
}
$cfg = Get-HexagonOptimalConfig $meta

if (-not $Json) {
    Write-Host "`n========================================================" -ForegroundColor Cyan
    Write-Host " ANALISI HARDWARE METADATI: $($targetModelFile.Name)" -ForegroundColor Cyan
    Write-Host "========================================================" -ForegroundColor Cyan
    Write-Host " * Nome Modello:      $($meta.ModelName)" -ForegroundColor White
    Write-Host " * Architettura:      $($meta.Architecture) (Tipo: $($cfg.ActiveParamsEst))" -ForegroundColor White
    Write-Host " * Formato Quant:     $($meta.QuantName) (ID: $($meta.FileType))" -ForegroundColor White
    Write-Host " * Dimensione Disco:  $($cfg.SizeGB) GiB" -ForegroundColor White
    Write-Host " * Layer / Teste KV:  $($meta.BlockCount) layer | $($meta.HeadCount) Q-heads | $($meta.HeadCountKv) KV-heads" -ForegroundColor White
    if ($meta.SlidingWindow -gt 0) {
        Write-Host " * Sliding Window:    Attiva ($($meta.SlidingWindow) token)" -ForegroundColor Magenta
    }
    Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host " STRATEGIA DI ACCELERAZIONE OTTIMALE:" -ForegroundColor Yellow
    Write-Host " * Backend:           $($cfg.Device)$(if ($cfg.TensorSplit) { " [-ts $($cfg.TensorSplit)]" })$(if ($null -ne $cfg.NGpuLayers) { " [-ngl $($cfg.NGpuLayers)]" })$(if ($cfg.Poll) { " [--poll $($cfg.Poll)]" })" -ForegroundColor Green
    Write-Host " * Motivazione:       $($cfg.Strategy)" -ForegroundColor Gray
    Write-Host " * Dimensione Ctx:    $($cfg.ContextSize) token ($([Math]::Round($cfg.ContextSize / 1024))k)" -ForegroundColor Green
    Write-Host " * Vincolo Ctx:       $($cfg.ContextReason)" -ForegroundColor Gray
    Write-Host " * CPU Oryon Core:    $($cfg.Threads) thread LLM$(if ($resolvedAffinity.CpuRange) { " | pin $($resolvedAffinity.CpuRange) (strict=$($resolvedAffinity.CpuStrict))" })" -ForegroundColor Green
    Write-Host " * Batching / FA:     -b $($cfg.BatchSize) -ub $($cfg.UBatchSize) -fa on --context-shift" -ForegroundColor Green
    Write-Host "========================================================`n" -ForegroundColor Cyan
}

# -------------------------------------------------------------
# Costruzione Argomenti per llama-server.exe
# -------------------------------------------------------------
$directNgl = if ($null -ne $cfg.NGpuLayers) { "$($cfg.NGpuLayers)" } else { "999" }
$cliArgs = @(
    "--host", $BindHost,
    "--port", $Port,
    "--jinja",
    "--agent",
    "-np", "1",
    "-lm", $loadMode,
    "-lv", "3",
    "-ngl", $directNgl,
    "-c", $cfg.ContextSize,
    "--context-shift",
    "-b", $cfg.BatchSize,
    "-ub", $cfg.UBatchSize,
    "-tb", $cfg.ThreadsBatch,
    "-t", $cfg.Threads,
    "-fit", "off",
    "-dev", $cfg.Device,
    "-fa", "on"
)

if ($resolvedAffinity.CpuRange) {
    $cliArgs += @("-Cr", $resolvedAffinity.CpuRange, "-Crb", $resolvedAffinity.CpuRange)
    if ($resolvedAffinity.CpuStrict) {
        $cliArgs += @("--cpu-strict", $resolvedAffinity.CpuStrict, "--cpu-strict-batch", $resolvedAffinity.CpuStrict)
    }
}
if ($cfg.TensorSplit) {
    $cliArgs += @("-ts", $cfg.TensorSplit)
}
if ($cfg.OverrideKv) {
    $cliArgs += @("--override-kv", $cfg.OverrideKv)
}
if ($cfg.Poll) {
    $cliArgs += @("--poll", "$($cfg.Poll)")
}

$cliArgs += @("-m", $targetModelFile.FullName, "--alias", [System.IO.Path]::GetFileNameWithoutExtension($targetModelFile.Name))

$directOpBatch = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_OPBATCH)) { $env:HEXAGON_OPBATCH.Trim() } else { "512" }
$directVtcmSize = if (-not [string]::IsNullOrWhiteSpace($env:HEXAGON_VTCM_SIZE)) { $env:HEXAGON_VTCM_SIZE.Trim() } else { "8M" }

if ($Json) {
    @{
        mode = "Direct"; server = $ServerExe; model = $targetModelFile.FullName
        alias = [System.IO.Path]::GetFileNameWithoutExtension($targetModelFile.Name)
        metadata = [PSCustomObject]@{
            name = $meta.ModelName; architecture = $meta.Architecture
            quantization = $meta.QuantName; file_type = $meta.FileType
            size_gb = $cfg.SizeGB; context_length = $meta.ContextLength
            block_count = $meta.BlockCount; head_count = $meta.HeadCount
            head_count_kv = $meta.HeadCountKv; sliding_window = $meta.SlidingWindow
            expert_count = $meta.ExpertCount; expert_used_count = $meta.ExpertUsedCount
        }
        config = [PSCustomObject]@{
            device = $cfg.Device; tensor_split = $cfg.TensorSplit
            n_gpu_layers = if ($null -ne $cfg.NGpuLayers) { $cfg.NGpuLayers } else { 999 }
            poll = $cfg.Poll; qwen4_mode = $Qwen4Mode
            cpu_range = $resolvedAffinity.CpuRange; cpu_strict = $resolvedAffinity.CpuStrict
            htp_opbatch = $directOpBatch; htp_vtcm_size = $directVtcmSize
            context_size = $cfg.ContextSize; strategy = $cfg.Strategy
            context_reason = $cfg.ContextReason; threads = $cfg.Threads
            threads_batch = $cfg.ThreadsBatch; batch_size = $cfg.BatchSize
            ubatch_size = $cfg.UBatchSize
        }
        cli_args = @($cliArgs); bind_host = $BindHost; port = $Port
    } | ConvertTo-Json -Depth 5
    exit 0
}

# -------------------------------------------------------------
# Configurazione Variabili d'Ambiente FastRPC / Hexagon
# -------------------------------------------------------------
$env:ADSP_LIBRARY_PATH = $BinPath
$env:GGML_HEXAGON_OPBATCH = $directOpBatch
$env:GGML_HEXAGON_VTCM_SIZE = $directVtcmSize

if ($DryRun) {
    Write-Host "[DRY RUN] Comando che verrebbe eseguito:" -ForegroundColor Yellow
    Write-Host "& `"$ServerExe`" $($cliArgs -join ' ')" -ForegroundColor White
    exit 0
}

$logBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } elseif ($env:USERPROFILE) { Join-Path $env:USERPROFILE "AppData\Local" } else { [IO.Path]::GetTempPath() }
$serverLogDir = Join-Path $logBase "Hexagon\logs"
[void][IO.Directory]::CreateDirectory($serverLogDir)
$env:LLAMA_ARG_LOG_FILE = Join-Path $serverLogDir "llama-server.log"

Write-Host "Avvio llama-server.exe su porta $Port..." -ForegroundColor Green
Write-Host "Endpoint OpenAI compatibile locale: http://127.0.0.1:$Port/v1`n" -ForegroundColor Cyan

Push-Location -Path $BinPath
try {
    & $ServerExe @cliArgs
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
