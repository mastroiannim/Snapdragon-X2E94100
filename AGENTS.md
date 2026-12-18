# Regole operative — Windows 11 ARM64 (Snapdragon X2 Elite / Hexagon NPU)

Queste regole valgono per tutte le sessioni di **Hermes Agent** e per ogni strumento eseguito su questo repository.

## Ambiente PowerShell Windows ARM64
- L'ambiente è **Windows 11 ARM64 nativo** (PowerShell 5.1, senza WSL2 né utility POSIX).
- Usa esclusivamente cmdlet e sintassi PowerShell (`Get-ChildItem`, `Select-String`, `Get-Content`, `Test-Path`, `Join-Path`, `;` al posto di `&&`/`||`).

## Regole anti-loop e igiene del contesto
1. **Mai nascondere gli errori:** non usare `grep -v`, `Select-String -NotMatch`, `2>$null` su comandi diagnostici o filtri regex che sopprimono `stderr` o stack trace.
2. **Stop dopo 2 fallimenti identici:** se un comando fallisce 2 volte consecutivamente con lo stesso errore, interrompi immediatamente i tentativi, mostra l'errore completo e diagnostica la causa radice (es. incompatibilità binari `win32-arm64` come `workerd`, dipendenze x64 mancanti, path errati) proponendo un'alternativa concreta.
3. **Limita l'output del terminale:** tronca sempre gli output lunghi in PowerShell (es. `| Select-Object -First 60` o `| Select-Object -Last 60`) per non saturare la finestra di contesto (`49152` token) né invalidare la KV cache del modello primario su `HTP0`.

## Architettura inferenza locale
- Modello primario (`Qwen4-35B-A3B-Agent`): `HTP0,GPUOpenCL` (`--ctx-size 49152`, `--cache-ram 8192`).
- Modello secondario (`Qwen3.5-0.8B-Helper`): CPU isolata (`--device none -ngl 0 -t 8`, KV `q8_0`, `--ctx-size 65536`, `ttl 120`), nel gruppo `cpu-helpers` (`swap: false`), **fuori** dal gruppo `snapdragon-exclusive` per evitare ri-prefill del 35B sull'NPU.
