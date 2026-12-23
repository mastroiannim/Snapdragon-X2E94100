# DEVELOPMENT — The Manual

> Setup, runtime, stato, errori, testing e Git flow. Comandi verificati su questa macchina (Windows 11 ARM64, PowerShell 5.1) il 2026-12-18.
> Regole ambiente vincolanti: [AGENTS.md](../AGENTS.md) (niente WSL2/POSIX, mai sopprimere stderr, stop dopo 2 fallimenti identici, troncare output lunghi).

## 1. Prerequisiti (stato verificato)

| Componente | Richiesto | Verificato locale |
| --- | --- | --- |
| OS | Windows 11 ARM64, Snapdragon con NPU (MCDM/FastRPC) + OpenCL | ✔ |
| Node.js | ≥ 20 ([README](../README.md)); CI usa 20 | v24.19.0, npm 11.17.0 |
| Python | ARM64 nativo (`platform.machine() == 'ARM64'`) | 3.14.10 ARM64 (uv, `.venv`) |
| `llama-server.exe` | `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64` | ✔ presente |
| `llama-swap.exe` | `%LOCALAPPDATA%\Hexagon\llama-swap.exe` | ✔ presente |
| GenieX CLI | `%LOCALAPPDATA%\GenieX CLI` | ✔ (verificabile con `sync-geniex.ps1 -CheckOnly`) |
| GGUF | `%USERPROFILE%\.cache\geniex\models` | ✔ (incl. `bartowski\OpenUncensored_Qwen4-35B-A3B-Uncensored-GGUF\Qwen4-35B-A3B-Uncensored-Q4_0.gguf` e `Qwen3.5-0.8B-WSP-Q4_0.gguf`) |
| Hermes Agent | repo esterno `hermes-agent` con `pyproject.toml` | ✔ editable da `C:\Users\ioxdu\workspace\hermes-agent` (`hermes-agent==0.0.0`) |

⚠️ **Execution Policy**: su questa macchina tutti gli scope sono `Undefined` (default Restricted). Gli shim `npm.ps1`/`npx.ps1` sono bloccati → usare **`npm.cmd` / `npx.cmd`**, oppure `powershell -NoProfile -ExecutionPolicy Bypass -File <script.ps1>` (pattern usato dai `.bat`).

## 2. Setup rapido

### 2.1 Stack completo Hermes (3 passi, da [README](../README.md))

```powershell
# 1. Verifica prerequisiti, crea .venv ARM64, installa hermes-agent editable,
#    genera %USERPROFILE%\.hermes\.env + config.yaml dai template hermes/
.\setup-hermes.ps1 -HermesRepoDir C:\path\to\hermes-agent -VerifyOffline

# 2. Orchestratore llama-swap su 127.0.0.1:8080 (valida YAML + cache GGUF + sync GenieX)
.\llama-server-all.bat

# 3. Hermes Agent nativo (secondo terminale)
.\launch-hermes.ps1
# query singola non interattiva:
.\launch-hermes.ps1 -Message "List available files in this workspace"
```

`setup-hermes.ps1` ([setup-hermes.ps1](../setup-hermes.ps1)): check piattaforma/loopback/Python ARM64 → crea `.venv` → install con `uv` (export requirements, filtro `httptools`/`firecrawl-anydoc`, pin `cryptography==51.0.1`, `--only-binary :all:`) o fallback `pip install -e` → valida `llama-swap.yaml` con `llama-swap.exe -validate` → check allineamento GenieX → scrive config Hermes (UTF-8 no BOM, replace endpoint). Flag: `-PythonExe -VenvDir -HermesRepoDir -Port -BindHost -CheckOnly -Force -VerifyOffline`. Exit 1 se anche un solo check fallisce.

`launch-hermes.ps1` ([launch-hermes.ps1](../launch-hermes.ps1)): se config mancante esegue setup → probe `GET /v1/models` (timeout 2 s) → se offline avvia `llama-swap.exe --config llama-swap.yaml --listen 127.0.0.1:8080 --watch-config` (minimized) e attende 30×500 ms → setta `HERMES_HOME`, `OPENAI_BASE_URL`, `OPENAI_API_KEY=sk-local` → esegue `.venv\Scripts\hermes.exe`. Flag: `-Port -BindHost -VenvDir -SwapConfig -WorkDir -PickWorkDir -Message -NoAutoStart -CheckOnly -ExtraArgs`. Selezione cartella di lavoro: `-WorkDir` supporta autocompletamento con Tab (directory); al lancio interattivo senza `-WorkDir` (e senza `-Message`) si apre il picker. Picker primario: **dialog grafico nativo Windows** (`FolderBrowserDialog` in processo STA separato, `Select-WorkingDirectoryGui`); fallback: picker console (`Select-WorkingDirectory`: navigazione numerica, filtro/autocomplete per prefisso, `..`, percorso assoluto, Invio=conferma, `q`=annulla). `-PickWorkDir` forza il picker; passare `-WorkDir <percorso>` (anche `.`) lo bypassa.

### 2.2 Server standalone / planner plugin

```powershell
.\launch-hexagon.ps1                    # Direct mode (llama-server.exe, porta 18803)
.\launch-hexagon.ps1 -Mode Router       # Router mode con hexagon-models.ini generato
.\launch-hexagon.ps1 -ListOnly          # inventario GGUF + profili hardware pianificati
.\launch-hexagon.ps1 -DryRun -Json      # piano JSON senza side effect
.\launch-hexagon.ps1 -CheckRuntime      # verifica runtime read-only (no -Apply)
.\sync-geniex.ps1                       # controllo allineamento (read-only)
.\sync-geniex.ps1 -Apply                # bootstrap/update transazionale con backup
.\benchmark-hexagon.ps1                 # benchmark GGUF con telemetry PMIC (mai parallelo)
```

`launch-hexagon.ps1` richiede `plugins/hexagon-runtime/dist/cli.js` buildato (`npm run build`), esegue sync (salvo `-SkipSync`), chiama `node dist/cli.js plan --json`, imposta `ADSP_LIBRARY_PATH`/`GGML_HEXAGON_*` dal piano e avvia il server; log in `%LOCALAPPDATA%\Hexagon\logs\llama-server.log` via `LLAMA_ARG_LOG_FILE`.

### 2.3 Sviluppo del plugin TypeScript

```powershell
# workdir: plugins/hexagon-runtime
npm.cmd ci                # install da package-lock.json
npm.cmd run build         # tsc -> dist/ (ESM, declaration)
npx.cmd tsc --noEmit      # type-check (gate CI)
npx.cmd vitest run        # suite CI: 21 file, 335 test — verificato PASS (~1.6 s)
npm.cmd test              # vitest run --coverage — ⚠️ vedi sotto
npm.cmd run test:watch    # vitest watch
node dist/cli.js status --check-runtime   # diagnostica JSON
node dist/cli.js plan --workspace ..\.. --json
```

✅ **`npm test` verde** (verificato): 335 test / 21 file, soglie `perFile: 90%` ([vitest.config.ts](../plugins/hexagon-runtime/vitest.config.ts):12-18) rispettate da tutti i moduli. La CI esegue `npx vitest run` **senza coverage**. Non abbassare le soglie senza consenso.

## 3. Variabili d'ambiente

### 3.1 Lette dal plugin TS (precedenza: opzione CLI > env > config workspace > config globale)

| Variabile | Significato | Default | Codice |
| --- | --- | --- | --- |
| `HEXAGON_BACKEND` | `geniex-graft` \| `llamacpp-native` \| `geniex-native` | `geniex-graft` | [backend.ts](../plugins/hexagon-runtime/src/backend.ts):354 |
| `HEXAGON_BIN_PATH` | dir binari llama.cpp | `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64` | [backend.ts](../plugins/hexagon-runtime/src/backend.ts):367 |
| `HEXAGON_ORCHESTRATOR` | `llama-server` \| `llama-swap` | `llama-server` | [backend.ts](../plugins/hexagon-runtime/src/backend.ts):384 |
| `HEXAGON_LLAMA_SWAP_EXE` | path `llama-swap.exe` (fallback: PATH) | `%LOCALAPPDATA%\Hexagon\llama-swap.exe` | [llama-swap.ts](../plugins/hexagon-runtime/src/llama-swap.ts):257 |
| `HEXAGON_MODELS_DIR` | cache GGUF | `%USERPROFILE%\.cache\geniex\models` | [process.ts](../plugins/hexagon-runtime/src/process.ts):1360 |
| `HEXAGON_LOAD_MODE` | `none\|mlock\|mmap` | da tuning default | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):250 |
| `HEXAGON_CACHE_RAM` | MiB cache prompt RAM | `2048` (`DEFAULT_CACHE_RAM_MIB`); preset Qwen4: `0` | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):67,251 |
| `HEXAGON_THREADS` / `HEXAGON_THREADS_BATCH` | thread CPU | 12 / 12 | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):252-253 |
| `HEXAGON_BATCH_SIZE` / `HEXAGON_UBATCH_SIZE` | batch prefill | 4096 / 512 | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):254-255 |
| `HEXAGON_KV_CACHE_TYPE_K` / `_V` (o condiviso `HEXAGON_KV_CACHE_TYPE`) | `f16\|q8_0\|q4_0` | `f16` | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):256-257,288 |
| `HEXAGON_OPBATCH` / `HEXAGON_VTCM_SIZE` | → `GGML_HEXAGON_OPBATCH` / `GGML_HEXAGON_VTCM_SIZE` | 512 / `8M` | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):258-259 |
| `HEXAGON_CPU_RANGE` / `HEXAGON_CPU_STRICT` | pinning Prime (`6-17`, `none` disabilita) | auto su ARM64 ≥ 18 core | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):260-261 |
| `HEXAGON_HEAVY_MOE_POLICY` (legacy `HEXAGON_QWEN4_MODE`) | `efficiency\|balanced\|throughput` | `efficiency` | [tuning.ts](../plugins/hexagon-runtime/src/tuning.ts):262,296 |

### 3.2 Impostate per il processo server

`ADSP_LIBRARY_PATH` (obbligatorio = dir runtime), `GGML_HEXAGON_OPBATCH=512`, `GGML_HEXAGON_VTCM_SIZE=8M` ([process.ts](../plugins/hexagon-runtime/src/process.ts):330-345, [cli.ts](../plugins/hexagon-runtime/src/cli.ts):371-372), `LLAMA_ARG_LOG_FILE` ([launch-hexagon.ps1](../launch-hexagon.ps1):124).

### 3.3 Launcher / Hermes / CI locale

| Variabile | Uso |
| --- | --- |
| `HERMES_REPO_DIR` | repo hermes-agent per setup (alternativa a `-HermesRepoDir`) |
| `HERMES_HOME` | `%USERPROFILE%\.hermes` (settata da launch-hermes) |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` | `http://127.0.0.1:8080/v1` / `sk-local` ([hermes/env.template](../hermes/env.template)) |
| `HEXAGON_PORT` | porta llama-swap nel `.bat` (default 8080) |
| `HEXAGON_NO_PAUSE` | se definita, i `.bat` non fanno `pause` su errore |
| `HEXAGON_TEST_MARKER` / `HEXAGON_TEST_EXIT` / `HEXAGON_TEST_FIXTURE` | solo fixture nei test PowerShell ([tests/entrypoints.ps1](../tests/entrypoints.ps1)) |

## 4. Gestione dello stato

- **Nessun database**: lo stato è su file (vedi [ARCHITECTURE.md](ARCHITECTURE.md) §6). Il registry `models-registry.json` è la fonte di verità per i modelli `certified`; l'INI è **generato** (non editarlo a mano: viene riconciliato/sovrascritto da discovery+presets).
- `llama-swap.yaml` root è **curated/tracciato**: il plugin può rigenerare YAML in workspace (`cli.js llama-swap --write`), ma il file root corrente è mantenuto a mano (commit recenti). Non sovrascriverlo senza consenso.
- Config Hermes effettiva: `%USERPROFILE%\.hermes\config.yaml` (generata dai template). Routing attuale: `model.default`, `auxiliary.model` e `auxiliary.compression` = `Qwen4-35B-A3B-Agent-128K` (`context_length: 131072`); Helper `Spark-X2.6-1.7B-Helper` (`-t 6 -Cr 12-17`, senza `-n 2048`) usato per `title_generation` e `memory_query_rewrite` ([hermes/config.yaml](../hermes/config.yaml)).
- Compressione contesto: `threshold: 0.75`, `threshold_tokens: 96000`, `protect_last_n: 8`, `prepare_ahead: false` (riassunto via `auxiliary.compression: Qwen4-35B-A3B-Agent-128K`); `agent.max_turns: 20` (template default), `delegation.max_iterations: 20`.
- Cache KV del primario su NPU: non scaricare mai il modello Agent per far posto al Helper (gruppi separati, `exclusive: false`).

## 5. Gestione errori e logging

Pattern ricorrenti verificati:

- **PowerShell**: `$ErrorActionPreference = "Stop"` in testa a ogni script; errori via `throw` con messaggio italiano esplicito; exit code propagati (`exit $LASTEXITCODE` nei wrapper, `exit 1` su failure nei test/setup). Output utente con `Write-Host` colorato (Green/Yellow/Cyan/Red); riepilogo check `Report-Check`/`Report-Warn` con contatori OK/avvisi/errori ([setup-hermes.ps1](../setup-hermes.ps1):61-74).
- **Envelope JSON errori**: `sync-geniex.ps1 -Json` emette `@{ Error = ... }` su failure con exit 1 ([sync-geniex.ps1](../plugins/hexagon-runtime/assets/scripts/sync-geniex.ps1):42-46).
- **TS**: errori CLI centralizzati in `main().catch` → `console.error("[hexagon-plugin] Errore CLI:", ...)` + exit 1 ([cli.ts](../plugins/hexagon-runtime/src/cli.ts):1043-1048); messaggi di diagnosi con azione correttiva (es. "configurare --bin-path o HEXAGON_BIN_PATH"); loop watchdog/watcher: errori notificati via `onError`, mai silenziati né fatali.
- **Log server**: `%LOCALAPPDATA%\Hexagon\logs\` (`defaultLogsDir`); `llama-server.log` parsato da `parseLlamaLogs` per offload reale/warm-up/throughput ([telemetry.ts](../plugins/hexagon-runtime/src/telemetry.ts)).
- **Mai sopprimere stderr** (regola [AGENTS.md](../AGENTS.md)). Nota PS 5.1: Vitest scrive su stderr; con `2>&1` in console può apparire `NativeCommandError` **anche se tutti i test passano** — verificare sempre il riepilogo `Test Files / Tests`, non la sola presenza di errori PowerShell.
- `Invoke-CliCaptured` ([hexagon-common.psm1](../plugins/hexagon-runtime/assets/scripts/hexagon-common.psm1):104-122) cattura stdout+stderr senza far fallire il chiamante, preservando `$ErrorActionPreference`.
- `Get-WindowsPowerShellModulePath` / `sanitizeWindowsPowerShellModulePath`: rimuovono i moduli PS7 dal `PSModulePath` prima di lanciare PS 5.1 (shadowing di `Get-FileHash`).

## 6. Testing

### 6.1 Unit/integration TS (Vitest)

```powershell
# workdir plugins/hexagon-runtime
npx.cmd vitest run                     # CI-equivalente: 21 file / 335 test, PASS verificato
npx.cmd vitest run tests/backend.test.ts   # singolo file
npm.cmd run test:watch                 # watch
npm.cmd test                           # con coverage v8 (gate perFile 90% — oggi fallisce, vedi §2.3)
```

- Config: [vitest.config.ts](../plugins/hexagon-runtime/vitest.config.ts) — `environment: node`, include `tests/**/*.test.ts`, coverage v8 su `src/**` escluso `cli.ts`, reporter `text`+`json-summary`, soglie **perFile 90%** (lines/functions/statements/branches).
- Convenzioni: nessun tocco reale a OS/subprocess/HTTP. Fake e recorder in [tests/helpers.ts](../plugins/hexagon-runtime/tests/helpers.ts) (`recordingExec/Spawn/Fetch/WriteFile`, `fakeResponse`, `routerResponse`, fixture versioni `GENIEX_VERSION_OUTPUT`/`LLAMA_VERSION_OUTPUT`). I moduli ricevono dipendenze via `OsDeps`; `os.ts` è testato con `vi.mock`.
- Interpretazione: output `✓ tests/<modulo>.test.ts (N tests)`; fallimenti coverage = `ERROR: Coverage for <metric> (X%) does not meet global threshold (90%) for src/<file>.ts` con exit ≠ 0 anche se i test passano.
- Aree scoperte: `benchmark.ts` (~82%), `bootstrap.ts` functions 75%, branches di `watchdog.ts` 72% — candidato naturale per nuovi test.

### 6.2 Test PowerShell (integration di processo, fixture isolate)

Esecuzione (tutti dalla root repo; stessa sequenza della CI):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\benchmark-profiles.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-readonly.ps1   # verificato PASS locale
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-update.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\entrypoints.ps1
```

| Test | Cosa verifica | Isolamento | Marker finale |
| --- | --- | --- | --- |
| [benchmark-profiles.ps1](../tests/benchmark-profiles.ps1) | matrice profili device/split del benchmark canonical, euristica 95/5, guardie `lfm2moe`/`lfm3`, discovery GGUF dinamica, detection `cpuSpillMiB`, fallback batched-bench con override-kv, report e rejection path | dot-source del canonical con `-Models @() -SkipReportWrite`; exe placeholder mai eseguito; temp dir GUID | `BENCHMARK_PROFILE_TESTS=PASS (...)` |
| [runtime-readonly.ps1](../tests/runtime-readonly.ps1) | check di default read-only: exit ≠ 0 senza GenieX, errore JSON, file sentinella invariato (SHA-256), nessun file di install creato, `ADSP_LIBRARY_PATH` utente invariato | temp dir GUID + subprocess separato, timeout 30 s | `RUNTIME_READONLY_TESTS=PASS (...)` |
| [runtime-update.ps1](../tests/runtime-update.ps1) | bootstrap/update transazionale: fixture PE ARM64 (`0xAA64`) e x64 scartate, ZIP SHA-256, file mancanti/duplicati, staging/backup/rollback, lock | temp dir GUID, archivi ZIP sintetici (`New-PE`/`New-Archive`) | `RUNTIME_UPDATE_TESTS=PASS (N scenarios)` |
| [entrypoints.ps1](../tests/entrypoints.ps1) | wrapper reali in processi separati: primo avvio senza llama.cpp, propagazione exit code, `-ListOnly`/`-DryRun` senza side effect, PSModulePath shadowing, `-SkipSync` | checkout temporaneo **con spazi nel path**, `USERPROFILE`/`LOCALAPPDATA` finti, fixture EXE C# compilata con `Add-Type` (PS 5.1); override solo dei confini esterni (download/expand/processi) | `ENTRYPOINT_TESTS=PASS (5 Windows process scenarios)`; `SKIP` su non-Windows |

Assertion pattern: `Assert-True`/`Assert-Rejected` con `throw`; cleanup in `finally` (`Remove-Item` della temp root). Nessun test tocca NPU/driver reali: l'hardware è simulato da fixture.

### 6.3 E2E

**Non definito** come suite automatizzata: l'E2E reale (Hermes → llama-swap → NPU) è manuale tramite i launcher §2.1 e i benchmark (`benchmark-hexagon.ps1`, report `BENCHMARK_AUTO.md` + `.telemetry.json`, schema `{generatedAt, results[{model, profile, test, tokPerSec, stdDev, loadTimeMs, warmUpMs, benchWallMs, offload}]}`).

## 7. Branching e Git flow (osservato dalla history)

- Branch principale: `main` (default remoto). Branch tipizzati osservati: `feat/*`, `fix/*`, `docs/*`, `test/*`, `backup/*` (es. `feat/tui-openclaw`, `fix/hexagon-runtime-stability`, `backup/pre-kilo-pivot`).
- **Conventional Commits**: `feat:`, `refactor:`, `docs:`, `chore:`, `test:`, `ci:` (dominanti `feat` e `refactor`).
- Integrazione via **Pull Request** su GitHub: merge commit `Merge pull request #N from mastroiannim/<branch>`.
- Remoti: `origin` e `upstream` entrambi `https://github.com/mastroiannim/Snapdragon-X2E94100.git`.
- Branch protection rules / required checks: **Non definito** (non ispezionabile dal clone locale; i gate CI sono in [CI_CD_INFRA.md](CI_CD_INFRA.md)).
- File generati/locali **mai committare**: `hexagon-models.ini*`, `BENCHMARK_*.md*`, `models/`, `*.gguf`, `node_modules/`, `dist/`, `coverage/`, `.venv/`, log/dump (vedi [.gitignore](../.gitignore)).

## 8. Troubleshooting rapido

| Sintomo | Causa/azione (da codice e docs) |
| --- | --- |
| `npm.ps1 cannot be loaded` | Execution Policy → usa `npm.cmd`/`npx.cmd` |
| `NativeCommandError` con Vitest | stderr PS 5.1: guarda il riepilogo test, non l'eccezione di redirezione |
| `Plugin CLI non trovato in ...\dist\cli.js` | `npm.cmd run build` in `plugins/hexagon-runtime` ([launch-hexagon.ps1](../launch-hexagon.ps1):50-52) |
| `llama-swap.exe non trovato` | prerequisito esterno; path `%LOCALAPPDATA%\Hexagon` o `HEXAGON_LLAMA_SWAP_EXE` |
| `HTP0` assente / `.so` load failure | driver/FastRPC/`ADSP_LIBRARY_PATH`/firma `.cat` — diagnosi in [COMPATIBILITY.md](COMPATIBILITY.md) §Guardrails; mai concludere "modello troppo grande" |
| Warm-up NPU lento, 503 | normale: `waitForHealth` 1 s × 30; watchdog attende `loading` senza riavviare |
| Benchmark rifiutato | altra istanza `llama-bench` attiva (guardia anti-saturazione RAM) o `-Depth`/`-Poll` fuori range |
| Crash `0xC0000005` su MoE | split ibrido su architettura in `noHybridSplitArchs` → GPUOpenCL puro |
