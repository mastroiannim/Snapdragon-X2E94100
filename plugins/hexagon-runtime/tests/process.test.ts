import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { detectDefaultPrimeCpuRange } from "../src/tuning.js";
import {
  buildDirectArgs,
  buildRouterArgs,
  BUNDLED_INI_PATH,
  defaultPaths,
  ensureModelsIni,
  ensureServer,
  findManagedRouterProcesses,
  getLoadedModels,
  isManagedRouterProcess,
  isServerActive,
  parseJsonPayload,
  parseModelsIni,
  parseProcessListPayload,
  probeRouter,
  reloadServerIfStale,
  resolveIniPath,
  restartServer,
  resolveRuntimeTuningConfig,
  ROUTER_HOST,
  ROUTER_PORT,
  unloadConflictingRouterModels,
  ROUTER_PORT,
  serverEnv,
  stopServer,
  tokenizeCommandLine,
} from "../src/process.js";
import {
  fakeResponse,
  okExec,
  recordingExec,
  recordingFetch,
  recordingSpawn,
  recordingWriteFile,
  routerResponse,
} from "./helpers.js";

const INI_SAMPLE = `version = 1
# commento
[*]
flash-attn = on
n-gpu-layers = 999
threads = 12
batch-size = 4096

; altro commento
[Model-Dense-9B-Q4_0]
model = C:/models/Model-Dense-9B-Q4_0.gguf
device = HTP0
ctx-size = 65536

[Model-MoE-20B-Q4_0]
model = C:/models/Model-MoE-20B-Q4_0.gguf
device = HTP0,GPUOpenCL
tensor-split = 80,20
ctx-size = 131072
mmproj = C:/models/mmproj-sample-moe-20b.gguf
custom-flag = valore
`;

describe("parseModelsIni", () => {
  it("legge default globali [*] e sezioni modello", () => {
    const ini = parseModelsIni(INI_SAMPLE);
    expect(ini.globals["flash-attn"]).toBe("on");
    expect(ini.globals["n-gpu-layers"]).toBe("999");
    expect(ini.models["Model-Dense-9B-Q4_0"]).toMatchObject({
      name: "Model-Dense-9B-Q4_0",
      model: "C:/models/Model-Dense-9B-Q4_0.gguf",
      device: "HTP0",
      ctxSize: 65536,
    });
    expect(ini.models["Model-MoE-20B-Q4_0"].tensorSplit).toBe("80,20");
    expect(ini.models["Model-MoE-20B-Q4_0"].ctxSize).toBe(131072);
    expect(ini.models["Model-MoE-20B-Q4_0"].mmproj).toBe("C:/models/mmproj-sample-moe-20b.gguf");
  });

  it("preserva i flag non interpretati e ignora righe invalide", () => {
    const ini = parseModelsIni(
      "chiave senza sezione = x\n[r]\nmodel = m.gguf\nriga senza uguale\nctx-size = non-numerico\n",
    );
    expect(ini.models["r"].flags).toEqual({});
    expect(ini.models["r"].ctxSize).toBeUndefined();
    expect(ini.globals).toEqual({});
  });

  it("INI vuoto: nessun modello", () => {
    expect(parseModelsIni("").models).toEqual({});
  });
});

describe("buildRouterArgs", () => {
  it("default: router 127.0.0.1:18803 con preset INI senza --models-dir", () => {
    const args = buildRouterArgs({ iniPath: "C:/repo/hexagon-models.ini", modelsDir: "C:/models" });
    expect(args).toEqual([
      "--host", "127.0.0.1",
      "--port", "18803",
      "--jinja", "--agent", "-lv", "3",
      "--models-preset", "C:/repo/hexagon-models.ini",
      "--models-max", "2",
    ]);
    expect(args).not.toContain("--models-dir");
  });

  it("override di porta, host e models-max", () => {
    const args = buildRouterArgs({
      iniPath: "i", modelsDir: "m", port: 19000, host: "0.0.0.0", modelsMax: 4,
    });
    expect(args[args.indexOf("--port") + 1]).toBe("19000");
    expect(args[args.indexOf("--host") + 1]).toBe("0.0.0.0");
    expect(args[args.indexOf("--models-max") + 1]).toBe("4");
  });
});

describe("buildDirectArgs", () => {
  const ini = parseModelsIni(INI_SAMPLE);

  it("propagates override-kv and poll as --override-kv and --poll for qwen4 models", () => {
    const parsed = parseModelsIni(`
version = 1

[*]
parallel = 1

[Model-MoE-35B]
model = C:/models/Model-MoE-35B-Q4_0.gguf
ctx-size = 65536
override-kv = tokenizer.ggml.pre=str:qwen35
poll = 100
`);
    const args = buildDirectArgs(parsed.models["Model-MoE-35B"], parsed.globals);
    const idx = args.indexOf("--override-kv");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("tokenizer.ggml.pre=str:qwen35");
    const pollIdx = args.indexOf("--poll");
    expect(pollIdx).toBeGreaterThan(-1);
    expect(args[pollIdx + 1]).toBe("100");
  });

  it("modello NPU: context 65536 e device HTP0", () => {
    const args = buildDirectArgs(ini.models["Model-Dense-9B-Q4_0"], ini.globals);
    expect(args[args.indexOf("-c") + 1]).toBe("65536");
    expect(args[args.indexOf("-dev") + 1]).toBe("HTP0");
    expect(args).not.toContain("-ts");
    expect(args[args.indexOf("-m") + 1]).toBe("C:/models/Model-Dense-9B-Q4_0.gguf");
    expect(args[args.indexOf("--alias") + 1]).toBe("Model-Dense-9B-Q4_0");
    expect(args[args.indexOf("-ngl") + 1]).toBe("999");
    expect(args[args.indexOf("-fa") + 1]).toBe("on");
    expect(args[args.indexOf("-b") + 1]).toBe("4096");
    expect(args).toContain("--context-shift");
  });

  it("modello ibrido: tensor-split 80,20, mmproj e context 131072", () => {
    const args = buildDirectArgs(ini.models["Model-MoE-20B-Q4_0"], ini.globals);
    expect(args[args.indexOf("-ts") + 1]).toBe("80,20");
    expect(args[args.indexOf("--mmproj") + 1]).toBe("C:/models/mmproj-sample-moe-20b.gguf");
    expect(args[args.indexOf("-dev") + 1]).toBe("HTP0,GPUOpenCL");
    expect(args[args.indexOf("-c") + 1]).toBe("131072");
  });

  it("default senza globals: ctx 65536, load-mode none, cache-ram 8192, threads 12", () => {
    const args = buildDirectArgs({
      name: "x", model: "x.gguf", device: "HTP0", flags: {},
    });
    expect(args[args.indexOf("-c") + 1]).toBe("65536");
    expect(args[args.indexOf("-lm") + 1]).toBe("none");
    expect(args[args.indexOf("-cram") + 1]).toBe("8192");
    expect(args[args.indexOf("-t") + 1]).toBe("12");
    expect(args[args.indexOf("--port") + 1]).toBe("18803");
    expect(args).not.toContain("-ctk");
    expect(args).not.toContain("-ctv");
  });

  it("buildDirectArgs supporta override load-mode e cache-ram per-modello, tuning, env e INI", () => {
    const modelFlagsArgs = buildDirectArgs(
      {
        name: "m",
        model: "m.gguf",
        device: "HTP0,GPUOpenCL",
        flags: { "load-mode": "mmap", "cache-ram": "0" },
      },
      { "load-mode": "mlock", "cache-ram": "4096" },
      { tuning: { loadMode: "none", cacheRam: 2048 } },
    );
    expect(modelFlagsArgs[modelFlagsArgs.indexOf("-lm") + 1]).toBe("mmap");
    expect(modelFlagsArgs[modelFlagsArgs.indexOf("-cram") + 1]).toBe("0");

    const fromIniAndEnv = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "cache-ram": "4096" },
      { env: { HEXAGON_CACHE_RAM: "-1" } },
    );
    expect(fromIniAndEnv[fromIniAndEnv.indexOf("-cram") + 1]).toBe("-1");

    const fromIniOnly = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "cache-ram": "4096" },
      { env: {} },
    );
    expect(fromIniOnly[fromIniOnly.indexOf("-cram") + 1]).toBe("4096");
  });

  it("buildDirectArgs supporta loadMode mmap, cacheTypeK/V q8_0/q4_0 e thread/batch override", () => {
    const args = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "load-mode": "mlock", threads: "12" },
      {
        tuning: {
          loadMode: "mmap",
          threads: 8,
          threadsBatch: 6,
          batchSize: 2048,
          ubatchSize: 256,
          cacheTypeK: "q8_0",
          cacheTypeV: "q4_0",
        },
      },
    );
    expect(args[args.indexOf("-lm") + 1]).toBe("mmap");
    expect(args[args.indexOf("-t") + 1]).toBe("8");
    expect(args[args.indexOf("-tb") + 1]).toBe("6");
    expect(args[args.indexOf("-b") + 1]).toBe("2048");
    expect(args[args.indexOf("-ub") + 1]).toBe("256");
    expect(args[args.indexOf("-ctk") + 1]).toBe("q8_0");
    expect(args[args.indexOf("-ctv") + 1]).toBe("q4_0");

    const envArgs = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "threads-batch": "8", "batch-size": "2048", "ubatch-size": "256", "cache-type-k": "q8_0", "cache-type-v": "q4_0" },
      {
        env: {
          HEXAGON_LOAD_MODE: "mmap",
          HEXAGON_KV_CACHE_TYPE: "q8_0",
          HEXAGON_KV_CACHE_TYPE_K: "f16",
          HEXAGON_KV_CACHE_TYPE_V: "q4_0",
          HEXAGON_THREADS: "10",
          HEXAGON_THREADS_BATCH: "8",
          HEXAGON_BATCH_SIZE: "1024",
          HEXAGON_UBATCH_SIZE: "128",
        },
      },
    );
    expect(envArgs[envArgs.indexOf("-lm") + 1]).toBe("mmap");
    expect(envArgs[envArgs.indexOf("-t") + 1]).toBe("10");
    expect(envArgs[envArgs.indexOf("-tb") + 1]).toBe("8");
    expect(envArgs[envArgs.indexOf("-b") + 1]).toBe("1024");
    expect(envArgs[envArgs.indexOf("-ub") + 1]).toBe("128");
    expect(envArgs[envArgs.indexOf("-ctk") + 1]).toBe("f16");
    expect(envArgs[envArgs.indexOf("-ctv") + 1]).toBe("q4_0");

    const fromIniArgs = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "load-mode": "mmap", "cache-type-k": "q8_0", "cache-type-v": "q8_0", "ubatch-size": "256" },
      { env: {} },
    );
    expect(fromIniArgs[fromIniArgs.indexOf("-lm") + 1]).toBe("mmap");
    expect(fromIniArgs[fromIniArgs.indexOf("-ub") + 1]).toBe("256");
    expect(fromIniArgs[fromIniArgs.indexOf("-ctk") + 1]).toBe("q8_0");
    expect(fromIniArgs[fromIniArgs.indexOf("-ctv") + 1]).toBe("q8_0");

    const optInMlockArgs = buildDirectArgs(
      { name: "m", model: "m.gguf", device: "HTP0", flags: {} },
      { "load-mode": "mmap" },
      { env: { HEXAGON_LOAD_MODE: "mlock" } },
    );
    expect(optInMlockArgs[optInMlockArgs.indexOf("-lm") + 1]).toBe("mlock");
  });
});

describe("serverEnv e resolveRuntimeTuningConfig", () => {
  it("ADSP_LIBRARY_PATH punta tassativamente alla directory runtime", () => {
    const env = serverEnv("C:/bin", { PATH: "C:/windows", TEMP: "C:/tmp" });
    expect(env.ADSP_LIBRARY_PATH).toBe("C:/bin");
    expect(env.GGML_HEXAGON_OPBATCH).toBe("512");
    expect(env.GGML_HEXAGON_VTCM_SIZE).toBe("8M");
    expect(env.PATH).toBe("C:/windows");
    expect(env.TEMP).toBe("C:/tmp");
  });

  it("sovrascrive un ADSP_LIBRARY_PATH esistente", () => {
    const env = serverEnv("C:/bin", { ADSP_LIBRARY_PATH: "C:/vecchio" });
    expect(env.ADSP_LIBRARY_PATH).toBe("C:/bin");
  });

  it("supporta htpOpBatch e htpVtcmSize via env HEXAGON_OPBATCH/HEXAGON_VTCM_SIZE e opzione tuning", () => {
    const fromEnv = serverEnv("C:/bin", {
      HEXAGON_OPBATCH: "1024",
      HEXAGON_VTCM_SIZE: "16m",
    });
    expect(fromEnv.GGML_HEXAGON_OPBATCH).toBe("1024");
    expect(fromEnv.GGML_HEXAGON_VTCM_SIZE).toBe("16M");

    const fromOpt = serverEnv(
      "C:/bin",
      { HEXAGON_OPBATCH: "1024", HEXAGON_VTCM_SIZE: "16M" },
      undefined,
      { htpOpBatch: 256, htpVtcmSize: "4M" },
    );
    expect(fromOpt.GGML_HEXAGON_OPBATCH).toBe("256");
    expect(fromOpt.GGML_HEXAGON_VTCM_SIZE).toBe("4M");
  });

  it("valida i valori ammessi in resolveRuntimeTuningConfig", () => {
    expect(() =>
      resolveRuntimeTuningConfig({ loadMode: "invalid" as never }),
    ).toThrow(/loadMode/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_LOAD_MODE: "pin" }),
    ).toThrow(/HEXAGON_LOAD_MODE/);
    expect(() =>
      resolveRuntimeTuningConfig({ threads: 0 }),
    ).toThrow(/threads/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_THREADS: "abc" }),
    ).toThrow(/HEXAGON_THREADS/);
    expect(() =>
      resolveRuntimeTuningConfig({ cacheRam: -2 }),
    ).toThrow(/cacheRam/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_CACHE_RAM: "abc" }),
    ).toThrow(/HEXAGON_CACHE_RAM/);
    expect(resolveRuntimeTuningConfig({ cacheRam: 0 }).cacheRam).toBe(0);
    expect(resolveRuntimeTuningConfig(undefined, { HEXAGON_CACHE_RAM: "-1" }).cacheRam).toBe(-1);
    expect(() =>
      resolveRuntimeTuningConfig({ cacheTypeK: "bf16" as never }),
    ).toThrow(/cacheTypeK/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_KV_CACHE_TYPE: "fp8" }),
    ).toThrow(/HEXAGON_KV_CACHE_TYPE/);
    expect(() =>
      resolveRuntimeTuningConfig({ htpOpBatch: -1 }),
    ).toThrow(/htpOpBatch/);
    expect(() =>
      resolveRuntimeTuningConfig({ htpVtcmSize: "0M" }),
    ).toThrow(/htpVtcmSize/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_VTCM_SIZE: "bad" }),
    ).toThrow(/HEXAGON_VTCM_SIZE/);
    expect(() =>
      resolveRuntimeTuningConfig({ cpuRange: "17-6" }),
    ).toThrow(/cpuRange/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_CPU_RANGE: "invalid" }),
    ).toThrow(/HEXAGON_CPU_RANGE/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_CPU_STRICT: "maybe" }),
    ).toThrow(/HEXAGON_CPU_STRICT/);
    expect(() =>
      resolveRuntimeTuningConfig(undefined, { HEXAGON_HEAVY_MOE_POLICY: "turbo" }),
    ).toThrow(/HEXAGON_HEAVY_MOE_POLICY/);
    expect(
      resolveRuntimeTuningConfig(undefined, { HEXAGON_QWEN4_MODE: "b1" }).heavyMoePolicy,
    ).toBe("efficiency");
    expect(
      resolveRuntimeTuningConfig(undefined, { HEXAGON_HEAVY_MOE_POLICY: "l08" }).heavyMoePolicy,
    ).toBe("balanced");
    expect(resolveRuntimeTuningConfig().htpOpBatch).toBe(512);
    expect(resolveRuntimeTuningConfig().heavyMoePolicy).toBe("efficiency");
    expect(
      resolveRuntimeTuningConfig(undefined, {
        HEXAGON_KV_CACHE_TYPE: "q8_0",
        HEXAGON_KV_CACHE_TYPE_K: "q4_0",
      }),
    ).toMatchObject({ cacheTypeK: "q4_0", cacheTypeV: "q8_0" });
    expect(resolveRuntimeTuningConfig({ threads: 16 }).cpuRange).toBeUndefined();
    expect(
      resolveRuntimeTuningConfig(
        { threads: 12, threadsBatch: 12 },
        { HEXAGON_LOAD_MODE: "   ", HEXAGON_OPBATCH: "256", HEXAGON_VTCM_SIZE: "16M", HEXAGON_CPU_RANGE: "6-17", HEXAGON_CPU_STRICT: "0" },
      ),
    ).toMatchObject({ htpOpBatch: 256, htpVtcmSize: "16M", cpuRange: "6-17", cpuStrict: false });
  });

  it("supporta cpuRange/cpuStrict e n-gpu-layers per modello in INI e buildDirectArgs", () => {
    const argsPin = buildDirectArgs(
      { name: "q", model: "q.gguf", device: "HTP0,GPUOpenCL", nGpuLayers: 8, flags: {} },
      { "cpu-range": "2-9", "cpu-strict": "0" },
    );
    expect(argsPin[argsPin.indexOf("-ngl") + 1]).toBe("8");
    expect(argsPin[argsPin.indexOf("-Cr") + 1]).toBe("2-9");
    expect(argsPin[argsPin.indexOf("-Crb") + 1]).toBe("2-9");
    expect(argsPin[argsPin.indexOf("--cpu-strict") + 1]).toBe("0");
    expect(argsPin[argsPin.indexOf("--cpu-strict-batch") + 1]).toBe("0");

    const argsDisabled = buildDirectArgs(
      { name: "cpu-q", model: "q.gguf", device: "none", flags: {} },
      {},
      { env: { HEXAGON_CPU_RANGE: "none" } },
    );
    expect(argsDisabled[argsDisabled.indexOf("-ngl") + 1]).toBe("0");
    expect(argsDisabled).not.toContain("-Cr");
    expect(argsDisabled).not.toContain("--cpu-strict");

    const parsed = parseModelsIni(`
[qwen4]
model = C:/m/qwen4.gguf
device = HTP0
n-gpu-layers = 16
`);
    expect(parsed.models["qwen4"].nGpuLayers).toBe(16);
  });

  it("detectDefaultPrimeCpuRange rileva 6-17 solo su ARM64 con 18+ core", () => {
    const originalArch = Object.getOwnPropertyDescriptor(process, "arch");
    const cpusSpy = vi.spyOn(os, "cpus");
    const fakeCpu = {} as os.CpuInfo;
    try {
      Object.defineProperty(process, "arch", { value: "arm64", configurable: true });
      cpusSpy.mockReturnValue(Array.from({ length: 18 }, () => fakeCpu));
      expect(detectDefaultPrimeCpuRange()).toBe("6-17");

      cpusSpy.mockReturnValue(Array.from({ length: 8 }, () => fakeCpu));
      expect(detectDefaultPrimeCpuRange()).toBeUndefined();

      Object.defineProperty(process, "arch", { value: "x64", configurable: true });
      cpusSpy.mockReturnValue(Array.from({ length: 18 }, () => fakeCpu));
      expect(detectDefaultPrimeCpuRange()).toBeUndefined();
    } finally {
      cpusSpy.mockRestore();
      if (originalArch) {
        Object.defineProperty(process, "arch", originalArch);
      }
    }
  });
});

describe("isServerActive", () => {
  it("risposta HTTP (anche 503 in warm-up): processo in ascolto", async () => {
    const { fn: fetch } = recordingFetch(() => fakeResponse(503));
    expect(await isServerActive({ fetch })).toBe(true);
  });

  it("connessione rifiutata: server non attivo", async () => {
    const { fn: fetch } = recordingFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    expect(await isServerActive({ fetch })).toBe(false);
  });

  it("timeout della sonda: nessun blocco indefinito", async () => {
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    );
    expect(await isServerActive({ fetch, timeoutMs: 20 })).toBe(false);
  });

  it("usa host e porta override", async () => {
    const { fn: fetch, calls } = recordingFetch(() => fakeResponse(200));
    await isServerActive({ fetch, host: "127.0.0.2", port: 19999 });
    expect(calls[0].url).toBe("http://127.0.0.2:19999/health");
  });
});

describe("ensureServer", () => {
  const base = {
    runtimeDir: "C:/bin",
    serverExe: "C:/bin/llama-server.exe",
    iniPath: "C:/repo/hexagon-models.ini",
    modelsDir: "C:/models",
  };

  it("server gia' attivo e identificato: isolamento, nessuna spawn", async () => {
    const { fn: fetch } = recordingFetch((call) => routerResponse(call.url));
    const { fn: spawn, calls } = recordingSpawn();
    const result = await ensureServer({ ...base, fetch, spawn });
    expect(result.started).toBe(false);
    expect(result.pid).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("processo estraneo sulla porta: avvio rifiutato, nessuna interferenza", async () => {
    const { fn: fetch } = recordingFetch(() => fakeResponse(200, { hello: "world" }));
    const { fn: spawn, calls } = recordingSpawn();
    await expect(ensureServer({ ...base, fetch, spawn })).rejects.toThrow(
      /non identificato come llama-server/,
    );
    expect(calls).toHaveLength(0);
  });

  it("server assente: avvio con ADSP_LIBRARY_PATH e argomenti router", async () => {
    const { fn: fetch } = recordingFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const { fn: spawn, calls } = recordingSpawn(1234);
    const result = await ensureServer({ ...base, fetch, spawn });
    expect(result.started).toBe(true);
    expect(result.pid).toBe(1234);
    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call.command).toBe(base.serverExe);
    expect(call.options?.cwd).toBe(base.runtimeDir);
    expect(call.options?.detached).toBe(true);
    expect(call.options?.env?.ADSP_LIBRARY_PATH).toBe(base.runtimeDir);
    expect(call.args[call.args.indexOf("--port") + 1]).toBe("18803");
    expect(call.args[call.args.indexOf("--models-preset") + 1]).toBe(base.iniPath);
  });

  it("pid undefined dal subsystem: started comunque true", async () => {
    const { fn: fetch } = recordingFetch(() => {
      throw new Error("down");
    });
    const { fn: spawn } = recordingSpawn(undefined);
    const result = await ensureServer({ ...base, fetch, spawn });
    expect(result.started).toBe(true);
    expect(result.pid).toBeUndefined();
  });
});

describe("defaultPaths e resolveIniPath", () => {
  it("percorsi standard Windows ARM64 con fallback scrivibile su AppData\\Hexagon\\hexagon-models.ini", () => {
    const paths = defaultPaths("C:/repo", "C:/Users/test", "C:/Users/test/AppData/Local");
    expect(paths.binPath).toBe("C:\\Users\\test\\llama-cpp\\llama-bin-win-cpu-arm64");
    expect(paths.geniexDir).toBe("C:\\Users\\test\\AppData\\Local\\GenieX CLI");
    expect(paths.geniexExe).toContain("geniex.exe");
    expect(paths.serverExe).toContain("llama-server.exe");
    expect(paths.modelsDir).toBe("C:\\Users\\test\\.cache\\geniex\\models");
    expect(paths.iniPath).toBe("C:\\Users\\test\\AppData\\Local\\Hexagon\\hexagon-models.ini");
  });

  it("override ini da workspace se presente", () => {
    const exists = vi.fn((p: string) => p.includes("custom-ws"));
    const paths = defaultPaths("C:/custom-ws", "C:/Users/test", "C:/Users/test/AppData/Local", exists);
    expect(paths.iniPath).toBe("C:\\custom-ws\\hexagon-models.ini");
  });

  it("override ini da AppData se assente nel workspace", () => {
    const exists = vi.fn((p: string) => p.includes("AppData") && p.includes("Hexagon"));
    const paths = defaultPaths("C:/empty-ws", "C:/Users/test", "C:/Users/test/AppData/Local", exists);
    expect(paths.iniPath).toBe("C:\\Users\\test\\AppData\\Local\\Hexagon\\hexagon-models.ini");
  });

  it("resolveIniPath: fallback scrivibile (mai BUNDLED_INI_PATH), readOnly usa bundled se esiste", () => {
    expect(
      resolveIniPath({
        workspaceDir: "C:/none",
        localAppData: "C:/Users/test/AppData/Local",
        exists: () => false,
      }),
    ).toBe("C:\\Users\\test\\AppData\\Local\\Hexagon\\hexagon-models.ini");
    expect(
      resolveIniPath({
        workspaceDir: "C:/none",
        localAppData: "C:/Users/test/AppData/Local",
        exists: (p) => p === BUNDLED_INI_PATH,
        readOnly: true,
      }),
    ).toBe(BUNDLED_INI_PATH);
  });

  it("default da homedir/LOCALAPPDATA reali", () => {
    const paths = defaultPaths("C:/repo");
    expect(paths.workspaceDir).toBe("C:/repo");
    expect(paths.binPath).toContain("llama-bin-win-cpu-arm64");
    expect(paths.geniexDir).toContain("GenieX CLI");
  });

  it("LOCALAPPDATA assente: fallback su AppData/Local sotto homedir", () => {
    const saved = process.env.LOCALAPPDATA;
    delete process.env.LOCALAPPDATA;
    try {
      const paths = defaultPaths("C:/repo", "C:/Users/test");
      expect(paths.geniexDir).toBe(
        "C:\\Users\\test\\AppData\\Local\\GenieX CLI",
      );
    } finally {
      if (saved !== undefined) process.env.LOCALAPPDATA = saved;
    }
  });

  it("costanti router", () => {
    expect(ROUTER_PORT).toBe(18803);
    expect(ROUTER_HOST).toBe("127.0.0.1");
  });
});

describe("probeRouter: verifica d'identita'", () => {
  it("shape OpenAI di /v1/models: identificato", async () => {
    const { fn: fetch, calls } = recordingFetch((call) =>
      call.url.endsWith("/v1/models")
        ? fakeResponse(200, { object: "list", data: [{ id: "m" }] })
        : fakeResponse(503),
    );
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: true });
    expect(calls).toHaveLength(1);
  });

  it("data array senza object: identificato", async () => {
    const { fn: fetch } = recordingFetch(() => fakeResponse(200, { data: [] }));
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: true });
  });

  it("/v1/models non-ok ma /health con status: identificato via fallback", async () => {
    const { fn: fetch, calls } = recordingFetch((call) =>
      call.url.endsWith("/health")
        ? fakeResponse(503, { status: "loading model" })
        : fakeResponse(503),
    );
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: true });
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:18803/v1/models",
      "http://127.0.0.1:18803/health",
    ]);
  });

  it("risposte senza shape llama-server: in ascolto ma non identificato", async () => {
    const { fn: fetch } = recordingFetch(() => fakeResponse(200, { hello: "world" }));
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: false });
  });

  it("json non valido su /health: non identificato", async () => {
    const { fn: fetch } = recordingFetch((call) =>
      call.url.endsWith("/health")
        ? { status: 200, ok: true, json: async () => { throw new Error("bad json"); }, text: async () => "" }
        : fakeResponse(404),
    );
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: false });
  });

  it("nessuna risposta: porta libera", async () => {
    const { fn: fetch } = recordingFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    expect(await probeRouter({ fetch })).toEqual({ listening: false, identified: false });
  });

  it("/v1/models muto ma /health vivo: listening preservato", async () => {
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url.endsWith("/v1/models")) throw new Error("ECONNRESET");
      return fakeResponse(200, { status: "ok" });
    });
    expect(await probeRouter({ fetch })).toEqual({ listening: true, identified: true });
  });

  it("timeout della sonda: nessun blocco indefinito", async () => {
    const fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<never>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    expect(await probeRouter({ fetch, timeoutMs: 20 })).toEqual({
      listening: false,
      identified: false,
    });
  });
});

describe("parseJsonPayload", () => {
  it("JSON puro", () => {
    expect(parseJsonPayload('{"a":1}')).toEqual({ a: 1 });
  });

  it("JSON multi-riga con diagnostica prima e dopo", () => {
    const stdout = 'WARNING: avviso\n{\n  "mode": "Router",\n  "ini_content": "x"\n}\nfine';
    expect(parseJsonPayload(stdout)).toEqual({ mode: "Router", ini_content: "x" });
  });

  it("output vuoto o senza graffe: errore", () => {
    expect(() => parseJsonPayload("   ")).toThrow(/output vuoto/);
    expect(() => parseJsonPayload("testo libero")).toThrow(/payload JSON non trovato/);
  });
});

describe("ensureModelsIni: zero-setup INI in TypeScript", () => {
  const base = {
    iniPath: "C:/repo/hexagon-models.ini",
    workspaceDir: "C:/repo",
    modelsDir: "C:/models",
  };

  it("INI presente: nessuna generazione", async () => {
    const { fn: exec, calls } = recordingExec(() => okExec());
    const { fn: writeFile, calls: writes } = recordingWriteFile();
    const result = await ensureModelsIni({
      ...base,
      exec,
      exists: async () => true,
      writeFile,
    });
    expect(result).toEqual({ generated: false, modelCount: 0 });
    expect(calls).toHaveLength(0);
    expect(writes).toHaveLength(0);
  });

  it("INI assente: genera hexagon-models.ini interamente in TS senza cercare launch-hexagon.ps1 o inspect-gguf.ps1", async () => {
    const { fn: exec, calls } = recordingExec(() => okExec(""));
    const parseGguf = vi.fn(async () => ({
      architecture: "qwen35",
      model_name: "Model Dense 9B",
      context_length: 32768,
      embedding_length: 4096,
      block_count: 32,
      head_count: 16,
      head_count_kv: 4,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 5_482_832_768,
      size_gb: 5.11,
      quant_name: "Q4_0",
      is_moe: false,
    }));
    const { fn: writeFile, calls: writes } = recordingWriteFile();
    const mkdir = vi.fn(async () => { });
    const result = await ensureModelsIni({
      ...base,
      exec,
      parseGguf,
      exists: async (p) => p === base.modelsDir,
      listDir: async () => ["Model-Dense-9B-Q4_0.gguf", "mmproj-Model-Dense-9B-f16.gguf"],
      writeFile,
      mkdir,
    });
    expect(result).toEqual({ generated: true, modelCount: 1 });
    expect(mkdir).toHaveBeenCalledWith(dirname(base.iniPath));
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe(base.iniPath);
    expect(writes[0].content).toContain("[Model-Dense-9B-Q4_0]");
    expect(writes[0].content).toContain("ctx-size = 32768");
    expect(writes[0].content).toContain("mmproj = ");
    expect(calls).toHaveLength(0);
    expect(parseGguf).toHaveBeenCalledTimes(1);
  });

  it("cache modelli vuota o assente: errore descrittivo", async () => {
    const { fn: exec } = recordingExec(() => okExec());
    const { fn: writeFile } = recordingWriteFile();
    await expect(
      ensureModelsIni({
        ...base,
        exec,
        exists: async () => false,
        listDir: async () => [],
        writeFile,
      }),
    ).rejects.toThrow(/Nessun modello GGUF valido/);
  });

  it("supporta skipInspection: true senza eseguire inspect-gguf.ps1", async () => {
    const { fn: exec, calls } = recordingExec(() => okExec());
    const { fn: writeFile, calls: writes } = recordingWriteFile();
    const result = await ensureModelsIni({
      iniPath: "C:/repo/hexagon-models.ini",
      workspaceDir: "C:/repo",
      modelsDir: "C:/models",
      skipInspection: true,
      exec,
      exists: async (p) => p !== "C:/repo/hexagon-models.ini",
      listDir: async () => ["m1.gguf", "m2.gguf"],
      writeFile,
    });
    expect(result).toEqual({ generated: true, modelCount: 2 });
    expect(calls).toHaveLength(0);
    expect(writes[0].content).toContain("[m1]");
    expect(writes[0].content).toContain("[m2]");
  });

  it("scrive davvero su filesystem reale creando la directory parent se assente", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "hexagon-ini-"));
    try {
      const modelsDir = join(tempRoot, "models");
      const iniPath = join(tempRoot, "nested", "dir", "hexagon-models.ini");
      const { mkdirSync } = await import("node:fs");
      const { nodeExists, nodeWriteFile } = await import("../src/os.js");
      mkdirSync(modelsDir, { recursive: true });
      writeFileSync(join(modelsDir, "real-model.gguf"), "GGUF", "utf-8");

      const res = await ensureModelsIni({
        iniPath,
        workspaceDir: tempRoot,
        modelsDir,
        skipInspection: true,
        exec: recordingExec(() => okExec()).fn,
        exists: nodeExists,
        writeFile: nodeWriteFile,
      });
      expect(res).toEqual({ generated: true, modelCount: 1 });
      expect(readFileSync(iniPath, "utf-8")).toContain("[real-model]");
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("getLoadedModels e reloadServerIfStale", () => {
  it("getLoadedModels restituisce gli id da /v1/models", async () => {
    const { fn: fetch } = recordingFetch((call) =>
      call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }, { id: "model-b" }] })
        : fakeResponse(503),
    );
    const models = await getLoadedModels({ fetch });
    expect(models).toEqual(["model-a", "model-b"]);
  });

  it("stopServer scoped: uccide solo PID di Router gestiti verificati e ignora Direct-mode o altre istanze", async () => {
    const procs = [
      {
        ProcessId: 1001,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --jinja --agent -lv 3 --models-dir C:/models --models-preset C:/models/hexagon-models.ini --models-max 2',
      },
      {
        ProcessId: 2002,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18804 -m C:/models/x.gguf --alias x',
      },
      {
        ProcessId: 3003,
        ParentProcessId: 1,
        ExecutablePath: "D:/other/llama-server.exe",
        CommandLine:
          '"D:/other/llama-server.exe" --host 127.0.0.1 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini',
      },
    ];
    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell") return okExec(JSON.stringify(procs));
      return okExec("");
    });
    const success = await stopServer({
      exec,
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
      port: 18803,
      platform: "win32",
    });
    expect(success).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1].command).toBe("taskkill");
    expect(calls[1].args).toEqual(["/F", "/T", "/PID", "1001"]);
    expect(calls[1].args).not.toContain("/IM");
    expect(calls[1].args).not.toContain("2002");
    expect(calls[1].args).not.toContain("3003");
  });

  it("stopServer su Unix uccide radice e discendenti via kill -TERM e gestisce tokenize/parseProcessListPayload", async () => {
    expect(tokenizeCommandLine(`"C:\\My App\\llama-server.exe" --port=18803 'arg 2'`)).toEqual([
      "C:\\My App\\llama-server.exe",
      "--port=18803",
      "arg 2",
    ]);
    expect(
      parseProcessListPayload(
        '{"ProcessId":10,"ParentProcessId":1,"ExecutablePath":"/bin/llama-server","CommandLine":"/bin/llama-server --port=18803 --models-preset=/i.ini"}',
      ),
    ).toHaveLength(1);
    expect(parseProcessListPayload("{broken")).toEqual([]);

    const psText = [
      "  101     1 /bin/llama-server --host 127.0.0.1 --port 18803 --models-dir /m --models-preset /i.ini",
      "  102   101 /bin/llama-server --worker 1",
      "  202     1 /bin/other-proc --port 18803",
    ].join("\n");
    const { fn: exec, calls } = recordingExec((call) =>
      call.command === "ps" ? okExec(psText) : okExec(""),
    );
    const stopped = await stopServer({
      exec,
      serverExe: "/bin/llama-server",
      iniPath: "/i.ini",
      modelsDir: "/m",
      port: 18803,
      platform: "linux",
    });
    expect(stopped).toBe(true);
    expect(calls[1].command).toBe("kill");
    expect(calls[1].args).toEqual(["-TERM", "101", "102"]);
  });

  it("isManagedRouterProcess e findManagedRouterProcesses filtrano rigorosamente ExecutablePath e argomenti Router", () => {
    const valid = {
      pid: 55,
      executablePath: "C:/bin/llama-server.exe",
      commandLine:
        '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini',
    };
    const scope = {
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
      port: 18803,
      host: "127.0.0.1",
    };
    expect(isManagedRouterProcess(valid, scope)).toBe(true);
    expect(
      isManagedRouterProcess(
        {
          ...valid,
          commandLine:
            '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-preset C:/models/hexagon-models.ini',
        },
        scope,
      ),
    ).toBe(true);
    expect(isManagedRouterProcess({ ...valid, pid: 0 }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: "" }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, executablePath: undefined }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" -m x.gguf --port 18803 --models-preset C:/models/hexagon-models.ini' }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" --port 18803 --models-dir C:/models' }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" --port 18803 --models-dir C:/models --models-preset C:/other.ini' }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" --port 19999 --models-dir C:/models --models-preset C:/models/hexagon-models.ini' }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" --port 18803 --models-dir C:/other --models-preset C:/models/hexagon-models.ini' }, scope)).toBe(false);
    expect(isManagedRouterProcess({ ...valid, commandLine: '"C:/bin/llama-server.exe" --host 0.0.0.0 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini' }, scope)).toBe(false);
    expect(findManagedRouterProcesses([valid, { pid: 9, executablePath: "x", commandLine: "other --port 18803 --models-preset C:/models/hexagon-models.ini" }], {})).toHaveLength(1);
  });

  it("reloadServerIfStale: non riavvia se tutti i modelli configurati sono già caricati", async () => {
    const iniContent = `[model-a]
model = C:/models/model-a.gguf
device = HTP0
`;
    const { fn: fetch } = recordingFetch((call) =>
      call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }] })
        : fakeResponse(200, { status: "ok" }),
    );
    const { fn: spawn, calls: spawnCalls } = recordingSpawn();
    const { fn: exec, calls: execCalls } = recordingExec(() => okExec(""));

    const result = await reloadServerIfStale({
      fetch,
      spawn,
      exec,
      readFile: async () => iniContent,
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
    });

    expect(result.reloaded).toBe(false);
    expect(result.missingModels).toHaveLength(0);
    expect(execCalls).toHaveLength(0);
    expect(spawnCalls).toHaveLength(0);
  });

  it("reloadServerIfStale: riavvia il server Router gestito quando rileva modelli mancanti", async () => {
    const iniContent = `[model-a]
model = C:/models/model-a.gguf
device = HTP0

[Model-Compact-2B-Mini-Q4_K_M]
model = C:/models/Model-Compact-2B-Mini-Q4_K_M.gguf
device = HTP0,GPUOpenCL
`;
    const routerProc = [
      {
        ProcessId: 4321,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini',
      },
    ];
    let killed = false;
    const { fn: fetch } = recordingFetch((call) => {
      if (killed) {
        throw new Error("ECONNREFUSED");
      }
      return call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }] })
        : fakeResponse(200, { status: "ok" });
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(9999);
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "powershell" || call.command === "ps") {
        return okExec(JSON.stringify(routerProc));
      }
      killed = true;
      return okExec("");
    });

    const result = await reloadServerIfStale({
      fetch,
      spawn,
      exec,
      readFile: async () => iniContent,
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
    });

    expect(result.reloaded).toBe(true);
    expect(result.missingModels).toEqual(["Model-Compact-2B-Mini-Q4_K_M"]);
    expect(execCalls).toHaveLength(2);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command).toContain("llama-server.exe");
  });

  it("reloadServerIfStale: NON riavvia un server Direct-mode o non gestito sulla porta router", async () => {
    const iniContent = `[model-a]
model = C:/models/model-a.gguf
device = HTP0
[model-b]
model = C:/models/model-b.gguf
device = HTP0
`;
    const directProc = [
      {
        ProcessId: 777,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine: '"C:/bin/llama-server.exe" --port 18803 -m C:/models/model-a.gguf --alias model-a',
      },
    ];
    const { fn: fetch } = recordingFetch((call) =>
      call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }] })
        : fakeResponse(200, { status: "ok" }),
    );
    const { fn: spawn, calls: spawnCalls } = recordingSpawn();
    const { fn: exec, calls: execCalls } = recordingExec(() => okExec(JSON.stringify(directProc)));

    const result = await reloadServerIfStale({
      fetch,
      spawn,
      exec,
      readFile: async () => iniContent,
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
    });

    expect(result.reloaded).toBe(false);
    expect(result.reason).toContain("non riconosciuto come Router gestito");
    expect(execCalls).toHaveLength(1); // solo ispezione, nessuna kill
    expect(spawnCalls).toHaveLength(0);
  });

  it("reloadServerIfStale: riavvia il server Router gestito quando restano modelli rimossi dall'INI", async () => {
    const iniContent = `[model-a]
model = C:/models/model-a.gguf
device = HTP0
`;
    const routerProc = [
      {
        ProcessId: 4322,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini',
      },
    ];
    let killed = false;
    const { fn: fetch } = recordingFetch((call) => {
      if (killed) throw new Error("ECONNREFUSED");
      return call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }, { id: "removed-model" }] })
        : fakeResponse(200, { status: "ok" });
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(8888);
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "powershell" || call.command === "ps") {
        return okExec(JSON.stringify(routerProc));
      }
      killed = true;
      return okExec("");
    });

    const result = await reloadServerIfStale({
      fetch,
      spawn,
      exec,
      readFile: async () => iniContent,
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
    });

    expect(result.reloaded).toBe(true);
    expect(result.staleModels).toEqual(["removed-model"]);
    expect(execCalls).toHaveLength(2);
    expect(spawnCalls).toHaveLength(1);
  });

  it("restartServer: arresta Router gestito, riavvia, attende /health e legge /v1/models", async () => {
    const routerProc = [
      {
        ProcessId: 4323,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-dir C:/models --models-preset C:/models/hexagon-models.ini',
      },
    ];
    let killed = false;
    let spawned = false;
    const { fn: fetch } = recordingFetch((call) => {
      if (killed && !spawned) throw new Error("ECONNREFUSED");
      return call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "model-a" }] })
        : fakeResponse(200, { status: "ok" });
    });
    const { fn: spawn } = recordingSpawn(7777);
    const spawnWrapper: typeof spawn = (...args) => {
      spawned = true;
      return spawn(...args);
    };
    const { fn: exec } = recordingExec((call) => {
      if (call.command === "powershell" || call.command === "ps") {
        return okExec(JSON.stringify(routerProc));
      }
      killed = true;
      return okExec("");
    });

    const result = await restartServer({
      fetch,
      spawn: spawnWrapper,
      exec,
      sleep: async () => { },
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
    });

    expect(result.restarted).toBe(true);
    expect(result.stopped).toBe(true);
    expect(result.started).toBe(true);
    expect(result.pid).toBe(7777);
    expect(result.health.ready).toBe(true);
    expect(result.loadedModels).toEqual(["model-a"]);
  });

  it("gestisce stopServer fallito, getLoadedModels vuoto e reloadServerIfStale edge-case", async () => {
    expect(await stopServer({ exec: async () => ({ code: 1, stdout: "", stderr: "" }) })).toBe(false);
    expect(await stopServer({ exec: async () => { throw new Error("boom"); } })).toBe(false);
    expect(
      await stopServer({
        exec: async (cmd) =>
          cmd === "powershell" || cmd === "ps"
            ? okExec('[{"ProcessId":1,"ExecutablePath":"C:/bin/llama-server.exe","CommandLine":"llama-server --port 18803 --models-preset C:/i.ini"}]')
            : { code: 1, stdout: "", stderr: "denied" },
      }),
    ).toBe(false);

    expect(
      await getLoadedModels({
        fetch: async () => fakeResponse(500),
      }),
    ).toEqual([]);
    expect(
      await getLoadedModels({
        fetch: async () => {
          throw new Error("down");
        },
      }),
    ).toEqual([]);

    // Server spento -> reloadServerIfStale delega a ensureServer
    const downReload = await reloadServerIfStale({
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      spawn: recordingSpawn(42).fn,
      exec: recordingExec(() => okExec()).fn,
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      iniPath: "/virtual/hexagon-models.ini",
      modelsDir: "/virtual/models",
    });
    expect(downReload.reloaded).toBe(true);

    // readFile fallito
    const badRead = await reloadServerIfStale({
      fetch: recordingFetch((c) => routerResponse(c.url)).fn,
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec()).fn,
      readFile: async () => {
        throw new Error("EACCES");
      },
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      iniPath: "/virtual/hexagon-models.ini",
      modelsDir: "/virtual/models",
    });
    expect(badRead.reloaded).toBe(false);
    expect(badRead.reason).toContain("Impossibile leggere iniPath");

    // INI senza modelli
    const emptyIni = await reloadServerIfStale({
      fetch: recordingFetch((c) => routerResponse(c.url)).fn,
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec()).fn,
      readFile: async () => "[*]\nthreads = 12\n",
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      iniPath: "/virtual/hexagon-models.ini",
      modelsDir: "/virtual/models",
    });
    expect(emptyIni.reloaded).toBe(false);
    expect(emptyIni.reason).toContain("Nessun modello configurato");
  });

  it("defaultLogsDir, defaultServerLogPath e serverEnv impostano LLAMA_ARG_LOG_FILE", async () => {
    const {
      defaultLogsDir,
      defaultServerLogPath,
      ensureServer,
      serverEnv,
    } = await import("../src/process.js");
    const logsDir = defaultLogsDir("C:/Users/demo/AppData/Local");
    expect(logsDir).toContain("Hexagon");
    expect(defaultServerLogPath("C:/Users/demo/AppData/Local")).toContain("llama-server.log");

    const env = serverEnv("C:/bin", {}, "C:/logs/llama-server.log");
    expect(env.LLAMA_ARG_LOG_FILE).toBe("C:/logs/llama-server.log");
    expect(env.ADSP_LIBRARY_PATH).toBe("C:/bin");

    const { fn: spawn, calls: spawnCalls } = recordingSpawn(1234);
    const res = await ensureServer({
      fetch: async () => {
        throw new Error("offline");
      },
      spawn,
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      iniPath: "/virtual/ini/hexagon-models.ini",
      modelsDir: "/virtual/models",
      logFile: "",
    });
    expect(res.started).toBe(true);
    expect(spawnCalls[0].options?.env?.LLAMA_ARG_LOG_FILE).toBeUndefined();
  });

  it("restartServer passa host e port personalizzati a waitForHealth", async () => {
    const { restartServer } = await import("../src/process.js");
    const fetchedUrls: string[] = [];
    const res = await restartServer({
      exec: recordingExec(() => okExec("")).fn,
      fetch: async (url) => {
        fetchedUrls.push(String(url));
        if (fetchedUrls.length <= 2) throw new Error("offline");
        if (String(url).includes("/v1/models")) {
          return fakeResponse(200, { object: "list", data: [{ id: "m1" }] });
        }
        return fakeResponse(200, { status: "ok" });
      },
      spawn: recordingSpawn(4242).fn,
      sleep: async () => { },
      now: () => 1000,
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      iniPath: "/virtual/ini/hexagon-models.ini",
      modelsDir: "/virtual/models",
      host: "127.0.0.2",
      port: 19999,
      logFile: "/virtual/logs/server.log",
    });
    expect(res.health.ready).toBe(true);
    expect(fetchedUrls.some((u) => u === "http://127.0.0.2:19999/health")).toBe(true);
  });

  it("reloadServerIfStale con forceRestart riavvia il Router anche a cataloghi ID allineati", async () => {
    const iniContent = `[Model-Alpha-Q4_0]
model = C:/models/Model-Alpha-Q4_0.gguf
device = HTP0,GPUOpenCL
tensor-split = 95,5
`;
    const routerProc = [
      {
        ProcessId: 4321,
        ParentProcessId: 1,
        ExecutablePath: "C:/bin/llama-server.exe",
        CommandLine:
          '"C:/bin/llama-server.exe" --host 127.0.0.1 --port 18803 --models-preset C:/models/hexagon-models.ini --models-max 2',
      },
    ];
    let killed = false;
    const { fn: fetch } = recordingFetch((call) => {
      if (killed) throw new Error("ECONNREFUSED");
      return call.url.endsWith("/v1/models")
        ? fakeResponse(200, { data: [{ id: "Model-Alpha-Q4_0" }] })
        : fakeResponse(200, { status: "ok" });
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(8888);
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "powershell" || call.command === "ps") {
        return okExec(JSON.stringify(routerProc));
      }
      killed = true;
      return okExec("");
    });

    const result = await reloadServerIfStale({
      fetch,
      spawn,
      exec,
      readFile: async () => iniContent,
      sleep: async () => {},
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/models/hexagon-models.ini",
      modelsDir: "C:/models",
      platform: "win32",
      forceRestart: true,
    });

    expect(result.reloaded).toBe(true);
    expect(result.missingModels).toEqual([]);
    expect(result.staleModels).toEqual([]);
    expect(execCalls.some((c) => c.command === "taskkill")).toBe(true);
    expect(spawnCalls).toHaveLength(1);
  });
});

describe("unloadConflictingRouterModels (protezione doppio pesante / doppio HTP0)", () => {
  it("mantiene co-residente un small_model compatto GPUOpenCL e scarica modelli HTP0 o heavy in conflitto", async () => {
    const routerEntries = (states: Record<string, string>) => ({
      data: [
        {
          id: "Qwen4-35B-A3B-Uncensored-Q4_0",
          status: {
            value: states["Qwen4-35B-A3B-Uncensored-Q4_0"] ?? "unloaded",
            args: ["llama-server.exe", "--device", "HTP0,GPUOpenCL", "-ts", "95,5"],
          },
        },
        {
          id: "Qwen4-35B-A3B-Q4_0",
          status: {
            value: states["Qwen4-35B-A3B-Q4_0"] ?? "unloaded",
            args: ["llama-server.exe", "--device", "HTP0,GPUOpenCL", "-ts", "95,5"],
          },
        },
        {
          id: "MiniCPM5-2B-Q4_K_M",
          status: {
            value: states["MiniCPM5-2B-Q4_K_M"] ?? "unloaded",
            args: ["llama-server.exe", "--device", "GPUOpenCL"],
          },
        },
        {
          id: "Ornith-1.5-9B-Q4_0",
          status: {
            value: states["Ornith-1.5-9B-Q4_0"] ?? "unloaded",
            args: ["llama-server.exe", "--device", "HTP0"],
          },
        },
      ],
    });

    // 1. MiniCPM5 (GPUOpenCL) richiesto mentre Qwen4 (HTP0,GPUOpenCL) e' carico -> nessun unload
    const { fn: f1, calls: c1 } = recordingFetch(() =>
      fakeResponse(
        200,
        routerEntries({ "Qwen4-35B-A3B-Uncensored-Q4_0": "loaded" }),
      ),
    );
    expect(
      await unloadConflictingRouterModels({
        fetch: f1,
        targetModelId: "MiniCPM5-2B-Q4_K_M",
      }),
    ).toEqual([]);
    expect(c1.some((c) => c.url.endsWith("/models/unload"))).toBe(false);

    // 2. Qwen4 richiesto mentre Ornith (HTP0) e MiniCPM5 (GPUOpenCL) sono carichi -> scarica SOLO Ornith
    const { fn: f2, calls: c2 } = recordingFetch((call) =>
      call.url.endsWith("/models/unload")
        ? fakeResponse(200, { success: true })
        : fakeResponse(
            200,
            routerEntries({
              "MiniCPM5-2B-Q4_K_M": "loaded",
              "Ornith-1.5-9B-Q4_0": "loaded",
            }),
          ),
    );
    expect(
      await unloadConflictingRouterModels({
        fetch: f2,
        targetModelId: "Qwen4-35B-A3B-Uncensored-Q4_0",
      }),
    ).toEqual(["Ornith-1.5-9B-Q4_0"]);
    const unloadBodies = c2
      .filter((c) => c.url.endsWith("/models/unload"))
      .map((c) => JSON.parse(String(c.init?.body ?? "{}")).model);
    expect(unloadBodies).toEqual(["Ornith-1.5-9B-Q4_0"]);

    // 3. Secondo modello heavy Qwen4-Q4_0 richiesto mentre Qwen4-Uncensored e' carico -> scarica Uncensored
    const { fn: f3 } = recordingFetch((call) =>
      call.url.endsWith("/models/unload")
        ? fakeResponse(200, { success: true })
        : fakeResponse(
            200,
            routerEntries({ "Qwen4-35B-A3B-Uncensored-Q4_0": "loaded" }),
          ),
    );
    expect(
      await unloadConflictingRouterModels({
        fetch: f3,
        targetModelId: "Qwen4-35B-A3B-Q4_0",
      }),
    ).toEqual(["Qwen4-35B-A3B-Uncensored-Q4_0"]);
  });

  it("buildDirectArgs inoltra flag per-modello per Race-to-Idle e Quiet MTP", () => {
    const raceArgs = buildDirectArgs(
      {
        name: "Qwen4-35B-A3B-Uncensored-Q4_0",
        model: "C:\\models\\qwen4.gguf",
        device: "GPUOpenCL",
        ctxSize: 65536,
        flags: {
          "cache-type-k": "f16",
          "cache-type-v": "f16",
          "override-tensor": "^(per_layer_token_embd|token_embd)\\.weight$=CPU",
          "reasoning-budget": "0",
          "cache-prompt": "true",
        },
      },
      { "flash-attn": "on", fit: "off" },
    );
    expect(raceArgs).toContain("-ctk");
    expect(raceArgs).toContain("f16");
    expect(raceArgs).toContain("-ot");
    expect(raceArgs).toContain("^(per_layer_token_embd|token_embd)\\.weight$=CPU");
    expect(raceArgs).toContain("--reasoning-budget");
    expect(raceArgs).toContain("--cache-prompt");

    const quietArgs = buildDirectArgs(
      {
        name: "Qwen4-35B-A3B-Uncensored-Q4_0-Quiet",
        model: "C:\\models\\qwen4.gguf",
        device: "HTP0",
        ctxSize: 65536,
        flags: {
          "cache-type-k": "f16",
          "cache-type-v": "f16",
          "override-tensor": "^(per_layer_token_embd|token_embd)\\.weight$=CPU",
          "spec-type": "draft-mtp",
          "spec-draft-n-max": "2",
          "cache-prompt": "false",
          poll: "100",
        },
      },
      { "flash-attn": "on", fit: "off" },
    );
    expect(quietArgs).toContain("--spec-type");
    expect(quietArgs).toContain("draft-mtp");
    expect(quietArgs).toContain("--spec-draft-n-max");
    expect(quietArgs).toContain("2");
    expect(quietArgs).toContain("--no-cache-prompt");
    expect(quietArgs).toContain("--poll");
    expect(quietArgs).toContain("100");
  });
});
