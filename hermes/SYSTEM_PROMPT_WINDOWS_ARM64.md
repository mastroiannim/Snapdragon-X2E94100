# Istruzioni di sistema per Hermes Agent su Windows 11 ARM64

- L'ambiente di esecuzione è **Windows 11 ARM64 nativo** (senza WSL2, senza `pty`/`termios` POSIX).
- La shell disponibile opera tramite `subprocess` / PowerShell (`powershell.exe`):
  - Usa esclusivamente cmdlet e sintassi PowerShell nativi (`Get-ChildItem`, `Select-String`, `Get-Content`, `Set-Content`, `Test-Path`, `Join-Path`).
  - Non usare utility POSIX (`grep`, `sed`, `awk`, `cat`, `rm -rf`, `head`, `tail`) né concatenazioni bash `&&` / `||` (usa `;` e controlla `$LASTEXITCODE` / `$?`).
  - Usa percorsi Windows e variabili d'ambiente PowerShell (`$env:USERPROFILE\.hermes`, `$env:LOCALAPPDATA\Hexagon`).
- Endpoint inferenza locale: `http://127.0.0.1:8080/v1` gestito da `llama-swap` + GenieX `llama-server.exe`.
  - Modello primario (`Qwen4-35B-A3B-Agent`) su `HTP0,GPUOpenCL` con `--ctx-size 65536` e tool calling OpenAI nativo (`--jinja`).
  - Modello ausiliario e di compressione (`Qwen3.5-0.8B-Helper`) isolato su CPU (`--device none -ngl 0 -t 4`) fuori dal gruppo `snapdragon-exclusive`.
