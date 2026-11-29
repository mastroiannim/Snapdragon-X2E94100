# Contratto di compatibilità CPU / Adreno / Hexagon (Windows ARM64)

**Scopo.** Documentare le condizioni necessarie per tentare l'esecuzione GGUF con `llama.cpp` su Snapdragon X2E94100. Nessuna singola verifica garantisce la riuscita dell'inferenza. La seguente matrice separa: *requisito*, *evidenza controllabile*, *cosa non dimostra*. Anche se l'adapter `llamacpp-native` del plugin TypeScript supporta la risoluzione simmetrica dei binari senza estensione (`llama-server` / `llama-bench`) in ambienti di sviluppo o test non-Windows, **l'accelerazione hardware Hexagon HTP/FastRPC e Adreno OpenCL resta specifica di questo contratto Windows 11 ARM64**.

| Ambito | Verifica minima | Limite dell'evidenza |
| --- | --- | --- |
| Host | Windows 11 ARM64, processore Snapdragon, eseguibili ARM64 | Non conferma compatibilità delle librerie DSP |
| Driver NPU | NPU visibile in Gestione dispositivi, driver/firmware Qualcomm corretti | Non conferma che un modello GGUF possa essere eseguito |
| Driver GPU | Adreno e piattaforma OpenCL presenti | Non prova kernel GGML/OpenCL supportati |
| FastRPC | Librerie/servizi FastRPC e accesso al DSP disponibili | MCDM e FastRPC sono componenti diversi |
| HTP | Versione architetturale del DSP coerente con `libggml-htp-vNN.so` e host stub | Il nome `vNN` non assicura compatibilità con driver/firmware |
| Build host | `llama-server.exe`, `ggml*.dll`, backend e dipendenze provenienti da build compatibile | Un hash di commit uguale non dimostra ABI e intero manifest |
| Firma HTP Windows | Catalogo `libggml-htp.cat` attendibile e artefatti DSP inclusi/associati correttamente | Un file `.cat` presente non equivale a verifica firma/accettazione runtime |
| Percorsi DSP | `ADSP_LIBRARY_PATH` risolve libreria HTP corretta e dipendenze | Non risolve driver mancanti o ABI incompatibile |
| Modello e memoria | GGUF caricato con operatori supportati, KV/contesto compatibili con risorse disponibili | Peso su disco o `-c` da soli non dimostrano fattibilità |
| Offload reale | Log dell'inferenza con backend HTP/GPU e risultato coerente | `--list-devices` è soltanto enumerazione |
| Riproducibilità | Hash SHA-256 di GGUF, eseguibili e DLL; driver, firmware, parametri e log | Non dimostra automaticamente superiorità prestazionale |

**SDK vs runtime:** Hexagon SDK, OpenCL SDK, compilatore e toolchain sono prerequisiti per **compilare** una build con i relativi backend; non vanno confusi con i driver e le librerie runtime necessari per **eseguire una build già pronta e compatibile**. I nomi dei device (per esempio `HTP0`, `HTP0:0`, `GPUOpenCL`) dipendono dalla versione del backend: utilizzare quelli realmente restituiti da `--list-devices`, non forzare nomi ipotetici.

## Verifiche innesto GenieX llama.cpp

**Oggetto della verifica:** questa è una **ricomposizione locale di binari**, non un backend nuovo e non una distribuzione riconosciuta dal progetto upstream. Nel percorso di composizione originario (`main` al commit `dbbb499`), i due insiemi hanno origini diverse:

| Provenienza | Componenti usati nel codice | Condizione necessaria |
| --- | --- | --- |
| Installazione `GenieX CLI\llama_cpp` | File runtime nella directory: DLL GGML/CPU/OpenCL/Hexagon, `libggml-htp-vNN.so`, `libggml-htp.cat` **se presenti in quella versione** | Provenienza, integrità e compatibilità con architettura HTP/driver; firma e relazione catalogo-artefatto |
| Release `ggml-org/llama.cpp` | Frontend Windows ARM64 selezionati dallo script (per esempio `llama-server.exe`) | Verifica effettiva del commit target, del set ABI e delle dipendenze; nessun fallback per vicinanza numerica |
| Sistema Windows Qualcomm | Driver MCDM, librerie/servizi FastRPC, firmware e runtime OpenCL | Disponibilità della specifica piattaforma host, non semplice esistenza dei file |
| GGUF locale | Modello, metadata, pesi e KV cache | Architettura e operatori supportati; dimensioni di contesto fattibili nel runtime effettivo |

**Perché è importante:** il post [Qualcomm GenieX Developer Preview, pubblicato il 7 luglio 2026](https://www.qualcomm.com/developer/blog/2026/06/geniex-developer-preview) documenta un'infrastruttura che include **sia** `llama.cpp` **sia** QAIRT/QNN, oltre a un server proprio. L'innesto del repository riusa la variante **`llama_cpp`** distribuita con GenieX sotto un frontend nativo `llama-server.exe` distinto: **non è corretto attribuirlo a un uso del runtime QAIRT** e non è corretto sostenere che GenieX fosse privo di server.

### Evidenza già disponibile e limiti

**Compatibilità funzionale osservata nei percorsi esercitati; riproducibilità non ancora stabilita; universalità non dimostrata.** I benchmark storici riportano esecuzioni di `llama-bench.exe` con frontend `llama.cpp` e componenti runtime provenienti da GenieX sullo Snapdragon X2E94100. Sono evidenze di caricamento ed esecuzione del calcolo su modelli GGUF, oltre la sola enumerazione dei dispositivi. Un'esecuzione completata esclude un'incompatibilità ABI che impedisca quei percorsi, ma non certifica tutte le interfacce, la correttezza numerica degli output o il funzionamento di `llama-server.exe`.

Il manifest SHA-256 serve a identificare e riprodurre l'insieme di binari che ha funzionato; la sua assenza non annulla l'evidenza di esecuzione riportata. Un manifest acquisito oggi identifica l'installazione attuale e non ricostruisce automaticamente quella storica.

| Livello di evidenza | Stato |
| --- | --- |
| Caricamento ed esecuzione dello stack composto su GGUF | Supportati dai benchmark riportati |
| Offload NPU/GPU e ripartizione per ciascun profilo | Da documentare con comandi effettivi e log di offload |
| Correttezza numerica e output generati | Non dimostrata dai soli token/s |
| Riproducibilità su una nuova installazione | Non ancora stabilita; richiede identità dei componenti, ambiente, parametri e replica |
| Compatibilità di altre versioni o percorsi del server | Non dimostrata dai test di llama-bench |
| J/token e soglia causale FastRPC | Ancora da verificare |

Il separatore `/` è previsto da `llama-bench` per `-dev` e `-ts`: è indicato dall'help locale e confermato dal [parser della revisione storica e467e5b](https://github.com/ggml-org/llama.cpp/blob/e467e5b/tools/llama-bench/llama-bench.cpp). Non costituisce un errore dello script; la sintassi va distinta da quella degli altri frontend. Comandi effettivi e log rimangono necessari per documentare l'offload, indipendentemente dai separatori. Le etichette “100% NPU/GPU” del registro storico indicano il profilo dichiarato, non una misura dell'offload di tutti gli operatori.

### Verifiche per identificare e riprodurre una composizione

1. **Inventario:** acquisire manifest con `sha256`, percorso, architettura, provenienza, versione GenieX, `LlamaCPP Runtime Hash` e versione del frontend `llama.cpp` per **ogni** file realmente caricato, non soltanto per gli `.exe`.
2. **Identità build:** risolvere l'esatta revisione (commit completo, non tag simile), e verificare l'insieme di ABI/exports/imports fra `llama-server.exe`, `llama-common.dll`, `ggml.dll` e tutti i backend. Un hash abbreviato uguale non copre modifiche downstream o opzioni di compilazione.
3. **Firma HTP:** verificare il catalogo *e* la sua associazione ai `libggml-htp-vNN.so` effettivamente caricati. Non assumere che copiare il `.cat` o avere un certificato attendibile renda affidabili binari modificati.
4. **Dipendenze e device:** annotare `ADSP_LIBRARY_PATH` effettivo e la risoluzione delle DLL; usare `--list-devices` come diagnostica preliminare, non come prova di inferenza/offload.
5. **Smoke test e log:** in ambiente separato, eseguire un modello GGUF noto e registrare log di backend, operatori offloaded, errori, contesto e versione. Separare il corretto avvio dell'HTTP server dalla riuscita dell'inferenza sulla NPU.
6. **Installazione:** non sovrascrivere file fino a download completo, hash/manifest verificato, staging e rollback testato. Gli hard-link funzionano soltanto quando filesystem e volume lo consentono; essendo legami allo **stesso contenuto su disco**, modifiche in-place possono alterare anche i file di partenza. Preferire copie immutabili verificabili nei test.
7. **Licenze e distribuzione:** la licenza BSD-3-Clause dichiarata per il codice GenieX non estende automaticamente i suoi termini a ogni SDK, DLL, firmware, catalogo o driver distribuito insieme al prodotto. Verificare le licenze/notice specifiche prima di redistribuire un bundle misto. Una installazione locale non prova supporto o certificazione Qualcomm.

**Versioni del sincronizzatore:** il `main` originario (`dbbb499`) selezionava release con fallback approssimativi, estraeva ZIP via HTTP Range e sostituiva i file dell'installazione. Quei passaggi non certificavano integrita', ABI o riproducibilita'.

Il [PR #1](https://github.com/mastroiannim/Snapdragon-X2E94100/pull/1) aveva rimosso
l'installazione. L'aggiornamento automatico e' stato successivamente ripristinato:
`runtime-update.psm1` prepara una directory separata, verifica lo ZIP completo con
SHA-256, sovrappone i file GenieX, controlla commit e device, e conserva la directory
precedente durante la sostituzione. Un errore di ripristino non elimina il backup e
non viene dichiarato un successo.

Il controllo senza `-Apply`/`-AutoConfirm` resta in sola lettura dei binari.
L'avvio normale del launcher applica automaticamente il setup anche senza una directory
llama.cpp precedente; `-CheckRuntime` richiede il solo controllo. Non viene modificata
la variabile utente persistente `ADSP_LIBRARY_PATH`: il percorso e' impostato nei
processi figli. Le copie sono il default; `-UseHardLinks` e' un'opzione esplicita.

Prerequisito software manuale del setup: GenieX Qualcomm installato su Windows ARM64.
Internet e' necessario per scaricare i frontend mancanti;
modelli GGUF e driver OEM funzionanti restano input e condizioni dell'host. Nessun
SDK o compilatore esterno e' richiesto dai launcher.

## Percorso dati e confini di responsabilità

`llama-server.exe` orchestra il grafo GGML. Il backend host `ggml-hexagon` dialoga con i kernel dell'artefatto HTP `libggml-htp-vNN.so` tramite interfacce host/DSP, trasportate da FastRPC. Per QNN/QAIRT esiste un percorso distinto con proprie librerie stub/skel versionate. Non è corretto imporre **i vincoli di build di QAIRT a ogni modello GGUF**.

Su Windows l'accesso NPU avviene tramite infrastruttura Qualcomm che comprende driver MCDM e servizi FastRPC: **il driver MCDM non è un sinonimo di driver FastRPC**. Il firmware e i driver dipendono dal dispositivo e dalla sua revisione.

Per modelli grandi, la finestra di indirizzamento della singola sessione HTP (ordine di alcuni GiB) non coincide con la quantità totale di RAM né con un limite di peso modello. L'upstream descrive tecniche di mapping/unmapping dei buffer e/o split fra sessioni/device, che possono variare fra release.

### Soglie sperimentali (`6 / 13,5 GiB`), profili `HTP0` vs `GPUOpenCL` e contesto lungo

Le evidenze empiriche su Snapdragon X2E-94-100 a contesto zero (`d=0`, `pp512` / `tg128`) hanno portato a ricalibrare le soglie sperimentali (`6 / 13,5 GiB`) rispetto alla precedente ipotesi `6 / 13,5 / 15 GiB`:

- **Modelli densi (`<= 6 GiB`, `6–13,5 GiB`, `> 13,5 GiB`):** `HTP0` (100% NPU) domina nettamente in prefill (`2,28x–2,52x` vs `GPUOpenCL`; `+67,3%` vs `50/50` sul 27B) con circa metà potenza rail; in `tg128` gli split ibridi e `GPUOpenCL` offrono solo `+3,6%–+9,4%` sul 9B/27B a fronte di `+63%–+101%` di consumo rail e `loadTimeMs` peggiori. Per i densi `> 13,5 GB` non-KQuant, l'invariante a contesto lungo resta da confermare esplicitamente con `.\benchmark-hexagon.ps1 -Depth 16384`, mentre `hexagon_qualify` conserva `50,50` e `GPUOpenCL` come fallback automatici in caso di pressione FastRPC (i densi `> 13,5 GB` K-Quants/Type_36+ restano su `HTP0` per evitare overflow del buffer OpenCL a 2 GiB su `output.weight` BF16).
- **Modelli MoE (`LFM2.5-24B-A2B`, `Qwen_Qwen3.6-35B-A3B`):** `GPUOpenCL` (100% GPU) domina sia su `pp512` sia su `tg128` (`LFM2.5`: `848,11 / 55,61 t/s` vs `781,93 / 42,67 t/s`; `Qwen3.6-35B`: `526,57 / 32,07 t/s` vs `342,70 / 24,07 t/s` su `HTP0` e `406,65 / 23,58 t/s` su `50/50`) con caricamento ~2x più rapido (`6–17 s` vs `13–36 s`). Per `lfm2moe` gli split ibridi `HTP0,GPUOpenCL` restano vietati (crash `0xC0000005`), mentre `GPUOpenCL` puro non presenta crash. Per MoE K-Quants / Type_36+ non-MXFP4 `> 13,5 GB` (es. `flint`), `HTP0` resta il default prudenziale di guardia contro il limite OpenCL 2 GiB su `output.weight` BF16/FP16.

### Rilevamento dello spill per-tensore su CPU (`HTP*-HOST` vs `GPUOpenCL`)

**Non inferire automaticamente dal solo uso elevato di CPU o dalla sola presenza di `modelBuffersMiB["CPU"]` che esista un fallback CPU.** La semantica di `modelBuffersMiB["CPU"]` nei log `llama-bench` / `llama-server` dipende dal backend attivo:

- **Spill reale su CPU con `HTP*-HOST` attivo (`cpuFallback = true`, `cpuSpillMiB > 0`):** quando `modelBuffersMiB` contiene una chiave host Hexagon (`HTP0-HOST` o qualsiasi chiave `/^HTP\d+-HOST$/i`), la tabella `token_embd` è già allocata nel buffer host HTP. In tale situazione qualsiasi valore `modelBuffersMiB["CPU"] > 0` indica uno **spill reale di tensori su CPU** anche se `layersOffloaded === layersTotal` (`100%`). Ad esempio su `Qwen_Qwen3.6-35B-A3B-Q4_0` con `HTP0`, i log riportano `42/42` layer offloaded ma `HTP0-HOST: 272.81 MiB` e `CPU: 41.25 MiB` (che scala linearmente a `37.12 / 22.69 / 8.25 MiB` nei profili ibridi), causando ping-pong HTP↔CPU (`20.54 W` CPU in `tg128`). Entrambi i parser (`benchmark-hexagon.ps1` e `telemetry.ts`) impostano quindi `cpuFallback = true` e valorizzano `cpuSpillMiB`.
- **Tabella embedding su `GPUOpenCL` puro (`cpuFallback = false`, `cpuSpillMiB` assente/`null`):** eseguendo `100% GPUOpenCL` *senza* alcuna chiave `HTP*-HOST`, `modelBuffersMiB["CPU"]` (es. `262–682 MiB`) ospita normalmente la sola tabella embedding `token_embd` e **non** costituisce uno spill né un fallback CPU quando tutti i layer sono offloaded su `GPUOpenCL`.

## Verifiche locali non distruttive

Eseguire da PowerShell in un ambiente di test, adattando il percorso dell'installazione:

```powershell
$bin = Join-Path $env:USERPROFILE 'llama-cpp\llama-bin-win-cpu-arm64'
$server = Join-Path $bin 'llama-server.exe'

# Fingerprint del binario e informazioni del runtime
Get-FileHash $server -Algorithm SHA256
& $server --version

# Enumerazione dispositivi: condizione necessaria, non sufficiente
& $server --list-devices

# Verifica della firma del catalogo, se signtool.exe è installato e nel PATH
# Verificare anche che il catalogo corrisponda agli artefatti DSP utilizzati.
& signtool.exe verify /v /pa (Join-Path $bin 'libggml-htp.cat')

# Nel processo corrente: risoluzione delle librerie DSP
$env:ADSP_LIBRARY_PATH = $bin
```

La verifica con `signtool` conferma la firma del catalogo nelle condizioni dell'host, **non** sostituisce la verifica dell'appartenenza degli artefatti al catalogo né un caricamento reale su HTP. Non adottare test-signing, installazione certificati personali o disabilitazione Secure Boot senza una decisione esplicita sull'ambiente di sviluppo e sulle implicazioni di sicurezza. Le build con certificati attendibili per test sono possibili, **non equivalgono a un pacchetto WHQL di produzione**.

## Politica dei componenti

1. **Identificare** SO/architettura host, SoC, HTP `vNN`, driver NPU, FastRPC, firmware, OpenCL, eseguibili e DLL.
2. **Acquisire manifest verificabile** con file, SHA-256, versione/commit e provenienza. Lo stesso commit è un controllo parziale, non un attestato di compatibilità.
3. **Verificare catalogo e corrispondenza HTP** con i requisiti Windows; non usare un catalogo per “sanare” un artefatto di provenienza diversa.
4. **Allineamento automatico documentato.** Il launcher prepara il runtime prima
   dell'avvio con lo stesso motore transazionale (`runtime-update.psm1`) usato dal plugin. Per il solo controllo usare
   `sync-geniex.ps1` senza Apply o il launcher con `-CheckRuntime`.
5. **Richiedere prova di inferenza**, non fermarsi a `--version` e `--list-devices`. Documentare offload, throughput, stato errore e impronta software.

## Diagnosi senza attribuzione causale automatica

| Sintomo | Indagine minima | Conclusione non consentita |
| --- | --- | --- |
| `HTP0` assente | Driver, registrazione backend, DLL dipendenti, firmware | “Il modello è troppo grande” |
| Fallimento caricamento `.so` | Percorso `ADSP_LIBRARY_PATH`, versione HTP, catalogo/firma, log FastRPC | “Il problema è sicuramente la firma WHQL” |
| Errore inizializzazione `ggml` | Coerenza binari, simboli esportati, toolchain/ABI e versione | “Gli hash di commit combaciano quindi è compatibile” |
| OOM / errore allocazione | Log sessione HTP, mapping, KV cache, contesto, split e RAM | “FastRPC ha un limite globale di 15 GB” |
| CPU alta / prefill lento | Profilo operatori, `layersOffloaded`, `modelBuffersMiB` (`HTP*-HOST` + `CPU` -> `cpuSpillMiB`), contesa DDR, batch, temperatura, driver | “C'è necessariamente fallback CPU” (oppure “`42/42` layer significa zero spill CPU”) |
| `--list-devices` riuscito | Eseguire e loggare un test di inferenza | “NPU e GPU sono state validate” |

## Fonti

- [Qualcomm: QAIRT, FastRPC, stub/skel e domini di compatibilità](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained) — documento generale, esempio QAIRT non identico al backend GGML.
- [GGML Hexagon: backend, memoria e modelli grandi](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md).
- [GGML Windows Snapdragon: driver, `.cat`, test-signing](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/windows.md).
- [Microsoft Compute Driver Model](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm).
