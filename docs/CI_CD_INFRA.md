# CI_CD_INFRA — The Pipeline

> Analisi delle pipeline reali in [.github/workflows/](../.github/workflows/). Nessun Jenkins/Terraform/K8s/Docker nel repo: **Non definito**. Il "deploy" è l'installazione/aggiornamento transazionale del runtime locale.

## 1. Pipeline CI (GitHub Actions)

Due workflow, entrambi su runner **`windows-2022`** (x64, non ARM64: nessun test tocca NPU/driver reali), `permissions: contents: read`, trigger `push` su `main` + `pull_request` (con path filter) + `workflow_dispatch`.

### 1.1 [plugin-checks.yml](../.github/workflows/plugin-checks.yml) — "Plugin TypeScript & asset checks"

Path filter: `plugins/hexagon-runtime/**`, `benchmark-hexagon.ps1`, `runtime-update.psm1`, `sync-geniex.ps1`, `setup-hermes.ps1`, `launch-hermes.ps1`, `llama-swap.yaml`, il workflow stesso.

| Step | Comando | Gate |
| --- | --- | --- |
| checkout + setup-node | `actions/checkout@v4`, `actions/setup-node@v4` (node 20, cache npm su `plugins/hexagon-runtime/package-lock.json`) | — |
| Install | `npm ci` (workdir plugin) | lockfile riproducibile |
| Type-check | `npx tsc --noEmit` | strict TS, zero errori |
| Build | `npm run build` | `dist/` generabile |
| Test | `npx vitest run` | **320 test / 17 file** (verificato PASS locale; senza coverage) |
| Canonical assets | PowerShell: esistenza di `assets/scripts/{benchmark-hexagon.ps1, hexagon-common.psm1, runtime-update.psm1, sync-geniex.ps1}` + `assets/hardware-policy.json` | `throw` se mancanti |

### 1.2 [powershell-static.yml](../.github/workflows/powershell-static.yml) — "PowerShell static checks"

Path filter: `*.ps1`, `*.psm1`, `tests/**`, `plugins/hexagon-runtime/assets/scripts/**`, il workflow stesso.

| Step | Comando | Gate |
| --- | --- | --- |
| checkout + setup-node + `npm ci` + `npm run build` | come sopra | serve `dist/cli.js` per i test entrypoint |
| Parse PowerShell | `[System.Management.Automation.Language.Parser]::ParseFile` su **tutti** `.ps1/.psm1` del repo (esclusi `node_modules`) | zero parse error (`Write-Error` per errore, `$ErrorActionPreference='Stop'`) |
| Profili benchmark | `.\tests\benchmark-profiles.ps1` | `BENCHMARK_PROFILE_TESTS=PASS` |
| Read-only runtime | `.\tests\runtime-readonly.ps1` | `RUNTIME_READONLY_TESTS=PASS` |
| Update/rollback | `.\tests\runtime-update.ps1` | `RUNTIME_UPDATE_TESTS=PASS` |
| Entry points | `.\tests\entrypoints.ps1` | `ENTRYPOINT_TESTS=PASS` |

### 1.3 Gap noti della CI (verificati)

- **Coverage locale**: `npm test` (soglie `perFile 90%`) ora verde su tutti i moduli; la CI lancia `npx vitest run` senza coverage. Il gate coverage resta un check locale pre-merge.
- **Nessun lint/format**: non esistono ESLint/Prettier/editorconfig nel repo. **Non definito**.
- Il path filter di `plugin-checks.yml` cita `runtime-update.psm1` a root, ma il file reale è `plugins/hexagon-runtime/assets/scripts/runtime-update.psm1` (coperto comunque dal filter `plugins/**`).
- Nessun workflow di deploy/release/publish npm. **Non definito**.

## 2. Quality checkpoint obbligatori prima del merge

Vincoli enforced dalla CI (sopra): type-check, build, suite Vitest, parse di tutti gli script PowerShell, 4 suite PS, esistenza asset canonical.
Branch protection / required status checks / review obbligatorie: **Non definito** (impostazioni GitHub non visibili dal clone). Dalla history: merge via PR (`Merge pull request #1/#2`), quindi il flusso adottato è **PR → CI verde → merge su main**.

Equivalente locale pre-merge (workdir plugin salvo diversa indicazione):

```powershell
npx.cmd tsc --noEmit; if ($?) { npm.cmd run build }; if ($?) { npx.cmd vitest run }
# root repo:
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\benchmark-profiles.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-readonly.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-update.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\entrypoints.ps1
```

## 3. Flusso di "deploy": Staging → Production

**Non definito** in senso classico (nessun ambiente remoto). L'analogo reale è il ciclo di aggiornamento del runtime locale, con staging transazionale:

```mermaid
flowchart TD
    A["sync-geniex.ps1 -Apply<br/>(o launch-hexagon.ps1 / cli.js sync)"] --> B["Get-GenieRuntime: geniex.exe --version<br/>→ LlamaCPP Runtime Hash (commit)"]
    B --> C{"Frontend allineato?<br/>commit + file SHA-256 + device HTP0/GPUOpenCL"}
    C -->|sì, no -Force| Z["Nessun download: runtime già allineato"]
    C -->|no| LOCK["Lock file BinPath.update.lock<br/>(rifiuta update concorrenti)"]
    LOCK --> STAGE["STAGING: BinPath.stage-GUID<br/>copia config esistenti + release llama.cpp ARM64<br/>(ZIP verificato SHA-256, PE ARM64 0xAA64)"]
    STAGE --> OVERLAY["Overlay file runtime GenieX<br/>(ggml*.dll, libggml-htp-vNN.so, .cat)"]
    OVERLAY --> VERIFY["Verifica: SHA-256 staging, --version frontend,<br/>--list-devices, manifest hexagon-runtime.json"]
    VERIFY --> STOP{"Processi llama-server attivi?"}
    STOP -->|sì + -NoStopServer| ABORT["Annulla senza sostituzioni"]
    STOP -->|sì| STOPPED["Stop-RuntimeProcesses"]
    STOP -->|no| SWAP
    STOPPED --> SWAP["Move vecchia dir → BinPath.backup-GUID<br/>Move staging → BinPath"]
    SWAP --> POST["Verifica post-sostituzione"]
    POST -->|fail| ROLLBACK["Rollback: ripristina backup<br/>(backup conservato se ripristino parziale)"]
    POST -->|ok| RESTART["Start-RuntimeProcesses (finally)<br/>cleanup stage/archive/lock"]
```

Codice: [runtime-update.psm1](../plugins/hexagon-runtime/assets/scripts/runtime-update.psm1) `Sync-HexagonRuntime` (492-594), `Get-HexagonRuntimeStatus` (596-619). Dettagli:

- **Fallback release adiacente**: se il tag esatto non ha una release (es. `b12949`), accetta build entro 3 commit lineari con zero modifiche ABI (`common/`, `include/`, `src/`, `tools/`) — `Find-CompatibleNeighborRelease`, `Test-CompatibleRuntimeCompare` (205-285); documentato in [COMPATIBILITY.md](COMPATIBILITY.md).
- **Read-only di default**: senza `-Apply`/`-AutoConfirm`/`-UpdateGenieX` lo script esegue solo il check e fallisce con exit ≠ 0 se disallineato (test `runtime-readonly.ps1`).
- **Rollback garantito**: su failure la vecchia installazione è ripristinata; se il ripristino non completa, il backup resta su disco con messaggio esplicito.
- **Integrità**: manifest `hexagon-runtime.json` con SHA-256 di ogni file, commit GenieX, versione frontend, timestamp UTC.
- Lato TS, `ensureRuntime`/`checkRuntime` ([sync.ts](../plugins/hexagon-runtime/src/sync.ts)) invocano il wrapper canonical `sync-geniex.ps1 -Apply -NoStopServer -Json` e parsano l'esito; `REQUIRED_RUNTIME_FILES` + `HTP_SO_PATTERN` definiscono il contratto file.

## 4. Gestione segreti

- **Nessun segreto in CI**: i workflow non referenziano `secrets.*`; `permissions: contents: read`.
- Inferenza locale: API key placeholder **`sk-local`** ([hermes/env.template](../hermes/env.template), [launch-hermes.ps1](../launch-hermes.ps1):143-145) — non è un segreto reale.
- `.env`/config Hermes generati in `%USERPROFILE%\.hermes` (fuori repo); `-VerifyOffline` impone solo loopback, vieta `0.0.0.0` ed endpoint esterni ([setup-hermes.ps1](../setup-hermes.ps1):251-270).
- Nessun file con credenziali tracciato; `.gitignore` esclude artefatti locali. Policy di secret scanning: **Non definito**.

## 5. Infrastruttura as Code / monitoraggio

- **IaC (Terraform/K8s/Docker/compose)**: **Non definito** — assente. L'infrastruttura è l'host Windows ARM64 + binari esterni installati manualmente (prerequisiti in [DEVELOPMENT.md](DEVELOPMENT.md) §1). La "configurazione come codice" è dichiarativa: [llama-swap.yaml](../llama-swap.yaml), [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json), template [hermes/](../hermes/).
- **Monitoraggio locale** (niente APM/telemetry remota; `telemetry.shared_metrics.enabled: false` in [hermes/config.yaml](../hermes/config.yaml)):
  - `GET /health` + watchdog 15 s ([watchdog.ts](../plugins/hexagon-runtime/src/watchdog.ts)), `waitForHealth` 1 s × 30.
  - `--metrics --slots` esposti da llama-server ([llama-swap.yaml](../llama-swap.yaml):16).
  - Log `%LOCALAPPDATA%\Hexagon\logs\llama-server.log` → `parseLlamaLogs` (offload reale per device, buffer MiB, CPU spill `HTP*-HOST`, warm-up HTP, throughput) ([telemetry.ts](../plugins/hexagon-runtime/src/telemetry.ts)).
  - `cli.js status [--check-runtime]` → report JSON ([health.ts](../plugins/hexagon-runtime/src/health.ts):258 `collectStatus`).
  - Benchmark con **PMIC telemetry**: rail energetici via `Win32_PerfRawData_PowerMeterCounter_EnergyMeter` (`Get-RailSnapshot`/`Get-RailDeltaWatts`, [benchmark-hexagon.ps1](../plugins/hexagon-runtime/assets/scripts/benchmark-hexagon.ps1):77-99) → `BENCHMARK_AUTO.md` + `.telemetry.json` (gitignored).
  - Allineamento runtime: `sync-geniex.ps1 -CheckOnly -Json` (Aligned/CommitAligned/MissingFiles/StaleFiles/ServerRunning).

## 6. Riproducibilità build

- Plugin: `npm ci` da [package-lock.json](../plugins/hexagon-runtime/package-lock.json); `tsc` strict ES2022/NodeNext → `dist/`; `files` npm limita il pacchetto a `dist`, `hardware-policy.json`, `assets/scripts/*.ps1|psm1` ([package.json](../plugins/hexagon-runtime/package.json)). Bin CLI: `hexagon` → `dist/cli.js`.
- Runtime binario: verificato per commit/SHA-256 (§3), non buildato dal repo.
- Modelli: pesi GGUF esterni (cache GenieX); il repo non contiene pesi (`models/` gitignored, checkpoint HF locale non tracciato).
