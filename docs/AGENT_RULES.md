# AGENT_RULES — The Guardrails

> Istruzioni operative per un agente AI in "vibe coding" su questo repo. Vincolanti: [AGENTS.md](../AGENTS.md) (ambiente Windows ARM64 nativo) e questa pagina.
> Principio: **il codice è la fonte di verità**; la documentazione esistente può essere disallineata (vedi §6).

## 1. Workflow obbligatorio: Analizza → Proponi → Implementa → Verifica

1. **Analizza**
   - Leggi il modulo target + i suoi importatori/importati ([CODE_MAP.md](CODE_MAP.md) §3) prima di modificare.
   - Per cambiamenti a routing/modelli: parti da [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json) e `calculateOptimalConfig` ([discovery.ts](../plugins/hexagon-runtime/src/discovery.ts):230), mai da liste di nomi file.
   - Per cambiamenti PowerShell: identifica se il file è **canonical** (`plugins/hexagon-runtime/assets/scripts/`) o **wrapper** (root). Si modifica il canonical; il wrapper resta 2 righe.
   - Usa `grep`/`glob` per verificare ogni affermazione; cita `file:linea`.
2. **Proponi**
   - Dichiara: file toccati, pattern esistente che segui, impatto su INI/YAML generati, rischi (KV cache NPU, gruppi exclusive, loopback).
   - Cambiamenti a architettura, dipendenze, policy hardware, soglie coverage, o file curated (`llama-swap.yaml` root, `hermes/*`): **richiedono consenso esplicito dell'utente**.
3. **Implementa**
   - Minimo diff coerente con lo stile esistente (§2). Niente commenti aggiunti se non richiesti. Niente refactor opportunistici fuori scope.
   - Mantieni la DI: nuova logica OS/HTTP/fs → nuovo campo in `OsDeps`/deps opzionali, mai import diretti di `fs`/`child_process` fuori da `os.ts` (eccezioni storiche: `qualify.ts`, `tuning.ts`, `presets.ts`, `config.ts`, `benchmark.ts` usano `node:fs` sync — non estenderle).
4. **Verifica** (tutti i gate, nell'ordine)
   ```powershell
   # workdir plugins/hexagon-runtime
   npx.cmd tsc --noEmit
   npm.cmd run build
   npx.cmd vitest run            # atteso: 17 file / 320+ test PASS
   # root repo (sequenza CI):
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\benchmark-profiles.ps1
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-readonly.ps1
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\runtime-update.ps1
   powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\entrypoints.ps1
   ```
   - Marker attesi: `BENCHMARK_PROFILE_TESTS=PASS`, `RUNTIME_READONLY_TESTS=PASS`, `RUNTIME_UPDATE_TESTS=PASS`, `ENTRYPOINT_TESTS=PASS`.
   - Se modifichi script root/canonical: verifica anche il parse PS (la CI lo fa su tutti i `.ps1/.psm1`).
   - Smoke test non distruttivo: `.\launch-hexagon.ps1 -ListOnly` / `-DryRun -Json`, `node dist/cli.js status`, `.\sync-geniex.ps1 -CheckOnly -Json`. **Mai** `-Apply` o benchmark senza richiesta esplicita.
   - Nuova logica → nuovo test Vitest con fake da [tests/helpers.ts](../plugins/hexagon-runtime/tests/helpers.ts); nuovo comportamento PS → estendi la suite fixture in `tests/`.

## 2. Regole di coerenza (naming, tipi, pattern riscontrati)

- **TypeScript**: ESM (`"type": "module"`), import con estensione `.js` (`./backend.js`), `strict: true`, target ES2022/NodeNext ([tsconfig.json](../plugins/hexagon-runtime/tsconfig.json)). Moduli `camelCase.ts`; funzioni `camelCase`; tipi/interfacce `PascalCase`; costanti `UPPER_SNAKE`. Messaggi utente e doc-comment in **italiano**, termini tecnici in inglese.
- **Dipendenze iniettabili**: ogni funzione pubblica che tocca OS/HTTP/fs accetta `deps`/opzioni con fn types ([types.ts](../plugins/hexagon-runtime/src/types.ts)); default = adapter `nodeDeps`. I timer sono iniettabili (`setTimer`/`clearTimer`, `sleep`/`now`).
- **PowerShell**: funzioni `Verb-Noun` approvate (`Get-`, `Sync-`, `Resolve-`, `Test-`, `Invoke-`, `Assert-`); param block con default da env (`HEXAGON_*`); `$ErrorActionPreference = "Stop"`; `throw` con messaggio italiano; output `Write-Host` colorato; exit code propagati; UTF-8 no BOM per file scritti (`New-Object System.Text.UTF8Encoding($false)`).
- **Wrapper/canonical**: root `benchmark-hexagon.ps1` e `sync-geniex.ps1` delegano con `& "$PSScriptRoot\plugins\...\assets\scripts\<name>.ps1" @args; exit $LASTEXITCODE`. Non duplicare logica nei wrapper.
- **Policy-as-data**: nuove regole hardware → `hardware-policy.json` (+ fallback inline in `hexagon-common.psm1` se rilevante), non hard-code in `discovery.ts`.
- **Config scoped**: precedenza `opzione > env > workspace > globale` via `resolveScopedValue`; non inventare precedenze diverse.
- **Generazione deterministica**: render INI/YAML idempotenti (stessi input → stesso output); reconcile presets all'avvio; non scrivere file fuori dai path risolti (`resolveIniPath`, `resolveLlamaSwapConfigPath`, `defaultPaths`).
- **Test**: Vitest `tests/<modulo>.test.ts`, fake recorder, nessun tocco reale OS; PS test con temp dir GUID + cleanup in `finally` + marker `*=PASS`.
- **Commit**: Conventional Commits (`feat|fix|refactor|docs|chore|test|ci:`), branch tipizzati (`feat/*`, `fix/*`, `docs/*`, `test/*`), integrazione via PR su `main`.

## 3. Vincoli (divieti)

1. **Nessuna nuova dipendenza** senza consenso: il plugin ha **zero runtime deps** (solo devDeps TS/vitest). Niente librerie per YAML/INI/HTTP: esistono già parser/render interni. Lato Python: non toccare `.venv` (gestito da `setup-hermes.ps1`/uv).
2. **Nessun cambiamento architetturale** senza consenso: strategia backend, orchestratore, gruppi `snapdragon-exclusive`/`cpu-helpers`, porte (8080 Hermes / 18803 router), schema registry/INI/YAML.
3. **Loopback-only**: mai bind `0.0.0.0`, mai endpoint remoti, mai telemetry remota (`shared_metrics.enabled: false`).
4. **Niente liste statiche di modelli** (`TESTED_CONTEXT_WINDOWS` resta vuota): routing solo da metadati GGUF + registry.
5. **Vincoli hardware** (da [COMPATIBILITY.md](COMPATIBILITY.md)): KV `f16` su HTP0; mai split ibrido su `lfm2moe`/`lfm3`; mai `-ncmoe` su heavy MoE; `ADSP_LIBRARY_PATH` sempre sulla dir runtime; Helper CPU mai nel gruppo exclusive; non superare `context_length` GGUF.
6. **Benchmark**: mai paralleli (guardia esistente), mai automatici senza consenso (`enableAutoBenchmark` default false), mai eseguiti dall'agente senza richiesta esplicita (saturazione RAM 48 GB).
7. **Read-only di default**: sync/update solo con `-Apply` esplicito; non modificare `ADSP_LIBRARY_PATH` persistente (User) fuori dalla transazione.
8. **Errori mai nascosti**: no `2>$null` su diagnostica, no filtri che sopprimono stderr/stack trace; **stop dopo 2 fallimenti identici** → mostra errore completo e diagnostica root cause; tronca output lunghi (`Select-Object -First/-Last 60`).
9. **PowerShell 5.1 nativo**: no `&&`/`||`, no utility POSIX, no WSL2; usa `;` + `$?`/`$LASTEXITCODE`; npm/npx via `.cmd` (Execution Policy).
10. **Non committare artefatti generati/locali**: `hexagon-models.ini*`, `BENCHMARK_*.md*`, `models/`, `*.gguf`, `dist/`, `coverage/`, `node_modules/`, `.venv/`, log. Non abbassare le soglie coverage per far passare `npm test`.
11. **Non modificare `llama-swap.yaml` root, `hermes/*`, `AGENTS.md`** senza consenso: sono curated/tracciati e disallineamenti documentali vanno segnalati, non "fixati" silenziosamente.

## 4. Checklist di validazione pre-commit

- [ ] `git status`/`git diff` ispezionati: solo file intended, nessun artefatto generato/segreto.
- [ ] `npx.cmd tsc --noEmit` → 0 errori.
- [ ] `npm.cmd run build` → ok.
- [ ] `npx.cmd vitest run` → tutti i test PASS (nessuna regressione; nuovi test per nuova logica).
- [ ] 4 suite PS eseguite con marker `*=PASS` (se toccati script/test PS).
- [ ] Parse PS ok su file modificati (CI: `Parser::ParseFile`).
- [ ] Asset canonical presenti (CI check): `benchmark-hexagon.ps1`, `hexagon-common.psm1`, `runtime-update.psm1`, `sync-geniex.ps1`, `hardware-policy.json`.
- [ ] Wrapper root ancora deleganti (2 righe), nessuna logica duplicata.
- [ ] Messaggi/commit in stile repo (italiano per user-facing, Conventional Commits).
- [ ] Nessun cambiamento a policy hardware/porte/gruppi/dipendenze senza consenso registrato.
- [ ] Smoke read-only: `launch-hexagon.ps1 -ListOnly` o `cli.js status` invariato/coerente.
- [ ] Documentazione nuova allineata al codice (se tocchi docs: verifica i riferimenti `file:linea`).

## 5. Comandi rapidi di riferimento

| Azione | Comando |
| --- | --- |
| Inventario modelli + piani | `.\launch-hexagon.ps1 -ListOnly` |
| Piano senza side effect | `.\launch-hexagon.ps1 -DryRun -Json` |
| Stato runtime JSON | `node plugins\hexagon-runtime\dist\cli.js status --check-runtime` |
| Check allineamento GenieX | `.\sync-geniex.ps1 -CheckOnly -Json` |
| Verifica config Hermes | `.\launch-hermes.ps1 -CheckOnly` |
| Setup completo (consenso) | `.\setup-hermes.ps1 -HermesRepoDir <dir> -VerifyOffline` |
| Avvio stack (consenso) | `.\llama-server-all.bat` + `.\launch-hermes.ps1` |

## 6. Blind spots e drift documentale (non fidarsi ciecamente)

Aree dove la documentazione esistente **non corrisponde** al codice verificato (fonte di verità = file indicati):

1. **Helper model**: [AGENTS.md](../AGENTS.md), [README](../README.md), [SYSTEM_PROMPT](../hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md) e [HEXAGON_LOCAL_CODING_AGENT.md](HEXAGON_LOCAL_CODING_AGENT.md) descrivono `-t 4`, ctx 32768, batch 1024/256, KV f16. Reale ([llama-swap.yaml](../llama-swap.yaml):271-283): `-t 8`, ctx 65536, batch 2048/512, KV `q8_0`, ttl 120.
2. **Gruppo exclusive**: docs dicono `exclusive: true`; reale `exclusive: false` ([llama-swap.yaml](../llama-swap.yaml):288-290).
3. **Routing auxiliary**: docs dicono "tutti gli auxiliary sul Helper"; reale [hermes/config.yaml](../hermes/config.yaml): `auxiliary.model = Qwen4-35B-A3B-Agent`; Helper solo per `compression`, `title_generation`, `memory_query_rewrite`.
4. **CLI `validate`/`setup` — RISOLTO**: header stale `validate` rimosso; comando legacy `setup` eliminato. Dispatch attuale: `sync` (default), `llama-swap`, `status`, `plan`; bin rinominato `hexagon`.
5. **Coverage gate — RISOLTO**: `npm test` ora verde, soglie `perFile 90%` rispettate da tutti i moduli (335 test / 21 file). Non abbassare le soglie.
6. **Layer legacy Kilo — RIMOSSO**: `installProviderConfig`, `readKiloConfigChain`, `parseJsonc`, compaction e provider `hexagon` eliminati da `config.ts`/`models.ts`/`utils.ts`/`backend.ts`/`llama-swap.ts`/`discovery.ts`/`bootstrap.ts`/`presets.ts`/`cli.ts`. `config.ts` ora contiene solo selezione modelli (`selectBestModels`, `buildCandidatePool`, `isDefaultBinPath`). Risoluzione config: `opzione > env > default` (niente più file `kilo.jsonc`).
7. **Sorgenti esterni non ispezionabili**: `hermes-agent` (repo separato), binari GenieX/llama-swap/llama-server, pesi GGUF. Versioni solo a runtime; il commit `56354d9` citato in YAML e `ee46715` in COMPATIBILITY sono baseline storiche, non garanzia dello stato attuale.
8. **`models/Qwen3.5-0.8B-weight-space-programming`**: checkpoint HF locale (gitignored); nessuna pipeline di conversione safetensors→GGUF nel repo (il GGUF `Qwen3.5-0.8B-WSP-Q4_0.gguf` in cache è un artefatto esterno).
9. **Branch protection / required checks / secret scanning**: non visibili dal clone → **Non definito**.
10. **`BUNDLED_INI_PATH`** ([process.ts](../plugins/hexagon-runtime/src/process.ts):83) punta a `assets/hexagon-models.ini` che non esiste: è un fallback read-only condizionale ("se presente"), non un bug da correggere.

## Riferimenti

[ARCHITECTURE.md](ARCHITECTURE.md) · [DEVELOPMENT.md](DEVELOPMENT.md) · [CI_CD_INFRA.md](CI_CD_INFRA.md) · [CODE_MAP.md](CODE_MAP.md) · [COMPATIBILITY.md](COMPATIBILITY.md) · [AGENTS.md](../AGENTS.md)
