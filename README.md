# llama.cpp su Windows ARM64 / Snapdragon (Hexagon NPU + Adreno GPU)

Integrazione sperimentale per eseguire **qualsiasi modello GGUF offline** con `llama.cpp` su CPU Oryon, GPU Adreno (`GPUOpenCL`) e NPU Hexagon (`HTP0`), tramite il plugin **Kilo Code** (`@hexagon/kilo-plugin` in [plugins/hexagon-runtime/](plugins/hexagon-runtime/package.json)) e gli helper PowerShell locali. Non è un prodotto ufficiale né supportato da Qualcomm o Kilo Code.

Il progetto è **agnostico rispetto ai modelli installati**: analizza automaticamente l'header binario dei file `.gguf` presenti sul tuo PC (architettura, quantizzazione, dimensione, layer, MoE, Sliding Window Attention, multi-shard split e pre-tokenizer) per scegliere il profilo hardware ottimale e configurare router e coding agent senza liste statiche obbligatorie.

- **Guida operativa completa:** [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md)
- **Contratto di compatibilità e diagnostica:** [docs/COMPATIBILITA.md](docs/COMPATIBILITA.md)

## Come si usa (Utente finale)

Puoi usare questo progetto in **due modalità**, entrambe 100% locali su `http://127.0.0.1:18803/v1` (nessun invio di dati verso il cloud):

1. **Con Kilo Code** (coding agent locale da terminale/TUI con scoperta automatica dei modelli locali e tool diagnostici);
2. **Come server locale standalone OpenAI-compatible** (per collegare qualsiasi client/IDE compatibile o eseguire benchmark hardware sui tuoi modelli).

### Prerequisiti minimi

- **Windows 11 ARM64** su Qualcomm Snapdragon supportato, con driver NPU (MCDM/FastRPC) e OpenCL funzionanti.
- **Almeno un file `.gguf`** (singolo o multi-shard `00001-of-...`, con eventuale proiettore multimodale `mmproj*.gguf`) nella cache predefinita `%USERPROFILE%\.cache\geniex\models` **oppure** in una qualsiasi cartella locale indicata con `--models-dir <percorso>` / `-ModelsDir <percorso>` (o tramite la variabile d'ambiente `HEXAGON_MODELS_DIR`).
- **Runtime di inferenza** (a scelta tra tre backend):
  - **`geniex-graft` *(default)*:** **Qualcomm GenieX CLI** in `%LOCALAPPDATA%\GenieX CLI` (o nel `PATH`); Internet serve solo alla prima preparazione per scaricare i frontend `llama.cpp` Windows ARM64 allineati al commit di GenieX (verifica SHA-256).
  - **`llamacpp-native`:** qualsiasi build standalone di `llama.cpp` (`--bin-path <dir>` o `HEXAGON_BIN_PATH`), senza dipendere da GenieX.
  - **`geniex-native`:** endpoint OpenAI-compatible servito direttamente da GenieX su loopback.
- **Solo per Kilo Code:** **Node.js (v20+)** e **Kilo Code CLI** (`kilo` / `kilo.cmd` da `@kilocode/cli` nel `PATH`).

Dettagli su prerequisiti, backend e orchestratore `llama-swap` in [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md).

### Opzione A — Coding agent locale con Kilo Code

Dalla root del repository:

```powershell
# 1. Compila il plugin (solo la prima volta o dopo un aggiornamento del repo)
cd plugins\hexagon-runtime
npm install
npm run build
cd ..\..

# 2. Controlla prerequisiti, runtime e conformità offline (opzionale: -ModelsDir, -Backend, -BinPath, -Orchestrator, -LlamaSwapExe)
.\setup-kilo.ps1 -VerifyOffline

# 3. Avvia router + Kilo Code TUI (il plugin carica dinamicamente i modelli senza sporcare kilo.json)
.\launch-kilo.ps1        # oppure doppio clic su launch-kilo.bat
```

- **Scoperta automatica dei modelli:** il file [kilo.json](kilo.json) incluso nel repo è una configurazione base neutra (`"hexagon/default"`, `models: {}`); all'avvio di Kilo il plugin scansiona in memoria la tua directory GGUF (o `/v1/models` su `geniex-native`) e seleziona automaticamente i modelli senza modificare `kilo.json` su disco. Se vuoi invece materializzare esplicitamente i modelli in `kilo.json`, esegui `node .\plugins\hexagon-runtime\dist\cli.js setup --workspace` (o `.\launch-kilo.ps1 -GenerateConfigOnly`), oppure fissa i tuoi ID con `.\launch-kilo.ps1 -Model "hexagon/<id>" -SmallModel "hexagon/<id>"`.
- **Usare una cartella modelli personalizzata:** `node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --models-dir "D:\Modelli\GGUF"` oppure `.\launch-kilo.ps1 -ModelsDir "D:\Modelli\GGUF"` (o impostando `$env:HEXAGON_MODELS_DIR`).
- **Usare un ruolo specifico o un singolo prompt:** `.\launch-kilo.ps1 -Agent plan` oppure `.\launch-kilo.ps1 -Agent ask -Message "Verifica i modelli GGUF disponibili"`.
- **Usare Hexagon in qualsiasi progetto sul PC:** esegui una volta `node .\plugins\hexagon-runtime\dist\cli.js setup --global` (opzionale: `--backend geniex-graft|llamacpp-native|geniex-native`, `--orchestrator llama-server|llama-swap`, `--bin-path <dir>`, `--models-dir <dir>` o `--llama-swap-exe <path>`; default `geniex-graft` + `llama-server`), poi lancia `kilo` in qualunque cartella. Gli stessi flag (`-Backend`, `-Orchestrator`, `-BinPath`, `-ModelsDir`, `-LlamaSwapExe`) sono supportati anche da `.\setup-kilo.ps1` e `.\launch-kilo.ps1`.
- **Validazione portabile di `kilo.json`:** `node .\plugins\hexagon-runtime\dist\cli.js validate --workspace . --portable`.

### Opzione B — Server locale standalone (senza Kilo Code)

Avvia `llama-server.exe` con configurazione hardware automatica dai metadati `.gguf` e punta il tuo client a `http://127.0.0.1:18803/v1`:

```powershell
# Singolo modello (default: modalità Direct; seleziona automaticamente un GGUF se -Model è omesso)
.\launch-hexagon.ps1                                 # oppure doppio clic su llama-server.bat
.\launch-hexagon.ps1 -Model "<nome-modello>.gguf"
.\launch-hexagon.ps1 -ModelsDir "D:\Modelli\GGUF" -Model "<nome-modello>.gguf"

# Tutti i modelli caricati on-demand (modalità Router, genera hexagon-models.ini)
.\launch-hexagon.ps1 -Mode Router                    # oppure doppio clic su llama-server-all.bat
.\launch-hexagon.ps1 -Mode Router -ModelsDir "D:\Modelli\GGUF"

# Solo inventario modelli o anteprima comando senza avviare il server
.\launch-hexagon.ps1 -ListOnly
.\launch-hexagon.ps1 -Mode Router -DryRun
```

### Manutenzione e benchmark

- **Controllo / riallineamento manuale runtime GenieX ↔ `llama.cpp`:** `.\sync-geniex.ps1` (sola lettura) oppure `.\sync-geniex.ps1 -Apply`.
- **Benchmark prestazioni e telemetria PMIC:** `.\benchmark-hexagon.ps1` (scopre ed esegue automaticamente tutti i `.gguf` primari presenti in `-ModelsDir` / `HEXAGON_MODELS_DIR`, escludendo `mmproj` e shard secondari `-00002-of-...`) oppure `.\benchmark-hexagon.ps1 -ModelsDir "D:\Modelli\GGUF" -Models "<modello>.gguf"` per selezionare modelli specifici; genera in locale `BENCHMARK_AUTO.md` e `BENCHMARK_AUTO.md.telemetry.json` (ignorati da `.gitignore`, non tracciati nel repo) e supporta `-Depth <N>` (es. `-Depth 16384` o `-Depth 32768`) per verificare la tenuta KV/FastRPC a contesto lungo senza alcuna lista predefinita di modelli.
- **Euristiche hardware predefinite (calibrate su Snapdragon X2E-94-100 `48 GB`, `HTP v81` + `dma64`, runtime GenieX `ee46715`, applicate dinamicamente ai metadati GGUF):**
  - **Modelli densi (`<= 6 GB`, `6–13.5 GB`, `> 13.5 GB`):** `HTP0` (`100% NPU`) è il default empirico con KV cache nativa `f16` (sui modelli densi `<= 6 GB` testati a `d=0`, `HTP0` raggiunge `3.6x–6.5x` il prefill e decode pari o superiore rispetto a `GPUOpenCL` a potenza di sistema inferiore; a contesto lungo `d=16384` su `HTP0`, il denso `9B Q4_0` mantiene `1564.04 / 14.48 t/s`, cioè `5.17x` prefill vs `GPUOpenCL`, e i densi con SWA toccano `6476.84 / 52.41 t/s`). L'architettura densa `lfm3` va in crash (`0xC0000005`) sugli split ibridi `HTP0,GPUOpenCL` ma gira pulita su `HTP0` e `GPUOpenCL` puri. `hexagon_qualify` (`autoTune: true`) mantiene `GPUOpenCL` e `50,50` (`HTP0,GPUOpenCL`) come fallback automatici per i densi `> 13.5 GB` non-KQuant/non-`Type_36+`, mentre `K-Quants` e `Type_36+` (non-`MXFP4`) `> 13.5 GB` restano su `HTP0` (guardia buffer OpenCL `2 GB` per `output.weight` BF16/FP16). Su `HTP0` mantenere la KV cache `f16`: `q8_0` dimezza quasi la KV ma degrada sensibilmente prefill e decode.
  - **Modelli MoE (`expert_count > 0`) e `IQ-Quants` (escluso `IQ4_NL`):**
    - `IQ-Quants` (diversi da `IQ4_NL`) → `GPUOpenCL` (`100% GPU`, kernel IQ nativi su Adreno senza fallback CPU `HTP0`).
    - Architettura `lfm2moe` → `GPUOpenCL` (`100% GPU`; split ibridi `HTP0,GPUOpenCL` vietati per crash `0xC0000005`).
    - Architettura `qwen4exp` non-split in fascia `22.5–31.0 GB` (non-IQ o `IQ4_NL`) → default **`B1` (`efficiency`, alias `b1`)**: ibrido `HTP0,GPUOpenCL` (`-ts 95,5`, `--poll 100`, **`OPBATCH=512`**, pinning Prime `6-17`), vincitore per **token/watt e stabilità termica** sia a `2k` (`d=0`: `343.5 / 22.8 t/s`, `12.7 W` SoC) sia a `16k` (`259.2 / 18.3 t/s`, `12.9 W` SoC) sia con **`64k` effettivamente popolati** (`-c 65536`, `pp65024+tg128`: `285.35 / 13.86 t/s`, **`11.02 W` SoC**, `max 72.35 °C`, superiore a `OPBATCH=1024`). Alternative selezionabili via `-Qwen4Mode` / `HEXAGON_QWEN4_MODE`: **`L08` (`balanced`, alias `l08`)** (`HTP0 -ngl 8`, `28.87 t/s`, load `19.26 s`, `25.4 W` SoC ma picchi `70.7 W` / `94.85 °C` in `51 s` — indicato per sessioni brevi) e `throughput` (`none -ngl 0` con pinning `6-17` e `CPU_REPACK`: `37.87 t/s` a `d=0`, load `10.17 s`, `32.8–41.6 W` SoC). Evitare `--n-cpu-moe` (`Splits = 11..83`, `10.1–15.3 t/s`).
    - Pinning CPU automatico sui 12 Prime core (`-Cr 6-17 --cpu-strict 1`) su host ARM64 a 18+ core (disabilitabile o personalizzabile tramite `HEXAGON_CPU_RANGE` / `-CpuRange`).
    - MoE `K-Quants` / `Type_36+` (non-`MXFP4`) `> 13.5 GB` → `HTP0` (guardia buffer OpenCL `2 GB` su `output.weight` BF16/FP16).
    - Altri MoE `<= 22.5 GB` → `GPUOpenCL` (`100% GPU`, `~3.7x–4.1x` caricamento più rapido, miglior `tg128` sia a `d=0` sia a `d=16384` ed evita spill CPU su `HTP0`); altri MoE `> 22.5 GB` → `HTP0` (evita saturazione del budget di commit OpenCL).
  - **Multi-shard, proiettori e pre-tokenizer:** i file split vengono riconosciuti dal solo shard primario (`00001-of-...`, scartando gli shard secondari) con `load-mode = mmap` di default; eventuali `mmproj*.gguf` vengono associati automaticamente; se `tokenizer.ggml.pre` vale `qwen4`, viene applicato automaticamente `--override-kv tokenizer.ggml.pre=str:qwen35` (e `benchmark-hexagon.ps1` ripiega su `llama-batched-bench.exe`).
  - **Telemetria spill CPU (`cpuFallback` / `cpuSpillMiB`):** quando nei buffer modello è presente `HTP*-HOST`, qualsiasi `modelBuffersMiB["CPU"] > 0` segnala uno spill reale di tensori su CPU (anche con `100%` layer offloaded) e viene penalizzato automaticamente da `hexagon_qualify` rispetto a `GPUOpenCL` puro (dove `CPU` ospita la sola tabella embedding `token_embd`).
- **Log e stato locale:** `%LOCALAPPDATA%\Hexagon\logs\llama-server.log` e `%LOCALAPPDATA%\Hexagon\models-registry.json`.

Per dettagli su ruoli agente, 7 tool integrati, backend (`geniex-graft`, `llamacpp-native`, `geniex-native`), orchestratore `llama-swap`, tuning `HEXAGON_*` e risoluzione problemi, consulta [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md).

## Architettura: due percorsi distinti

**QAIRT/QNN:** Qualcomm AI Runtime fornisce API, strumenti e backend per CPU/GPU/HTP. Nella via QNN HTP, le librerie host e le componenti DSP/stub/skel devono essere compatibili con sistema operativo, architettura host, versione HTP e runtime. QAIRT non implica per definizione un contesto fisso a 4096 token o l'obbligo di un unico grafo monolitico statico.

**GGML Hexagon di llama.cpp (questo progetto):**

```text
GGUF -> llama-server.exe / GGML
                 |
                 v
    ggml-hexagon.dll (host ARM64)
                 |
         interfaccia stub / FastRPC
                 |
           skel e dispatcher
                 |
    libggml-htp-vNN.so (kernel HTP)
                 |
           NPU Hexagon
```

Il backend GGML usa un proprio percorso di esecuzione sul DSP, senza richiedere la compilazione dei modelli GGUF tramite QNN. **Non bypassa FastRPC, i servizi/driver di piattaforma, i requisiti di firma su Windows o il firmware DSP.** L'HTP esegue gli operatori che il backend supporta; gli altri possono restare su CPU o altri device. Una configurazione `-dev HTP0,GPUOpenCL` non garantisce che tutti gli operatori siano offloaded.

Su Windows Snapdragon, **MCDM (Microsoft Compute Driver Model)** offre l'infrastruttura driver compute/NPU; **FastRPC** svolge il trasporto delle chiamate tra processor domains con proprie librerie di servizio. Qualcomm distingue espressamente MCDM da FastRPC: il primo non va denominato semplicemente “driver FastRPC”.

Il backend GGML utilizza memoria DDR condivisa e VTCM per dati temporanei. Lo spazio di indirizzamento di una **singola sessione HTP** non coincide con la dimensione massima del GGUF: la gestione di modelli grandi dipende dalla versione del backend, dal mapping dei buffer e/o dalla suddivisione tra sessioni/device. Il rallentamento osservato su alcuni modelli non dimostra, da solo, saturazione FastRPC o fallback CPU. Nemmeno uno split CPU/NPU/GPU prova l'esistenza di canali DDR fisicamente indipendenti.

Riferimenti: [Qualcomm, FastRPC e stub/skel](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained) · [GGML Hexagon: architettura e memoria](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md).

## Fonti primarie

- [Qualcomm — GenieX Developer Preview (7 luglio 2026)](https://www.qualcomm.com/developer/blog/2026/06/geniex-developer-preview)
- [GenieX SDK — due runtime distinti: llama_cpp e qairt](https://github.com/qualcomm/GenieX/blob/main/sdk/README.md)
- [Qualcomm — How AI models reach Hexagon NPU (2 ottobre 2026)](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained)
- [llama.cpp — Snapdragon backend](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/README.md)
- [llama.cpp — Hexagon developer details](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md)
- [llama.cpp — Windows, driver e firma](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/windows.md)
- [Microsoft — MCDM](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm)
