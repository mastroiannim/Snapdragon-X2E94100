# CODE_MAP — The Index

> Mappatura directory → responsabilità, entry point, moduli core, relazioni tra "entità" (file di stato) e modelli API.
> Percorsi relativi alla root del repo. Riferimenti `file:linea` verificati al 2026-12-18.

## 1. Directory → responsabilità

| Path | Responsabilità | Tracciato git |
| --- | --- | --- |
| [`/`](../) (root) | launcher PowerShell/batch, config curated (`llama-swap.yaml`), script setup/sync/benchmark, doc operativa | sì (eccetto sotto) |
| [`.github/workflows/`](../.github/workflows/) | CI: `plugin-checks.yml` (TS+asset), `powershell-static.yml` (parse+test PS) | sì |
| [`docs/`](../) | `COMPATIBILITY.md` (contratto hardware+evidenza), `HEXAGON_LOCAL_CODING_AGENT.md` (guida operativa), + questa documentazione per agenti | sì |
| [`hermes/`](../hermes/) | template configurazione Hermes Agent: `config.yaml`, `env.template`, `SYSTEM_PROMPT_WINDOWS_ARM64.md` | sì |
| [`plugins/hexagon-runtime/`](../plugins/hexagon-runtime/) | pacchetto TS `@hexagon/runtime`: planner CLI, discovery/qualify/sync, generazione INI/YAML, asset PowerShell canonical | sì (eccetto sotto) |
| `plugins/hexagon-runtime/src/` | 21 moduli sorgente (vedi §3) | sì |
| `plugins/hexagon-runtime/tests/` | 21 suite Vitest + `helpers.ts` (fake DI) | sì |
| `plugins/hexagon-runtime/assets/` | `hardware-policy.json` (policy dichiarativa) + `scripts/` (canonical PS: `benchmark-hexagon.ps1`, `hexagon-common.psm1`, `runtime-update.psm1`, `sync-geniex.ps1`) | sì |
| `plugins/hexagon-runtime/dist/` | build `tsc` (CLI `cli.js` + moduli ESM) | no (gitignored) |
| `plugins/hexagon-runtime/node_modules/`, `coverage/` | dipendenze dev, report coverage | no |
| [`tests/`](../tests/) | 4 suite PowerShell di integration (fixture isolate, eseguite in CI) | sì |
| `models/` | checkpoint HF locale `Qwen3.5-0.8B-weight-space-programming` (safetensors, tokenizer, config) — artefatto locale, nessuna pipeline di conversione nel repo | no |
| `.venv/` | Python 3.14.10 ARM64 + `hermes-agent` editable (repo esterno) | no |
| `hexagon-models.ini` (root) | INI generato dal plugin (istanza locale 2026-12-12) | no |
| `BENCHMARK_AUTO.md` + `.telemetry.json` (root) | report benchmark locale + telemetry (102 record) | no |

## 2. Entry points

| Entry point | Tipo | Flusso |
| --- | --- | --- |
| [llama-server-all.bat](../llama-server-all.bat) | batch | valida prerequisiti + `llama-swap -validate` + check inline PS (macro YAML, GGUF, sync GenieX) → avvia `llama-swap.exe --config llama-swap.yaml --listen 127.0.0.1:${HEXAGON_PORT:-8080} --watch-config` |
| [launch-hermes.ps1](../launch-hermes.ps1) / [launch-hermes.bat](../launch-hermes.bat) | PS wrapper | config check → auto-start llama-swap se offline → `.venv\Scripts\hermes.exe` (opz. `chat -q`) |
| [setup-hermes.ps1](../setup-hermes.ps1) | PS | prerequisiti, `.venv`, install editable hermes-agent (uv/pip), valida YAML, genera `%USERPROFILE%\.hermes\*` |
| [launch-hexagon.ps1](../launch-hexagon.ps1) | PS | sync runtime → `node dist/cli.js plan --json` → env `ADSP_LIBRARY_PATH`/`GGML_HEXAGON_*` → `llama-server.exe` Direct/Router (:18803); `-ListOnly`/`-DryRun`/`-Json`/`-CheckRuntime`/`-SkipSync` |
| [sync-geniex.ps1](../sync-geniex.ps1) (root) | **wrapper 2 righe** | delega a [assets/scripts/sync-geniex.ps1](../plugins/hexagon-runtime/assets/scripts/sync-geniex.ps1) (`-CheckOnly -Json -Apply -AutoConfirm -Force -NoStopServer -UpdateGenieX`) |
| [benchmark-hexagon.ps1](../benchmark-hexagon.ps1) (root) | **wrapper 2 righe** | delega a [assets/scripts/benchmark-hexagon.ps1](../plugins/hexagon-runtime/assets/scripts/benchmark-hexagon.ps1) |
| `node dist/cli.js <cmd>` / bin `hexagon` | CLI TS | comandi: `sync` (default), `llama-swap`\|`swap-config`, `status`, `plan` ([cli.ts](../plugins/hexagon-runtime/src/cli.ts)). Comandi legacy `setup`/`validate` rimossi |
| [tests/*.ps1](../tests/) | PS test | marker `*=PASS` (vedi [DEVELOPMENT.md](DEVELOPMENT.md) §6.2) |

## 3. Moduli core `plugins/hexagon-runtime/src/`

| Modulo | Responsabilità | Export chiave (linea) |
| --- | --- | --- |
| [types.ts](../plugins/hexagon-runtime/src/types.ts) | contratti condivisi DI: `OsDeps`, fn types, costanti backend/orchestrator/porta | `RUNTIME_BACKEND_KINDS` (8), `ORCHESTRATOR_KINDS` (17), `ROUTER_PORT=18803` (21), `OsDeps` (79) |
| [os.ts](../plugins/hexagon-runtime/src/os.ts) | **unico adapter OS reale** (child_process/fs/fetch); sanitize PSModulePath PS7→5.1 | `nodeDeps` (149), `nodeExec` (72), `nodeSpawn` (100), `sanitizeWindowsPowerShellModulePath` (30) |
| [cli.ts](../plugins/hexagon-runtime/src/cli.ts) | dispatch comandi, parse flag, piano di lancio | `parseFlags` (137), `buildLaunchPlan` (312), `main` (530) |
| [backend.ts](../plugins/hexagon-runtime/src/backend.ts) | Strategy `RuntimeBackend` ×3 + factory + risoluzione config scoped | `RuntimeBackend` (137), `resolveBackendConfig` (330), `GeniexGraftBackend` (672), `LlamaCppNativeBackend` (762), `GeniexNativeBackend` (1024), `createRuntimeBackend` (1284), `createResolvedBackendContext` (1318), `probeGeniexEndpoint` (938) |
| [gguf.ts](../plugins/hexagon-runtime/src/gguf.ts) | parser binario GGUF streaming (64 KiB, seek, mai file intero) | `parseGgufMetadata` (345), `GgufMetadata` (17), `isNonPrimarySplitFile` (10) |
| [discovery.ts](../plugins/hexagon-runtime/src/discovery.ts) | scan cache, classificazione, allocazione ottimale, render/sync INI | `classifyGgufModel` (156), `calculateOptimalConfig` (230), `isHeavyMoeTarget` (210), `inspectGguf` (428), `scanModels` (570), `renderModelsIni` (908), `generateModelsIni` (944), `syncDiscoveredModelsToIni` (1155), `applySmallModelGpuRouting` (808), `needsHardRestart` (1394) |
| [qualify.ts](../plugins/hexagon-runtime/src/qualify.ts) | gate empirico UNTESTED→CERTIFIED, registro modelli | `buildCandidateProfiles` (232), `selectWinningCandidate` (427), `qualifyModel` (571), `loadRegistry` (92), `saveRegistry` (109), `defaultRegistryPath` (80), `QualificationProfile` (63) |
| [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts) | policy hardware + override env/INI, default runtime | `getHardwarePolicy` (51), `resolveRuntimeTuningConfig` (324), `extractExplicitTuningOverrides` (270), `detectDefaultPrimeCpuRange` (110), `DEFAULT_RUNTIME_TUNING` (123), `LOAD_MODES`/`KV_CACHE_TYPES`/`HEAVY_MOE_POLICIES` (58-65) |
| [presets.ts](../plugins/hexagon-runtime/src/presets.ts) | riconciliazione idempotente profilo certificato Qwen4 (per famiglia/quant, non per nome) | `isEligibleForQwen4Preset` (70), `reconcileIniTextWithCertifiedPresets` (226), `reconcileCertifiedPresetsOnStartup` (328), `DEFAULT_QWEN4_CACHE_RAM_MIB=0` (37) |
| [process.ts](../plugins/hexagon-runtime/src/process.ts) | lifecycle `llama-server.exe`: spawn/probe/stop/reload, INI, path default | `parseModelsIni` (145), `buildDirectArgs` (231), `buildRouterArgs` (209), `serverEnv` (330), `ensureServer` (466), `probeRouter` (414), `stopServer` (817), `getLoadedModels` (842), `unloadConflictingRouterModels` (885), `restartServer` (1008), `reloadServerIfStale` (1110), `ensureModelsIni` (1294), `defaultPaths` (1350), `resolveIniPath` (104), `BUNDLED_*` (82-86) |
| [llama-swap.ts](../plugins/hexagon-runtime/src/llama-swap.ts) | generazione YAML deterministica, gruppi/TTL, risoluzione exe/config | `renderLlamaSwapConfig` (554), `generateLlamaSwapConfig` (795), `syncLlamaSwapConfig` (935), `syncLlamaSwapConfigFromIni` (996), `resolveLlamaSwapExecutable` (235), `resolveOrchestratorConfig` (150), `buildLlamaSwapArgs` (214), `extractModelIdsFromLlamaSwapYaml` (744), default TTL 300/health 60/soglia heavy 13.5 GB (53-55) |
| [sync.ts](../plugins/hexagon-runtime/src/sync.ts) | allineamento GenieX↔llama.cpp (hash/commit/file), invoke wrapper PS | `REQUIRED_RUNTIME_FILES` (12), `HTP_SO_PATTERN` (19), `checkRuntime` (274), `inspectRuntimeStatus` (301), `ensureRuntime` (514), `runSyncScript` (450), `extractGeniexHash` (81), `extractLlamaCommit` (87) |
| [bootstrap.ts](../plugins/hexagon-runtime/src/bootstrap.ts) | ciclo bootstrap unificato delegato al backend | `runBootstrapCycle` (227), `BootstrapCycleOptions` (79) |
| [health.ts](../plugins/hexagon-runtime/src/health.ts) | readiness polling + status report | `waitForHealth` (46), `probeHealth` (93), `collectStatus` (258), `HEALTH_INTERVAL_MS=1000`/`MAX_ATTEMPTS=30` (43-44) |
| [watchdog.ts](../plugins/hexagon-runtime/src/watchdog.ts) | sorveglianza router 15 s, recover su down, wait su loading | `startWatchdog` (29), `WATCHDOG_INTERVAL_MS` (10) |
| [watcher.ts](../plugins/hexagon-runtime/src/watcher.ts) | monitoraggio cache modelli 60 s, auto-qualify con consenso | `startModelWatcher` (81), `enableAutoBenchmark` default false (61-62), `WATCHER_DEFAULT_INTERVAL_MS` (76) |
| [telemetry.ts](../plugins/hexagon-runtime/src/telemetry.ts) | parser log llama-server/bench: offload reale, warm-up, throughput, CPU spill | `parseLlamaLogs` (217), `RealOffloadTelemetry` (10), `ParsedLlamaLogs` (39) |
| [benchmark.ts](../plugins/hexagon-runtime/src/benchmark.ts) | esecuzione/parsing report benchmark PS | `runBenchmark` (156), `parseBenchReport` (58), `resolveBenchScript` (121), `isBenchmarkActive` (137) |
| [config.ts](../plugins/hexagon-runtime/src/config.ts) | Selezione dinamica main/small model e candidate pool (layer Kilo rimosso) | `selectBestModels`, `buildCandidatePool`, `isDefaultBinPath`, `outputLimitFor`, `DEFAULT_MODEL_ID` |
| [models.ts](../plugins/hexagon-runtime/src/models.ts) | catalogo dinamico + context window (registry→INI→fallback 65536) | `contextWindowFor` (25), `listKnownModels` (69), `outputLimitFor`, `DEFAULT_CONTEXT_WINDOW` (18) |
| [utils.ts](../plugins/hexagon-runtime/src/utils.ts) | loopback guard, fetch timeout, scoped values, stime GGUF | `assertLoopbackHost` (37), `resolveScopedValue`, `fetchWithTimeout`, `estimateSizeGbFromId`, `normalizePathForCompare`, `getCliFlagValue` |

### Grafo dipendenze (alto livello, dagli import verificati)

```mermaid
flowchart TD
    CLI[cli.ts] --> BACK[backend.ts]
    CLI --> CONF[config.ts]
    CLI --> DISC[discovery.ts]
    CLI --> HL[health.ts]
    CLI --> SWAP[llama-swap.ts]
    CLI --> PROC[process.ts]
    CLI --> QUAL[qualify.ts]
    CLI --> TUNE[tuning.ts]
    CLI --> PRE[presets.ts]
    BACK --> SWAP
    BACK --> PROC
    BACK --> SYNC[sync.ts]
    BACK --> HL
    BOOT[bootstrap.ts] --> BACK
    BOOT --> DISC
    BOOT --> SWAP
    BOOT --> PROC
    BOOT --> PRE
    DISC --> GGUF[gguf.ts]
    DISC --> CONF
    DISC --> QUAL
    DISC --> TUNE
    DISC --> PROC
    SWAP --> DISC
    SWAP --> PROC
    SWAP --> CONF
    SWAP --> QUAL
    PROC --> DISC
    PROC --> SWAP
    PROC --> HL
    PROC --> TUNE
    QUAL --> DISC
    QUAL --> BENCH[benchmark.ts]
    QUAL --> TUNE
    BENCH --> PROC
    BENCH --> TEL[telemetry.ts]
    HL --> TEL
    WATCH[watcher.ts] --> DISC
    WATCH --> SWAP
    WATCH --> QUAL
    WATCH --> PROC
    WATCH --> PRE
    CONF --> MODELS[models.ts]
    CONF --> PROC
    CONF --> QUAL
    MODELS --> PROC
    PRE --> CONF
    PRE --> PROC
    PRE --> TUNE
    OS[os.ts] -.->|adapter reale| TYPES[types.ts]
    UTILS[utils.ts] --> TYPES
```

Nota: `process.ts ↔ llama-swap.ts ↔ discovery.ts` hanno dipendenze circolari a livello di modulo (gestite con import type/re-export); non introdurre nuovi cicli.

## 4. Asset PowerShell canonical

| File | Responsabilità | Export/funzioni chiave |
| --- | --- | --- |
| [hexagon-common.psm1](../plugins/hexagon-runtime/assets/scripts/hexagon-common.psm1) | helper condivisi launcher/benchmark | `Get-HexagonHardwarePolicy` (5, cache+fallback), `Resolve-PrimeCpuAffinity` (45), `Test-AuxiliaryGguf` (94), `Invoke-CliCaptured` (104), `Get-WindowsPowerShellModulePath` (126), `Format-RuntimeStatusLine` (140); export a 171-178 |
| [runtime-update.psm1](../plugins/hexagon-runtime/assets/scripts/runtime-update.psm1) | bootstrap/update transazionale runtime | `Sync-HexagonRuntime` (492), `Get-HexagonRuntimeStatus` (596), `Get-GenieRuntime` (51), `Get-LlamaReleaseAsset` (286), `Find-CompatibleNeighborRelease` (241), `Assert-RuntimeArchive` (392), `Assert-Arm64Executable` (429), `Stop/Start-RuntimeProcesses` (455/468); export 621 |
| [sync-geniex.ps1](../plugins/hexagon-runtime/assets/scripts/sync-geniex.ps1) | entry CLI sync (check/apply/update GenieX, JSON envelope) | param 9-19; `-CheckOnly` → `Get-HexagonRuntimeStatus`; default → `Sync-HexagonRuntime` |
| [benchmark-hexagon.ps1](../plugins/hexagon-runtime/assets/scripts/benchmark-hexagon.ps1) | benchmark multi-profilo con PMIC, discovery GGUF, report MD+JSON | param 1-23 (`-Models -Device -TensorSplit -LoadMode -Poll -Depth -Repetitions -ReportPath -SkipReportWrite`…); guardia anti-parallelo 70-74; rail PMIC 77-99; fix JSON `]` mancante 110-114 |

## 5. "Entità DB" ↔ modelli API (nessun DB: file di stato)

| Entità (file) | Schema (tipo TS/PS) | Consumatore API |
| --- | --- | --- |
| `models-registry.json` | `ModelsRegistry = Record<string, QualificationProfile>` ([qualify.ts](../plugins/hexagon-runtime/src/qualify.ts):63-78): `modelId, status(certified\|incompatible), device, tensorSplit?, nGpuLayers?, poll?, contextWindow, metrics?, candidates?, objective?, error?, timestamp` | `GET /v1/models` (catalogo), provider config, INI/YAML |
| `hexagon-models.ini` | `ModelsIni { globals: [*], models: Record<name, ModelConfig> }` ([process.ts](../plugins/hexagon-runtime/src/process.ts):127-142): `model, device, tensorSplit, ctxSize, nGpuLayers, mmproj, flags{}` | `llama-server` Router mode (`--models-preset`); CLI `parseModelsIni` |
| `llama-swap.yaml` | YAML: `healthCheckTimeout, logLevel, sendLoadingState, includeAliasesInList, macros{llama-bin, models-dir, srv-base, npu-compact, gpu-moe, qwen4-hybrid}, models{<id>: aliases?, ttl, env[], cmd}, groups{<name>: swap, exclusive, members[]}` ([llama-swap.yaml](../llama-swap.yaml)) | `llama-swap.exe` → spawn `llama-server.exe` per modello; alias `hexagon/<id>` esposti in `/v1/models` |
| Header GGUF | `GgufMetadata` ([gguf.ts](../plugins/hexagon-runtime/src/gguf.ts):17-36): `architecture, context_length, block_count, expert_count/expert_used_count, sliding_window, file_type, quant_name, is_moe, size_gb, tokenizer_pre?, split_*` | input di `calculateOptimalConfig` → `OptimalConfig` ([discovery.ts](../plugins/hexagon-runtime/src/discovery.ts):64) |
| `.hermes/config.yaml` | YAML Hermes: `model, auxiliary.*, compression, delegation, terminal, agent, telemetry, approvals` ([hermes/config.yaml](../hermes/config.yaml)) | Hermes Agent → `POST /v1/chat/completions` |
| `BENCHMARK_AUTO.md.telemetry.json` | `{generatedAt, results[{model, profile, test, tokPerSec, stdDev, loadTimeMs, warmUpMs, benchWallMs, offload}]}` (verificato, 102 record) | `parseBenchReport`/`parseLlamaLogs` → registry metrics |
| `hexagon-runtime.json` (dir bin) | manifest `{GenieXCommit, FrontendVersion, Release, InstalledUtc, Files[{Name, Size, Sha256}]}` ([runtime-update.psm1](../plugins/hexagon-runtime/assets/scripts/runtime-update.psm1):553-558) | verifiche integrità/rollback |

Relazione chiave: **GGUF header → (policy) → OptimalConfig → (qualify empirico) → QualificationProfile → INI/YAML → processo server → `/v1/models` + log → telemetry → registry**. Il contesto esposto al consumer è `contextWindowFor`: registry certified → INI `ctx-size` → fallback 65536 ([models.ts](../plugins/hexagon-runtime/src/models.ts):25-40).

## 6. Artefatti esterni al repo (non documentabili dal codice)

- `hermes-agent` (sorgente): repo separato `C:\Users\ioxdu\workspace\hermes-agent` (editable install).
- Binari: GenieX CLI, `llama-swap.exe`, `llama-server.exe`/`llama-bench.exe`, DLL GGML/HTP — installati fuori repo, versioni verificabili solo a runtime (`--version`).
- Pesi GGUF in `%USERPROFILE%\.cache\geniex\models`; checkpoint HF in `models/` (gitignored).
