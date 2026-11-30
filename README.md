# llama.cpp su Snapdragon X2E94100 (Windows ARM64)

Integrazione sperimentale per eseguire modelli GGUF offline con `llama.cpp` su CPU Oryon, GPU Adreno (`GPUOpenCL`) e NPU Hexagon (`HTP0`), tramite il plugin **Kilo Code** (`@hexagon/kilo-plugin` in [plugins/hexagon-runtime/](plugins/hexagon-runtime/package.json)) e gli helper PowerShell locali. Non è un prodotto ufficiale né supportato da Qualcomm o Kilo Code.

- **Guida operativa completa:** [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md)
- **Contratto di compatibilità e diagnostica:** [docs/COMPATIBILITA.md](docs/COMPATIBILITA.md)

## Come si usa (Utente finale)

Puoi usare questo progetto in **due modalità**, entrambe 100% locali su `http://127.0.0.1:18803/v1` (nessun invio di dati verso il cloud):

1. **Con Kilo Code** (coding agent locale da terminale/TUI con selezione automatica dei modelli e tool diagnostici);
2. **Come server locale standalone OpenAI-compatible** (per collegare qualsiasi client/IDE compatibile o eseguire benchmark hardware).

### Prerequisiti minimi

- **Windows 11 ARM64** su Qualcomm Snapdragon supportato, con driver NPU/FastRPC e OpenCL installati.
- **Qualcomm GenieX CLI** in `%LOCALAPPDATA%\GenieX CLI` (o nel `PATH`) e almeno un modello `.gguf` in `%USERPROFILE%\.cache\geniex\models` (es. scaricato con `geniex pull`).
  - *Nota:* Internet serve solo alla prima preparazione per scaricare i frontend `llama.cpp` Windows ARM64 allineati al runtime GenieX; in alternativa puoi usare una build standalone con `--backend llamacpp-native` (e `--bin-path` o `HEXAGON_BIN_PATH`, dettagli in [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md)).
- **Solo per Kilo Code:** **Node.js (v20+)** e **Kilo Code CLI** (`kilo` / `kilo.cmd` da `@kilocode/cli` nel `PATH`).

### Opzione A — Coding agent locale con Kilo Code

Dalla root del repository:

```powershell
# 1. Compila il plugin (solo la prima volta o dopo un aggiornamento del repo)
cd plugins\hexagon-runtime
npm install
npm run build
cd ..\..

# 2. Controlla prerequisiti, runtime e conformità offline
.\setup-kilo.ps1 -VerifyOffline

# 3. Avvia router locale + Kilo Code TUI
.\launch-kilo.ps1        # oppure doppio clic su launch-kilo.bat
```

- **Usare un ruolo specifico o un singolo prompt:** `.\launch-kilo.ps1 -Agent plan` oppure `.\launch-kilo.ps1 -Agent ask -Message "Verifica i modelli GGUF disponibili"`.
- **Usare Hexagon in qualsiasi progetto sul PC:** esegui una volta `node .\plugins\hexagon-runtime\dist\cli.js setup --global` (opzionale: `--backend geniex-graft|llamacpp-native|geniex-native`, `--orchestrator llama-server|llama-swap`, `--bin-path <dir>` o `--llama-swap-exe <path>`; default `geniex-graft` + `llama-server`), poi lancia `kilo` in qualunque cartella.
- **Validazione portabile di `kilo.json`:** `node .\plugins\hexagon-runtime\dist\cli.js validate --workspace . --portable`.

### Opzione B — Server locale standalone (senza Kilo Code)

Avvia `llama-server.exe` con configurazione hardware automatica dai metadati `.gguf` e punta il tuo client a `http://127.0.0.1:18803/v1`:

```powershell
# Singolo modello (default: modalità Direct)
.\launch-hexagon.ps1                                 # oppure llama-server.bat
.\launch-hexagon.ps1 -Model "Ornith-1.5-9B-Q4_0.gguf"

# Tutti i modelli caricati on-demand (modalità Router, genera hexagon-models.ini)
.\launch-hexagon.ps1 -Mode Router                    # oppure llama-server-all.bat

# Solo inventario modelli o anteprima comando senza avviare il server
.\launch-hexagon.ps1 -ListOnly
.\launch-hexagon.ps1 -Mode Router -DryRun
```

### Manutenzione e benchmark

- **Controllo / riallineamento manuale runtime GenieX ↔ `llama.cpp`:** `.\sync-geniex.ps1` (sola lettura) oppure `.\sync-geniex.ps1 -Apply`.
- **Benchmark prestazioni e telemetria PMIC:** `.\benchmark-hexagon.ps1` (genera `BENCHMARK_AUTO.md` e `.telemetry.json`; supporta `-Depth <N>`, es. `-Depth 16384` o `-Depth 32768`, per verificare la tenuta KV/FastRPC a contesto lungo).
- **Euristiche hardware predefinite (Snapdragon X2E-94-100):**
  - **Modelli densi (`<= 6 GB`, `6–13.5 GB`, `> 13.5 GB`):** `HTP0` (100% NPU) è il default empirico con KV cache nativa `f16` (`2.28x–2.52x` su `pp512` rispetto a `GPUOpenCL` a `d=0`); la tenuta su `HTP0` (`v81`, `dma64`) è verificata fino a `-d 32768` su `Qwen3.8-27B-Q4_0` (`66/66` layer, zero spill CPU; `ctx-size = 65536` resta estrapolato). `hexagon_qualify` mantiene `GPUOpenCL` e `50,50` come fallback automatici per i densi `> 13.5 GB` non-KQuant, mentre K-Quants/`Type_36+ > 13.5 GB` restano su `HTP0` (guardia buffer OpenCL 2 GB). Su `HTP0` mantenere la KV cache `f16`: `q8_0` dimezza quasi la KV ma abbatte il decode del `31%–49%`.
  - **Modelli MoE (`LFM2.5-24B-A2B`, `Qwen_Qwen3.6-35B-A3B` ecc.) e `IQ-Quants` (escluso `IQ4_NL`):** `GPUOpenCL` (100% GPU) è il profilo predefinito (throughput superiore su prefill/decode, load ~2x più rapido, nessuno spill CPU su `HTP0`; per `lfm2moe` gli split ibridi restano vietati per crash `0xC0000005`). Per MoE K-Quants/`Type_36+ > 13.5 GB` (es. `flint`), `HTP0` resta la guardia conservativa contro il limite OpenCL 2 GB.
  - **Telemetria spill CPU (`cpuFallback` / `cpuSpillMiB`):** quando nei buffer modello è presente `HTP*-HOST`, qualsiasi `modelBuffersMiB["CPU"] > 0` segnala uno spill reale di tensori su CPU (anche con `100%` layer offloaded) e viene penalizzato automaticamente da `hexagon_qualify` rispetto a `GPUOpenCL` puro (dove `CPU` ospita la sola tabella embedding).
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
