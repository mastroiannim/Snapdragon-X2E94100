# Operational Guide: Hexagon Local Runtime & Hermes Agent (Windows ARM64)

Operational guide for installing, configuring, and running **local offline GGUF models** on **Windows 11 ARM64 (Qualcomm Snapdragon)** accelerated on Hexagon NPU (`HTP0`) and Adreno GPU (`GPUOpenCL`) — natively with **Hermes Agent** (Windows ARM64 Python, no WSL2), **`llama-swap`**, and **GenieX (`llama-server.exe`)**.

Backend selection, tensor splits, and context windows are computed dynamically from binary `.gguf` metadata and [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json). For hardware policy rules and empirical benchmark evidence, see [COMPATIBILITY.md](COMPATIBILITY.md).

---

## 1. Prerequisites

1. **Platform:** Windows 11 **ARM64** on a supported Qualcomm Snapdragon SoC with working NPU (MCDM/FastRPC) and OpenCL drivers.
2. **Native Python ARM64:** verified via `python -c "import platform; assert platform.machine() == 'ARM64'"`.
3. **Node.js (v20+):** required for `@hexagon/runtime` (`plugins/hexagon-runtime/dist/cli.js`) and `launch-hexagon.ps1`.
4. **Local GGUF models:** `.gguf` files in `%USERPROFILE%\.cache\geniex\models` (or custom directory via `-ModelsDir` / `HEXAGON_MODELS_DIR`).
5. **Inference runtime:**
   - **`geniex-graft` *(default)*:** **Qualcomm GenieX CLI** installed in `%LOCALAPPDATA%\GenieX CLI` + `llama-server.exe` in `%USERPROFILE%\llama-cpp\llama-bin-win-cpu-arm64`.
   - **`llama-swap.exe`:** installed in `%LOCALAPPDATA%\Hexagon\llama-swap.exe`.

---

## 2. Hermes Agent Quickstart (Native Windows ARM64, 3 Steps)

### Step 1 — Setup Python ARM64 `.venv` & Hermes Config

```powershell
.\setup-hermes.ps1 -HermesRepoDir C:\path\to\hermes-agent -VerifyOffline
```

This script:
- Verifies Windows ARM64 and native ARM64 Python (`platform.machine() == 'ARM64'`).
- Creates `.venv` and runs `pip install -e <HermesRepoDir>`.
- Validates `llama-swap.yaml` via `llama-swap.exe -validate`.
- Checks GenieX runtime alignment (`sync-geniex.ps1 -CheckOnly`).
- Writes `%USERPROFILE%\.hermes\.env` and `%USERPROFILE%\.hermes\config.yaml` from [hermes/env.template](../hermes/env.template) and [hermes/config.yaml](../hermes/config.yaml).

### Step 2 — Start `llama-swap` Orchestrator

```powershell
.\llama-server-all.bat
# Or directly:
# & "$env:LOCALAPPDATA\Hexagon\llama-swap.exe" --config .\llama-swap.yaml --listen 127.0.0.1:8080 --watch-config
```

### Step 3 — Launch Hermes Agent

```powershell
.\launch-hermes.ps1
# Single non-interactive query:
# .\launch-hermes.ps1 -Message "List available files in this workspace"
```

---

## 3. Model Architecture (`llama-swap.yaml` + Hermes)

- **Primary model (`Qwen4-35B-A3B-Agent`):** runs in the `snapdragon-exclusive` group (`swap: true`, `exclusive: false`) on `HTP0,GPUOpenCL` (`-ts 95,5`, `--ctx-size 65536`, `--cache-ram 0`, `--reasoning-budget 0 --no-reasoning-preserve`, `--jinja` for native OpenAI tool calling, and anti-loop sampling `--temp 0.3 --repeat-penalty 1.05 --repeat-last-n 256 --presence-penalty 0.2`, no `--mmproj`).
- **Secondary / Compression model (`Spark-X2.6-1.7B-Helper`):** runs **strictly outside** `snapdragon-exclusive`, in the `cpu-helpers` group (`swap: false`), on Oryon CPU (`--device none -ngl 0 -t 8 -fa on -ctk q8_0 -ctv q8_0`, `--ctx-size 65536`, `--batch-size 2048 --ubatch-size 512`, `--reasoning-budget 0`, env `LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}`, `--temp 0.2`, `ttl 120`).
  - *Why CPU-isolated:* placing `Spark-X2.6-1.7B-Helper` on `HTP0` or inside `snapdragon-exclusive` would unload `Qwen4-35B-A3B-Agent` on every `auxiliary`, `delegation`, or `compression` call, wiping the primary KV cache and risking DSP queue instability (`dspqueue_read failed`).
  - *Why `enable_thinking: false`:* on `spark2_5`, `--reasoning-budget 0` alone still emits raw thinking monologue into `content` until `</think>`, truncating summaries at `-n 2048`.
- **Context compression & turn caps:** configured in `%USERPROFILE%\.hermes\config.yaml` with `model.context_length: 131072`, `compression.enabled: true`, `threshold: 0.75`, `threshold_tokens: 96000`, `protect_last_n: 8`, `prepare_ahead: false`, `agent.max_turns: 20` (template default), `delegation.max_iterations: 20`. `model.default`, `auxiliary.model`, and `auxiliary.compression` are `Qwen4-35B-A3B-Agent-128K` (verified up to 118K prompt tokens with `0/0` graph reallocs; `Qwen4-35B-A3B-Agent` 64K and tuned `Muse-Glimmer-1.5-30B-Q4_0` remain available in `llama-swap.yaml`); `auxiliary.title_generation` and `auxiliary.memory_query_rewrite` remain routed to `Spark-X2.6-1.7B-Helper` (pinned to Prime cores `12-17`, no `-n 2048` cap; legacy `compression.summary_model` / `summary_provider` / `summary_base_url` keys are deprecated in `hermes-agent`).
  - *Note (`64K` minimum context floor):* `hermes-agent` (`agent/model_metadata.py`, `MINIMUM_CONTEXT_LENGTH = 64_000`; `agent/agent_init.py`, `_enforce_minimum_context`) enforces a hard 64,000-token floor for `provider: custom`. Only `provider: lmstudio` allows an explicit `model.context_length` below 64K. Therefore `Qwen4-35B-A3B-Agent` must be served at `--ctx-size 65536` (with `--cache-ram 0` to stay within memory limits with `f16` KV cache).

---

## 4. Windows Native Shell Compatibility

On Windows 11 ARM64, Hermes executes shell commands via `subprocess` / PowerShell (not POSIX `pty`/`termios`).
Use native PowerShell cmdlets (`Get-ChildItem`, `Select-String`, `Get-Content`, `Test-Path`, `;`) instead of Unix utilities (`grep`, `sed`, `awk`, `&&`), never suppress `stderr` or stack traces, stop after 2 identical consecutive failures to diagnose root causes, and truncate long terminal outputs (`Select-Object -First 60` / `-Last 60`). See [AGENTS.md](../AGENTS.md) and [hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md](../hermes/SYSTEM_PROMPT_WINDOWS_ARM64.md).

---

## 5. Standalone PowerShell Helpers & Diagnostics

| Command | Purpose |
| :--- | :--- |
| `.\setup-hermes.ps1 [-HermesRepoDir <dir>] [-VerifyOffline] [-CheckOnly] [-Force]` | Setup `.venv` ARM64, validate `llama-swap.yaml`, and generate `%USERPROFILE%\.hermes` config. |
| `.\launch-hermes.ps1 [-Port 8080] [-NoAutoStart] [-CheckOnly] [-Message <text>]` | Verify/start `llama-swap` and launch native `hermes.exe`. |
| `.\llama-server-all.bat` | Validate `llama-swap.yaml` + GGUF cache + GenieX sync, then start `llama-swap.exe` on `127.0.0.1:8080`. |
| `.\launch-hexagon.ps1 [-Mode Direct\|Router] [-ListOnly] [-DryRun]` | Standalone `llama-server.exe` launcher via `plugins/hexagon-runtime/dist/cli.js plan`. |
| `.\sync-geniex.ps1 [-CheckOnly] [-Apply]` | Check or align `llama-server.exe` runtime DLLs/SKELs with GenieX CLI. |
| `.\benchmark-hexagon.ps1` | Benchmark local GGUF models with PMIC telemetry. |
