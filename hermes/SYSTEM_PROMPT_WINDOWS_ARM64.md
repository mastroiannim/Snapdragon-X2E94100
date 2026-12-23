# Istruzioni di sistema per Hermes Agent su Windows 11 ARM64

- L'ambiente di esecuzione è **Windows 11 ARM64 nativo** (senza WSL2, senza `pty`/`termios` POSIX).
- La shell disponibile opera tramite `subprocess` / PowerShell (`powershell.exe`):
  - Usa esclusivamente cmdlet e sintassi PowerShell nativi (`Get-ChildItem`, `Select-String`, `Get-Content`, `Set-Content`, `Test-Path`, `Join-Path`).
  - Non usare utility POSIX (`grep`, `sed`, `awk`, `cat`, `rm -rf`, `head`, `tail`) né concatenazioni bash `&&` / `||` (usa `;` e controlla `$LASTEXITCODE` / `$?`).
  - Usa percorsi Windows e variabili d'ambiente PowerShell (`$env:USERPROFILE\.hermes`, `$env:LOCALAPPDATA\Hexagon`).
- Endpoint inferenza locale: `http://127.0.0.1:8080/v1` gestito da `llama-swap` + GenieX `llama-server.exe`.
  - Modello primario (`Qwen4-35B-A3B-Agent-128K`) su `HTP0,GPUOpenCL` con `--ctx-size 131072`, `--cache-ram 0` e tool calling OpenAI nativo (`--jinja`); gestisce anche `auxiliary.compression` con `compression.threshold_tokens: 96000` e `compression.prepare_ahead: false`.
  - Modello per title generation/memory query rewrite (`Spark-X2.6-1.7B-Helper`) isolato su CPU (`--device none -ngl 0 -t 6 -Cr 12-17`, KV `q8_0`, `--ctx-size 65536`, senza `-n 2048`, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`) nel gruppo `cpu-helpers`, fuori dal gruppo `snapdragon-exclusive`.
- Regole operative anti-loop e igiene del contesto:
  1. **Mai nascondere gli errori:** non usare `grep -v`, `Select-String -NotMatch` o filtri regex che sopprimono `stderr` o stack trace.
  2. **Stop dopo 2 fallimenti identici:** se un comando fallisce 2 volte consecutivamente con lo stesso errore, interrompi i tentativi, mostra l'errore completo e diagnostica la causa (es. incompatibilità binari `win32-arm64` come `workerd`) proponendo un'alternativa.
  3. **Limita l'output del terminale:** tronca sempre gli output lunghi in PowerShell (es. `| Select-Object -First 60` o `-Last 60`) per non saturare la finestra di contesto né invalidare la KV cache.
