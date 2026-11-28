import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCandidateProfiles,
  defaultRegistryPath,
  loadRegistry,
  matchesConfiguredProfile,
  qualifyModel,
  saveRegistry,
  selectWinningCandidate,
  type QualificationProfile,
} from "../src/qualify.js";
import type { DiscoveredModel, GgufMetadata } from "../src/discovery.js";
import { isBenchmarkActive } from "../src/benchmark.js";
import { okExec, recordingExec } from "./helpers.js";

const BENCH_REPORT = `# Benchmark & PMIC Energy Report
| Modello | Profilo | Test | Velocita' (t/s) | NPU (W) | GPU (W) | CPU (W) | RAM (W) | INFRA (W) | SoC Tot (W) | Sistema (W) |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| \`test.gguf\` | **HTP0** | \`pp512\` | **850.5** ± 2 | 14.5 | 0.5 | 3.0 | 2.0 | 1.0 | **21.0** | **28.0** |
| \`test.gguf\` | **HTP0** | \`tg128\` | **45.0** ± 1 | 14.0 | 0.5 | 3.0 | 2.0 | 1.0 | **20.5** | **27.5** |
`;

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("qualify.ts — loadRegistry e saveRegistry", () => {
  it("loadRegistry: ritorna record vuoto se il file non esiste o contiene JSON non oggetto", async () => {
    const readFile = vi.fn(async () => {
      throw new Error("File not found");
    });
    const reg = await loadRegistry("/virtual/registry.json", { readFile });
    expect(reg).toEqual({});

    expect(await loadRegistry("/v/null.json", { readFile: async () => "null" })).toEqual({});
    expect(await loadRegistry("/v/arr.json", { readFile: async () => "[]" })).toEqual({});
  });

  it("saveRegistry e loadRegistry: persistenza mockata con exists/mkdir", async () => {
    const storage = new Map<string, string>();
    const dirs = new Set<string>();
    const readFile = vi.fn(async (p: string) => storage.get(p) ?? "");
    const writeFile = vi.fn(async (p: string, c: string) => {
      storage.set(p, c);
    });
    const exists = vi.fn(async (p: string) => dirs.has(p));
    const mkdir = vi.fn(async (p: string) => {
      dirs.add(p);
    });

    const profile: QualificationProfile = {
      modelId: "test-model",
      status: "certified",
      device: "HTP0",
      contextWindow: 65536,
      timestamp: "2026-11-23T21:00:00Z",
    };

    const regPath = join("/virtual/sub", "registry.json");
    await saveRegistry({ "test-model": profile }, regPath, { writeFile, exists, mkdir });
    expect(mkdir).toHaveBeenCalledTimes(1);

    // Secondo salvataggio: directory gia' esistente, nessun mkdir
    await saveRegistry({ "test-model": profile }, regPath, { writeFile, exists, mkdir });
    expect(mkdir).toHaveBeenCalledTimes(1);

    // Salvataggio con writeFile custom e senza mkdir su directory assente: no-op sicuro
    await saveRegistry({ "test-model": profile }, join("/virtual/other", "registry.json"), {
      writeFile,
      exists: async () => false,
    });

    const loaded = await loadRegistry(regPath, { readFile });
    expect(loaded["test-model"].status).toBe("certified");
    expect(loaded["test-model"].contextWindow).toBe(65536);
  });

  it("saveRegistry e loadRegistry su filesystem reale isolato con mkdtempSync", async () => {
    const root = makeTempDir("hexagon-qualify-");
    const regPath = join(root, "nested", "models-registry.json");
    const profile: QualificationProfile = {
      modelId: "real-fs-model",
      status: "certified",
      device: "HTP0",
      contextWindow: 65536,
      timestamp: "2026-11-25T10:00:00Z",
    };

    await saveRegistry({ "real-fs-model": profile }, regPath);
    expect(existsSync(regPath)).toBe(true);
    expect(JSON.parse(readFileSync(regPath, "utf-8"))["real-fs-model"].status).toBe("certified");

    const loaded = await loadRegistry(regPath);
    expect(loaded["real-fs-model"].contextWindow).toBe(65536);

    const missing = await loadRegistry(join(root, "missing.json"));
    expect(missing).toEqual({});
  });

  it("defaultRegistryPath: sotto LocalAppData/Hexagon e fallback con stringa vuota", () => {
    const path = defaultRegistryPath("C:/Users/test/AppData/Local");
    expect(path).toContain("Hexagon");
    expect(path).toContain("models-registry.json");

    const emptyFallback = defaultRegistryPath("");
    expect(emptyFallback).toContain(join("AppData", "Local", "Hexagon", "models-registry.json"));

    const fallbackPath = defaultRegistryPath();
    expect(fallbackPath).toContain("models-registry.json");
  });
});

describe("qualifyModel", () => {
  const model: DiscoveredModel = {
    id: "test-model",
    fileName: "test-model.gguf",
    filePath: "/virtual/models/test-model.gguf",
    sizeGb: 5.0,
    status: "untested",
    device: "HTP0",
    contextWindow: 65536,
    strategy: "HTP0 dense",
  };

  it("qualifica con successo un modello estraendo metriche PMIC e throughput", async () => {
    const storage = new Map<string, string>();
    const { fn: exec } = recordingExec(() => okExec(""));
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith(".md")) return BENCH_REPORT;
      return storage.get(p) ?? "{}";
    });
    const writeFile = vi.fn(async (p: string, c: string) => {
      storage.set(p, c);
    });
    const exists = vi.fn(async () => true);
    const mkdir = vi.fn(async () => {});

    const result = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile,
      exists,
      mkdir,
      registryPath: "/virtual/registry.json",
    });

    expect(result.status).toBe("certified");
    expect(result.metrics?.prefillTokPerSec).toBe(850.5);
    expect(result.metrics?.genTokPerSec).toBe(45.0);
    expect(result.metrics?.npuWatts).toBe(14.5);
    expect(storage.get("/virtual/registry.json")).toContain("test-model");
  });

  it("rifiuta report vuoto senza righe valide marcandolo incompatible", async () => {
    const storage = new Map<string, string>();
    const { fn: exec } = recordingExec(() => okExec(""));
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith(".md")) return "";
      return storage.get(p) ?? "{}";
    });
    const writeFile = vi.fn(async (p: string, c: string) => {
      storage.set(p, c);
    });

    const result = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });

    expect(result.status).toBe("incompatible");
    expect(result.error).toContain("HTP0");
    expect(storage.get("/virtual/registry.json")).toContain("incompatible");
  });

  it("matchesConfiguredProfile e qualifyModel: passa -Device/-TensorSplit ed estrae esclusivamente il profilo configurato", async () => {
    expect(matchesConfiguredProfile("HTP0", "HTP0")).toBe(true);
    expect(matchesConfiguredProfile("HTP0 (100% NPU)", "HTP0")).toBe(true);
    expect(matchesConfiguredProfile("GPUOpenCL (100% GPU)", "HTP0")).toBe(false);
    expect(matchesConfiguredProfile("HTP0/GPUOpenCL (85/15)", "HTP0,GPUOpenCL", "85,15")).toBe(true);
    expect(matchesConfiguredProfile("HTP0/GPUOpenCL (85.00/15.00)", "HTP0,GPUOpenCL", "85,15")).toBe(true);
    expect(matchesConfiguredProfile("HTP0/GPUOpenCL (75/25)", "HTP0,GPUOpenCL", "85,15")).toBe(false);
    expect(matchesConfiguredProfile("HTP0/GPUOpenCL (75/25)", "HTP0,GPUOpenCL")).toBe(false);
    expect(matchesConfiguredProfile("HTP0/GPUOpenCL", "HTP0,GPUOpenCL")).toBe(true);
    expect(matchesConfiguredProfile("()", "HTP0")).toBe(false);

    const multiReport = `# Benchmark Report
| Modello | Profilo | Test | Velocita' (t/s) | NPU (W) | GPU (W) | CPU (W) | RAM (W) | INFRA (W) | SoC Tot (W) | Sistema (W) |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| \`flint.gguf\` | **HTP0 (100% NPU)** | \`pp512\` | **111.0** ± 1 | 10.0 | 0.1 | 2.0 | 1.0 | 1.0 | **14.1** | **18.0** |
| \`flint.gguf\` | **HTP0 (100% NPU)** | \`tg128\` | **12.0** ± 1 | 9.5 | 0.1 | 2.0 | 1.0 | 1.0 | **13.7** | **17.5** |
| \`flint.gguf\` | **HTP0/GPUOpenCL (75/25)** | \`pp512\` | **222.0** ± 1 | 11.0 | 4.0 | 2.0 | 1.0 | 1.0 | **19.0** | **23.0** |
| \`flint.gguf\` | **HTP0/GPUOpenCL (85/15)** | \`pp512\` | **540.5** ± 2 | 15.2 | 3.1 | 2.5 | 2.0 | 1.0 | **23.8** | **29.0** |
| \`flint.gguf\` | **HTP0/GPUOpenCL (85/15)** | \`tg128\` | **38.4** ± 1 | 14.8 | 3.0 | 2.5 | 2.0 | 1.0 | **23.3** | **28.5** |
`;
    const hybridModel: DiscoveredModel = {
      id: "flint",
      fileName: "flint.gguf",
      filePath: "/virtual/models/flint.gguf",
      sizeGb: 23.3,
      status: "untested",
      device: "HTP0,GPUOpenCL",
      tensorSplit: "85,15",
      contextWindow: 131_072,
      strategy: "MoE 85/15",
    };

    const storage = new Map<string, string>();
    const { fn: exec, calls } = recordingExec(() => okExec(""));
    const readFile = vi.fn(async (p: string) => (p.endsWith(".md") ? multiReport : storage.get(p) ?? "{}"));
    const writeFile = vi.fn(async (p: string, c: string) => {
      storage.set(p, c);
    });

    const result = await qualifyModel({
      model: hybridModel,
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });

    expect(calls[0].args).toContain("-Device");
    expect(calls[0].args[calls[0].args.indexOf("-Device") + 1]).toBe("HTP0,GPUOpenCL");
    expect(calls[0].args).toContain("-TensorSplit");
    expect(calls[0].args[calls[0].args.indexOf("-TensorSplit") + 1]).toBe("85,15");
    expect(result.status).toBe("certified");
    expect(result.metrics?.prefillTokPerSec).toBe(540.5);
    expect(result.metrics?.genTokPerSec).toBe(38.4);
    expect(result.metrics?.npuWatts).toBe(15.2);
    expect(result.metrics?.gpuWatts).toBe(3.1);
    expect(result.metrics?.socWatts).toBe(23.8);

    // Report contenente solo altro profilo -> incompatible, mai metriche sbagliate
    const wrongOnlyReport = `| Modello | Profilo | Test | Velocita' (t/s) |
| :--- | :--- | :---: | ---: |
| \`flint.gguf\` | **HTP0 (100% NPU)** | \`pp512\` | **111.0** |
| \`flint.gguf\` | **HTP0 (100% NPU)** | \`tg128\` | **12.0** |
`;
    const mismatchRes = await qualifyModel({
      model: hybridModel,
      workspaceDir: "/virtual/ws",
      exec,
      readFile: async (p) => (p.endsWith(".md") ? wrongOnlyReport : "{}"),
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });
    expect(mismatchRes.status).toBe("incompatible");
    expect(mismatchRes.tensorSplit).toBe("85,15");
    expect(mismatchRes.error).toContain("HTP0,GPUOpenCL (85,15)");

    // Report con sola riga tg128 e telemetria PMIC opzionale
    const tgOnlyReport = `| Modello | Profilo | Test | Velocita' (t/s) | NPU (W) | GPU (W) | CPU (W) | RAM (W) | INFRA (W) | SoC Tot (W) | Sistema (W) |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| \`test.gguf\` | **HTP0 (100% NPU)** | \`tg128\` | **42.5** ± 1 | 12.0 | 0.4 | 2.0 | 1.0 | 1.0 | **16.4** | **21.0** |
`;
    const tgOnlyRes = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec,
      readFile: async (p) => (p.endsWith(".md") ? tgOnlyReport : "{}"),
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });
    expect(tgOnlyRes.status).toBe("certified");
    expect(tgOnlyRes.metrics?.prefillTokPerSec).toBe(0);
    expect(tgOnlyRes.metrics?.genTokPerSec).toBe(42.5);
    expect(tgOnlyRes.metrics?.npuWatts).toBe(12.0);
    expect(tgOnlyRes.metrics?.gpuWatts).toBe(0.4);
    expect(tgOnlyRes.metrics?.socWatts).toBe(16.4);
  });

  it("registra incompatible con errore in caso di crash (Error e non-Error)", async () => {
    const storage = new Map<string, string>();
    const { fn: exec } = recordingExec(() => ({
      code: 1,
      stdout: "",
      stderr: "FastRPC Error 0xC0000005",
    }));
    const readFile = vi.fn(async (p: string) => storage.get(p) ?? "{}");
    const writeFile = vi.fn(async (p: string, c: string) => {
      storage.set(p, c);
    });

    const result = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });

    expect(result.status).toBe("incompatible");
    expect(result.error).toContain("0xC0000005");
    expect(storage.get("/virtual/registry.json")).toContain("incompatible");

    const nonErrExec = vi.fn(async () => {
      throw "string-failure";
    });
    const nonErrResult = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec: nonErrExec,
      readFile,
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });
    expect(nonErrResult.status).toBe("incompatible");
    expect(nonErrResult.error).toBe("string-failure");
  });

  it("propaga offload reale per-layer e htpWarmUpMs dal sidecar .telemetry.json", async () => {
    const storage = new Map<string, string>();
    const { fn: exec } = recordingExec(() => okExec(""));
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith(".md")) return BENCH_REPORT;
      if (p.endsWith(".telemetry.json")) {
        return JSON.stringify({
          results: [
            {
              model: "test.gguf",
              profile: "HTP0",
              test: "tg128",
              loadTimeMs: 1450,
              warmUpMs: 1480,
              offload: {
                layersOffloaded: 32,
                layersTotal: 32,
                offloadPercent: 100,
                layersByDevice: { HTP0: 32 },
                modelBuffersMiB: { HTP0: 4200 },
                kvBuffersMiB: { HTP0: 200 },
                computeBuffersMiB: { HTP0: 48 },
                cpuFallback: false,
                htpArch: "v81",
                dma64: true,
              },
            },
          ],
        });
      }
      return storage.get(p) ?? "{}";
    });
    const result = await qualifyModel({
      model,
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile: async (p, c) => {
        storage.set(p, c);
      },
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });

    expect(result.status).toBe("certified");
    expect(result.metrics?.prefillTokPerSec).toBe(850.5);
    expect(result.metrics?.genTokPerSec).toBe(45.0);
    expect(result.metrics?.layersOffloaded).toBe(32);
    expect(result.metrics?.layersTotal).toBe(32);
    expect(result.metrics?.offloadPercent).toBe(100);
    expect(result.metrics?.htpWarmUpMs).toBe(1480);
    expect(result.metrics?.loadTimeMs).toBe(1450);
    expect(result.metrics?.offload?.htpArch).toBe("v81");
  });

  it("qualifyModel passa il path relativo rispetto a modelsDir per modelli in sottodirectory", async () => {
    const subModel: DiscoveredModel = {
      id: "sub-model",
      fileName: "sub-model.gguf",
      filePath: "/virtual/models/org/repo/sub-model.gguf",
      sizeGb: 5.0,
      status: "untested",
      device: "HTP0",
      contextWindow: 65536,
      strategy: "HTP0 dense",
    };
    const { fn: exec, calls } = recordingExec(() => okExec(""));
    const result = await qualifyModel({
      model: subModel,
      workspaceDir: "/virtual/ws",
      modelsDir: "/virtual/models",
      exec,
      readFile: async (p) => (p.endsWith(".md") ? BENCH_REPORT.replace(/test-model\.gguf/g, "sub-model.gguf") : "{}"),
      writeFile: async () => {},
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
    });

    expect(result.status).toBe("certified");
    const modelsArg = calls[0].args[calls[0].args.indexOf("-Models") + 1] ?? "";
    expect(modelsArg.replace(/\\/g, "/")).toBe("org/repo/sub-model.gguf");
  });

  it("loadRegistry mantiene backward-compatibility con vecchi models-registry.json senza candidates", async () => {
    const legacyJson = JSON.stringify({
      "legacy-model": {
        modelId: "legacy-model",
        status: "certified",
        device: "HTP0,GPUOpenCL",
        tensorSplit: "75,25",
        contextWindow: 65536,
        metrics: { prefillTokPerSec: 400, genTokPerSec: 30, device: "HTP0,GPUOpenCL", tensorSplit: "75,25" },
        timestamp: "2026-11-20T00:00:00Z",
      },
    });
    const reg = await loadRegistry("/virtual/legacy.json", {
      readFile: async () => legacyJson,
    });
    expect(reg["legacy-model"].status).toBe("certified");
    expect(reg["legacy-model"].candidates).toBeUndefined();
    expect(reg["legacy-model"].tensorSplit).toBe("75,25");
  });
});

describe("buildCandidateProfiles — Invarianti di sicurezza e profili", () => {
  const baseMeta: GgufMetadata = {
    architecture: "qwen2",
    model_name: "Test",
    context_length: 65536,
    embedding_length: 4096,
    block_count: 32,
    head_count: 32,
    head_count_kv: 8,
    expert_count: 0,
    expert_used_count: 0,
    sliding_window: 0,
    file_type: 2,
    file_size_bytes: 5_000_000_000,
    size_gb: 5.0,
    quant_name: "Q4_0",
    is_moe: false,
  };

  function makeDiscovered(id: string, meta?: Partial<GgufMetadata>, overrides?: Partial<DiscoveredModel>): DiscoveredModel {
    const metadata = meta ? { ...baseMeta, ...meta } : undefined;
    return {
      id,
      fileName: `${id}.gguf`,
      filePath: `/virtual/models/${id}.gguf`,
      sizeGb: metadata?.size_gb ?? 5.0,
      status: "untested",
      device: "HTP0",
      contextWindow: 65536,
      strategy: "test",
      ...(metadata ? { metadata } : {}),
      ...overrides,
    };
  }

  it("rispetta invariante lfm2moe: solo HTP0 (sia <=13.5GB che >13.5GB)", () => {
    const light = buildCandidateProfiles(
      makeDiscovered("LFM2.5-24B", {
        architecture: "lfm2moe",
        is_moe: true,
        expert_count: 64,
        expert_used_count: 4,
        size_gb: 12.6,
      }),
    );
    expect(light).toHaveLength(1);
    expect(light[0].device).toBe("HTP0");
    expect(light[0].tensorSplit).toBeUndefined();

    const heavy = buildCandidateProfiles(
      makeDiscovered("LFM2.5-40B", {
        architecture: "lfm2moe",
        is_moe: true,
        expert_count: 64,
        expert_used_count: 4,
        size_gb: 22.0,
      }),
    );
    expect(heavy).toHaveLength(1);
    expect(heavy[0].device).toBe("HTP0");
  });

  it("rispetta invariante IQ-Quants diversi da IQ4_NL: solo GPUOpenCL; IQ4_NL ammesso ibrido", () => {
    const iq3 = buildCandidateProfiles(
      makeDiscovered("Model-IQ3_M", {
        file_type: 20,
        quant_name: "IQ-Quants",
        size_gb: 4.5,
      }),
    );
    expect(iq3).toHaveLength(1);
    expect(iq3[0].device).toBe("GPUOpenCL");
    expect(iq3[0].tensorSplit).toBeUndefined();

    const iq4nl = buildCandidateProfiles(
      makeDiscovered("Model-IQ4_NL", {
        file_type: 23,
        quant_name: "IQ4_NL",
        size_gb: 8.5,
      }),
    );
    expect(iq4nl.length).toBeGreaterThan(1);
    expect(iq4nl[0]).toMatchObject({ device: "HTP0,GPUOpenCL", tensorSplit: "75,25" });
  });

  it("rispetta invariante Dense K-Quants > 13.5 GB: solo HTP0", () => {
    const kqGiant = buildCandidateProfiles(
      makeDiscovered("Qwen-27B-Q4_K_M", {
        file_type: 15,
        quant_name: "K-Quants",
        size_gb: 15.4,
      }),
    );
    expect(kqGiant).toHaveLength(1);
    expect(kqGiant[0].device).toBe("HTP0");
  });

  it("genera profilo euristico primo + 1-2 alternative coerenti per dense e MoE standard", () => {
    const denseTiny = buildCandidateProfiles(makeDiscovered("Tiny-0.8B", { size_gb: 0.6 }));
    expect(denseTiny).toHaveLength(2);
    expect(denseTiny[0].device).toBe("HTP0");
    expect(denseTiny[1]).toMatchObject({ device: "HTP0,GPUOpenCL", tensorSplit: "75,25" });

    const denseMed = buildCandidateProfiles(makeDiscovered("Qwen-14B", { size_gb: 8.5 }));
    expect(denseMed.map((c) => `${c.device}${c.tensorSplit ? `:${c.tensorSplit}` : ""}`)).toEqual([
      "HTP0,GPUOpenCL:75,25",
      "HTP0",
      "HTP0,GPUOpenCL:50,50",
    ]);

    const denseGiantQ4 = buildCandidateProfiles(makeDiscovered("Qwen-27B-Q4_0", { size_gb: 15.2 }));
    expect(denseGiantQ4.map((c) => `${c.device}${c.tensorSplit ? `:${c.tensorSplit}` : ""}`)).toEqual([
      "HTP0,GPUOpenCL:50,50",
      "HTP0,GPUOpenCL:75,25",
      "HTP0",
    ]);

    const moeMed = buildCandidateProfiles(
      makeDiscovered("Qwen-MoE-14B", {
        architecture: "qwen2moe",
        is_moe: true,
        expert_count: 8,
        expert_used_count: 2,
        size_gb: 9.0,
      }),
    );
    expect(moeMed.map((c) => `${c.device}${c.tensorSplit ? `:${c.tensorSplit}` : ""}`)).toEqual([
      "HTP0,GPUOpenCL:80,20",
      "HTP0",
      "HTP0,GPUOpenCL:50,50",
    ]);

    const moeGiant = buildCandidateProfiles(
      makeDiscovered("Flint-K", {
        architecture: "flint",
        is_moe: true,
        expert_count: 64,
        expert_used_count: 6,
        file_type: 15,
        quant_name: "K-Quants",
        size_gb: 23.3,
      }),
    );
    expect(moeGiant.map((c) => `${c.device}${c.tensorSplit ? `:${c.tensorSplit}` : ""}`)).toEqual([
      "HTP0,GPUOpenCL:85,15",
      "HTP0,GPUOpenCL:75,25",
      "HTP0",
    ]);

    const noMeta = buildCandidateProfiles(
      makeDiscovered("NoMeta-Model", undefined, {
        device: "HTP0,GPUOpenCL",
        tensorSplit: "75,25",
        sizeGb: 8.5,
      }),
    );
    expect(noMeta).toHaveLength(3);
    expect(noMeta[0]).toMatchObject({ device: "HTP0,GPUOpenCL", tensorSplit: "75,25" });

    expect(
      buildCandidateProfiles(
        makeDiscovered("NoMeta-Lfm", undefined, { strategy: "lfm2moe", device: "HTP0" }),
      ),
    ).toHaveLength(1);
    expect(
      buildCandidateProfiles(
        makeDiscovered("NoMeta-IQ", undefined, { device: "GPUOpenCL", tensorSplit: undefined }),
      )[0].device,
    ).toBe("GPUOpenCL");
    expect(
      buildCandidateProfiles(
        makeDiscovered("NoMeta-GiantHTP", undefined, { device: "HTP0", sizeGb: 16.0 }),
      ),
    ).toHaveLength(1);
  });
});

describe("qualifyModel — autoTune empirico sequenziale", () => {
  const denseMediumMeta: GgufMetadata = {
    architecture: "qwen2",
    model_name: "Qwen 14B",
    context_length: 65536,
    embedding_length: 5120,
    block_count: 48,
    head_count: 40,
    head_count_kv: 8,
    expert_count: 0,
    expert_used_count: 0,
    sliding_window: 0,
    file_type: 2,
    file_size_bytes: 9_000_000_000,
    size_gb: 8.5,
    quant_name: "Q4_0",
    is_moe: false,
  };

  const denseMediumModel: DiscoveredModel = {
    id: "qwen-14b",
    fileName: "qwen-14b.gguf",
    filePath: "/virtual/models/qwen-14b.gguf",
    sizeGb: 8.5,
    status: "untested",
    device: "HTP0,GPUOpenCL",
    tensorSplit: "75,25",
    contextWindow: 65536,
    strategy: "Dense Medio 75/25",
    metadata: denseMediumMeta,
  };

  function buildReportForCandidate(
    device: string,
    tensorSplit: string | undefined,
    pp: number,
    tg: number,
  ): string {
    const label =
      device === "HTP0"
        ? "HTP0 (100% NPU)"
        : `${device.replace(",", "/")}${tensorSplit ? ` (${tensorSplit.replace(",", "/")})` : ""}`;
    return `| Modello | Profilo | Test | Velocita' (t/s) | NPU (W) | GPU (W) | CPU (W) | RAM (W) | INFRA (W) | SoC Tot (W) | Sistema (W) |
| :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| \`qwen-14b.gguf\` | **${label}** | \`pp512\` | **${pp}** ± 1 | 14.0 | 2.0 | 2.0 | 1.5 | 1.0 | **20.5** | **26.0** |
| \`qwen-14b.gguf\` | **${label}** | \`tg128\` | **${tg}** ± 1 | 13.5 | 2.0 | 2.0 | 1.5 | 1.0 | **20.0** | **25.5** |
`;
  }

  it("esegue candidati in sequenza e seleziona il vincitore secondo objective (balanced/decode/prefill)", async () => {
    const makeRunner = (objective: "balanced" | "decode" | "prefill") => {
      const storage = new Map<string, string>();
      const sequence: string[] = [];
      let lastReport = "";

      const exec = vi.fn(async (_cmd: string, args: string[]) => {
        // Durante esecuzione di runBenchmark il lock e' attivo, mai chiamate parallele
        expect(isBenchmarkActive()).toBe(true);
        const dev = args[args.indexOf("-Device") + 1] ?? "";
        const tsIdx = args.indexOf("-TensorSplit");
        const ts = tsIdx >= 0 ? args[tsIdx + 1] : undefined;
        sequence.push(ts ? `${dev}:${ts}` : dev);

        if (dev === "HTP0,GPUOpenCL" && ts === "75,25") {
          lastReport = buildReportForCandidate(dev, ts, 400, 32);
        } else if (dev === "HTP0") {
          lastReport = buildReportForCandidate(dev, ts, 900, 20);
        } else {
          lastReport = buildReportForCandidate(dev, ts, 550, 48);
        }
        return okExec("");
      });

      const readFile = vi.fn(async (p: string) => {
        if (p.endsWith(".md")) return lastReport;
        return storage.get(p) ?? "{}";
      });
      const writeFile = vi.fn(async (p: string, c: string) => {
        storage.set(p, c);
      });

      return { exec, readFile, writeFile, storage, sequence };
    };

    // balanced: 50,50 (pp=550, tg=48 -> 0.5*1 + 0.5*(550/900) = 0.805) batte HTP0 (0.5*(20/48) + 0.5*1 = 0.708)
    const runBal = makeRunner("balanced");
    const bal = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec: runBal.exec,
      readFile: runBal.readFile,
      writeFile: runBal.writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
      objective: "balanced",
    });
    expect(runBal.sequence).toEqual(["HTP0,GPUOpenCL:75,25", "HTP0", "HTP0,GPUOpenCL:50,50"]);
    expect(bal.status).toBe("certified");
    expect(bal.device).toBe("HTP0,GPUOpenCL");
    expect(bal.tensorSplit).toBe("50,50");
    expect(bal.objective).toBe("balanced");
    expect(bal.candidates).toHaveLength(3);
    expect(bal.candidates?.every((c) => c.status === "passed")).toBe(true);

    const savedReg = JSON.parse(runBal.storage.get("/virtual/registry.json")!);
    expect(savedReg["qwen-14b"].tensorSplit).toBe("50,50");
    expect(savedReg["qwen-14b"].candidates).toHaveLength(3);

    // decode: 50,50 (48 t/s) vince
    const runDec = makeRunner("decode");
    const dec = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec: runDec.exec,
      readFile: runDec.readFile,
      writeFile: runDec.writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
      objective: "decode",
    });
    expect(dec.device).toBe("HTP0,GPUOpenCL");
    expect(dec.tensorSplit).toBe("50,50");

    // prefill: HTP0 (900 t/s) vince e NON conserva tensorSplit vecchio del modello
    const runPre = makeRunner("prefill");
    const pre = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec: runPre.exec,
      readFile: runPre.readFile,
      writeFile: runPre.writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
      objective: "prefill",
    });
    expect(pre.device).toBe("HTP0");
    expect(pre.tensorSplit).toBeUndefined();
  });

  it("penalizza cpuFallback=true quando esiste un candidato con offload pieno", async () => {
    let lastReport = "";
    let lastTelemetry = "";
    const exec = vi.fn(async (_cmd: string, args: string[]) => {
      const dev = args[args.indexOf("-Device") + 1] ?? "";
      const tsIdx = args.indexOf("-TensorSplit");
      const ts = tsIdx >= 0 ? args[tsIdx + 1] : undefined;
      if (dev === "HTP0,GPUOpenCL" && ts === "75,25") {
        lastReport = buildReportForCandidate(dev, ts, 999, 80);
        lastTelemetry = JSON.stringify({
          results: [
            {
              model: "qwen-14b.gguf",
              profile: "HTP0/GPUOpenCL (75/25)",
              test: "tg128",
              offload: {
                layersOffloaded: 24,
                layersTotal: 48,
                offloadPercent: 50,
                layersByDevice: { HTP0: 24, CPU: 24 },
                modelBuffersMiB: {},
                kvBuffersMiB: {},
                computeBuffersMiB: {},
                cpuFallback: true,
              },
            },
          ],
        });
      } else {
        lastReport = buildReportForCandidate(dev, ts, 500, 35);
        lastTelemetry = JSON.stringify({
          results: [
            {
              model: "qwen-14b.gguf",
              profile: dev === "HTP0" ? "HTP0 (100% NPU)" : "HTP0/GPUOpenCL (50/50)",
              test: "tg128",
              offload: {
                layersOffloaded: 48,
                layersTotal: 48,
                offloadPercent: 100,
                layersByDevice: { HTP0: 48 },
                modelBuffersMiB: {},
                kvBuffersMiB: {},
                computeBuffersMiB: {},
                cpuFallback: false,
              },
            },
          ],
        });
      }
      return okExec("");
    });

    const res = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec,
      readFile: async (p) => (p.endsWith(".telemetry.json") ? lastTelemetry : p.endsWith(".md") ? lastReport : "{}"),
      writeFile: async () => {},
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
      objective: "decode",
    });
    expect(res.status).toBe("certified");
    expect(res.device).toBe("HTP0");
    expect(res.metrics?.offload?.cpuFallback).toBe(false);

    // Quando tutti i candidati hanno fallback CPU, vince offloadPercent piu' alto
    const fallbackWinner = selectWinningCandidate([
      {
        index: 0,
        candidate: { device: "HTP0", reason: "a" },
        metrics: {
          prefillTokPerSec: 400,
          genTokPerSec: 30,
          device: "HTP0",
          offload: {
            layersOffloaded: 20,
            layersTotal: 40,
            offloadPercent: 50,
            layersByDevice: {},
            modelBuffersMiB: {},
            kvBuffersMiB: {},
            computeBuffersMiB: {},
            cpuFallback: true,
          },
        },
      },
      {
        index: 1,
        candidate: { device: "HTP0,GPUOpenCL", tensorSplit: "50,50", reason: "b" },
        metrics: {
          prefillTokPerSec: 300,
          genTokPerSec: 25,
          device: "HTP0,GPUOpenCL",
          tensorSplit: "50,50",
          offload: {
            layersOffloaded: 36,
            layersTotal: 40,
            offloadPercent: 90,
            layersByDevice: {},
            modelBuffersMiB: {},
            kvBuffersMiB: {},
            computeBuffersMiB: {},
            cpuFallback: true,
          },
        },
      },
    ]);
    expect(fallbackWinner.candidate.device).toBe("HTP0,GPUOpenCL");
    expect(() => selectWinningCandidate([])).toThrow(/Nessun candidato/);
  });

  it("fallback parziale: se 1 candidato crasha e 1 riesce certifica il vincitore; se falliscono tutti marca incompatible", async () => {
    let lastReport = "";
    const storage = new Map<string, string>();
    const execPartial = vi.fn(async (_cmd: string, args: string[]) => {
      const dev = args[args.indexOf("-Device") + 1] ?? "";
      const tsIdx = args.indexOf("-TensorSplit");
      const ts = tsIdx >= 0 ? args[tsIdx + 1] : undefined;
      if (dev === "HTP0,GPUOpenCL" && ts === "75,25") {
        return { code: 1, stdout: "", stderr: "Crash OpenCL 75/25" };
      }
      if (dev === "HTP0,GPUOpenCL" && ts === "50,50") {
        return { code: 1, stdout: "", stderr: "Crash OpenCL 50/50" };
      }
      lastReport = buildReportForCandidate(dev, ts, 600, 28);
      return okExec("");
    });

    const partialRes = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec: execPartial,
      readFile: async (p) => (p.endsWith(".md") ? lastReport : storage.get(p) ?? "{}"),
      writeFile: async (p, c) => {
        storage.set(p, c);
      },
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
    });

    expect(partialRes.status).toBe("certified");
    expect(partialRes.device).toBe("HTP0");
    expect(partialRes.tensorSplit).toBeUndefined();
    expect(partialRes.candidates).toHaveLength(3);
    expect(partialRes.candidates?.map((c) => c.status)).toEqual(["failed", "passed", "failed"]);
    expect(partialRes.candidates?.[0].error).toContain("Crash OpenCL 75/25");

    // Falliscono tutti -> incompatible
    const execAllFail = vi.fn(async () => ({ code: 1, stdout: "", stderr: "OOM FastRPC" }));
    const allFailRes = await qualifyModel({
      model: denseMediumModel,
      workspaceDir: "/virtual/ws",
      exec: execAllFail,
      readFile: async (p) => storage.get(p) ?? "{}",
      writeFile: async (p, c) => {
        storage.set(p, c);
      },
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
    });
    expect(allFailRes.status).toBe("incompatible");
    expect(allFailRes.candidates).toHaveLength(3);
    expect(allFailRes.candidates?.every((c) => c.status === "failed")).toBe(true);
    expect(allFailRes.error).toContain("OOM FastRPC");
  });
});
