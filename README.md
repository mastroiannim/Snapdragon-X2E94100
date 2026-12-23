# llama.cpp on Windows ARM64 / Snapdragon (Hexagon NPU + Adreno GPU)

Local offline inference and coding-agent stack for **Windows 11 ARM64 (Snapdragon X2 Elite)** across Oryon CPU, Adreno GPU (`GPUOpenCL`), and Hexagon NPU (`HTP0`), combining **Hermes Agent** (native Windows ARM64 Python), **`llama-swap`**, and **GenieX (`llama-server.exe`)**.

The runtime planner in [plugins/hexagon-runtime/](plugins/hexagon-runtime/package.json) inspects `.gguf` binary headers against [hardware-policy.json](plugins/hexagon-runtime/assets/hardware-policy.json) to compute optimal hardware allocation without static model lists, while [llama-swap.yaml](llama-swap.yaml) provides curated presets for `Qwen4-35B-A3B-Agent` (NPU/GPU hybrid `95,5`) and `Spark-X2.6-1.7B-Helper` (CPU-isolated auxiliary/compression model).

- **Operational guide (setup, backends, tools, tuning):** [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md)
- **Hardware compatibility contract & policy:** [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- **Hermes Windows ARM64 templates:** [hermes/config.yaml](hermes/config.yaml), [hermes/env.template](hermes/env.template), [hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md](hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md)

## Quickstart (Native Windows ARM64 — No WSL2)

### Prerequisites

- **Windows 11 ARM64** on a supported Qualcomm Snapdragon SoC with working NPU (MCDM/FastRPC) and OpenCL drivers.
- **Python ARM64** (`python -c "import platform; assert platform.machine() == 'ARM64'"`) for Hermes Agent (`.venv`).
- **Node.js (v20+)** (required for `launch-hexagon.ps1` and `@hexagon/runtime` CLI).
- **GenieX + `llama-server.exe`** in `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64` and **`llama-swap.exe`** in `%LOCALAPPDATA%\Hexagon\llama-swap.exe`.
- **GGUF models** in `%USERPROFILE%\.cache\geniex\models` (or custom directory via `HEXAGON_MODELS_DIR`).

### Option A — Local Coding Agent with Hermes Agent (Native Windows ARM64)

```powershell
# 1. Verifica prerequisiti, crea .venv ARM64, installa hermes-agent (se -HermesRepoDir fornito)
#    e genera %USERPROFILE%\.hermes\.env + %USERPROFILE%\.hermes\config.yaml
.\setup-hermes.ps1 -HermesRepoDir C:\path\to\hermes-agent -VerifyOffline

# 2. Avvia l'orchestratore llama-swap (127.0.0.1:8080)
.\llama-server-all.bat

# 3. In un secondo terminale, avvia Hermes Agent nativo
.\launch-hermes.ps1
```

- **Modello primario (`model.default`, `auxiliary.model`, `auxiliary.compression`):** `Qwen4-35B-A3B-Agent-128K` (`HTP0,GPUOpenCL 95,5`, `--ctx-size 131072`, `--cache-ram 0`, `--jinja` OpenAI tool calling). In `llama-swap.yaml` restano disponibili `Qwen4-35B-A3B-Agent` (`64K`) e `Muse-Glimmer-1.5-30B-Q4_0` ottimizzato (`64K`, `HTP0`, `-t 6 -Cr 6-11`, `-b 2048/512`, `reasoning_effort=low`).
- **Modello secondario (`auxiliary.title_generation`, `auxiliary.memory_query_rewrite`):** `Spark-X2.6-1.7B-Helper` isolato su CPU (`--device none -ngl 0 -t 6 -Cr 12-17`, KV `q8_0`, `--ctx-size 65536`, senza `-n 2048`, `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, `ttl 120`), nel gruppo `cpu-helpers` (`swap: false`), **fuori** dal gruppo `snapdragon-exclusive` per non scaricare mai la KV cache del modello primario dall'NPU.
- **Compressione automatica:** `compression.enabled: true` con `threshold: 0.75`, `threshold_tokens: 96000`, `protect_last_n: 8` e `prepare_ahead: false` (niente pre-compaction in background sullo slot unico `-np 1` del 35B).

### Option B — Standalone OpenAI-Compatible Server & Utilities

```powershell
.\launch-hexagon.ps1                                 # Direct mode (llama-server.exe)
.\llama-server-all.bat                               # llama-swap orchestrator (default 127.0.0.1:8080)
.\launch-hexagon.ps1 -Mode Router                    # Standalone llama-server Router mode
.\launch-hexagon.ps1 -ListOnly                       # Inventory & planned hardware profiles
.\sync-geniex.ps1                                    # Read-only runtime alignment check (-Apply to sync)
.\benchmark-hexagon.ps1                              # Auto-discover & benchmark local GGUFs with PMIC telemetry
```

See [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md) for all CLI/PowerShell flags, `llama-swap`, `HEXAGON_*` tuning, and troubleshooting, and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for hardware policy rules and empirical evidence.

## Architecture (GGML Hexagon Backend)

```text
Hermes Agent (Python ARM64 .venv)
         |  http://127.0.0.1:8080/v1 (OpenAI tool calling)
         v
llama-swap.exe (llama-swap.yaml)
   ├── [snapdragon-exclusive] Qwen4-35B-A3B-Agent -> llama-server.exe (HTP0 + GPUOpenCL)
   └── [CPU isolated]         Spark-X2.6-1.7B-Helper -> llama-server.exe (--device none -ngl 0)
```

## Primary References

- [Qualcomm — GenieX Developer Preview](https://www.qualcomm.com/developer/blog/2026/06/geniex-developer-preview)
- [GenieX SDK — `llama_cpp` and `qairt` runtimes](https://github.com/qualcomm/GenieX/blob/main/sdk/README.md)
- [Qualcomm — How AI models reach Hexagon NPU](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained)
- [llama.cpp — Snapdragon backend](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/README.md)
- [llama.cpp — Hexagon developer details](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md)
- [llama.cpp — Windows, drivers & signing](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/windows.md)
- [Microsoft — MCDM](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm)
