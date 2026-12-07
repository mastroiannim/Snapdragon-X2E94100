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
| Release `ggml-org/llama.cpp` | Frontend Windows ARM64 selezionati dallo script (per esempio `llama-server.exe`) | Verifica effettiva del commit target, del set ABI e delle dipendenze; se la release esatta manca (es. tag `b12949` senza release), ammesso solo un build adiacente entro 3 commit lineari privo di modifiche ABI (`common/`, `include/`, `src/`, `tools/`) |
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

### Soglie sperimentali (`6 / 13,5 / 22,5 GiB`), profili `HTP0` vs `GPUOpenCL` e contesto lungo

Le evidenze empiriche raccolte con `benchmark-hexagon.ps1` su un sistema Snapdragon X2E-94-100 (`48 GB` LPDDR5x, picco teorico `228 GB/s`, Hexagon `HTP v81` + `dma64`, runtime GenieX commit `ee46715`) a contesto zero (`d=0`) e contesto lungo (`d=16384`) definiscono le seguenti regole generali per classe di modello (senza dipendere da alcun nome di modello locale; i report locali `BENCHMARK_AUTO.md*` restano esclusi dal repository tramite `.gitignore`):

- **Modelli densi (`<= 6 GiB`, `6–13,5 GiB`, `> 13,5 GiB`):** `HTP0` (`100% NPU`) domina nettamente in prefill su tutte le architetture dense `<= 6 GiB` testate a `d=0` (`3,61x–6,50x` vs `GPUOpenCL`: da `2.241–2.282` vs `351–352 t/s` nella fascia `8B–9B`, `3.500` vs `596 t/s` su `4B K-Quants`, `5.492` vs `1.016 t/s` su `2B K-Quants`, fino a `9.040–10.832` vs `1.731–2.951 t/s` su `0,8B–3,1B`), prevale in decode `tg128` (`152,12` vs `110,74 t/s` su `0,8B`; `89,83` vs `77,46 t/s` su `1,7B`; `73,25` vs `49,77 t/s` su `2B`; `62,54` vs `50,45 t/s` su `~3,1B` SWA; `43,52` vs `32,96 t/s` su `4B`; `21,15–21,23` vs `19,62–20,06 t/s` su `8B–9B`) e consuma meno (`~10,1–11,5 W` SoC in `pp512` vs `~16,0–24,6 W` su `GPUOpenCL`), con `100%` layer offloaded e `cpuFallback = false`. Anche a contesto lungo `d=16384` su `HTP0` con KV cache `f16`, il denso `9B Q4_0` mantiene **`1.564,04 / 14,48 t/s`** (`5,17x` prefill vs `302,81 / 15,63 t/s` su `GPUOpenCL`), il `4B K-Quants` mantiene `1.755,63 / 24,46 t/s` e la variante con Sliding Window `~3,1B` tocca `6.476,84 / 52,41 t/s` (mentre una configurazione `8B` densa `40+` layer senza SWA scende a `355,19 / 3,39 t/s` a `d=16384`, restando al `100%` offload). **Invariante `lfm3`:** come `lfm2moe`, l'architettura `lfm3` (`1,7B Q4_0`) va in crash (`0xC0000005` / `-1073741819`) su tutti gli split ibridi `HTP0/GPUOpenCL` (`75/25`, `50/50`, `25/75`), ma esegue senza errori su `HTP0` e `GPUOpenCL` puri. Per i densi `> 13,5 GiB`, `hexagon_qualify` conserva `GPUOpenCL` e `50,50` come fallback automatici per i non-KQuant/non-`Type_36+`, mentre `K-Quants` e `Type_36+` (non-`MXFP4`) `> 13,5 GiB` restano su `HTP0` per evitare overflow del buffer OpenCL a `2 GiB` su `output.weight` BF16/FP16.
- **KV cache `q8_0` sconsigliata su `HTP0` (default assoluto `f16`):** prove empiriche con `-ctk q8_0 -ctv q8_0` su `HTP0` riducono il buffer KV di circa il `-47%` a parità di offload pieno senza spill CPU, **ma** introducono una penalizzazione severa di velocità (`~-24%..-26%` in prefill e `~-31%..-49%` in decode a `d=16384`–`32768` rispetto a `f16`). La KV cache su `HTP0` resta pertanto fissata a `f16`.
- **Banda memoria CPU pura e limite di piattaforma (condizione di potenza osservata):** sul sistema testato in AC (`PowerLineStatus = Online`) con unico piano energetico disponibile `Bilanciato` (`381b4222-f694-41f0-9685-ff5bb260df2e`), il sanity check CPU pura (`-ngl 0`) su modello denso `9B Q4_0` resta attorno a `~63–69 GB/s` (~`28–30%` del picco teorico `228 GB/s`), sotto la soglia diagnostica di `115 GB/s` (mentre `HTP0` imposta autonomamente `power mode: burst`). Sui modelli MoE sparsi (`~3B` attivi per token in `Q4_0`, vedi `qwen4exp` sotto), questa banda con `CPU_REPACK` e pinning sui 12 Prime core (`6–17`) consente comunque `~37,9 t/s` in `tg128` a consumo CPU superiore (`~32,8–41,6 W` SoC). Nota tecnica: `llama-bench.exe` con backend Hexagon/OpenCL può terminare con `exit 0` omettendo la `]` finale nello stdout JSON; `benchmark-hexagon.ps1` conserva l'handle di processo per leggere `ExitCode` e chiude `]` quando l'output trimmato inizia con `[` e termina con `}` per compatibilità con Windows PowerShell 5.1 invocato da `runBenchmark()`.
- **Modelli MoE (`<= 22,5 GiB`, `> 22,5 GiB`, `lfm2moe`, `qwen4exp`) e `IQ-Quants`:** nei campioni MoE `<= 13,5 GiB` testati (`~10,7 GiB` `4/32 exp` `Q4_0` e `lfm2moe ~12,65 GiB` `4/64 exp` `Q4_0`), `GPUOpenCL` (`100% GPU`) offre il miglior `tg128` sia a `d=0` (`40,70` vs `35,88 t/s` sul `4/32`; `55,32` vs `53,31 t/s` su `lfm2moe`) sia a `d=16384` (`200,97 / 30,64 t/s` sul `4/32`; `596,39 / 31,08 t/s` su `lfm2moe`) con caricamento **`~3,7x–4,1x` più rapido** (`7,2–8,5 s` vs `26,2–34,8 s` su `HTP0`), mentre `HTP0` rimane più veloce in `pp512` `d=0` (`1.169,5–1.381,9` vs `595,4–819,5 t/s`) e meno energivoro (`11,5–13,9 W` vs `15,8–23,4 W` SoC). Per `lfm2moe` gli split ibridi `HTP0,GPUOpenCL` (`75/25`, `50/50`, `25/75`) restano vietati (crash `0xC0000005`), mentre `GPUOpenCL` puro e `HTP0` puro girano senza crash. Per `qwen4exp` non-split in fascia `22,5–31,0 GB` (testati `~26,65 GiB K-Quants / Q3_K_S` e `~29,96 GiB Q4_0` via `llama-batched-bench.exe` + `--override-kv tokenizer.ggml.pre=str:qwen35`), il preset **`B1` (`efficiency`, default: `HTP0,GPUOpenCL -ts 95,5 --poll 100`, `GGML_HEXAGON_OPBATCH=512`, pinning Prime `6–17` strict)** è confermato il vincitore complessivo per **token/watt e sostenibilità termica** fino a **`64k`** (`-c 65536`, `HTP0 KV = 1.600 MiB`): a `d=0` `2k` fa `332,85–343,54 / 21,97–22,80 t/s` (`12,68–13,61 W` SoC, `TZ99 max 72,5–74,3 °C`), a `d=16384` fa `259,19 / 18,33 t/s` (`12,91 W` SoC), e a `-c 65536` mantiene `344,38 / 22,16 t/s` (`d=0`, `13,59 W` SoC, picco `32,15 W`) e **`285,35 / 13,86 t/s`** con contesto popolato a `~64k` (`pp65024+tg128` continuo su `5 min`: **`11,02 W` SoC** / `3.503,2 J`, `21,58 W` SYS / `6.859,8 J`, picco `30,85 W` SoC, `TZ99 max 72,35 °C`). Lo sweep `OPBATCH` su `B1` esclude `256` (reserve `11,45 s`, `14,81 W` SoC) e `1024` a `64k` (`pp65024` scende a `257,93 t/s` / `3.928,6 J` SoC / picco `37,34–45,24 W` SoC, pur offrendo `21,98 t/s` e picco `29,12 W` a `2k`); `OPBATCH=768` tocca `23,08–23,55 t/s` a `2k` con spike istantanei fino a `45,4–68,7 W` SoC. Profili alternativi verificati su `Q4_0` (attivabili con `HEXAGON_QWEN4_MODE` / `-Qwen4Mode`): **`L08` (`balanced` / `l08`, `--device HTP0 -ngl 8 --poll 100`, `3.215,9 MiB` su `HTP0`, `splits = 2/4`)** è l'alternativa prestazionale (`19,26 s` load, `28,87 t/s` `tg128`, `212,23 t/s` `pp512`), ma spinge CPU/SoC fino a `67,04 / 70,73 W` (`122,79 W` SYS) portando `TZ1/TZ99/TZ2` a `93,65–94,85 °C` in `51 s` (adatto a sessioni brevi, non a carichi continui o `16k–64k`; `-ngl 16`: `231,32 / 25,08 t/s`, `19,58 W`); **`throughput` (`--device none -ngl 0` + pinning `6–17` + repack attivo)** raggiunge `176,22 / 37,87 t/s` (`d=0`, load `10,17 s`, `32,78 W` SoC; `113,52 / 26,39 t/s` a `d=16384` @ `41,55 W` SoC; `--no-repack` degrada a `34,00 t/s` @ `49,00 W`). **No-Go `--n-cpu-moe` (`-ncmoe`) su `qwen4exp`:** lo split intra-layer degli expert CPU (`N = 4, 8, 16, 40`) frammenta il grafo a `11 / 19 / 35 / 83` split e degrada il `tg128` a `10,07–15,29 t/s`. Per `IQ-Quants` diversi da `IQ4_NL` si usa `GPUOpenCL` (kernel IQ nativi Adreno). Per MoE `K-Quants` / `Type_36+` non-`MXFP4` `> 13,5 GB` o altri MoE `> 22,5 GB`, `HTP0` resta il default prudenziale di guardia contro il limite OpenCL `2 GiB` su `output.weight` BF16/FP16 e contro la saturazione del commit OpenCL.

### Rilevamento dello spill per-tensore su CPU (`HTP*-HOST` vs `GPUOpenCL`)

**Non inferire automaticamente dal solo uso elevato di CPU o dalla sola presenza di `modelBuffersMiB["CPU"]` che esista un fallback CPU.** La semantica di `modelBuffersMiB["CPU"]` nei log `llama-bench` / `llama-server` dipende dal backend attivo:

- **Spill reale su CPU con `HTP*-HOST` attivo (`cpuFallback = true`, `cpuSpillMiB > 0`):** quando `modelBuffersMiB` contiene una chiave host Hexagon (`HTP0-HOST` o qualsiasi chiave `/^HTP\d+-HOST$/i`), la tabella `token_embd` è già allocata nel buffer host HTP. In tale situazione qualsiasi valore `modelBuffersMiB["CPU"] > 0` indica uno **spill reale di tensori su CPU** anche se `layersOffloaded === layersTotal` (`100%`). Ad esempio su un MoE `35B-A3B Q4_0` (`42/42` layer offloaded) eseguito su `HTP0`, i log riportano `HTP0-HOST: 272.81 MiB` e `CPU: 41.25 MiB` (che scala linearmente a `37.12 / 22.69 / 8.25 MiB` nei profili ibridi), causando ping-pong HTP↔CPU (`20.54 W` CPU in `tg128`). Entrambi i parser (`benchmark-hexagon.ps1` e `telemetry.ts`) impostano quindi `cpuFallback = true` e valorizzano `cpuSpillMiB`.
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
