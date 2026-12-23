# ARCHITECTURE — The Blueprint

> Stack di orchestrazione per inferenza LLM locale offline su **Windows 11 ARM64 nativo** (Snapdragon X2 Elite, NPU Hexagon `HTP0` + GPU Adreno `GPUOpenCL` + CPU Oryon).
> **Non è una web app**: non esistono frontend HTTP, backend REST applicativo, database relazionale o code di messaggi. Il "prodotto" è una pipeline di configurazione/avvio di server di inferenza OpenAI-compatible su loopback.
> Verificato sul codice al 2026-12-18. Dove un elemento non esiste: **Non definito**.

## 1. Stack tecnologico

| Layer | Tecnologia | Versione/contratto | Posizione |
| --- | --- | --- | --- |
| Agent (consumer) | Hermes Agent, Python ARM64 nativo | Python 3.14.10 ARM64 (venv creato con `uv`); `hermes-agent==0.0.0` **editable install da repo esterno** `C:\Users\ioxdu\workspace\hermes-agent`; `openai==2.54.0`, `httpx==0.28.1`, `pydantic==2.14.1`, `ruamel.yaml==0.18.16` (verificato in `.venv`) | `.venv/` (gitignored); template in [hermes/](../hermes/) |
| Orchestratore modelli | `llama-swap.exe` (binario esterno, non nel repo) | config YAML con macro, gruppi, TTL, health check | `%LOCALAPPDATA%\Hexagon\llama-swap.exe`; config [llama-swap.yaml](../llama-swap.yaml) |
| Server inferenza | `llama-server.exe` (llama.cpp ARM64, backend GGML Hexagon/OpenCL) | "binary graft": frontend llama.cpp + runtime DLL GenieX (`ggml-hexagon.dll`, `libggml-htp-vNN.so`, `libggml-htp.cat`) | `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64` |
| Runtime vendor | Qualcomm GenieX CLI | `geniex.exe --version` espone `LlamaCPP Runtime Hash`; allineamento commit verificato | `%LOCALAPPDATA%\GenieX CLI` |
| Planner/CLI | `@hexagon/runtime` — TypeScript ESM, Node.js ≥ 20 | `typescript ^5.3.3` (strict, ES2022, NodeNext), `vitest ^1.2.0` + `@vitest/coverage-v8`; **zero dipendenze runtime** (solo devDependencies) | [plugins/hexagon-runtime/](../plugins/hexagon-runtime/package.json) |
| Automation host | PowerShell 5.1 (`powershell.exe`) + batch `.bat` | niente WSL2, niente utility POSIX; Execution Policy: usare `-ExecutionPolicy Bypass` o shim `.cmd` per npm/npx | script root + [assets/scripts/](../plugins/hexagon-runtime/assets/scripts/) |
| Modelli | GGUF quantizzati (Q4_0, Q3_K_S, Q4_K_M…) | cache locale, header binario parsato in streaming | `%USERPROFILE%\.cache\geniex\models` (override `HEXAGON_MODELS_DIR`) |
| Database | **Non definito** — nessun DB. Persistenza = file JSON/INI/YAML (vedi §6) | — | — |
| Infra/Cloud | **Non definito** — nessun Terraform/K8s/Docker. Tutto locale, loopback-only | — | — |

Hardware target (da [docs/COMPATIBILITY.md](COMPATIBILITY.md) e [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json)): Snapdragon X2E-94-100, 48 GB LPDDR5x unificata, HTP v81 + dma64, ≥ 18 core con Prime range `6-17`.

## 2. Topologia runtime

Due percorsi distinti, due porte:

| Percorso | Endpoint | Orchestratore | Avvio |
| --- | --- | --- | --- |
| **Hermes Agent** (principale) | `http://127.0.0.1:8080/v1` | `llama-swap` (16 preset in `llama-swap.yaml`) | [llama-server-all.bat](../llama-server-all.bat) o auto-start in [launch-hermes.ps1](../launch-hermes.ps1):382-400 |
| **Standalone plugin** | `http://127.0.0.1:18803/v1` (`ROUTER_PORT`, [types.ts](../plugins/hexagon-runtime/src/types.ts):21) | `llama-server` Direct/Router (default, [types.ts](../plugins/hexagon-runtime/src/types.ts):19) oppure `llama-swap` via `--orchestrator` | [launch-hexagon.ps1](../launch-hexagon.ps1) → `node dist/cli.js plan` |

```mermaid
flowchart TD
    subgraph consumer["Consumer (Python ARM64)"]
        H["Hermes Agent<br/>.venv\Scripts\hermes.exe"]
    end
    subgraph orch["Orchestrazione"]
        LS["llama-swap.exe<br/>127.0.0.1:8080<br/>llama-swap.yaml (macro, gruppi, TTL)"]
        CLI["@hexagon/runtime CLI<br/>dist/cli.js (sync|llama-swap|status|plan)"]
        LH["launch-hexagon.ps1<br/>llama-server Direct/Router :18803"]
    end
    subgraph server["llama-server.exe (GenieX graft)"]
        SRV["GGML graph executor<br/>--jinja (OpenAI tool calling)<br/>/health /metrics /slots /v1/*"]
    end
    subgraph hw["Snapdragon X2 Elite"]
        NPU["HTP0 — NPU Hexagon v81<br/>FastRPC / MCDM<br/>ADSP_LIBRARY_PATH"]
        GPU["GPUOpenCL — Adreno"]
        CPU["Oryon CPU<br/>Prime 6-17, cpu-strict"]
    end
    H -->|"OpenAI /v1/chat/completions"| LS
    LS -->|"cmd macro-espanso, spawn per modello"| SRV
    CLI -->|"plan/sync/bootstrap"| LH
    LH --> SRV
    SRV --> NPU
    SRV --> GPU
    SRV --> CPU
```

### Flusso Request/Response (percorso Hermes)

```mermaid
sequenceDiagram
    participant H as Hermes Agent
    participant S as llama-swap :8080
    participant L as llama-server.exe
    participant N as HTP0/GPUOpenCL
    H->>S: POST /v1/chat/completions (model=Qwen4-35B-A3B-Agent)
    alt modello non residente
        S->>L: spawn cmd con ${PORT} allocata
        L->>N: allocazione grafo HTP (warm-up)
        S->>L: GET /health (healthCheckTimeout 180s)
        L-->>S: 200 ready (503 loading durante warm-up)
    end
    S->>L: proxy richiesta
    L-->>H: risposta OpenAI-compatible (tool calls via --jinja)
    Note over S: ttl 900s (Agent) / 120s (Helper):<br/>unload automatico dopo inattività
```

- Il modello primario `Qwen4-35B-A3B-Agent-128K` (mantenuto anche `Qwen4-35B-A3B-Agent` a `64K`) gira ibrido `HTP0,GPUOpenCL -ts 95,5 --poll 100`, embedding su CPU (`-ot`), KV `f16`, `--ctx-size 131072`, `--cache-ram 0`, `--reasoning-budget 0` ([llama-swap.yaml](../llama-swap.yaml)).
- `Spark-X2.6-1.7B-Helper` è **isolato sui Prime core `12-17`** (`--device none -ngl 0 -t 6 -Cr 12-17`, KV `q8_0`, ctx `65536`, senza `-n 2048`, env `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, ttl `120`) nel gruppo `cpu-helpers` (`swap: false`): non scarica mai il primario dalla NPU né si sovrappone a `Muse-Glimmer-1.5-30B-Q4_0` (`-t 6 -Cr 6-11`).
- Gruppo `snapdragon-exclusive`: `swap: true, exclusive: false` — i modelli pesanti NPU/GPU si alternano tra loro; il Helper CPU resta residente.

### Flusso Data (GGUF → configurazione)

Il planner **non usa liste statiche di modelli**: legge l'header binario di ogni `.gguf` e calcola l'allocazione.

```mermaid
flowchart LR
    G[".gguf in cache<br/>(scan ricorsivo)"] --> P["gguf.ts parseGgufMetadata<br/>streaming 64 KiB, mai file intero"]
    P --> C["discovery.ts classifyGgufModel<br/>+ calculateOptimalConfig"]
    POL["assets/hardware-policy.json<br/>(memory bands, quirks, heavyMoeProfiles)"] --> C
    C --> Q["qualify.ts qualifyModel<br/>gate empirico llama-bench<br/>(solo con consenso)"]
    Q --> R["models-registry.json<br/>%LOCALAPPDATA%\Hexagon<br/>certified | incompatible"]
    C --> INI["discovery.ts renderModelsIni<br/>hexagon-models.ini (generato)"]
    R --> INI
    INI --> Y["llama-swap.ts renderLlamaSwapConfig<br/>llama-swap.yaml (workspace)"]
    R --> Y
    Y --> SRV["llama-server / llama-swap"]
    INI --> SRV
```

Regole di allocazione ([discovery.ts](../plugins/hexagon-runtime/src/discovery.ts):230-425, policy in [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json)):

| Classe GGUF (solo metadati binari) | Device | Contesto |
| --- | --- | --- |
| IQ-Quants (eccetto `IQ4_NL`) | `GPUOpenCL` (kernel IQ nativi Adreno) | da classe |
| Dense ≤ 6 GB / 6–13.5 GB | `HTP0` 100% | 65536 (32768 per Type_36+ ≥ 4.5 GB) |
| Dense > 13.5 GB | `HTP0` (K-Quants/Type_36+: guardia buffer OpenCL 2 GiB su `output.weight`) | 32768–65536 |
| MoE ≤ 13.5 GB | `GPUOpenCL` (evita split ibridi 80/20 e spill CPU) | 65536 |
| MoE 13.5–22.5 GB | `GPUOpenCL`; K-Quants/Type_36+ → `HTP0` | 65536 (32768 Type_36+ > 13.5 GB) |
| Heavy MoE 22.5–31 GB non-split | `HEXAGON_HEAVY_MOE_POLICY`: `efficiency` (default) `HTP0,GPUOpenCL -ts 95,5 --poll 100`; `balanced` `HTP0 -ngl 8`; `throughput` `none -ngl 0` | 65536 |
| MoE > 31 GB o multi-shard > 22.5 GB | `HTP0` | — |
| Architetture in `quirks.noHybridSplitArchs` (`lfm2moe`, `lfm3`) | **vietato ibrido** `HTP0,GPUOpenCL` (crash `0xC0000005`) → `GPUOpenCL` puro | — |
| Sliding Window Attention | da classe | 131072 (65536 Type_36+), clamp a `context_length` GGUF |
| `tokenizer.ggml.pre=qwen4` | `--override-kv tokenizer.ggml.pre=str:qwen35` | — |

Contesto sempre clampato al `context_length` dichiarato nel GGUF ([discovery.ts](../plugins/hexagon-runtime/src/discovery.ts):400-403). Pinning Prime `6-17` automatico su ARM64 con ≥ 18 core ([tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):110, [hexagon-common.psm1](../plugins/hexagon-runtime/assets/scripts/hexagon-common.psm1):45-92).

### Flusso Event-driven / polling (nessuna coda di eventi: timer loop)

| Loop | Intervallo | Comportamento | Codice |
| --- | --- | --- | --- |
| `startModelWatcher` | 60 s (`WATCHER_DEFAULT_INTERVAL_MS`) | scansiona cache modelli; nuovi GGUF untested → qualificazione in background **solo se `enableAutoBenchmark: true` (default false, consenso esplicito)**; altrimenti log "Benchmark automatico ignorato" | [watcher.ts](../plugins/hexagon-runtime/src/watcher.ts):61-81 |
| `startWatchdog` | 15 s (`WATCHDOG_INTERVAL_MS`) | catena `setTimeout` non sovrapposta; probe `/health`: `down` → recover (`ensureServer`+`waitForHealth`), `loading` (503 warm-up NPU) → attende senza riavviare; errori notificati, mai fatali | [watchdog.ts](../plugins/hexagon-runtime/src/watchdog.ts):29-63 |
| `waitForHealth` | 1 s × 30 tentativi | readiness router con warm-up HTP | [health.ts](../plugins/hexagon-runtime/src/health.ts):43-46 |
| `llama-swap --watch-config` | — | ricarica YAML a caldo (flag nei launcher) | [launch-hermes.ps1](../launch-hermes.ps1):383, [llama-server-all.bat](../llama-server-all.bat):36 |

## 3. Mapping dei pattern (con evidenze)

| Pattern | Implementazione | Evidenza |
| --- | --- | --- |
| **Ports & Adapters / Dependency Injection** | Tutte le interazioni OS/HTTP/fs passano da tipi funzione iniettabili (`OsDeps`: exec, spawn, fetch, readFile, writeFile, exists, listDir, sleep, now…). `os.ts` è l'unico adapter reale; i test iniettano fake | [types.ts](../plugins/hexagon-runtime/src/types.ts):24-91, [os.ts](../plugins/hexagon-runtime/src/os.ts):1-5, [tests/helpers.ts](../plugins/hexagon-runtime/tests/helpers.ts) |
| **Strategy + Factory** | Contratto `RuntimeBackend` con 3 strategie: `GeniexGraftBackend` (default), `LlamaCppNativeBackend`, `GeniexNativeBackend`; factory `createRuntimeBackend` / `createResolvedBackendContext` | [backend.ts](../plugins/hexagon-runtime/src/backend.ts):137, 672, 762, 1024, 1284, 1318 |
| **Strategy (orchestratore)** | `OrchestratorKind = "llama-server" \| "llama-swap"`, risolto con precedenza opzione > env > workspace > globale | [types.ts](../plugins/hexagon-runtime/src/types.ts):17-19, [llama-swap.ts](../plugins/hexagon-runtime/src/llama-swap.ts):148-174 |
| **Pipeline deterministica** | scan → classify → optimal config → qualify (gate empirico) → registry → render INI/YAML → sync → ensureServer → health | [discovery.ts](../plugins/hexagon-runtime/src/discovery.ts):570, [qualify.ts](../plugins/hexagon-runtime/src/qualify.ts):571, [bootstrap.ts](../plugins/hexagon-runtime/src/bootstrap.ts):227 |
| **Policy-as-data (declarative rules)** | Bande di memoria, quirks e profili heavy-MoE in JSON esterno, consumati sia da TS (`getHardwarePolicy`) sia da PS (`Get-HexagonHardwarePolicy`, con fallback inline identico) | [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json), [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):41-55, [hexagon-common.psm1](../plugins/hexagon-runtime/assets/scripts/hexagon-common.psm1):5-43 |
| **Repository (file-based)** | `models-registry.json` come registro di qualificazione (`loadRegistry`/`saveRegistry`, `ModelsRegistry = Record<string, QualificationProfile>`) | [qualify.ts](../plugins/hexagon-runtime/src/qualify.ts):78-130 |
| **Idempotent reconciliation** | `reconcileCertifiedPresetsOnStartup` / `reconcileIniTextWithCertifiedPresets`: garantisce il profilo certificato per famiglia/quantizzazione (mai per nome file), rimuove sezioni legacy `-Quiet` | [presets.ts](../plugins/hexagon-runtime/src/presets.ts):1-14, 226, 328 |
| **Transactional update + rollback** | `Sync-HexagonRuntime`: lock file, staging separato, SHA-256, verifica PE ARM64, manifest `hexagon-runtime.json`, backup + rollback su failure, restart processi | [runtime-update.psm1](../plugins/hexagon-runtime/assets/scripts/runtime-update.psm1):492-594 |
| **Wrapper / Canonical asset** | Gli script root `benchmark-hexagon.ps1` e `sync-geniex.ps1` sono wrapper di 2 righe che delegano agli asset canonical nel plugin; la CI verifica l'esistenza dei canonical | [benchmark-hexagon.ps1](../benchmark-hexagon.ps1), [sync-geniex.ps1](../sync-geniex.ps1), [plugin-checks.yml](../.github/workflows/plugin-checks.yml):52-73 |
| **Scoped config resolution** | Precedenza uniforme `opzione > env > default` (`resolveScopedValue`; layer Kilo/JSONC rimosso) | [utils.ts](../plugins/hexagon-runtime/src/utils.ts), [backend.ts](../plugins/hexagon-runtime/src/backend.ts):330-400 |
| **Observer (callback hooks)** | Watcher con `onQualified`, `onModelsDiscovered`, `onUntestedIgnored`, `onError`; watchdog con `onError` | [watcher.ts](../plugins/hexagon-runtime/src/watcher.ts):44-47, [watchdog.ts](../plugins/hexagon-runtime/src/watchdog.ts):21 |
| Clean Architecture / CQRS | **Non definito** — non presenti come strutture formali; la separazione adapter/dominio è realized via DI (sopra) | — |

## 4. Bootstrap e sincronizzazione runtime

`runBootstrapCycle` ([bootstrap.ts](../plugins/hexagon-runtime/src/bootstrap.ts):227) orchestra, delegando all'adapter `RuntimeBackend`:

1. **Allineamento runtime** (`sync.ts ensureRuntime`): confronta `geniex.exe --version` (`LlamaCPP Runtime Hash`) con `llama-server.exe --version` (commit); verifica file richiesti (`ggml.dll`, `ggml-hexagon.dll`, `libggml-htp.cat`, `ggml-opencl.dll`, `libggml-htp-vNN.so` — [sync.ts](../plugins/hexagon-runtime/src/sync.ts):12-19). Se disallineato → `sync-geniex.ps1 -Apply -NoStopServer -Json`.
2. **Catalogo locale**: `ensureModelsIni` + scan/discovery + reconcile presets → `hexagon-models.ini`; con orchestratore `llama-swap` → `syncLlamaSwapConfig(FromIni)`.
3. **Server**: `ensureServer` (spawn con `ADSP_LIBRARY_PATH` obbligatorio sulla dir runtime, [process.ts](../plugins/hexagon-runtime/src/process.ts):1-8) → `waitForHealth`.
4. **Reload**: `reloadServerIfStale` / `restartServer` se il catalogo è cambiato (`needsHardRestart`).

Il percorso `geniex-native` salta l'INI e sincronizza i modelli remoti da `/v1/models` (solo loopback, [cli.ts](../plugins/hexagon-runtime/src/cli.ts):775-810).

## 5. Superficie API (server di inferenza, non codice applicativo)

Endpoint esposti da `llama-server.exe`/`llama-swap` e consumati dal plugin:

| Endpoint | Uso nel repo |
| --- | --- |
| `GET /v1/models` | catalogo live (`getLoadedModels`, [process.ts](../plugins/hexagon-runtime/src/process.ts):842); probe online in [launch-hermes.ps1](../launch-hermes.ps1):85 |
| `POST /v1/chat/completions` | inferenza Hermes (OpenAI tool calling con `--jinja`) |
| `GET /health` | readiness/watchdog (`probeHealth`, [health.ts](../plugins/hexagon-runtime/src/health.ts):93) |
| `GET /metrics`, `--slots` | telemetria Prometheus-like e slot attivi (flag in `srv-base`, [llama-swap.yaml](../llama-swap.yaml):16) |

Autenticazione: placeholder locale `sk-local` ([hermes/env.template](../hermes/env.template)). **Nessun endpoint non-loopback consentito**: `assertLoopbackHost` / `assertLlamaSwapLoopback` ([utils.ts](../plugins/hexagon-runtime/src/utils.ts):37, [llama-swap.ts](../plugins/hexagon-runtime/src/llama-swap.ts):198), whitelist `127.0.0.1|localhost|::1` nei launcher.

## 6. Stato e persistenza (sostituisce il DB)

| File | Scrittore | Lettore | Tracciato git |
| --- | --- | --- | --- |
| [llama-swap.yaml](../llama-swap.yaml) (root) | umano (curated) + plugin (`generateLlamaSwapConfig` in workspace) | `llama-swap.exe` | sì |
| `hexagon-models.ini` (root o `%LOCALAPPDATA%\Hexagon`) | plugin (`renderModelsIni`, `ensureModelsIni`) | `llama-server` Router mode, `parseModelsIni` | **no** (gitignored, generato) |
| `%LOCALAPPDATA%\Hexagon\models-registry.json` | `qualify.ts saveRegistry` | discovery/models/presets (`loadRegistry`) | no (fuori repo) |
| `%USERPROFILE%\.hermes\{.env,config.yaml}` | `setup-hermes.ps1` dai template [hermes/](../hermes/) | Hermes Agent | no (fuori repo) |
| `BENCHMARK_AUTO.md` + `.telemetry.json` | `benchmark-hexagon.ps1` | `benchmark.ts parseBenchReport` | **no** (gitignored; presenti localmente) |
| `%LOCALAPPDATA%\Hexagon\logs\llama-server.log` | server (`LLAMA_ARG_LOG_FILE`) | `telemetry.ts parseLlamaLogs`, `collectStatus` | no |
| `hexagon-runtime.json` (nella dir bin) | `Sync-HexagonRuntime` (manifest SHA-256) | verifiche integrità | no |

Risoluzione gerarchica INI: workspace → `%LOCALAPPDATA%\Hexagon` → bundled read-only (se presente) → default scrivibile `%LOCALAPPDATA%\Hexagon` ([process.ts](../plugins/hexagon-runtime/src/process.ts):96-125).

## 7. Vincoli architetturali invarianti

1. **Loopback-only**: nessun bind su `0.0.0.0`, nessun endpoint esterno (verificato anche da `setup-hermes.ps1 -VerifyOffline`).
2. **Nessuna lista statica di modelli**: routing solo da metadati GGUF binari + registry empirico ([models.ts](../plugins/hexagon-runtime/src/models.ts):15-16, `TESTED_CONTEXT_WINDOWS = {}`).
3. **KV cache `f16` su HTP0** (q8_0 degrada prefill ~25%, decode 31–49% — [COMPATIBILITY.md](COMPATIBILITY.md) §2); `q8_0` ammesso solo su CPU isolata (Helper).
4. **Mai ibrido `HTP0,GPUOpenCL`** su `lfm2moe`/`lfm3` (quirks policy).
5. **Helper CPU fuori dal gruppo exclusive**: proteggere la KV cache del primario su NPU.
6. **`ADSP_LIBRARY_PATH` tassativo** sulla directory runtime per l'allocazione FastRPC/HTP.
7. **Benchmark mai paralleli** (guardia processi in [benchmark-hexagon.ps1](../plugins/hexagon-runtime/assets/scripts/benchmark-hexagon.ps1):70-74) e **mai automatici senza consenso** (`enableAutoBenchmark` default false).
8. **Read-only di default**: `sync-geniex.ps1` senza `-Apply` non modifica disco né ambiente persistente (test `runtime-readonly.ps1`).

## Riferimenti

- [docs/COMPATIBILITY.md](COMPATIBILITY.md) — contratto hardware, quirks, evidenza empirica
- [docs/HEXAGON_LOCAL_CODING_AGENT.md](HEXAGON_LOCAL_CODING_AGENT.md) — guida operativa (⚠️ alcune sezioni non allineate al codice attuale, vedi [AGENT_RULES.md](AGENT_RULES.md) §Blind spots)
- [CODE_MAP.md](CODE_MAP.md) — indice directory/moduli
- [DEVELOPMENT.md](DEVELOPMENT.md) — setup, env, testing
- [CI_CD_INFRA.md](CI_CD_INFRA.md) — pipeline e quality gate
