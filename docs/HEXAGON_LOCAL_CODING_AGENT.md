# Get Started: Hexagon Local Runtime & Kilo Plugin

Guida operativa per installare, configurare e usare **modelli GGUF locali e offline** su **Windows 11 ARM64 (Qualcomm Snapdragon X2 Elite)** accelerati su NPU Hexagon (`HTP0`) e GPU Adreno (`GPUOpenCL`): sia come **coding agent** in **Kilo Code** con il plugin [`@hexagon/kilo-plugin`](../plugins/hexagon-runtime/package.json), sia come **server locale OpenAI-compatible standalone** per qualsiasi altro client.

---

## 1. Prerequisiti

1. **Piattaforma:** Windows 11 **ARM64** su Snapdragon supportato, con driver NPU/FastRPC e OpenCL funzionanti.
2. **Qualcomm GenieX CLI** *(setup standard `geniex-graft`)*: installato in `%LOCALAPPDATA%\GenieX CLI` (o nel `PATH`) con almeno un modello `.gguf` scaricato nella cache `%USERPROFILE%\.cache\geniex\models` (es. tramite `geniex pull`).
   - Se invece usi già una build ARM64 standalone di `llama.cpp`, puoi passare al backend `llamacpp-native` (vedi [7. Backend runtime supportati](#7-backend-runtime-supportati)) senza dipendere da GenieX.
3. **Solo per l'uso con Kilo Code:** **Node.js (v20+)** e **Kilo Code CLI** (`@kilocode/cli`, comando `kilo` / `kilo.cmd` disponibile nel `PATH`).

> [!NOTE]
> Internet serve solo al primo allineamento (in modalità `geniex-graft`) per scaricare i frontend Windows ARM64 di `llama.cpp` corrispondenti al commit di GenieX (con verifica SHA-256). Dopo la preparazione, il runtime lavora esclusivamente in locale su `http://127.0.0.1:18803/v1`.

---

## 2. Uso con Kilo Code: primo avvio in 3 passi

Esegui i comandi dalla root del repository:

### Passo 1 — Compila il plugin

*(Necessario la prima volta o dopo un aggiornamento del repository.)*

```powershell
cd plugins\hexagon-runtime
npm install
npm run build
cd ..\..
```

### Passo 2 — Controlla prerequisiti e sicurezza offline

```powershell
.\setup-kilo.ps1 -VerifyOffline
```

Verifica piattaforma ARM64, Node.js, Kilo CLI, allineamento tra GenieX e `llama-server.exe`, firma del catalogo `libggml-htp.cat`, presenza dei modelli GGUF, sicurezza loopback di [kilo.json](../kilo.json) e integrità dei ruoli in [.kilo/agents/](../.kilo/agents/code.md).

### Passo 3 — Configura il workspace e avvia Kilo Code

```powershell
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace
kilo
```

In alternativa puoi avviare direttamente con il launcher PowerShell o con doppio clic da Esplora File:

```powershell
.\launch-kilo.ps1        # oppure .\launch-kilo.bat
```

### Cosa fa automaticamente il plugin all'avvio della sessione

1. **Allineamento runtime (`sync`):** controlla il commit tra `geniex.exe` e `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64`; se mancante o disallineato esegue l'aggiornamento atomico con backup e rollback automatico (`sync-geniex.ps1`).
2. **Catalogo modelli (`hexagon-models.ini`):** scansiona `%USERPROFILE%\.cache\geniex\models` (associando eventuali `mmproj*.gguf` multimodali) e assegna a ciascun modello il backend (`HTP0`, `GPUOpenCL` o split ibrido) e il contesto supportato.
3. **Avvio router (`127.0.0.1:18803`):** se la porta è libera, avvia `llama-server.exe` con `ADSP_LIBRARY_PATH` impostato sulla directory runtime e attende `/health` (fino a 30 secondi per il warm-up del grafo HTP). Se sulla porta risponde già un altro `llama-server`, lo riusa senza interferire; se risponde un processo estraneo, annulla l'avvio.
4. **Continuità e tool calling:** un watchdog controlla `/health` ogni 15 secondi e sui modelli locali viene impostato `reasoning_effort: "none"` per rendere affidabili le chiamate ai tool.

---

## 3. Usare Hexagon anche fuori da questo repository

Kilo Code legge la configurazione del workspace corrente (`kilo.json`). Per avere il provider `hexagon` e il plugin pronti in **qualsiasi progetto sul tuo PC**:

```powershell
node .\plugins\hexagon-runtime\dist\cli.js setup --global
```

Il comando registra il provider e il percorso locale del plugin in `%USERPROFILE%\.config\kilo\kilo.jsonc` (o `kilo.json` se già presente), creando prima un backup con timestamp e rifiutandosi di sovrascrivere file non validi. Da quel momento puoi aprire qualsiasi cartella ed eseguire direttamente `kilo`.

---

## 4. Selezione modelli e ruoli agente

### Modelli predefiniti e rilevamento automatico

Durante il setup e all'avvio del plugin, i modelli disponibili vengono scoperti dinamicamente nella cache GGUF:

- Se presenti, vengono privilegiati `Ornith-1.5-9B-Q4_0` come modello principale (`model`, contesto `65.536`) e `MiniCPM5-2B-Q4_K_M` come modello rapido (`small_model`, contesto `65.536`) per esplorazione e domande brevi.
- Se quei due modelli non sono presenti, il plugin sceglie automaticamente la coppia migliore tra i `.gguf` disponibili (escludendo eventuali modelli marcati `incompatible` nel registro locale).
- Puoi sempre impostare manualmente i modelli preferiti:
  ```powershell
  node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --main-model "<id-modello>" --small-model "<id-small>"
  ```
  oppure al lancio con `.\launch-kilo.ps1 -Model "hexagon/<id>" -SmallModel "hexagon/<id>"`.

### Ruoli disponibili (`.kilo/agents/`)

| Ruolo | Modalità | Uso consigliato | Permessi di modifica / comandi |
| :--- | :--- | :--- | :--- |
| `code` | `primary` | Sviluppo e modifiche al codice | `edit: ask`, `write: ask`, `bash: ask` |
| `plan` | `primary` | Progettazione e piani operativi | Scrive solo in `plans/*.md` / `.kilo/plans/*.md`, `bash: deny` |
| `debug` | `primary` | Diagnosi errori ed esecuzione test | `edit: ask`, `write: ask`, `bash: ask` |
| `ask` | `primary` | Spiegazioni e ispezione runtime | `edit: deny`, `write: deny`, `bash: ask` (include `hexagon_status` / `hexagon_models`) |
| `explore` | `subagent` | Ricerca veloce nel repository | Sola lettura (`edit/write/bash/task: deny`) |
| `reviewer` | `subagent` | Revisione diff e sicurezza | Sola lettura (`edit/write/bash/task: deny`) |

Per avviare direttamente uno specifico ruolo o inviare un singolo prompt non interattivo:

```powershell
.\launch-kilo.ps1 -Agent plan
.\launch-kilo.ps1 -Agent ask -Message "Verifica quali modelli GGUF sono disponibili"
```

---

## 5. Tool disponibili dentro Kilo Code

Durante una sessione, l'agente dispone di 7 tool dedicati per gestire e diagnosticare lo stack Hexagon:

| Tool | Cosa fa |
| :--- | :--- |
| `hexagon_status` | Stato del router (`127.0.0.1:18803`), latenza `/health`, modelli caricati, telemetria offload/warm-up dai log e allineamento binario GenieX. |
| `hexagon_models` | Elenca tutti i `.gguf` trovati in cache con stato (`certified`, `untested`, `incompatible`), dimensione e profilo hardware calcolato. |
| `hexagon_qualify` | Esegue il Qualification Gate (`llama-bench`) su un singolo modello per promuoverlo a `certified` o isolarlo come `incompatible` in `%LOCALAPPDATA%\Hexagon\models-registry.json`. Con `autoTune: true` confronta in sequenza fino a 3 profili candidati sicuri secondo `objective` (`balanced`, `decode` o `prefill`). |
| `hexagon_bench` | Esegue un benchmark empirico (`model`, `device`, `tensorSplit` opzionali) riportando velocità (`t/s`), offload e consumi PMIC quando disponibili. |
| `hexagon_sync` | Riallinea manualmente `llama.cpp` ai binari GenieX e aggiorna catalogo INI e router. |
| `hexagon_restart` | Arresta e riavvia in modo controllato il router `llama-server.exe` ricaricando `hexagon-models.ini`. |
| `hexagon_setup` | Allinea il provider `hexagon` in `kilo.json` (`workspace: true`) o nella configurazione globale (`workspace: false`). |

> [!TIP]
> Il watcher periodico in background sincronizza il catalogo modelli senza eseguire benchmark pesanti automatici. Per abilitare anche la qualificazione automatica in background sui nuovi `.gguf`, imposta la variabile d'ambiente `HEXAGON_ENABLE_AUTO_BENCHMARK=1` prima di avviare `kilo`.

---

## 6. Uso standalone senza Kilo Code (server OpenAI-compatible & benchmark)

Se non usi Kilo Code e vuoi solo esporre i modelli GGUF locali a qualsiasi client/IDE compatibile OpenAI (puntando a `http://127.0.0.1:18803/v1` con API key qualsiasi, es. `local`), usa gli script PowerShell e `.bat` nella root del repository:

### Avvio del server locale (`launch-hexagon.ps1`)

- **Modalità `Direct` (default — carica un solo modello):**
  ```powershell
  .\launch-hexagon.ps1                                 # oppure doppio clic su llama-server.bat
  .\launch-hexagon.ps1 -Model "Ornith-1.5-9B-Q4_0.gguf"
  ```
  Analizza i metadati GGUF (architettura, quantizzazione, layer, MoE, Sliding Window Attention), calcola automaticamente device (`HTP0`, `GPUOpenCL` o ibrido `-ts`), `ctx-size` e parametri batch, allinea il runtime con `sync-geniex.ps1 -Apply` (se non passi `-CheckRuntime`) e avvia `llama-server.exe`.

- **Modalità `Router` (tutti i modelli disponibili on-demand):**
  ```powershell
  .\launch-hexagon.ps1 -Mode Router                    # oppure doppio clic su llama-server-all.bat
  .\launch-hexagon.ps1 -Mode Router -ModelsMax 2 -Port 18803
  ```
  Genera [hexagon-models.ini](../hexagon-models.ini) con il profilo ottimale per ciascun `.gguf` (associando eventuali `mmproj*.gguf`) e carica i modelli su richiesta alla prima chiamata API (di default massimo `2` modelli contemporaneamente in RAM).

- **Ispezione e anteprima senza modifiche su disco né avvio server:**
  ```powershell
  .\launch-hexagon.ps1 -ListOnly                       # tabella modelli e profili hardware
  .\launch-hexagon.ps1 -ListOnly -Json                 # inventario in JSON
  .\launch-hexagon.ps1 -Mode Router -DryRun            # comando e INI simulati
  ```

### Allineamento runtime e benchmark standalone

- **Verifica o allineamento runtime (`sync-geniex.ps1`):**
  ```powershell
  .\sync-geniex.ps1                  # controllo in sola lettura (non modifica file)
  .\sync-geniex.ps1 -Apply           # installa/allinea %USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64
  .\sync-geniex.ps1 -UpdateGenieX    # aggiorna prima GenieX CLI e poi riallinea llama.cpp
  ```
- **Benchmark prestazioni e consumi PMIC (`benchmark-hexagon.ps1`):**
  ```powershell
  .\benchmark-hexagon.ps1
  .\benchmark-hexagon.ps1 -Models "Ornith-1.5-9B-Q4_0.gguf" -Device "HTP0,GPUOpenCL" -TensorSplit "75,25"
  ```
  Esegue prove `pp512` e `tg128` e salva i risultati in `BENCHMARK_AUTO.md` e `BENCHMARK_AUTO.md.telemetry.json`.

---

## 7. Backend runtime supportati

Il plugin astrae il runtime di inferenza dietro tre backend selezionabili (tutti vincolati a endpoint **loopback** `127.0.0.1` / `localhost` / `::1`):

| Backend | Modello operativo | Quando usarlo | Requisiti |
| :--- | :--- | :--- | :--- |
| **`geniex-graft`** *(default)* | Ricompone i runtime `GenieX CLI\llama_cpp` con i frontend `llama.cpp` tramite `sync-geniex.ps1` e gestisce `llama-server.exe` + `hexagon-models.ini`. | Setup standard Windows ARM64 con accelerazione NPU/GPU e catalogo GGUF locale. | `geniex.exe`, `sync-geniex.ps1`, modelli `.gguf`. |
| **`llamacpp-native`** | Usa un'installazione standalone di `llama-server.exe` e `llama-bench.exe` (`--bin-path` o `HEXAGON_BIN_PATH`) con `hexagon-models.ini`. | Build `llama.cpp` ARM64 native pronte all'uso senza dipendere da GenieX o innesti binari. | `llama-server.exe`, `llama-bench.exe`, modelli `.gguf`. |
| **`geniex-native`** | Si collega a un endpoint OpenAI-compatible servito direttamente da GenieX (`/health` o `/v1/models`), senza innesti binari, spawn di `llama-server.exe` o `taskkill`. | Quando il server GenieX diretto è già avviato e gestito esternamente su loopback. | `geniex.exe` + server OpenAI-compatible GenieX attivo su loopback. |

**Ordine di precedenza:** `--backend <kind>` / opzione esplicita > variabile d'ambiente `HEXAGON_BACKEND` > configurazione workspace (`kilo.json` → `provider.hexagon.options.backend`) > configurazione globale (`~/.config/kilo/kilo.jsonc`) > `"geniex-graft"`. Per i binari standalone è analoga la precedenza `--bin-path <dir>` > `HEXAGON_BIN_PATH` > `provider.hexagon.options.binPath`.

```powershell
# Esempi di configurazione backend
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --backend llamacpp-native --bin-path C:\llama-cpp\bin
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --backend geniex-native --host 127.0.0.1 --port 18803
```

---

## 8. Orchestratore multi-modello `llama-swap` (opzionale)

Per scenari multi-modello intensivi in RAM (soprattutto con modelli `> 13.5 GB`), al posto del router integrato `llama-server` puoi usare **`llama-swap`** (`--orchestrator llama-swap` oppure `HEXAGON_ORCHESTRATOR=llama-swap`):

- **Come funziona:** il plugin genera automaticamente `llama-swap.yaml` (in `<workspace>\llama-swap.yaml` se già presente, altrimenti in `%LOCALAPPDATA%\Hexagon\llama-swap.yaml`) usando le configurazioni hardware ottimali per ciascun modello, mantiene gruppi di esclusione mutua per evitare conflitti di memoria e scarica i modelli inattivi dopo un TTL (default `300` s; `healthCheckTimeout` default `60` s; lo `small_model` resta persistente).
- **Requisito binario:** `llama-swap.exe` installato manualmente nel `PATH` oppure indicato con `--llama-swap-exe <percorso>` / `HEXAGON_LLAMA_SWAP_EXE` (nessun download automatico).
- **Uso rapido:**
  ```powershell
  # Anteprima o scrittura del file llama-swap.yaml
  node .\plugins\hexagon-runtime\dist\cli.js llama-swap
  node .\plugins\hexagon-runtime\dist\cli.js llama-swap --write --ttl 300 --health-check-timeout 60

  # Avvio Kilo Code con orchestratore llama-swap attivo nella sessione
  $env:HEXAGON_ORCHESTRATOR = "llama-swap"
  .\launch-kilo.ps1
  ```

---

## 9. Tuning avanzato e `reasoning_effort`

I parametri di avvio di `llama-server` e la gestione del reasoning sui modelli `hexagon/*` possono essere personalizzati senza modificare il codice:

### Variabili d'ambiente di tuning (`llama-server` / `llama-swap`)

Precedenza: opzioni programmatiche > variabili `HEXAGON_*` > sezione `[*]` di `hexagon-models.ini` > default.

| Variabile | Valori / Default | Effetto |
| :--- | :--- | :--- |
| `HEXAGON_LOAD_MODE` | `mlock` *(default)* \| `mmap` | Modalità di caricamento pesi (`mmap` utile se `mlock` fallisce o sotto pressione RAM). |
| `HEXAGON_KV_CACHE_TYPE` | `f16` \| `q8_0` \| `q4_0` | Quantizzazione KV cache per K e V (override granulari: `HEXAGON_KV_CACHE_TYPE_K`, `HEXAGON_KV_CACHE_TYPE_V`). |
| `HEXAGON_THREADS` / `HEXAGON_THREADS_BATCH` | `12` *(default)* | Thread CPU usati per generazione e prompt batching. |
| `HEXAGON_BATCH_SIZE` / `HEXAGON_UBATCH_SIZE` | `4096` / `512` *(default)* | Dimensione batch logico (`-b`) e micro-batch (`-ub`). |
| `HEXAGON_OPBATCH` / `HEXAGON_VTCM_SIZE` | `512` / `8M` *(default)* | Variabili `GGML_HEXAGON_OPBATCH` e `GGML_HEXAGON_VTCM_SIZE` passate al DSP. |

### Controllo `reasoning_effort`

Di default il plugin imposta `reasoning_effort: "none"` sui modelli del provider `hexagon` per evitare output di ragionamento che interferiscono con il tool calling. Puoi sovrascriverlo con la precedenza `HEXAGON_REASONING_EFFORT*` > `provider.hexagon.options.reasoningEffort` in `kilo.json`:

- Valori ammessi: `none`, `low`, `medium`, `high`, `preserve` (lascia invariato il valore di Kilo).
- Override globale, per agente o per modello:
  ```powershell
  $env:HEXAGON_REASONING_EFFORT = "none"
  $env:HEXAGON_REASONING_EFFORT_AGENTS = "plan=medium,debug=low"
  $env:HEXAGON_REASONING_EFFORT_MODELS = "Qwen3.8-27B-Q4_0=medium"
  ```

---

## 10. Riferimento rapido comandi

### CLI del plugin (`cli.js`)

```powershell
# Configura il workspace o il profilo globale
# Opzioni: --backend, --orchestrator, --bin-path, --llama-swap-exe, --port, --host, --models-dir, --ini, --main-model, --small-model, --json
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace
node .\plugins\hexagon-runtime\dist\cli.js setup --global

# Stato completo di router, backend attivo, modelli caricati e runtime
node .\plugins\hexagon-runtime\dist\cli.js status --check-runtime

# Aggiorna hexagon-models.ini (o llama-swap.yaml / modelli geniex-native) e riallinea il router
node .\plugins\hexagon-runtime\dist\cli.js sync
node .\plugins\hexagon-runtime\dist\cli.js sync --orchestrator llama-swap --dry-run

# Genera o scrive llama-swap.yaml
node .\plugins\hexagon-runtime\dist\cli.js llama-swap --write

# Valida schema kilo.json, loopback obbligatorio e agenti .kilo/agents/*.md
node .\plugins\hexagon-runtime\dist\cli.js validate --workspace .
```

### Script wrapper Windows

| Comando | Uso |
| :--- | :--- |
| `.\setup-kilo.ps1 [-CheckOnly] [-VerifyOffline]` | Controllo prerequisiti, integrità runtime e conformità offline. |
| `.\launch-kilo.ps1 [-CheckOnly] [-GenerateConfigOnly] [-NoAutoStart] [-Pure]` | Avvio integrato router + Kilo Code (o sola verifica / rigenerazione `kilo.json`). |
| `.\launch-hexagon.ps1 [-Mode Direct \| Router] [-ListOnly] [-DryRun] [-CheckRuntime] [-Model <file>]` | Avvio diretto o router standalone di `llama-server.exe` senza Kilo (`llama-server.bat` / `llama-server-all.bat`). |
| `.\sync-geniex.ps1 [-Apply] [-UpdateGenieX] [-CheckOnly]` | Controllo e riallineamento manuale tra GenieX CLI e `llama.cpp`. |
| `.\benchmark-hexagon.ps1 [-Models <lista>] [-Device <dev>] [-TensorSplit <pesi>]` | Benchmark `llama-bench.exe` con telemetria offload e consumi PMIC. |

---

## 11. Diagnostica e risoluzione problemi

- **Log del server:** `%LOCALAPPDATA%\Hexagon\logs\llama-server.log`
- **Registro qualificazione modelli:** `%LOCALAPPDATA%\Hexagon\models-registry.json`
- **File preset generato:** `hexagon-models.ini` (nella root del workspace o in `%LOCALAPPDATA%\Hexagon\hexagon-models.ini`) e, con `llama-swap`, `llama-swap.yaml` (nella root del workspace se già presente o in `%LOCALAPPDATA%\Hexagon\llama-swap.yaml`)

Problemi frequenti:

- **`geniex.exe non trovato`:** installa Qualcomm GenieX CLI e assicurati che sia in `%LOCALAPPDATA%\GenieX CLI` o nel `PATH`.
- **Nessun modello trovato:** scarica almeno un `.gguf` nella cache di GenieX (`%USERPROFILE%\.cache\geniex\models`) oppure specifica `--models-dir <percorso>`.
- **Porta `18803` occupata da un altro processo:** libera la porta o usa una porta diversa con `--port <N>` / `-Port <N>`.
- **Errore di caricamento NPU/GPU o timeout `/health`:** verifica `.\launch-kilo.ps1 -CheckOnly`, controlla i log in `%LOCALAPPDATA%\Hexagon\logs\llama-server.log` e consulta la checklist tecnica in [COMPATIBILITA.md](COMPATIBILITA.md).
- **Avvertenze:** progetto sperimentale indipendente, non supportato ufficialmente da Qualcomm né da Kilo Code; mantenere il binding su `127.0.0.1` su reti non attendibili.
