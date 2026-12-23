# Report di Ottimizzazione: `Muse-Glimmer-1.5-30B-Q4_0` + Helper CPU su Snapdragon X2 Elite (Windows 11 ARM64)

**Data:** 2026-12-23  
**Hardware / Runtime:** `Snapdragon(R) X2 Elite Extreme - X2E94100` (18 core: `0-5` + 12 Prime `6-17`), `47,6 GB` LPDDR5x, `HTP v81` + `DMA64`, `Adreno X2-90 GPU (OpenCL 3.0)`, `llama.cpp` commit `223a76a1f` (`build 13565`, GenieX graft).  
**Dati grezzi:** salvati nella directory di scratch della sessione (`muse_bench_summary.json`, `muse_reasoning_results.json`, `muse_longctx_f16.json`, `helper_results_pinned5.json`, `helper_results_prime89.json`, `concurrent_results.json`).

> [!IMPORTANT]
> **Configurazione vincente raccomandata (Split 6+6 dei Prime core)**
> - **Primario (`Muse-Glimmer-1.5-30B-Q4_0`):** `HTP0` (100% NPU), KV `f16`, `--ctx-size 65536`, `--batch-size 2048 --ubatch-size 512`, **`-t 6 -tb 6 -Cr 6-11 -Crb 6-11 --cpu-strict 1 --cpu-strict-batch 1`**, `GGML_HEXAGON_OPBATCH=512`, `GGML_HEXAGON_VTCM_SIZE=8M`, `--cache-ram 2048`, **`LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"reasoning_effort":"low"}`** *(obbligatorio — il default `xhigh` brucia tutto l'output e restituisce `0/24` fatti!)*.
> - **Helper CPU (`Spark-X2.6-1.7B-Helper`):** `--device none -ngl 0`, KV `q8_0`, `--ctx-size 65536`, `--batch-size 2048 --ubatch-size 512`, **`-t 6 -tb 6 -Cr 12-17 -Crb 12-17 --cpu-strict 1 --cpu-strict-batch 1`**, **senza `-n 2048`**, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, `ttl: 120`, gruppo `cpu-helpers` (`swap: false`).
> - **Risultato chiave:** **`0%` degrado su Muse** (`8,92 / 8,91 t/s` concorrenti vs `7,75` baseline), **`Spark` a `102,8s`** (`pp=325,4 t/s`, `tg=28,3 t/s`, **-42% tempo rispetto ai core `0-5`**), **`23/24` fatti**, **`6/6` sezioni**, **`0` red flag**, **`1,86 GB` WS** (`16,70 + 1,86 = 18,56 GB` WS combinati; **`17,58 GB` di RAM libera** durante lo stress test).

*(Nota: questo report contiene solo **proposte di modifica** ai template; i file tracciati `llama-swap.yaml`, `hermes/config.yaml`, `setup-hermes.ps1` ecc. non sono stati modificati in questo step.)*

---

## 1. Metodologia di valutazione

Per evitare benchmark sintetici scollegati da Hermes Agent:
- **Transcript reale di compressione:** estratto da `C:\Users\ioxdu\.hermes\state.db` (sessione `local-9f8a12fd...` su `carpool-app`), **`39.057` char** (`13.379`–`15.461` token reali secondo il tokenizer di ciascun modello), allineato ai prompt reali di compaction (`36K–41K` char).
- **Scoring deterministico (`24` gruppi fattuali + `7` red flag):**
  - Fatti verificati: obiettivo utente, stack (`Hono`, `D1`, `Cloudflare`/`wrangler`), tutte e 6 le tabelle (`UTENTE`, `AUTISTA`, `PASSEGGERO`, `VIAGGIO`, `PRENOTAZIONE`, `FEEDBACK`), file chiave (`src/index.ts`, `schema.sql`, `db.sql`, `wrangler.toml`, `package.json`, `store.js`, `api.js`, view), errori reali (`UNIQUE constraint`, `vision_analyze`/`mmproj`, `&` backgrounding), server porta `8787`, `/health`, test `prenotazioni`.
  - Red flag di allucinazione (derivati dagli errori reali di `Qwen3.5-0.8B-Helper`): `JWT`, `DIPLOMA`, `international driving license`, `"all javascript files appear incomplete"`, `"uses miniflare for build optimization"`, `"db.sql was not examined"`, leak `<think>`/`</think>`/`<|channel>thought`.
- **Audit qualitativo manuale** su riassunti completi, `title_generation` e `memory_query_rewrite` (oltre al regex automatico).
- **Test concorrenti reali:** `Muse-Glimmer` e ciascun helper avviati come due processi `llama-server.exe` separati su porte distinte (`18090` / `18091`), inviando a Muse due richieste di coding durante il prefill/decode di un riassunto da `~14–15,5K` token sull'helper.

---

## 2. Ottimizzazione `Muse-Glimmer-1.5-30B-Q4_0`

Metadati GGUF: `general.architecture=muse-glimmer`, `15,15 GiB`, `27,85B` parametri **dense**, `52` layer (`39/52` con **SWA `2048`**), `head_count_kv=2`, `context_length=1.048.576`.

### 2.1 Backend e split (`llama-bench`, `f16`, `p=512`, `n=128`, `r=2`, `OPBATCH=512`, `VTCM=8M`)

| Backend | Split | `pp512` (t/s) | `tg128` (t/s) | Note |
| :--- | :---: | ---: | ---: | :--- |
| **`HTP0` (100% NPU)** | — | **`733,91` ± 14,68** | **`8,87` ± 0,02** | **Vincitore** (miglior decode, nessun overhead OpenCL) |
| `HTP0/GPUOpenCL` | `95/5` | `746,66` ± 4,32 | `8,73` ± 0,01 | Prefill +1,7%, decode -1,6% |
| `HTP0/GPUOpenCL` | `75/25` | `322,63` ± 10,64 | `7,90` ± 0,04 | Prefill -56%, decode -11% |
| `GPUOpenCL` (100% GPU) | — | `106,34` ± 2,33 | `6,18` ± 0,21 | **6,9× più lento** in prefill |
| `none` (100% CPU, `t=12`) | — | `54,21` (`r=1`) | `8,73` (`n=64, r=1`) | **14,2× più lento** in prefill |

### 2.2 KV cache (`f16` vs `q8_0`), `OPBATCH`, `VTCM`, `threads/batch/ubatch` (`HTP0`, `r=1`)

| Parametro testato | Config | `d=0 pp512` (t/s) | `d=0 tg128` (t/s) | `d=16384 pp512` (t/s) | `d=16384 tg128` (t/s) | Esito |
| :--- | :--- | ---: | ---: | ---: | ---: | :--- |
| **KV `f16`** | `t=12 b=2048 ub=512` | **`769,04`** | **`9,04`** | **`564,75`** | **`8,15`** | **Obbligatorio** |
| KV `q8_0` | `t=12 b=2048 ub=512` | `577,65` (-24,9%) | `9,00` | `320,76` (**-43,2%**) | `6,79` (**-16,7%**) | Scartato |
| `OPBATCH=256` | `f16 VTCM=8M` | `756,69` | **`9,09`** | — | — | Quasi pari a `512` |
| **`OPBATCH=512`** | `f16 VTCM=8M` | **`769,04`** | `9,04` | — | — | **Ottimale** |
| `OPBATCH=1024` | `f16 VTCM=8M` | `760,24` | `8,21` (-9,2%) | — | — | Scartato |
| `VTCM=16M` | `f16 OPBATCH=512` | — | — | — | — | **Errore `0x80000402`** (`iface start failed`) |
| `t=6 b=2048 ub=512` | `f16` | `723,19` | `8,92` | — | — | Pari in decode, libera 6 Prime core |
| `t=12 b=2048 ub=512` | `f16` | **`744,67`** | `8,88` | — | — | Miglior `pp` vs `b=4096` |
| `t=6 b=2048 ub=1024` | `f16` | `746,64` | `8,92` | — | — | Buono con `t=6` |
| `t=12 b=2048 ub=1024` | `f16` | `674,31` | `8,95` | — | — | Scartato (`-9,4% pp`) |
| `t=6 b=4096 ub=512` | `f16` | `681,04` | `8,85` | — | — | `b=4096` peggiore di `b=2048` |
| `t=12 b=4096 ub=512` | `f16` | `695,32` (-6,6%) | `8,86` | — | — | `srv-base` attuale sub-ottimale per Muse |
| `t=6 b=4096 ub=1024` | `f16` | `658,52` | `8,83` | — | — | Scartato |
| `t=12 b=4096 ub=1024` | `f16` | `695,66` | `8,86` | — | — | Scartato |

*(Nota: `llama-bench.exe` eseguito con `--poll` ha restituito output non-JSON per sintassi; `--poll` non è stato incluso nel confronto numerico.)*

### 2.3 Scoperta critica: `reasoning_effort` su `llama-server.exe` (`ctx=65536`, `b=2048/512`)

Il template Jinja nel GGUF di `Muse-Glimmer-1.5-30B-Q4_0` definisce:
`reasoning_effort_map = {'low': 8, 'medium': 32, 'high': 256, 'xhigh': 512}` con **default `xhigh` (`512`)**, usando il canale `<|start|>assistant to=self<|message|>...<|eom|>` (non `<think>`).

| Config | Load | RAM WS/PM | Tool Call paralleli (`2` file) | Coding fix D1 (`max=512`) | Self-summary (`13.379` tok, `max=1400`) |
| :--- | --: | --: | :--- | :--- | :--- |
| **`default_xhigh`** *(preset #14 attuale)* | `14,5s` | `16,61/0,31 GB` | `18,42s`, `2/2`, `think=103`, `leak=False` | `66,3s`, **`fin=length`**, `think=2.190` (**risposta vuota!**) | `207,2s`, **`0/24` fatti**, `think=5.778` (**risposta vuota!**) |
| `effort_medium` | `17,2s` | `16,61/0,31 GB` | `22,03s`, `2/2`, `think=271`, `leak=False` | `66,3s`, **`fin=length`**, `think=1.987` (**risposta vuota!**) | *(saltato)* |
| **`effort_low`** (`LLAMA_ARG_CHAT_TEMPLATE_KWARGS`) | `16,8s` | `16,61/0,31 GB` | **`18,05s`, `2/2`, `think=117`, `leak=False`** | **`55,65s`, `fin=stop`**, `think=790`, **`tg=8,71`** | **`185,17s`, `24/24` fatti**, `sec=4/6`*, `flags=[]`, **`think=50`**, **`pp=609,3`**, **`tg=8,57`** |
| `budget_0` (`--reasoning-budget 0` + `low`) | `16,9s` | `16,61/0,31 GB` | `18,08s`, `2/2`, `think=82`, `leak=False` | `61,39s`, `fin=stop`, `think=645`, `tg=7,46` | `230,4s`, `24/24` fatti, `sec=4/6`*, `flags=[]`, `think=50`, `pp=586,1`, `tg=6,74` |

\* `sec=4/6` su `effort_low`/`budget_0` è dovuto al cap `max_tokens=1400` del benchmark: Muse ha scritto un riassunto dettagliatissimo (`4.646` char, **24/24 fatti perfetti**, cogliendo perfino il titolo `🐴 Carpool` diverso da `index.html`!), fermandosi alla sezione 4. Con `-n` libero emette `~1.800` token (`~220s` per compaction).
- **`--reasoning-budget 0` non blocca il canale `to=self`** di Muse: la leva reale è **`LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"reasoning_effort":"low"}`** via `env:` (quote-safe su Windows in `llama-swap`).
- **Impatto sul preset #14 attuale:** senza questo `env:`, qualunque chiamata senza `reasoning_effort` esplicito (come `auxiliary.compression`!) gira a **`xhigh`** e fallisce restituendo `0/24` fatti.

### 2.4 Scaling long-context (`HTP0`, `f16`, `effort_low`, needle `9482`) e muro `~54K`

| `ctx-size` | Prompt (`tok`) | Cold `pp` (t/s) | Cold `tg` (t/s) | Warm `tg` (t/s) | Needle `9482` | RAM WS / PM | Esito |
| --: | --: | --: | --: | --: | :-: | --: | :--- |
| `65536` | `4.024` | `596,30` | `7,21` | `7,17` | **PASS** | `17,00 / 0,70 GB` | OK |
| `65536` | `15.634` | `566,81` | `6,33` | `6,66` | **PASS** | `17,08 / 0,77 GB` | OK |
| `65536` | `31.078` | `488,02` | `6,36` | `6,30` | **PASS** | `17,16 / 0,85 GB` | OK |
| `65536` | `46.522` | `421,56` | `5,98` | `6,05` | **PASS** | `17,23 / 0,93 GB` | OK |
| `65536` | `48.499` | — | — | — | **PASS** (`9482`) | — | OK (`fin=stop`) |
| `65536` | `52.364` | — | — | — | **PASS** (`9482`) | — | OK al limite |
| `65536` | **`~54.300`** | — | — | — | **FAIL** | — | **`HTTP 500` gibberish** (`unparsed peg-native output`) |
| `65536` | **`56.231`** | `475,27` | `7,04` | — | **FAIL** | — | **`HTTP 500` gibberish** (`Chuymбудustolo...`) |
| `131072` | `166` | — | — | — | OK (`'4'`) | `17,49 / 0,31 GB` | Avvio OK (`17,8–22,8s`), prompt corto OK |
| `131072` | **`62.028`** | `459,53` | `7,11` | — | **FAIL** | — | **`HTTP 500` gibberish** (`Stagen547imasry...`) |

> [!WARNING]
> **Bug/limite critico `HTP0` su `Muse-Glimmer-1.5-30B-Q4_0` (`223a76a1f`):** indipendentemente da `--ctx-size` (`65536` o `131072`), **oltre `~54K` token di prompt** l'output collassa in gibberish (`unparsed peg-native output`), anche con `graph reallocs=0/0` e `truncated=0`.
> - **Un preset `Muse-128K` è quindi sconsigliato** finché non si risolve upstream.
> - **Per Muse in Hermes, abbassare `threshold_tokens` da `52000` a `45000`** (`~9K` token di cuscinetto sotto il muro `~54K`, evitando che un singolo batch `read_file` faccia scattare l'`HTTP 500`).

Grazie a `head_count_kv=2` e `39/52` layer con **SWA `2048`**, passare da `4K` a `46,5K` token consuma solo **`+0,23 GB` di RAM**, mantenendo **`100%` needle retrieval** fino a `52,4K`.

---

## 3. Valutazione Helper CPU (tutti i 7 modelli in cache)

Tutti testati su CPU isolata (`--device none -ngl 0`, KV `q8_0`, `--ctx-size 65536`, `--batch-size 2048 --ubatch-size 512`, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, `--reasoning-budget 0`, **`max_tokens=4096`** — niente cap artificiale `-n 2048`). I 5 compatti sono stati testati prima su `-t 6 -Cr 0-5`; `granite-4.2-8b` e `Ornith-1.5-9B` sui Prime core `-t 6 -Cr 12-17`.

| Modello | Arch / Peso | Core | Load | RAM WS/PM | `title` (s) | `rewrite` (s) | `pp` (t/s) | `tg` (t/s) | Wall sum | Tok (`in→out`) | **Fatti** | **Sez.** | Red flag |
| :--- | :--- | :-: | --: | --: | --: | --: | --: | --: | --: | --: | :-: | :-: | :-: |
| **`Spark-X2.6-1.7B`** | `spark2_5` SWA `512` (`0,97 GiB`) | `0-5` | `1,07s` | **`1,87/1,96 GB`** | `0,66s` | `0,73s` | `176,8` | **`23,4`** | `148,3s` | `15461→1426` | **`23/24`** | **`6/6`** | `0` |
| **`gemma-4-E2B`** | `gemma4` SWA `512` (`3,12 GiB`) | `0-5` | `2,02s` | `3,92/4,04 GB` | **`0,51s`** | **`0,56s`** | **`275,8`** | `14,8` | **`131,2s`** | `15066→1132` | `19/24` | **`6/6`** | `0` |
| `LFM3-1.7B-QAD` | `lfm3` SWA `256` (`0,98 GiB`) | `0-5` | `1,03s` | **`1,82/1,89 GB`** | `1,55s` | `0,74s` | `213,2` | `18,4` | `138,2s` | `13874→1346` | `19/24` | **`6/6`** | `0` |
| `MiniCPM5-2B` | `llama` dense (`1,45 GiB`) | `0-5` | `1,55s` | `3,02/3,14 GB` | `0,77s` | `0,85s` | `57,5` | `8,3` | `335,4s` | `14109→747` | `20/24` | `6/6` | `0` |
| `Qwen3.5-0.8B-WSP` | `qwen35` WSP (`0,48 GiB`) | `0-5` | `1,04s` | `1,45/1,69 GB` | `0,44s` | `0,41s` | `315,0` | `35,8` | `56,9s` | `14339→407` | `14/24` | `3/6` | `0` *(vd. sotto)* |
| `Ornith-1.5-9B` | `qwen35` (`5,11 GiB`) | `12-17` | `3,54s` | `6,93/7,27 GB` | `1,59s` | `1,59s` | `98,7` | `9,8` | `299,5s` | `14339→1515` | `22/24` | `6/6` | `0` |
| `granite-4.2-8b` | `granite` (`4,71 GiB`) | `12-17` | — | — | — | — | *(sonda `109,2`)* | *(sonda `18,6`)* | **`>420s` (timeout)** | — | — | — | — |

### Audit qualitativo (oltre il regex)
- **`Spark-X2.6-1.7B` (Migliore nel complesso):** in realtà **ha citato anche tutte e 6 le view** in `Next Steps` (`viaggi, prenotazioni, autisti, passeggeri, feedback, stats`) → copertura fattuale effettiva pressoché totale (`23/24` automatico, `24/24` semantico). Ha colto `patch-workerd.mjs`, `UNIQUE constraint`, `vision_analyze`, `id=9 In_Attesa`, `PATCH id=2 Accettata`. Piccole imprecisioni marginali (`exit code 23` attribuito a quoting; `db:migrate:local` invece di `db:seed:local`), **`title`** pulito (`"Progetto carpool-app con Hono e Cloudflare Workers"`), **`rewrite`** pulito in italiano (`"perché falliva la chiamata vision prima e come avevamo risolto il seed D1"`).
- **`gemma-4-E2B` (2° posto — miglior velocità di prefill e miglior titolo):** titolo eccellente (`"Test Funzionalità Carpool App End-to-End"` in `0,51s`), `rewrite` pulito ma tradotto in inglese, `@cloudflare/workerd-windows-64` verificato realmente presente in `package.json`. Costa **`+2,05 GB` RAM** rispetto a `Spark`.
- **`LFM3-1.7B-QAD` (Scartato per title/rewrite):** veloce sui Prime core (`80s` concorrente), ma **non segue le istruzioni brevi**: titolo prolisso/chatty (`"Sessiono: Analisi Testa Fix Carpool App\n\nCiao! Per analizzare..."`), rewrite con prefisso sporco (`"sessional_memory: ..."`), chiusura troppo ottimistica (`"Ready for production handoff"`).
- **`MiniCPM5-2B` (Scartato):** 42 layer dense senza SWA → `335s` anche da solo, titolo italiano sgrammaticato (`"Finestra di teste"`).
- **`Qwen3.5-0.8B-WSP` (Scartato):** allucinazioni gravi non catturate dai vecchi red flag: `"20 autists"` (sono `5`), path inventato `"POST /api/viaggi/prenotazioni"`, bugia `"All backend operations executed successfully without errors"`, rewrite inventato `"ripristinato tramite un nuovo file di configurazione"`.
- **`Ornith-1.5-9B` / `granite-4.2-8b` (Dominati in ogni dimensione):** `Ornith` è **2,9× più lento** (`299,5s`), usa **3,7× più RAM** (`6,93 GB` WS) e fa comunque **`22/24`** (peggio di `Spark` `23/24`!); `granite` è andato in timeout oltre `420s`. *(Sonda `llama-bench` unpinned `t=6, p=512, n=32`: `granite 109,2/18,6 t/s`, `Ornith 113,4/16,7 t/s` — il prefill crolla sotto ~`100 t/s` su `14K` token.)*

---

## 4. Stress Test Concorrente & Scoperta Split 6+6 Prime Core

Con `Muse-Glimmer-1.5-30B-Q4_0` (`HTP0`, `f16`, `effort_low`) attivo insieme all'helper su CPU (`13.874–15.461` tok input di compaction):

| Assetto (`Muse` + `Helper`) | Muse `tg` base → conc. (`#1 / #2`) | Helper `pp` (t/s) | Helper `tg` (t/s) | Helper Wall | Free RAM (`Muse` + `Helper` WS) |
| :--- | :---: | --: | --: | --: | --: |
| `Muse(12, 6-17)` + `Spark(8, unpinned)` | `7,83 → 8,91 /` **`6,69` (-25%!)** | `404,8` | `23,6` | `102,4s` | `17,50 GB` (`16,77 + 1,86`) |
| `Muse(12, 6-17)` + `Spark(6, 0-5)` *(E-core)* | `7,83 → 8,98 / 8,99` | `173,4` | `23,1` | `176,6s` | `17,61 GB` (`16,70 + 1,86`) |
| **`Muse(6, 6-11)` + `Spark(6, 12-17)` *(6+6 Prime)*** | **`7,75 → 8,92 / 8,91` (0% calo)** | **`325,4` (+88%)** | **`28,3` (+23%)** | **`102,8s` (-42%)** | **`17,58 GB` (`16,70 + 1,86`)** |
| **`Muse(6, 6-11)` + `gemma-4-E2B(6, 12-17)` *(6+6 Prime)*** | **`7,75 → 8,91 / 8,96` (0% calo)** | **`471,9`** | **`19,2`** | **`90,0s`** | **`16,51 GB` (`16,77 + 3,91`)** |
| `Muse(6, 6-11)` + `LFM3-1.7B-QAD(6, 12-17)` *(6+6 Prime)* | `7,75 → 8,96 / 8,75` (0% calo) | `393,7` | `27,0` | `80,1s` | `18,52 GB` (`16,84 + 1,81`) |

**Conclusione tecnica:**
1. **`-t 8` senza affinity è dannoso anche con Muse al 100% su `HTP0`**: durante il riassunto concorrente la `tg` di Muse crolla del **`-25%`** (`8,91 → 6,69 t/s`).
2. **Isolare l'helper sui core `0-5`** azzera la contesa, ma penalizza duramente il prefill dell'helper (`176,6s`).
3. **Lo split 6+6 dei 12 Prime core (`Muse: -t 6 -Cr 6-11`, `Helper: -t 6 -Cr 12-17`)** è nettamente superiore: zero impatto su Muse, **`Spark` accelera del `-42%`** (`102,8s`, quasi **2× più rapido** della self-compression di Muse da `185–220s`), e `Spark` + `Muse` lasciano **`17,58 GB` di RAM libera**!

---

## 5. Confronto onesto: `Muse-Glimmer-1.5-30B-Q4_0` vs `Qwen4-35B-A3B-Agent`

| Metrica | `Muse-Glimmer-1.5-30B-Q4_0` (`HTP0`, `effort_low`) | `Qwen4-35B-A3B-Agent` (`HTP0,GPUOpenCL 95,5`) |
| :--- | :--- | :--- |
| Architettura | 30B dense (`39/52` SWA `2048`) | 35B-A3B MoE |
| RAM processo (`WS` @ ~46–50K) | **`16,6–17,2 GB`** | `22,3–25,3 GB` (`+6–8 GB`) |
| Avvio (OS cache calda) | **`14,5–22,5s`** | ~`60–90s` |
| Prefill (`pp` @ 4K→46K) | **`422–596 t/s`** (`769` @ `d=0`) | `~250–400 t/s` |
| Decode (`tg`) | `6,0–9,0 t/s` | **`17,0–18,9 t/s` (~2,3× più veloce)** |
| Vision / `mmproj` | Preset senza `mmproj` (separato se serve) | Preset senza `mmproj` (`Qwen4-35B-A3B-Vision`) |
| Ideale per | **Sessioni a RAM stretta, heavy prefill/RAG, tool calling pulito e qualità `effort_low`** | **Velocità di generazione interattiva/coding** |

*(Nota: se la priorità assoluta resta il throughput di generazione interattivo a `18 t/s`, `Qwen4-35B-A3B-Agent` resta più veloce — ma beneficia anch'esso dello stesso `Spark-X2.6-1.7B-Helper` **senza `-n 2048`**! Per `Qwen4` ibrido `95,5` NON dividere `6-17` alla cieca senza ri-misurare `Qwen4` con `-t 6 -Cr 6-11`.)*

---

## 6. Proposte di modifica ai template

### 6.1 Profilo consigliato — `Muse-Glimmer-1.5-30B-Q4_0` + `Spark-X2.6-1.7B-Helper` (Split 6+6 Prime)

#### `llama-swap.yaml`
Sostituire/aggiornare i preset **#14** (`Muse-Glimmer-1.5-30B-Q4_0`) e **#16** (`Spark-X2.6-1.7B-Helper`) senza toccare `srv-base` (così i preset `Qwen4` restano su `-t 12 -Cr 6-17 --batch-size 4096`):

```yaml
  # 14. MUSE-GLIMMER 1.5 30B Q4_0 — DENSE SU NPU (15.15 GiB, 39/52 layer SWA 2048)
  # -t 6 -Cr 6-11 e -b 2048/512: stessi t/s di -t 12, libera 12-17 per cpu-helpers
  # reasoning_effort=low obbligatorio: il default xhigh brucia i token su to=self (0/24 fatti)
  "Muse-Glimmer-1.5-30B-Q4_0":
    aliases:
      - "hexagon/Muse-Glimmer-1.5-30B-Q4_0"
    ttl: 600
    env:
      - 'ADSP_LIBRARY_PATH=${env.USERPROFILE}\llama-cpp\llama-bin-win-cpu-arm64'
      - "GGML_HEXAGON_OPBATCH=512"
      - "GGML_HEXAGON_VTCM_SIZE=8M"
      - 'LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"reasoning_effort":"low"}'
    cmd: |
      "${llama-bin}" --host 127.0.0.1 --port ${PORT}
      --jinja --slots --metrics
      -np 1 -lm none -fit off --context-shift
      --batch-size 2048 --ubatch-size 512
      -t 6 -tb 6 -Cr 6-11 -Crb 6-11 --cpu-strict 1 --cpu-strict-batch 1
      ${npu-compact} --cache-ram 2048 --cache-prompt
      -m "${models-dir}\bartowski\Muse-Glimmer-1.5-30B-GGUF\Muse-Glimmer-1.5-30B-Q4_0.gguf"
      --alias "Muse-Glimmer-1.5-30B-Q4_0"
      --ctx-size 65536
      --temp 0.3 --top-p 0.9 --min-p 0.05 --repeat-penalty 1.05 --repeat-last-n 256 --presence-penalty 0.2
```

```yaml
  # 16. SPARK-X2.6 1.7B HELPER — ISOLATO SU PRIME CORE 12-17 (zero overlap con Muse 6-11)
  # Rimosso -n 2048: evita troncamento finish_reason=length su prompt da ~12-15K token
  "Spark-X2.6-1.7B-Helper":
    ttl: 120
    env:
      - 'LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}'
    cmd: |
      "${llama-bin}" --host 127.0.0.1 --port ${PORT}
      --jinja --slots --metrics
      -np 1 -lm none -fit off --context-shift
      --device none -ngl 0 -t 6 -tb 6 -Cr 12-17 -Crb 12-17 --cpu-strict 1 --cpu-strict-batch 1
      -fa on -ctk q8_0 -ctv q8_0
      --ctx-size 65536 --batch-size 2048 --ubatch-size 512
      --reasoning-budget 0
      --temp 0.2 --repeat-penalty 1.1 --repeat-last-n 256 --presence-penalty 0.2
      -m "${models-dir}\bartowski\Spark-X2.6-1.7B-GGUF\Spark-X2.6-1.7B-Q4_0.gguf"
      --alias "Spark-X2.6-1.7B-Helper"
```

#### `hermes/config.yaml` (e `%USERPROFILE%\.hermes\config.yaml`)
```yaml
model:
  default: Muse-Glimmer-1.5-30B-Q4_0
  provider: custom
  base_url: http://127.0.0.1:8080/v1
  context_length: 65536

auxiliary:
  model: Muse-Glimmer-1.5-30B-Q4_0
  provider: custom
  base_url: http://127.0.0.1:8080/v1
  compression:
    provider: custom
    model: Spark-X2.6-1.7B-Helper
    context_length: 65536
    base_url: http://127.0.0.1:8080/v1
    api_key: sk-local
  title_generation:
    enabled: true
    model_upgrade_enabled: true
    provider: custom
    model: Spark-X2.6-1.7B-Helper
    base_url: http://127.0.0.1:8080/v1
    api_key: sk-local
  memory_query_rewrite:
    provider: custom
    model: Spark-X2.6-1.7B-Helper
    base_url: http://127.0.0.1:8080/v1
    api_key: sk-local
  # approval, mcp, background_review, profile_describer, goal_judge, group_router,
  # curator, monitor -> tutti Muse-Glimmer-1.5-30B-Q4_0 (evita swap in snapdragon-exclusive)

compression:
  enabled: true
  threshold: 0.70
  threshold_tokens: 45000   # margine ~9K sotto il muro di corruzione ~54K di Muse su HTP0
  protect_last_n: 8
  # prepare_ahead: false = scelta più sicura (evita che un eventuale fallback verso Muse
  # sovrascriva lo slot KV unico -np 1 a metà turno).
  # Solo dopo aver rimosso -n 2048 si può testare prepare_ahead: true con split 6+6.
  prepare_ahead: false

delegation:
  model: Muse-Glimmer-1.5-30B-Q4_0
  provider: custom
  base_url: http://127.0.0.1:8080/v1
  api_key: sk-local
  max_iterations: 20
```

#### `setup-hermes.ps1` (se Muse diventa il default nei template del repo)
- Aggiornare `$PrimaryModelPath` al path `bartowski\Muse-Glimmer-1.5-30B-GGUF\Muse-Glimmer-1.5-30B-Q4_0.gguf` e la regex `-VerifyOffline` da `'Qwen4-35B-A3B-Agent'` a `'Muse-Glimmer-1\.5-30B-Q4_0'`.
- Aggiornare di conseguenza `AGENTS.md`, `README.md`, `hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md`, `docs/ARCHITECTURE.md`, `docs/DEVELOPMENT.md` e `docs/HEXAGON_LOCAL_CODING_AGENT.md`.

---

### 6.2 Varianti opzionali

| Variante | Helper | Quando sceglierla | Pro / Contro |
| :--- | :--- | :--- | :--- |
| **B — Titoli/prefill ultra-veloci** | `gemma-4-E2B-Helper` (`gemma-4-E2B_q4_0-it.gguf`, `-t 6 -Cr 12-17`, `enable_thinking=false`) | Vuoi `title` perfetti (`0,51s`) e prefill compaction **`471,9 t/s` (`90s`)** | `+2,05 GB` RAM (`3,91 GB` WS), `19/24` fatti vs `23/24` di `Spark`, `rewrite` tende all'inglese |
| **C — Qualità massima / zero RAM helper** | `Muse-Glimmer-1.5-30B-Q4_0` (`prepare_ahead: false`) | Sessioni corte o massima precisione di handoff (`24/24` fatti) | Risparmia `1,86 GB` RAM, ma **~2× più lento** a comprimere (`185–220s`) e invalida il prefisso KV |

*(Per la variante B in `llama-swap.yaml` basta cambiare `-m` in `${models-dir}\gemma-4-E2B_q4_0-it.gguf`, `--alias "gemma-4-E2B-Helper"` e aggiungerlo a `cpu-helpers`.)*

---

## 7. Checklist di verifica post-applicazione (quando decidi di applicare)
1. Validare `llama-swap.yaml` con `llama-swap.exe -validate -config llama-swap.yaml`.
2. Avviare `Muse-Glimmer-1.5-30B-Q4_0` e `Spark-X2.6-1.7B-Helper` insieme e verificare `/running` + `/slots` + RAM libera (`> 15 GB` a vuoto).
3. Verificare in `agent.log` che la 1ª compressione su sessione `carpool-app` giri su `Spark-X2.6-1.7B-Helper` con `fallback_used: false`, `finish_reason: stop`, **senza** `truncated summary`.
4. Eseguire `.\setup-hermes.ps1 -CheckOnly -VerifyOffline` dopo l'eventuale allineamento dei template.
