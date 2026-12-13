# Operational Guide: Hexagon Local Runtime & Kilo Plugin

Operational guide for installing, configuring, and running **any local offline GGUF model** on **Windows 11 ARM64 (Qualcomm Snapdragon)** accelerated on Hexagon NPU (`HTP0`) and Adreno GPU (`GPUOpenCL`) — either as a **coding agent** in **Kilo Code** with [`@hexagon/kilo-plugin`](../plugins/hexagon-runtime/package.json), or as a **standalone OpenAI-compatible local server**.

Backend selection, tensor splits, and context windows are computed dynamically from binary `.gguf` metadata and [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json), with zero dependency on static model lists. For hardware policy rules and empirical benchmark evidence, see [COMPATIBILITY.md](COMPATIBILITY.md).

---

## 1. Prerequisites

1. **Platform:** Windows 11 **ARM64** on a supported Qualcomm Snapdragon SoC with working NPU (MCDM/FastRPC) and OpenCL drivers.
   - *Hardware note:* empirical thresholds were calibrated on **Snapdragon X2E-94-100 (`48 GB` RAM, `HTP v81`)**; on smaller-memory devices, tune `-ModelsMax`, set `HEXAGON_LOAD_MODE=mmap` (override from `none` default), or use the `llama-swap` orchestrator.
2. **Node.js (v20+):** required for both `@hexagon/kilo-plugin` (`cli.js`) and `launch-hexagon.ps1` (which delegates planning to `cli.js plan`).
3. **Local GGUF models:** at least one `.gguf` file (single or multi-shard `00001-of-...`, plus optional `mmproj*.gguf` projector) in `%USERPROFILE%\.cache\geniex\models` or any custom directory via `--models-dir` / `-ModelsDir` / `HEXAGON_MODELS_DIR`.
4. **Inference runtime (choose one of 3 backends):**
   - **`geniex-graft` *(default)*:** **Qualcomm GenieX CLI** installed in `%LOCALAPPDATA%\GenieX CLI` (or on `PATH`).
   - **`llamacpp-native`:** any standalone ARM64 build of `llama.cpp` (`--bin-path` or `HEXAGON_BIN_PATH`) without GenieX.
   - **`geniex-native`:** an OpenAI-compatible loopback endpoint already served by GenieX.
5. **For Kilo Code:** **Kilo Code CLI** (`@kilocode/cli`, `kilo` / `kilo.cmd` on `PATH`).

> [!NOTE]
> Internet access is only required on first alignment (in `geniex-graft` mode) to download the Windows ARM64 `llama.cpp` frontends matching your GenieX commit (verified by SHA-256). Once prepared, inference runs 100% locally on `http://127.0.0.1:18803/v1`.

---

## 2. Kilo Code Quickstart (3 Steps)

Run from the repository root:

### Step 1 — Build the plugin

```powershell
cd plugins\hexagon-runtime
npm install
npm run build
cd ..\..
```

### Step 2 — Verify prerequisites and offline security

```powershell
.\setup-kilo.ps1 -VerifyOffline
# Custom models directory or standalone backend:
# .\setup-kilo.ps1 -VerifyOffline -ModelsDir "D:\Models\GGUF" -Backend llamacpp-native -BinPath "C:\llama-cpp\bin"
```

Checks ARM64 platform, Node.js, Kilo CLI, selected backend prerequisites (`geniex-graft`, `llamacpp-native`, or `geniex-native`, plus optional `--orchestrator llama-swap` / `-LlamaSwapExe`), primary `.gguf` discovery, strict loopback compliance of [kilo.json](../kilo.json), and agent definitions in [.kilo/agents/](../.kilo/agents/code.md).

### Step 3 — Launch Kilo Code with dynamic model discovery

```powershell
# Recommended: keeps kilo.json portable and loads discovered GGUFs dynamically via the plugin
.\launch-kilo.ps1        # or .\launch-kilo.bat
# Custom models directory / backend:
# .\launch-kilo.ps1 -ModelsDir "D:\Models\GGUF" -Backend llamacpp-native -BinPath "C:\llama-cpp\bin"
```

To explicitly materialize discovered models into workspace `kilo.json`:

```powershell
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace
# Or via wrapper: .\launch-kilo.ps1 -GenerateConfigOnly
```

> [!IMPORTANT]
> The repository's [kilo.json](../kilo.json) is a **portable neutral baseline** (`"hexagon/default"`, `models: {}`). Normal `.\launch-kilo.ps1` runs preserve `kilo.json` untouched on disk while the plugin resolves local models dynamically in memory; only `cli.js setup --workspace`, `.\launch-kilo.ps1 -GenerateConfigOnly`, or explicit `-Model`/`-SmallModel` overrides rewrite `kilo.json`.

### Automatic session startup sequence

1. **Runtime alignment (`sync`):** in `geniex-graft` mode, compares `geniex.exe` against `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64`; if missing or misaligned, performs an atomic update with backup and rollback (`sync-geniex.ps1`).
2. **Model catalog (`hexagon-models.ini` / `llama-swap.yaml`):** recursively scans the configured GGUF directory (attaching `mmproj*.gguf` projectors, selecting primary `-00001-of-...` shards, and excluding `incompatible` models) and computes device/context settings from binary GGUF metadata.
3. **Router startup (`127.0.0.1:18803`):** if the port is free, spawns `llama-server.exe` (or `llama-swap.exe`) with `ADSP_LIBRARY_PATH` set to the runtime directory and waits for `/health` (up to 30 s for HTP graph warm-up). Existing identified routers are reused; foreign processes on the port abort startup.
4. **Recovery & tool calling:** on locally managed backends (`geniex-graft`, `llamacpp-native`), a watchdog polls `/health` every 15 s for automatic recovery (disabled on external `geniex-native`); local models default to `reasoning_effort: "none"` for reliable tool calling.

---

## 3. Global Setup (Outside This Repository)

To register the `hexagon` provider and plugin globally in `%USERPROFILE%\.config\kilo\kilo.jsonc` (creating a timestamped backup and refusing to overwrite invalid files):

```powershell
node .\plugins\hexagon-runtime\dist\cli.js setup --global
# Optional: --models-dir "D:\Models\GGUF" --backend llamacpp-native --bin-path "C:\llama-cpp\bin"
```

---

## 4. Model Selection & Agent Roles

### Automatic Model Discovery (100% Model-Agnostic)

During `cli.js setup` and the plugin `config` hook, models are discovered dynamically from the configured GGUF directory (or `/v1/models` on `geniex-native`), excluding models marked `incompatible` in `%LOCALAPPDATA%\Hexagon\models-registry.json`:

- **Main model (`model`):** prefers `~4–24 GB` models (`4.5–18 GB` bonus), `certified` status, strong decode throughput (`genTokPerSec`), and generic capability tags (`coder|instruct`), preventing tiny models (`< 2 GB`) from being chosen as the primary coding model when larger models exist.
- **Compact model (`small_model`, used by `explore` and `ask`):** selects a distinct compact model (`~1–6 GB`) and routes it to `GPUOpenCL` when paired with a heavier/NPU main model, avoiding dual-`HTP0` FastRPC/VTCM contention while preserving fast exploration and Q&A. Placeholder `"hexagon/default"` references are replaced automatically once real models are discovered.
- **Manual override:**
  ```powershell
  node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --main-model "<model-id>" --small-model "<small-id>"
  # Or at launch: .\launch-kilo.ps1 -Model "hexagon/<model-id>" -SmallModel "hexagon/<small-id>"
  ```

### Agent Roles (`.kilo/agents/`)

| Role | Mode | Purpose | Edit / Bash Permissions |
| :--- | :--- | :--- | :--- |
| `code` | `primary` | Software development and edits | `edit: ask`, `write: ask`, `bash: ask` |
| `plan` | `primary` | Architecture and task planning | Writes only to `plans/*.md` / `.kilo/plans/*.md`, `bash: deny` |
| `debug` | `primary` | Error diagnosis and test runs | `edit: ask`, `write: ask`, `bash: ask` |
| `ask` | `primary` | Explanations and runtime inspection | `edit: deny`, `write: deny`, `bash: ask` (uses `small_model`) |
| `explore` | `subagent` | Fast read-only repository search | Read-only (`edit/write/bash/task: deny`, uses `small_model`) |
| `reviewer` | `subagent` | Diff review and security checks | Read-only (`edit/write/bash/task: deny`) |

Run a specific role or a single non-interactive prompt:

```powershell
.\launch-kilo.ps1 -Agent plan
.\launch-kilo.ps1 -Agent ask -Message "List available local GGUF models"
```

---

## 5. Built-in Kilo Tools

The plugin exposes 7 tools during a Kilo session:

| Tool | Description |
| :--- | :--- |
| `hexagon_status` | Router status (`127.0.0.1:18803`), `/health` latency, loaded models, offload/warm-up telemetry from logs, and GenieX binary alignment. |
| `hexagon_models` | Lists all discovered `.gguf` models with status (`certified`, `untested`, `incompatible`), size, and policy-computed hardware profile. |
| `hexagon_qualify` | Runs the Qualification Gate (`llama-bench`) on a single model to promote it to `certified` or mark it `incompatible` in `%LOCALAPPDATA%\Hexagon\models-registry.json`. With `autoTune: true`, benchmarks up to 3 metadata-safe candidate profiles (see [COMPATIBILITY.md](COMPATIBILITY.md)) by `objective` (`balanced`, `decode`, or `prefill`), penalizing candidates with `HTP*-HOST` CPU tensor spill (`cpuFallback: true`). |
| `hexagon_bench` | Runs an empirical benchmark (`model`, `device`, `tensorSplit` optional) reporting throughput (`t/s`), offload telemetry, and PMIC power when available. |
| `hexagon_sync` | Manually aligns `llama.cpp` with GenieX binaries and updates `hexagon-models.ini` / `llama-swap.yaml` and the running router. |
| `hexagon_restart` | Cleanly stops and restarts `llama-server.exe` (or `llama-swap`) reloading model configuration. |
| `hexagon_setup` | Writes or updates the `hexagon` provider in workspace `kilo.json` (`workspace: true`) or global config (`workspace: false`). |

> [!TIP]
> The background model watcher syncs new GGUF files without running heavy benchmarks automatically (`enableAutoBenchmark: false` by default). Set `HEXAGON_ENABLE_AUTO_BENCHMARK=1` (or `true`) before launching `kilo` to enable background auto-qualification on `geniex-graft` and `llamacpp-native`.

---

## 6. Standalone Server & Benchmark Usage

### Local Server (`launch-hexagon.ps1`)

`launch-hexagon.ps1` is a thin wrapper that delegates GGUF inspection, policy evaluation, INI generation, and CLI argument construction to `node plugins/hexagon-runtime/dist/cli.js plan`:

```powershell
# Direct mode (default — loads one model)
.\launch-hexagon.ps1
.\launch-hexagon.ps1 -Model "<model-name>.gguf"
.\launch-hexagon.ps1 -ModelsDir "D:\Models\GGUF" -Model "<model-name>.gguf"

# Multi-model orchestrator (llama-swap on 127.0.0.1:18803; falls back to Router if llama-swap.exe is absent)
.\llama-server-all.bat

# Router mode (loads all models on-demand via generated hexagon-models.ini)
.\launch-hexagon.ps1 -Mode Router
.\launch-hexagon.ps1 -Mode Router -ModelsDir "D:\Models\GGUF" -ModelsMax 2 -Port 18803

# Inspection / preview without modifying disk or starting a server
.\launch-hexagon.ps1 -ListOnly
.\launch-hexagon.ps1 -ListOnly -Json
.\launch-hexagon.ps1 -Mode Router -DryRun
```

See [COMPATIBILITY.md](COMPATIBILITY.md) for the model-agnostic GGUF class policy table and runtime quirks.

### Runtime Sync & Standalone Benchmarks

```powershell
.\sync-geniex.ps1                  # Read-only check
.\sync-geniex.ps1 -Apply           # Install/align %USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64
.\sync-geniex.ps1 -UpdateGenieX    # Update GenieX CLI first, then re-align llama.cpp

.\benchmark-hexagon.ps1            # Auto-discover all primary GGUFs in -ModelsDir
.\benchmark-hexagon.ps1 -Models "<model>.gguf" -Device "HTP0"
.\benchmark-hexagon.ps1 -Models "<large-model>.gguf" -Depth 16384
```

`benchmark-hexagon.ps1` writes `BENCHMARK_AUTO.md` and `BENCHMARK_AUTO.md.telemetry.json` (git-ignored) and delegates stderr offload/warm-up parsing to `telemetry.ts` (`parseLlamaLogs()`) via `benchmark.ts`.

---

## 7. Supported Runtime Backends

All 3 backends enforce strict **loopback** binding (`127.0.0.1`, `localhost`, `::1`):

| Backend | Operational Model | When to Use | Requirements |
| :--- | :--- | :--- | :--- |
| **`geniex-graft`** *(default)* | Grafts `GenieX CLI\llama_cpp` runtimes with `llama.cpp` frontends via `sync-geniex.ps1` and manages `llama-server.exe` + `hexagon-models.ini`. | Standard Windows ARM64 setup with NPU/GPU acceleration and local GGUF catalog. | `geniex.exe`, `sync-geniex.ps1`, `.gguf` models. |
| **`llamacpp-native`** | Uses a standalone `llama-server.exe` / `llama-bench.exe` installation (`--bin-path` or `HEXAGON_BIN_PATH`) with `hexagon-models.ini`. | Standalone ARM64 `llama.cpp` builds without GenieX dependency. | `llama-server.exe`, `llama-bench.exe`, `.gguf` models. |
| **`geniex-native`** | Connects to an externally managed GenieX OpenAI-compatible loopback endpoint (`/health`, `/v1/models`) with no binary graft, spawn, or kill. | When GenieX's own server is already running on loopback. | `geniex.exe` + running GenieX loopback server. |

**Precedence (`backend` and `binPath`):** explicit CLI/option > `HEXAGON_BACKEND` / `HEXAGON_BIN_PATH` > workspace `kilo.json` (`provider.hexagon.options`) > global `~/.config/kilo/kilo.jsonc` > default.

> [!NOTE]
> On non-Windows hosts (development/testing), `llamacpp-native` resolves extensionless `llama-server` / `llama-bench` binaries, while Hexagon HTP/FastRPC acceleration remains specific to the Windows 11 ARM64 contract in [COMPATIBILITY.md](COMPATIBILITY.md).

---

## 8. `llama-swap` Orchestrator (Optional)

For memory-intensive multi-model workloads (especially models `> 13.5 GB` or 16–32 GB unified memory systems), use **`llama-swap`** (`--orchestrator llama-swap` or `HEXAGON_ORCHESTRATOR=llama-swap`):

- Generates `llama-swap.yaml` (`<workspace>\llama-swap.yaml` if present, otherwise `%LOCALAPPDATA%\Hexagon\llama-swap.yaml`) with mutual-exclusion groups for heavy models (`> 13.5 GB`), TTL unloading (default `300` s; `healthCheckTimeout` default `60` s), and persistent `small_model`.
- Requires `llama-swap.exe` (or `llama-swap`) on `PATH` or configured via `--llama-swap-exe`, `HEXAGON_LLAMA_SWAP_EXE`, or `provider.hexagon.options.llamaSwapExe`. Avoid machine-specific paths in shared workspace `kilo.json` (`validate --portable` flags local paths).

```powershell
node .\plugins\hexagon-runtime\dist\cli.js setup --workspace --orchestrator llama-swap
node .\plugins\hexagon-runtime\dist\cli.js llama-swap --write --ttl 300 --health-check-timeout 60
$env:HEXAGON_ORCHESTRATOR = "llama-swap"; .\launch-kilo.ps1
```

---

## 9. Advanced Tuning & `reasoning_effort`

### Runtime Tuning Environment Variables

Precedence: programmatic `tuning` options > `HEXAGON_*` environment variables > `hexagon-models.ini` `[*]` globals > defaults.

| Variable | Values / Default | Effect |
| :--- | :--- | :--- |
| `HEXAGON_LOAD_MODE` | `none` *(default)* \| `mmap` \| `mlock` | Weight loading mode (`none` avoids redundant mmap/mlock overhead; `mmap` helps swap paging on lower-RAM hosts). |
| `HEXAGON_CACHE_RAM` | `2048` *(default, MiB)* \| `0` \| `-1` | RAM prompt-cache limit in MiB (`-cram`; `0` disables RAM cache — default on `~30 GB` `qwen4* Q4_0` presets, `-1` unbounded). |
| `HEXAGON_KV_CACHE_TYPE` | `f16` *(default)* \| `q8_0` \| `q4_0` | KV cache quantization (per-tensor overrides: `HEXAGON_KV_CACHE_TYPE_K`, `HEXAGON_KV_CACHE_TYPE_V`). Keep `f16` on `HTP0` (see [COMPATIBILITY.md](COMPATIBILITY.md)). |
| `HEXAGON_THREADS` / `HEXAGON_THREADS_BATCH` | `12` *(default)* | CPU threads for generation and prompt batching. |
| `HEXAGON_BATCH_SIZE` / `HEXAGON_UBATCH_SIZE` | `4096` / `512` *(default)* | Logical batch (`-b`) and micro-batch (`-ub`) sizes. |
| `HEXAGON_OPBATCH` / `HEXAGON_VTCM_SIZE` | `512` / `8M` *(default)* | `GGML_HEXAGON_OPBATCH` and `GGML_HEXAGON_VTCM_SIZE` passed to the DSP. |
| `HEXAGON_CPU_RANGE` / `HEXAGON_CPU_STRICT` | Auto `6-17` / `1` on ARM64 `>= 18` cores *(or `none`)* | Prime-core CPU affinity (`-Cr` / `--cpu-strict`); disable with `none`. |
| `HEXAGON_HEAVY_MOE_POLICY` | `efficiency` *(default)* \| `balanced` \| `throughput` | Preset for non-split MoE models in `22.5–31.0 GB` (`efficiency`: `HTP0,GPUOpenCL 95,5 --poll 100`; `balanced`: `HTP0 -ngl 8 --poll 100`; `throughput`: `none -ngl 0`). *(Deprecated aliases: `HEXAGON_QWEN4_MODE`, `b1`, `l08`.)* |

### `reasoning_effort` Control

Defaults to `reasoning_effort: "none"` on `hexagon/*` models to keep tool calling deterministic. Precedence: plugin option `reasoningEffort` > `HEXAGON_REASONING_EFFORT*` env vars > `provider.hexagon.options.reasoningEffort` > `"none"`, and within the policy: `agents[agent] > models[modelId] > default`. Allowed values: `none`, `low`, `medium`, `high`, `preserve`.

### Context Budget & Compaction Defaults (`65k` Long-Context Safety)

- **Output limit (`limit.output`):** models with `contextWindow <= 65,536` cap output reservation at `Math.min(8_192, Math.floor(contextWindow / 4))` (`8,192` tokens on `65,536`-context models, preserving `57,344` usable input tokens instead of `49,152`; `131,072` keeps `16,384`).
- **Compaction defaults (`compaction`):** [kilo.json](../kilo.json), `cli.js setup`, and the runtime `config` hook default to `{ "auto": true, "prune": true, "keep": { "tokens": 6000 }, "buffer": 8192 }` so Kilo prunes old tool outputs and compacts proactively before exceeding the 3-compaction safety limit.

---

## 10. Command Reference

### Plugin CLI (`plugins/hexagon-runtime/dist/cli.js`)

```powershell
# Setup workspace or global Kilo config
node .\plugins\hexagon-runtime\dist\cli.js setup [--workspace [dir]] [--global] [--backend geniex-graft|llamacpp-native|geniex-native] [--orchestrator llama-server|llama-swap] [--bin-path dir] [--llama-swap-exe path] [--port 18803] [--host 127.0.0.1] [--models-dir dir] [--ini path] [--main-model id] [--small-model id] [--json]

# Inspect router, active backend, loaded models, and runtime alignment
node .\plugins\hexagon-runtime\dist\cli.js status [--check-runtime] [--backend <kind>] [--orchestrator llama-server|llama-swap] [--swap-config path] [--llama-swap-exe path] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--workspace [dir]]

# Sync INI / llama-swap.yaml and reload router if stale
node .\plugins\hexagon-runtime\dist\cli.js sync [--workspace [dir]] [--backend <kind>] [--orchestrator llama-server|llama-swap] [--swap-config path] [--llama-swap-exe path] [--models-dir dir] [--ini path] [--small-model id] [--ttl sec] [--health-check-timeout sec] [--dry-run] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--json]

# Preview or write llama-swap.yaml
node .\plugins\hexagon-runtime\dist\cli.js llama-swap [--workspace [dir]] [--models-dir dir] [--bin-path dir] [--ini path] [--swap-config path] [--small-model id] [--ttl sec] [--health-check-timeout sec] [--write] [--json]

# Generate deterministic launch plan (used by launch-hexagon.ps1)
node .\plugins\hexagon-runtime\dist\cli.js plan [--workspace [dir]] [--mode Direct|Router] [--list-only] [--model ref] [--models-dir dir] [--bin-path dir] [--ini path] [--port 18803] [--host 127.0.0.1] [--models-max 2] [--heavy-moe-policy efficiency|balanced|throughput] [--cpu-range range] [--cpu-strict 0|1] [--json]

# Validate kilo.json schema, loopback security, portability, and .kilo/agents/*.md
node .\plugins\hexagon-runtime\dist\cli.js validate [--workspace [dir]] [--config path] [--portable] [--json]
```

### Windows PowerShell Wrappers

| Command | Purpose |
| :--- | :--- |
| `.\setup-kilo.ps1 [-CheckOnly] [-VerifyOffline] [-Port <N>] [-BindHost <host>] [-ModelsDir <dir>] [-Backend <kind>] [-BinPath <dir>] [-Orchestrator <kind>] [-LlamaSwapExe <path>]` | Check prerequisites, runtime alignment, and offline loopback compliance. |
| `.\launch-kilo.ps1 [-CheckOnly] [-GenerateConfigOnly] [-NoAutoStart] [-Pure] [-Model <id>] [-SmallModel <id>] [-Agent <role>] [-Message <text>] [-ModelsDir <dir>] [-Backend <kind>] [-BinPath <dir>] [-Orchestrator <kind>] [-LlamaSwapExe <path>]` | Integrated router (`llama-server` / `llama-swap`) + Kilo Code launcher. |
| `.\launch-hexagon.ps1 [-Mode Direct \| Router] [-ListOnly] [-DryRun] [-Json] [-CheckRuntime] [-SkipSync] [-Model <file>] [-ModelsDir <dir>] [-BinPath <dir>] [-ModelsMax <N>] [-HeavyMoePolicy <policy>] [-CpuRange <range>] [-CpuStrict <0\|1>]` | Standalone `llama-server.exe` launcher via `cli.js plan` (`-Qwen4Mode` kept as deprecated alias). |
| `.\sync-geniex.ps1 [-Apply] [-UpdateGenieX] [-CheckOnly] [-Force] [-NoStopServer] [-BinPath <dir>] [-GenieXDir <dir>] [-Json]` | Manual GenieX ↔ `llama.cpp` runtime alignment (forwards to `plugins/hexagon-runtime/assets/scripts/sync-geniex.ps1`). |
| `.\benchmark-hexagon.ps1 [-Models <list>] [-ModelsDir <dir>] [-BinPath <dir>] [-Device <dev>] [-TensorSplit <weights>] [-Depth <N>] [-OverrideKv <kv>] [-LoadMode <mode>] [-Poll <0..100>] [-CpuRange <range>] [-CpuStrict <0\|1>] [-GpuLayers <N>] [-UseBatchedBench] [-Repetitions <N>] [-Threads <N>] [-ReportPath <path>]` | `llama-bench.exe` sweep with PMIC telemetry (forwards to `plugins/hexagon-runtime/assets/scripts/benchmark-hexagon.ps1`). |

---

## 11. Troubleshooting

- **Server logs:** `%LOCALAPPDATA%\Hexagon\logs\llama-server.log`
- **Qualification registry:** `%LOCALAPPDATA%\Hexagon\models-registry.json`
- **Generated presets:** `hexagon-models.ini` (workspace or `%LOCALAPPDATA%\Hexagon\hexagon-models.ini`) and `llama-swap.yaml`. On plugin startup, eligible `qwen4*` heavy MoE `Q4_0` models are reconciled agnostically into `<id>` (**Long-Context Coding**, `b13041` / `56354d9` `HTP0,GPUOpenCL 95,5`, `f16` KV, `-c 65536`, `-lm none`, `-cram 0`, `--reasoning-budget 0`, `--poll 100`) across INI, `llama-swap.yaml`, and `~/.config/kilo/kilo.jsonc`.
- **`llama-swap` WebUI (`no model id could be identified`):** open `http://127.0.0.1:18803/ui/` (or `/upstream/<model-id>/`), not the root `/` (which triggers `GET /props` without a model ID).
- **`geniex.exe` not found:** install Qualcomm GenieX CLI in `%LOCALAPPDATA%\GenieX CLI` or `PATH`, or switch to `--backend llamacpp-native --bin-path <dir>`.
- **No models found:** place at least one primary `.gguf` (including `-00001-of-...` for split models) in `%USERPROFILE%\.cache\geniex\models` or pass `--models-dir` / `-ModelsDir`.
- **Port `18803` in use:** free the port or pass `--port <N>` / `-Port <N>`.
- **NPU/GPU load failure or `/health` timeout:** run `.\launch-kilo.ps1 -CheckOnly`, inspect `%LOCALAPPDATA%\Hexagon\logs\llama-server.log`, run `hexagon_qualify` (`autoTune: true`), and consult [COMPATIBILITY.md](COMPATIBILITY.md).
