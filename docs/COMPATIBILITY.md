# CPU / Adreno / Hexagon Compatibility Contract (Windows ARM64)

**Purpose.** Document the necessary conditions to attempt GGUF execution with `llama.cpp` on Snapdragon X2E94100. No single check guarantees successful inference. The matrix below separates *requirement*, *verifiable evidence*, and *what it does not prove*. Even though the TypeScript plugin's `llamacpp-native` adapter supports extensionless `llama-server` / `llama-bench` resolution on non-Windows dev/test hosts, **Hexagon HTP/FastRPC and Adreno OpenCL hardware acceleration remain specific to this Windows 11 ARM64 contract**.

| Scope | Minimum Check | Limit of Evidence |
| --- | --- | --- |
| Host | Windows 11 ARM64, Snapdragon SoC, ARM64 executables | Does not confirm DSP library compatibility |
| NPU Driver | NPU visible in Device Manager, valid Qualcomm drivers/firmware | Does not confirm a GGUF model will run |
| GPU Driver | Adreno GPU and OpenCL platform present | Does not prove GGML/OpenCL kernel support |
| FastRPC | FastRPC libraries/services and DSP access available | MCDM and FastRPC are distinct components |
| HTP | DSP architecture version matches `libggml-htp-vNN.so` and host stub | `vNN` name alone does not ensure driver/firmware compatibility |
| Host Build | `llama-server.exe`, `ggml*.dll`, backends from compatible build | Matching commit hash does not prove ABI or full manifest |
| Windows HTP Signing | Trusted `libggml-htp.cat` catalog and matched DSP artifacts | Presence of `.cat` does not equal runtime signature acceptance |
| DSP Paths | `ADSP_LIBRARY_PATH` resolves HTP library and dependencies | Does not fix missing drivers or ABI mismatch |
| Model & Memory | GGUF loads with supported operators, KV/context fit available RAM | File size or `-c` alone do not prove feasibility |
| Real Offload | Inference logs show HTP/GPU backend buffers and coherent output | `--list-devices` is enumeration only |
| Reproducibility | SHA-256 of GGUF, executables, DLLs; driver, firmware, flags, logs | Does not automatically prove performance superiority |

**SDK vs. runtime:** Hexagon SDK, OpenCL SDK, and C++ toolchains are prerequisites to **compile** a build; they are not required to **run** a prebuilt binary. Use device names actually returned by `--list-devices` (e.g., `HTP0`, `GPUOpenCL`).

---

## GenieX `llama.cpp` Binary-Graft Verification

**Subject:** this is a **local binary composition**, not a new backend and not an upstream-endorsed distribution. Components come from distinct sources:

| Origin | Components Used | Necessary Condition |
| --- | --- | --- |
| `GenieX CLI\llama_cpp` | Runtime files: GGML/CPU/OpenCL/Hexagon DLLs, `libggml-htp-vNN.so`, `libggml-htp.cat` *(when present)* | Provenance, integrity, HTP/driver compatibility, catalog-artifact binding |
| `ggml-org/llama.cpp` releases | Windows ARM64 frontends (`llama-server.exe`, `llama-cli.exe`, `llama-bench.exe`) | Exact target commit verification; if missing (e.g., tag `b12949` without release), only an adjacent build within 3 linear commits with zero ABI changes (`common/`, `include/`, `src/`, `tools/`) is accepted |
| Windows Qualcomm OS | MCDM driver, FastRPC libraries/services, DSP firmware, OpenCL runtime | Actual host platform availability |
| Local GGUF | Model weights, metadata, KV cache | Supported architecture/operators and feasible context size |

**Why this matters:** [Qualcomm's GenieX Developer Preview](https://www.qualcomm.com/developer/blog/2026/06/geniex-developer-preview) documents an infrastructure containing **both** `llama.cpp` and QAIRT/QNN. The `geniex-graft` adapter reuses GenieX's `llama_cpp` runtime under a standalone `llama-server.exe` frontend — it must not be misattributed to QAIRT.

### Evidence & Limits

| Evidence Level | Status |
| --- | --- |
| Loading and executing the composed stack on GGUF | Supported by recorded `llama-bench` runs |
| NPU/GPU offload and per-layer split | Must be verified via actual inference logs |
| Numerical correctness of generated outputs | Not proven by tokens/sec alone |
| Reproducibility on a fresh install | Requires matching component SHA-256, drivers, env, and flags |
| J/token and FastRPC causal thresholds | Requires synchronized per-phase PMIC measurements |

The `/` separator for `-dev` and `-ts` in `llama-bench` is required by the upstream `llama-bench` CLI parser (`llama-server` uses `,`).

### Checks to Identify & Reproduce a Composition

1. **Inventory:** record SHA-256, path, architecture, origin, GenieX version, `LlamaCPP Runtime Hash`, and `llama.cpp` frontend version for every loaded binary/DLL.
2. **Build identity:** resolve full commit SHA and verify ABI/exports/imports across `llama-server.exe`, `llama-common.dll`, `ggml.dll`, and all backends.
3. **HTP signing:** verify `libggml-htp.cat` and its binding to the loaded `libggml-htp-vNN.so`.
4. **Dependencies & devices:** log effective `ADSP_LIBRARY_PATH` and DLL resolution; treat `--list-devices` as preliminary diagnostics only.
5. **Smoke test & logs:** run a known GGUF in an isolated environment and log backend buffers, offloaded layers, errors, and context size.
6. **Transactional installation:** `plugins/hexagon-runtime/assets/scripts/runtime-update.psm1` stages into a separate directory, verifies full ZIP SHA-256 and ARM64 PE headers, overlays GenieX runtime files, checks commit/devices, and retains a backup for rollback. Read-only checks (`sync-geniex.ps1` without `-Apply`, or `launch-hexagon.ps1 -CheckRuntime`) never modify disk or persistent `ADSP_LIBRARY_PATH`.
7. **Licensing:** GenieX's BSD-3-Clause license does not automatically extend to vendor SDKs, DLLs, firmware, or catalogs; verify component licenses before redistributing.

---

## Data Path & Responsibility Boundaries

`llama-server.exe` orchestrates the GGML graph. `ggml-hexagon.dll` communicates with `libggml-htp-vNN.so` via host/DSP interfaces transported over FastRPC. QNN/QAIRT is a separate stack with its own versioned stub/skel libraries.

On Windows, **MCDM (Microsoft Compute Driver Model)** provides the compute/NPU driver model while **FastRPC** handles cross-domain transport; MCDM is not synonymous with "FastRPC driver". For large models, a single HTP session's addressing window (a few GiB) does not equal total system RAM or a hard model-weight ceiling.

---

## 1. Model-Agnostic GGUF Class Policy

All routing and context heuristics are declared in [hardware-policy.json](../plugins/hexagon-runtime/assets/hardware-policy.json) and enforced uniformly by `discovery.ts`, `qualify.ts`, `cli.ts`, and `benchmark-hexagon.ps1` using **only binary GGUF metadata** (zero model-name matching):

| GGUF Structural Class | Default Device | Context (`-c`) & Policy Rule |
| :--- | :--- | :--- |
| **`IQ-Quants` (excluding `IQ4_NL`)** | `GPUOpenCL` | Native IQ kernels on Adreno GPU without `HTP0` CPU fallback. |
| **Dense (`expert_count == 0`, `<= 6.0 GB`)** | `HTP0` | `100% NPU`, KV cache `f16`; `65,536` (clamped to `context_length`, or `32,768` for `Type_36+ >= 4.5 GB`). |
| **Dense (`6.0–13.5 GB`)** | `HTP0` | `100% NPU`, KV cache `f16`; `65,536` (`32,768` for `Type_36+`). `qualify` keeps `GPUOpenCL` as empirical comparison candidate. |
| **Dense (`> 13.5 GB`)** | `HTP0` | `100% NPU`; `K-Quants` / `Type_36+` (non-`MXFP4`) stay `HTP0`-only (OpenCL 2 GiB `output.weight` buffer guard); others keep `GPUOpenCL` and `50,50` as `qualify` fallbacks. |
| **MoE (`<= 13.5 GB`)** | `GPUOpenCL` | Avoids `80/20` hybrid splits and `HTP0` per-tensor CPU spill; `65,536` context (or `131,072` with SWA). |
| **MoE (`13.5–22.5 GB`)** | `GPUOpenCL` | Fits Adreno OpenCL budget; `K-Quants` / `Type_36+` (non-`MXFP4`) route to `HTP0` (OpenCL 2 GiB buffer guard). |
| **Heavy MoE non-split (`22.5–31.0 GB`, non-IQ or `IQ4_NL`)** | `HTP0,GPUOpenCL` (`-ts 95,5 --poll 100`) | Governed by `HEXAGON_HEAVY_MOE_POLICY`: `efficiency` (`95,5`, `poll=100`, default), `balanced` (`HTP0 -ngl 8 --poll 100`), `throughput` (`none -ngl 0`). |
| **MoE (`> 31.0 GB` or multi-shard `> 22.5 GB`)** | `HTP0` | Avoids OpenCL commit saturation beyond `22.5 GB`. |
| **Sliding Window Attention (`sliding_window > 0`)** | Class-based | `131,072` tokens (`65,536` for `Type_36+`), always clamped to GGUF `context_length`. |
| **Prime CPU Affinity** | `-Cr 6-17 --cpu-strict 1` | Auto-enabled on ARM64 hosts with `>= 18` cores when `threads <= 12` (disable via `HEXAGON_CPU_RANGE=none`). |

---

## 2. Runtime Quirks

| GGUF / Backend Condition | Workaround | Verified Build | Removal Condition |
| --- | --- | --- | --- |
| `general.architecture` in `quirks.noHybridSplitArchs` (`lfm2moe`, `lfm3`) | Forbid `HTP0,GPUOpenCL` hybrid splits (prevent `0xC0000005` access violation); use pure `GPUOpenCL` or `HTP0`. | `ee46715` | Upstream `ggml-hexagon` / `ggml-opencl` fixes hybrid tensor split for these architectures. |
| `tokenizer.ggml.pre` in `quirks.preTokenizerOverrides` (`qwen4`) | Inject `--override-kv tokenizer.ggml.pre=str:qwen35`; `benchmark-hexagon.ps1` falls back to `llama-batched-bench.exe`. | `ee46715` | Upstream `llama.cpp` natively recognizes the `qwen4` pre-tokenizer string. |
| `HTP0` with `-ctk q8_0 -ctv q8_0` | Keep `HTP0` KV cache at `f16` (`q8_0` cuts KV ~47% but degrades prefill ~25% and decode 31–49% at `16k–32k`). | `ee46715` | Upstream `libggml-htp` adds fast quantized KV attention kernels. |
| `--n-cpu-moe` (`-ncmoe`) on heavy MoE | Avoid `-ncmoe` (fragments graph into 11–83 splits, dropping decode to 10–15 t/s). | `ee46715` | Upstream `ggml-hexagon` batches expert CPU splits without graph fragmentation. |
| `llama-bench.exe` omits trailing `]` on stdout JSON | `benchmark-hexagon.ps1` closes `]` when trimmed output starts with `[` and ends with `}`. | `93cf736a8` / `ee46715` | Upstream `llama-bench` consistently flushes closing JSON bracket on exit. |

---

## 3. Reference Empirical Evidence

> [!NOTE]
> **Calibration Baseline (Snapdragon X2E-94-100, `48 GB` LPDDR5x, `HTP v81` + `dma64`, GenieX commit `ee46715`):**
> - **Dense `<= 6 GB` (`d=0`):** `HTP0` achieves `3.61x–6.50x` prefill vs `GPUOpenCL` (`2,241–2,282` vs `351–352 t/s` at `8B–9B`; `9,040–10,832` vs `1,731–2,951 t/s` at `0.8B–3.1B`) at `~10.1–11.5 W` SoC vs `~16.0–24.6 W`. At `d=16384`, `9B Q4_0` sustains `1,564.04 / 14.48 t/s` (`5.17x` prefill vs `GPUOpenCL`).
> - **MoE `<= 13.5 GB`:** `GPUOpenCL` loads `~3.7x–4.1x` faster (`7.2–8.5 s` vs `26.2–34.8 s`) and wins `tg128` at both `d=0` and `d=16384`.
> - **Heavy MoE (`22.5–31.0 GB`):** `efficiency` (`95,5 --poll 100`, `OPBATCH=512`, Prime `6–17`) sustains `285.35 / 13.86 t/s` at `~64k` context (`pp65024+tg128`) at **`11.02 W` SoC** (`max 72.35 °C`). `balanced` (`HTP0 -ngl 8`) hits `28.87 t/s` (`25.4 W` SoC, `94.85 °C` peak in `51 s`, short-session only); `throughput` (`none -ngl 0`) hits `37.87 t/s` (`d=0`, `32.8–41.6 W` SoC).
> - **Pure CPU bandwidth (`-ngl 0`):** ~`63–69 GB/s` (~28–30% of `228 GB/s` theoretical peak) under Windows `Balanced` power plan on AC.

---

## Per-Tensor CPU Spill Detection (`HTP*-HOST` vs `GPUOpenCL`)

Do not infer CPU fallback solely from high CPU usage or `modelBuffersMiB["CPU"] > 0`:

- **Real CPU spill (`cpuFallback = true`, `cpuSpillMiB > 0`):** when `modelBuffersMiB` contains an `HTP*-HOST` key (e.g., `HTP0-HOST`), `token_embd` is already in the HTP host buffer. Any `modelBuffersMiB["CPU"] > 0` indicates genuine tensor spill to CPU even at `100%` reported layer offload; `telemetry.ts` (`parseLlamaLogs()`) flags `cpuFallback = true` and records `cpuSpillMiB`.
- **Pure `GPUOpenCL` embedding (`cpuFallback = false`):** without `HTP*-HOST`, `modelBuffersMiB["CPU"]` holds only `token_embd` and is not a CPU fallback.

---

## Non-Destructive Local Checks

```powershell
$bin = Join-Path $env:USERPROFILE 'llama-cpp\llama-bin-win-cpu-arm64'
$server = Join-Path $bin 'llama-server.exe'

Get-FileHash $server -Algorithm SHA256
& $server --version
& $server --list-devices
& signtool.exe verify /v /pa (Join-Path $bin 'libggml-htp.cat')
$env:ADSP_LIBRARY_PATH = $bin
```

---

## Component Policy & Causal-Diagnosis Guardrails

1. **Identify** host OS/arch, SoC, HTP `vNN`, NPU driver, FastRPC, firmware, OpenCL, executables, and DLLs.
2. **Capture a verifiable manifest** (SHA-256, version/commit, origin).
3. **Verify catalog & HTP binding** without cross-grafting unrelated `.cat` files.
4. **Require inference proof** beyond `--version` and `--list-devices`.

| Symptom | Minimum Investigation | Disallowed Conclusion |
| --- | --- | --- |
| `HTP0` missing | Driver, backend registration, dependent DLLs, firmware | "The model is too large" |
| `.so` load failure | `ADSP_LIBRARY_PATH`, HTP version, catalog/signature, FastRPC logs | "Must be a WHQL signing issue" |
| `ggml` init error | Binary consistency, exported symbols, toolchain/ABI | "Commit hashes match so it is compatible" |
| OOM / alloc error | HTP session logs, buffer mapping, KV cache, context, splits, RAM | "FastRPC has a global 15 GB limit" |
| High CPU / slow prefill | Operator profile, `layersOffloaded`, `HTP*-HOST` + `CPU` (`cpuSpillMiB`), DDR contention, thermals | "There must be CPU fallback" (or "`42/42` layers means zero CPU spill") |
| `--list-devices` succeeds | Run and log actual inference | "NPU and GPU are validated" |

## Sources

- [Qualcomm: QAIRT, FastRPC, stub/skel, and compatibility domains](https://www.qualcomm.com/developer/blog/2026/10/how-ai-models-reach-hexagon-npu-qairt-fastrpc-hexagon-explained)
- [GGML Hexagon: backend, memory, and large models](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/developer.md)
- [GGML Windows Snapdragon: drivers, `.cat`, test-signing](https://github.com/ggml-org/llama.cpp/blob/master/docs/backend/snapdragon/windows.md)
- [Microsoft Compute Driver Model](https://learn.microsoft.com/en-us/windows-hardware/drivers/display/mcdm)
