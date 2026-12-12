# llama.cpp on Windows ARM64 / Snapdragon (Hexagon NPU + Adreno GPU)

Experimental integration for running **any GGUF model offline** with `llama.cpp` across Oryon CPU, Adreno GPU (`GPUOpenCL`), and Hexagon NPU (`HTP0`), via the **Kilo Code** plugin (`@hexagon/kilo-plugin` in [plugins/hexagon-runtime/](plugins/hexagon-runtime/package.json)) and PowerShell helpers. This is not an official product and is not supported by Qualcomm or Kilo Code.

The project is **100% model-agnostic**: it inspects the binary header of `.gguf` files on disk (architecture, quantization, size, layers, MoE, Sliding Window Attention, multi-shard splits, and pre-tokenizer) against [hardware-policy.json](plugins/hexagon-runtime/assets/hardware-policy.json) to compute optimal hardware allocation without static model lists.

- **Operational guide (setup, backends, tools, tuning):** [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md)
- **Hardware compatibility contract & policy:** [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)

## Quickstart

Both modes run 100% locally on `http://127.0.0.1:18803/v1` with strict loopback enforcement:

### Prerequisites

- **Windows 11 ARM64** on a supported Qualcomm Snapdragon SoC with working NPU (MCDM/FastRPC) and OpenCL drivers.
- **Node.js (v20+)** (required for both `@hexagon/kilo-plugin` and `launch-hexagon.ps1` via `cli.js plan`).
- **At least one `.gguf` file** in `%USERPROFILE%\.cache\geniex\models` or any custom directory via `--models-dir` / `-ModelsDir` / `HEXAGON_MODELS_DIR`.
- **Inference runtime:** `geniex-graft` *(default, requires Qualcomm GenieX CLI)*, `llamacpp-native` *(standalone `llama.cpp` ARM64 build)*, or `geniex-native` *(external GenieX OpenAI-compatible loopback endpoint)*.
- **For Kilo Code mode:** **Kilo Code CLI** (`kilo` / `kilo.cmd` from `@kilocode/cli` in `PATH`).

### Option A — Local Coding Agent with Kilo Code

```powershell
cd plugins\hexagon-runtime
npm install
npm run build
cd ..\..

.\setup-kilo.ps1 -VerifyOffline
.\launch-kilo.ps1        # or double-click launch-kilo.bat
```

### Option B — Standalone OpenAI-Compatible Server

```powershell
.\launch-hexagon.ps1                                 # Direct mode
.\llama-server-all.bat                               # llama-swap multi-binary orchestrator (fallback: Router)
.\launch-hexagon.ps1 -Mode Router                    # Standalone llama-server Router mode
.\launch-hexagon.ps1 -ListOnly                       # Inventory & planned hardware profiles
.\sync-geniex.ps1                                    # Read-only runtime alignment check (-Apply to sync)
.\benchmark-hexagon.ps1                              # Auto-discover & benchmark local GGUFs with PMIC telemetry
```

See [docs/HEXAGON_LOCAL_CODING_AGENT.md](docs/HEXAGON_LOCAL_CODING_AGENT.md) for all CLI/PowerShell flags, `llama-swap`, `HEXAGON_*` tuning, and troubleshooting, and [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) for hardware policy rules and empirical evidence.

## Architecture (GGML Hexagon Backend)

```text
GGUF -> llama-server.exe / GGML
                 |
                 v
    ggml-hexagon.dll (ARM64 host)
                 |
         stub / FastRPC interface
                 |
           skel & dispatcher
                 |
    libggml-htp-vNN.so (HTP kernels)
                 |
            Hexagon NPU
```

## Primary References

- [Qualcomm — GenieX Developer Preview](https://www.qualcomm.com/developer/blog/2026/06/geniex-developer-preview)
- [GenieX SDK — `llama_cpp` and `qairt` runtimes](https://github.com/qualcomm/GenieX/blob/main/sdk/README.md)
- [Qualcomm — How AI models reach Hexagon NPU](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained)
- [llama.cpp — Snapdragon backend](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/README.md)
- [llama.cpp — Hexagon developer details](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md)
- [llama.cpp — Windows, drivers & signing](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/windows.md)
- [Microsoft — MCDM](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm)
