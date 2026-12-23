# Regole operative — Windows 11 ARM64 (Snapdragon X2 Elite / Hexagon NPU)

Queste regole valgono per tutte le sessioni di **Hermes Agent** e per ogni strumento eseguito su questo repository.

## Ambiente PowerShell Windows ARM64
- L'ambiente è **Windows 11 ARM64 nativo** (PowerShell 5.1, senza WSL2 né utility POSIX).
- Usa esclusivamente cmdlet e sintassi PowerShell (`Get-ChildItem`, `Select-String`, `Get-Content`, `Test-Path`, `Join-Path`, `;` al posto di `&&`/`||`).

## Regole anti-loop e igiene del contesto
1. **Mai nascondere gli errori:** non usare `grep -v`, `Select-String -NotMatch`, `2>$null` su comandi diagnostici o filtri regex che sopprimono `stderr` o stack trace.
2. **Stop dopo 2 fallimenti identici:** se un comando fallisce 2 volte consecutivamente con lo stesso errore, interrompi immediatamente i tentativi, mostra l'errore completo e diagnostica la causa radice (es. incompatibilità binari `win32-arm64` come `workerd`, dipendenze x64 mancanti, path errati) proponendo un'alternativa concreta.
3. **Limita l'output del terminale:** tronca sempre gli output lunghi in PowerShell (es. `| Select-Object -First 60` o `| Select-Object -Last 60`) per non saturare la finestra di contesto (`65536` token) né invalidare la KV cache del modello primario su `HTP0`.

## Architettura inferenza locale
- Modello primario (`Qwen4-35B-A3B-Agent-128K`, mantenuto anche preset `64K` `Qwen4-35B-A3B-Agent`): `HTP0,GPUOpenCL` (`--ctx-size 131072`, `--cache-ram 0`, `compression.threshold_tokens: 96000`, `prepare_ahead: false`); gestisce anche `auxiliary.compression`.
- Modello alternativo compatto (`Muse-Glimmer-1.5-30B-Q4_0`): `HTP0` (`--ctx-size 65536`, `-b 2048/512`, `-t 6 -Cr 6-11`, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"reasoning_effort":"low"}`; limite sicuro prompt `~52K` per corruzione `peg-native` oltre `~54K`).
- Modello secondario (`Spark-X2.6-1.7B-Helper`): CPU isolata sui Prime core `12-17` (`--device none -ngl 0 -t 6 -Cr 12-17`, KV `q8_0`, `--ctx-size 65536`, senza `-n 2048`, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, `ttl 120`), nel gruppo `cpu-helpers` (`swap: false`), **fuori** dal gruppo `snapdragon-exclusive` per `title_generation` e `memory_query_rewrite` (e opzionale `compression` con `Muse`).
