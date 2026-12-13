import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  applySmallModelGpuRouting,
  calculateOptimalConfig,
  formatIniHeader,
  generateModelsIni,
  inspectGguf,
  isMmprojFile,
  renderModelsIni,
  scanModels,
  syncDiscoveredModelsToIni,
  type GgufMetadata,
} from "../src/discovery.js";
import { qualifyModel } from "../src/qualify.js";
import { nodeExists, nodeListDir } from "../src/os.js";
import { okExec, recordingExec, recordingWriteFile } from "./helpers.js";

describe("discovery.ts — isMmprojFile", () => {
  it("riconosce file di proiezione multimodale", () => {
    expect(isMmprojFile("mmproj-Model-Dense-9B-f16.gguf")).toBe(true);
    expect(isMmprojFile("sample-vision-2b-it-mmproj.gguf")).toBe(true);
    expect(isMmprojFile("MMPROJ-F32.gguf")).toBe(true);
    expect(isMmprojFile("Model-Dense-9B-Q4_0.gguf")).toBe(false);
    expect(isMmprojFile("Model-MoE-24B-Q4_K_M.gguf")).toBe(false);
  });
});

describe("calculateOptimalConfig — Euristiche hardware", () => {
  it("Fallback prudente per metadati non validi o mancanti", () => {
    const cfg = calculateOptimalConfig({} as GgufMetadata);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.contextSize).toBe(65536);
    expect(cfg.strategy).toContain("Fallback");
  });

  it("Dense <= 6GB: 100% NPU HTP0", () => {
    const meta: GgufMetadata = {
      architecture: "qwen2",
      model_name: "Sample Dense 7B",
      context_length: 32768,
      embedding_length: 4096,
      block_count: 28,
      head_count: 28,
      head_count_kv: 4,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 4_500_000_000,
      size_gb: 4.19,
      quant_name: "Q4_0",
      is_moe: false,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(32768);
  });

  it("Dense Medio (6-13.5GB): promosso a 100% NPU HTP0", () => {
    const meta: GgufMetadata = {
      architecture: "qwen2",
      model_name: "Sample Dense 14B",
      context_length: 131072,
      embedding_length: 5120,
      block_count: 48,
      head_count: 40,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 8_500_000_000,
      size_gb: 7.92,
      quant_name: "Q4_0",
      is_moe: false,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(65536); // limitato per DMA FastRPC < 1GB
  });

  it("Dense Enorme non-KQuant (>13.5GB): 100% NPU HTP0 a d=0 con nota -d 16384 e fallback qualify", () => {
    const meta: GgufMetadata = {
      architecture: "qwen35",
      model_name: "Sample Dense 27B",
      context_length: 65536,
      embedding_length: 5120,
      block_count: 64,
      head_count: 40,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 16_350_000_000,
      size_gb: 15.23,
      quant_name: "Q4_0",
      is_moe: false,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(65536);
    expect(cfg.strategy).toContain("-d 16384");
    expect(cfg.strategy).toContain("50,50");
  });

  it("Dense Enorme K-Quants (>13.5GB): 100% NPU HTP0 per evitare overflow OpenCL 2GB", () => {
    const meta: GgufMetadata = {
      architecture: "qwen35",
      model_name: "Sample Dense 27B K-Quant",
      context_length: 65536,
      embedding_length: 5120,
      block_count: 64,
      head_count: 40,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 15,
      file_size_bytes: 16_500_000_000,
      size_gb: 15.37,
      quant_name: "K-Quants",
      is_moe: false,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(65536);
    expect(cfg.strategy).toContain("OpenCL 2GB");
  });

  it("MoE lfm2moe: default prestazionale 100% GPUOpenCL e mai ibrido", () => {
    const meta: GgufMetadata = {
      architecture: "lfm2moe",
      model_name: "Sample MoE 24B",
      context_length: 65536,
      embedding_length: 2048,
      block_count: 32,
      head_count: 32,
      head_count_kv: 4,
      expert_count: 16,
      expert_used_count: 2,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 13_000_000_000,
      size_gb: 12.1,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("GPUOpenCL");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.strategy).toContain("0xC0000005");
  });

  it("MoE Leggero (<=13.5GB): 100% GPUOpenCL e clamp context_length", () => {
    const meta: GgufMetadata = {
      architecture: "qwen2moe",
      model_name: "Sample MoE 14B",
      context_length: 32768,
      embedding_length: 2048,
      block_count: 28,
      head_count: 16,
      head_count_kv: 4,
      expert_count: 8,
      expert_used_count: 2,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 9_000_000_000,
      size_gb: 8.5,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("GPUOpenCL");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(32768);
  });

  it("MoE qwen4exp non-split 22.5-31GB (Q4_0 29.96GB, Q3_K_S 26.65GB): HTP0,GPUOpenCL 95,5 e poll=100; split K-Quant resta HTP0", () => {
    const q40Meta: GgufMetadata = {
      architecture: "qwen4exp",
      model_name: "Sample MoE 35B",
      tokenizer_pre: "qwen4",
      context_length: 1048576,
      embedding_length: 2048,
      block_count: 41,
      head_count: 16,
      head_count_kv: 2,
      expert_count: 256,
      expert_used_count: 8,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 32_171_284_768,
      size_gb: 29.96,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfgQ40 = calculateOptimalConfig(q40Meta);
    expect(cfgQ40.device).toBe("HTP0,GPUOpenCL");
    expect(cfgQ40.tensorSplit).toBe("95,5");
    expect(cfgQ40.poll).toBe(100);
    expect(cfgQ40.contextSize).toBe(65536);
    expect(cfgQ40.overrideKv).toBe("tokenizer.ggml.pre=str:qwen35");

    const cfgQ3 = calculateOptimalConfig({
      ...q40Meta,
      file_type: 11,
      quant_name: "K-Quants",
      size_gb: 26.65,
    });
    expect(cfgQ3.device).toBe("HTP0,GPUOpenCL");
    expect(cfgQ3.tensorSplit).toBe("95,5");
    expect(cfgQ3.poll).toBe(100);

    const cfgSplit = calculateOptimalConfig({
      ...q40Meta,
      file_type: 15,
      quant_name: "K-Quants",
      split_no: 0,
      split_count: 2,
      size_gb: 23.02,
    });
    expect(cfgSplit.device).toBe("HTP0");
    expect(cfgSplit.tensorSplit).toBeUndefined();
    expect(cfgSplit.poll).toBeUndefined();

    const cfgBal = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "balanced" });
    expect(cfgBal.device).toBe("HTP0");
    expect(cfgBal.nGpuLayers).toBe(8);
    expect(cfgBal.poll).toBe(100);

    const cfgB1Alias = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "b1" as never });
    expect(cfgB1Alias.device).toBe("HTP0,GPUOpenCL");
    expect(cfgB1Alias.tensorSplit).toBe("95,5");
    expect(cfgB1Alias.poll).toBe(100);

    const cfgL08Alias = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "l08" as never });
    expect(cfgL08Alias.device).toBe("HTP0");
    expect(cfgL08Alias.nGpuLayers).toBe(8);
    expect(cfgL08Alias.poll).toBe(100);

    const cfgThru = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "throughput" });
    expect(cfgThru.device).toBe("none");
    expect(cfgThru.nGpuLayers).toBe(0);
    expect(cfgThru.tensorSplit).toBeUndefined();
  });

  it("MoE Gigante Q4_0 (>13.5GB, es. MoE 35B): 100% GPUOpenCL e clamp context_length", () => {
    const meta: GgufMetadata = {
      architecture: "qwen3moe",
      model_name: "Sample MoE 35B",
      context_length: 32768,
      embedding_length: 4096,
      block_count: 42,
      head_count: 32,
      head_count_kv: 8,
      expert_count: 128,
      expert_used_count: 8,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 20_800_000_000,
      size_gb: 19.4,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("GPUOpenCL");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(32768);
  });

  it("MoE qwen4exp non-split 22.5-31GB (Q4_0 29.96GB, Q3_K_S 26.65GB): HTP0,GPUOpenCL 95,5 e poll=100; split K-Quant resta HTP0", () => {
    const q40Meta: GgufMetadata = {
      architecture: "qwen4exp",
      model_name: "Sample MoE 35B",
      tokenizer_pre: "qwen4",
      context_length: 1048576,
      embedding_length: 2048,
      block_count: 41,
      head_count: 16,
      head_count_kv: 2,
      expert_count: 256,
      expert_used_count: 8,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 32_171_284_768,
      size_gb: 29.96,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfgQ40 = calculateOptimalConfig(q40Meta);
    expect(cfgQ40.device).toBe("HTP0,GPUOpenCL");
    expect(cfgQ40.tensorSplit).toBe("95,5");
    expect(cfgQ40.poll).toBe(100);
    expect(cfgQ40.contextSize).toBe(65536);
    expect(cfgQ40.overrideKv).toBe("tokenizer.ggml.pre=str:qwen35");

    const cfgQ3 = calculateOptimalConfig({
      ...q40Meta,
      file_type: 11,
      quant_name: "K-Quants",
      size_gb: 26.65,
    });
    expect(cfgQ3.device).toBe("HTP0,GPUOpenCL");
    expect(cfgQ3.tensorSplit).toBe("95,5");
    expect(cfgQ3.poll).toBe(100);

    const cfgSplit = calculateOptimalConfig({
      ...q40Meta,
      file_type: 15,
      quant_name: "K-Quants",
      split_no: 0,
      split_count: 2,
      size_gb: 23.02,
    });
    expect(cfgSplit.device).toBe("HTP0");
    expect(cfgSplit.tensorSplit).toBeUndefined();
    expect(cfgSplit.poll).toBeUndefined();

    const cfgBal = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "balanced" });
    expect(cfgBal.device).toBe("HTP0");
    expect(cfgBal.nGpuLayers).toBe(8);
    expect(cfgBal.poll).toBe(100);

    const cfgB1Alias = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "b1" as never });
    expect(cfgB1Alias.device).toBe("HTP0,GPUOpenCL");
    expect(cfgB1Alias.tensorSplit).toBe("95,5");
    expect(cfgB1Alias.poll).toBe(100);

    const cfgL08Alias = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "l08" as never });
    expect(cfgL08Alias.device).toBe("HTP0");
    expect(cfgL08Alias.nGpuLayers).toBe(8);
    expect(cfgL08Alias.poll).toBe(100);

    const cfgThru = calculateOptimalConfig(q40Meta, { heavyMoePolicy: "throughput" });
    expect(cfgThru.device).toBe("none");
    expect(cfgThru.nGpuLayers).toBe(0);
    expect(cfgThru.tensorSplit).toBeUndefined();
  });

  it("MoE K-Quants >13.5GB con Sliding Window: guardia OpenCL 2GB su HTP0 e contesto 131k", () => {
    const meta: GgufMetadata = {
      architecture: "moe-swa",
      model_name: "Sample MoE SWA",
      context_length: 262144,
      embedding_length: 2048,
      block_count: 49,
      head_count: 32,
      head_count_kv: 4,
      expert_count: 256,
      expert_used_count: 6,
      sliding_window: 513,
      file_type: 15,
      file_size_bytes: 19_327_352_832,
      size_gb: 18.0,
      quant_name: "K-Quants",
      is_moe: true,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.tensorSplit).toBeUndefined();
    expect(cfg.contextSize).toBe(131072);
    expect(cfg.strategy).toContain("OpenCL 2GB");

    const clampedSwa = calculateOptimalConfig({ ...meta, context_length: 65536 });
    expect(clampedSwa.contextSize).toBe(65536);

    const zeroCtxSwa = calculateOptimalConfig({ ...meta, context_length: 0 });
    expect(zeroCtxSwa.contextSize).toBe(131072);
  });

  it("expert_count > 0 senza expert_used_count tratta il modello come dense (parita' PS1)", () => {
    const meta: GgufMetadata = {
      architecture: "llama",
      model_name: "Pseudo MoE",
      context_length: 0,
      embedding_length: 4096,
      block_count: 32,
      head_count: 32,
      head_count_kv: 8,
      expert_count: 8,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 4_000_000_000,
      size_gb: Number.NaN,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const cfg = calculateOptimalConfig(meta);
    expect(cfg.isMoE).toBe(false);
    expect(cfg.device).toBe("HTP0");
    expect(cfg.contextSize).toBe(65536);
  });
});

function buildMinimalGguf(arch: string, name: string, ctxLen: number, fileType: number): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const u32 = (v: number) => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return b;
  };
  const u64 = (v: number) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    return b;
  };
  const str = (s: string) => {
    const bytes = enc.encode(s);
    chunks.push(u64(bytes.length), bytes);
  };
  chunks.push(enc.encode("GGUF"), u32(3), u64(0), u64(4));
  str("general.architecture"); chunks.push(u32(8)); str(arch);
  str("general.name"); chunks.push(u32(8)); str(name);
  str(`${arch}.context_length`); chunks.push(u32(4), u32(ctxLen));
  str("general.file_type"); chunks.push(u32(4), u32(fileType));
  return Buffer.concat(chunks);
}

describe("inspectGguf", () => {
  it("usa di default il parser nativo TypeScript senza invocare powershell", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hexagon-inspect-"));
    try {
      const ggufPath = join(tempDir, "SampleDense.gguf");
      writeFileSync(ggufPath, buildMinimalGguf("qwen35", "SampleDense", 131072, 2));
      const { fn: exec, calls } = recordingExec(() => okExec(""));

      const meta = await inspectGguf(ggufPath, { exec });
      expect(meta.architecture).toBe("qwen35");
      expect(meta.model_name).toBe("SampleDense");
      expect(meta.context_length).toBe(131072);
      expect(meta.quant_name).toBe("Q4_0");
      expect(calls).toHaveLength(0);

      const metaDefault = await inspectGguf(ggufPath);
      expect(metaDefault.architecture).toBe("qwen35");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("supporta Dependency Injection parseGguf personalizzata", async () => {
    const parseGguf = vi.fn(async (): Promise<GgufMetadata> => ({
      architecture: "llama",
      model_name: "Injected",
      context_length: 65536,
      embedding_length: 4096,
      block_count: 32,
      head_count: 32,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 38,
      file_size_bytes: 5_000_000_000,
      size_gb: 4.66,
      quant_name: "MXFP4",
      is_moe: false,
    }));
    const meta = await inspectGguf("/virtual/injected.gguf", { parseGguf });
    expect(meta.quant_name).toBe("MXFP4");
    expect(parseGguf).toHaveBeenCalledWith("/virtual/injected.gguf");
  });
});

describe("scanModels", () => {
  it("non invoca powershell per l'ispezione standard su file .gguf reali", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "hexagon-scan-native-"));
    try {
      writeFileSync(
        join(tempDir, "local-model.gguf"),
        buildMinimalGguf("qwen35", "Local Native", 65536, 38),
      );
      const exec = vi.fn(async () => okExec(""));

      const models = await scanModels({
        modelsDir: tempDir,
        deps: { listDir: nodeListDir, exists: nodeExists, exec },
      });

      expect(exec).not.toHaveBeenCalled();
      expect(models).toHaveLength(1);
      expect(models[0].id).toBe("local-model");
      expect(models[0].metadata).toMatchObject({
        architecture: "qwen35",
        model_name: "Local Native",
        context_length: 65536,
        quant_name: "MXFP4",
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("separa mmproj, associa al modello madre e classifica certified vs untested", async () => {
    const files = [
      "Model-Dense-9B-Q4_0.gguf",
      "mmproj-Model-Dense-9B-f16.gguf",
      "nuovo-modello-Q4_0.gguf",
      "readme.txt",
    ];

    const listDir = vi.fn(async () => files);
    const exists = vi.fn(async () => true);
    const exec = vi.fn(async () => okExec(""));
    const parseGguf = vi.fn(async (): Promise<GgufMetadata> => ({
      architecture: "llama",
      model_name: "Test Model",
      context_length: 32768,
      embedding_length: 4096,
      block_count: 32,
      head_count: 32,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 4_000_000_000,
      size_gb: 3.72,
      quant_name: "Q4_0",
      is_moe: false,
    }));

    const models = await scanModels({
      modelsDir: "C:/models",
      deps: { listDir, exists, exec, parseGguf },
      certifiedIds: new Set(["Model-Dense-9B-Q4_0"]),
    });

    expect(exec).not.toHaveBeenCalled();
    expect(models).toHaveLength(2); // mmproj e readme esclusi dai modelli
    const dense9b = models.find((m) => m.id === "Model-Dense-9B-Q4_0")!;
    expect(dense9b.status).toBe("certified");
    expect(dense9b.mmprojPath).toContain("mmproj-Model-Dense-9B-f16.gguf");

    const nuovo = models.find((m) => m.id === "nuovo-modello-Q4_0")!;
    expect(nuovo.status).toBe("untested");
    expect(nuovo.device).toBe("HTP0");
  });

  it("supporta skipInspection: true", async () => {
    const files = ["modello1.gguf"];
    const listDir = vi.fn(async () => files);
    const exists = vi.fn(async () => true);
    const exec = vi.fn(async () => okExec("{}"));

    const models = await scanModels({
      modelsDir: "C:/models",
      deps: { listDir, exists, exec },
      skipInspection: true,
    });

    expect(models).toHaveLength(1);
    expect(models[0].strategy).toContain("ispezione saltata");
    expect(exec).not.toHaveBeenCalled();
  });

  it("gestisce fallback conservativo se inspectGguf fallisce o torna errore", async () => {
    const files = ["rotto.gguf"];
    const listDir = vi.fn(async () => files);
    const exists = vi.fn(async () => true);
    const parseGguf = vi.fn(async () => {
      throw new Error("Intestazione invalida");
    });

    const models = await scanModels({
      modelsDir: "C:/models",
      deps: { listDir, exists, parseGguf },
    });

    expect(models).toHaveLength(1);
    expect(models[0].strategy).toContain("Fallback: ispezione non riuscita");
  });

  it("directory inesistente ritorna array vuoto", async () => {
    const listDir = vi.fn(async () => []);
    const exists = vi.fn(async () => false);
    const exec = vi.fn(async () => okExec(""));
    const models = await scanModels({
      modelsDir: "C:/nonexistent",
      deps: { listDir, exists, exec },
    });
    expect(models).toEqual([]);
  });

  it("associa mmproj tramite matching su prefisso/baseName", async () => {
    const files = [
      "CustomVision-7B-Q4_K_M.gguf",
      "mmproj-customvision-7b-vision-encoder.gguf",
    ];
    const listDir = vi.fn(async () => files);
    const exists = vi.fn(async () => true);
    const exec = vi.fn(async () => okExec("{}"));

    const models = await scanModels({
      modelsDir: "C:/models",
      deps: { listDir, exists, exec },
      skipInspection: true,
    });

    expect(models).toHaveLength(1);
    expect(models[0].mmprojPath).toContain("mmproj-customvision-7b-vision-encoder.gguf");
  });

  it("marca architettura clip come incompatible", async () => {
    const listDir = vi.fn(async () => ["clip-only.gguf"]);
    const exists = vi.fn(async () => true);
    const parseGguf = vi.fn(async (): Promise<GgufMetadata> => ({
      architecture: "clip",
      model_name: "CLIP",
      context_length: 512,
      embedding_length: 768,
      block_count: 12,
      head_count: 12,
      head_count_kv: 12,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 1,
      file_size_bytes: 500_000_000,
      size_gb: 0.5,
      quant_name: "F16",
      is_moe: false,
    }));

    const models = await scanModels({
      modelsDir: "/virtual/models",
      deps: { listDir, exists, parseGguf },
    });

    expect(models).toHaveLength(1);
    expect(models[0].status).toBe("incompatible");
    expect(models[0].strategy).toContain("Incompatibile");
  });

  it("associa mmproj con quant interno (sample-vision-2b_q4_0-it) e scansiona sottodirectory con deduplica", async () => {
    const tree: Record<string, string[]> = {
      "/models": ["sample-vision-2b_q4_0-it.gguf", "sample-vision-2b-it-mmproj.gguf", "vendor-sub", ".cache"],
      "/models/vendor-sub": ["Model-Compact-2B-Mini-Q4_K_M.gguf", "mmproj-F16.gguf", "sample-vision-2b_q4_0-it.gguf"],
    };
    const listDir = vi.fn(async (dir: string) => {
      const key = dir.replace(/\\/g, "/");
      if (!(key in tree)) throw new Error("unreadable");
      return tree[key];
    });
    const isDirectory = vi.fn(async (p: string) => {
      const key = p.replace(/\\/g, "/");
      return key in tree;
    });
    const models = await scanModels({
      modelsDir: "/models",
      deps: {
        listDir,
        exists: async () => true,
        exec: vi.fn(async () => okExec("{}")),
        isDirectory,
      },
      skipInspection: true,
    });
    expect(models).toHaveLength(2);
    const vision = models.find((m) => m.id === "sample-vision-2b_q4_0-it")!;
    expect(vision.filePath.replace(/\\/g, "/")).toBe("/models/sample-vision-2b_q4_0-it.gguf");
    expect(vision.mmprojPath?.replace(/\\/g, "/")).toBe("/models/sample-vision-2b-it-mmproj.gguf");
    const compact2b = models.find((m) => m.id === "Model-Compact-2B-Mini-Q4_K_M")!;
    expect(compact2b.mmprojPath?.replace(/\\/g, "/")).toBe("/models/vendor-sub/mmproj-F16.gguf");
  });
});

describe("discovery.ts — syncDiscoveredModelsToIni", () => {
  it("scopre nuovi modelli da geniex pull e li aggiunge all'INI senza benchmark", async () => {
    const listDir = vi.fn(async () => [
      "Model-Dense-9B-Q4_0.gguf",
      "Model-Compact-2B-Mini-Q4_K_M.gguf",
    ]);
    const exists = vi.fn(async (p: string) => !p.endsWith("kilo.json"));
    const existingIni = `[*]
flash-attn = on

[Model-Dense-9B-Q4_0]
model = /virtual/models/Model-Dense-9B-Q4_0.gguf
device = HTP0
ctx-size = 32768
`;
    const storage = new Map<string, string>([["/virtual/models/hexagon-models.ini", existingIni]]);
    const readFile = vi.fn(async (p: string) => storage.get(p) ?? "");
    const { fn: writeFile, calls: writeCalls } = recordingWriteFile();

    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      workspaceDir: "/virtual/workspace",
      localAppData: "",
      configDir: "/virtual/config",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile,
        writeFile,
        exec: vi.fn(),
        mkdir: vi.fn(),
      },
    });

    expect(res.iniUpdated).toBe(true);
    expect(res.addedModels).toEqual(["Model-Compact-2B-Mini-Q4_K_M"]);
    expect(res.totalModels).toBe(2);

    const updatedIni = writeCalls.find((c) => c.path === "/virtual/models/hexagon-models.ini")?.content;
    expect(updatedIni).toBeDefined();
    expect(updatedIni).toContain("[Model-Compact-2B-Mini-Q4_K_M]");
    expect(updatedIni).toContain("Model-Compact-2B-Mini-Q4_K_M.gguf");
    expect(updatedIni).toContain("[Model-Dense-9B-Q4_0]");
  });

  it("se tutti i modelli sono già presenti nell'INI, non scrive nulla", async () => {
    const listDir = vi.fn(async () => ["Model-Dense-9B-Q4_0.gguf"]);
    const exists = vi.fn(async () => true);
    const existingIni = `[*]
flash-attn = on

[Model-Dense-9B-Q4_0]
model = /virtual/models/Model-Dense-9B-Q4_0.gguf
device = HTP0
ctx-size = 32768
`;
    const readFile = vi.fn(async () => existingIni);
    const { fn: writeFile, calls: writeCalls } = recordingWriteFile();

    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile,
        writeFile,
        exec: vi.fn(),
        mkdir: vi.fn(),
      },
    });

    expect(res.iniUpdated).toBe(false);
    expect(res.addedModels).toHaveLength(0);
    expect(res.removedModels).toHaveLength(0);
    expect(writeCalls).toHaveLength(0);
  });

  it("rimuove dall'INI i modelli eliminati da disco", async () => {
    const listDir = vi.fn(async () => ["Model-Dense-9B-Q4_0.gguf"]);
    const exists = vi.fn(async (p: string) => !p.includes("Deleted-Model") && !p.endsWith("kilo.json"));
    const existingIni = `[*]
flash-attn = on

# --- Model-Dense-9B-Q4_0 ---
[Model-Dense-9B-Q4_0]
model = /virtual/models/Model-Dense-9B-Q4_0.gguf
device = HTP0
ctx-size = 65536

# --- Deleted-Model ---
[Deleted-Model]
model = /virtual/models/Deleted-Model.gguf
device = HTP0
ctx-size = 32768
`;
    const readFile = vi.fn(async () => existingIni);
    const { fn: writeFile, calls: writeCalls } = recordingWriteFile();

    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      localAppData: "",
      skipInspection: true,
      deps: { listDir, exists, readFile, writeFile, exec: vi.fn(), mkdir: vi.fn() },
    });

    expect(res.iniUpdated).toBe(true);
    expect(res.removedModels).toEqual(["Deleted-Model"]);
    expect(res.totalModels).toBe(1);
    const updatedIni = writeCalls.find((c) => c.path === "/virtual/models/hexagon-models.ini")?.content;
    expect(updatedIni).toContain("[Model-Dense-9B-Q4_0]");
    expect(updatedIni).not.toContain("[Deleted-Model]");
  });

  it("modelsDir inesistente: ritorna zero modifiche", async () => {
    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/missing",
      iniPath: "/virtual/missing/hexagon-models.ini",
      deps: {
        listDir: vi.fn(async () => []),
        exists: vi.fn(async () => false),
        readFile: vi.fn(async () => ""),
        writeFile: vi.fn(async () => {}),
        exec: vi.fn(),
        mkdir: vi.fn(),
      },
    });
    expect(res).toEqual({ addedModels: [], removedModels: [], totalModels: 0, iniUpdated: false });
  });

  it("crea header INI predefinito, sincronizza localAppData/workspace e gestisce errore installProviderConfig", async () => {
    const listDir = vi.fn(async () => ["hybrid-moe.gguf"]);
    const exists = vi.fn(async (p: string) => {
      const norm = p.replace(/\\/g, "/");
      if (norm.endsWith("/models")) return true;
      if (norm.endsWith("/ws/hexagon-models.ini")) return true;
      if (norm.endsWith("kilo.json")) return true; // fa leggere "{corrotto" a installProviderConfig
      return false;
    });
    const exec = vi.fn(async () => okExec(""));
    const parseGguf = vi.fn(async (): Promise<GgufMetadata> => ({
      architecture: "qwen2moe",
      model_name: "Hybrid MoE",
      context_length: 65536,
      embedding_length: 2048,
      block_count: 28,
      head_count: 16,
      head_count_kv: 4,
      expert_count: 8,
      expert_used_count: 2,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 9_000_000_000,
      size_gb: 8.5,
      quant_name: "Q4_0",
      is_moe: true,
    }));
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith("kilo.json")) return "{corrotto";
      return "";
    });
    const { fn: writeFile, calls: writeCalls } = recordingWriteFile();

    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/ini/hexagon-models.ini",
      workspaceDir: "/virtual/ws",
      localAppData: "/virtual/appdata",
      deps: { listDir, exists, readFile, writeFile, exec, parseGguf, mkdir: vi.fn() },
    });

    expect(exec).not.toHaveBeenCalled();
    expect(res.iniUpdated).toBe(true);
    expect(res.addedModels).toEqual(["hybrid-moe"]);
    const iniWritten = writeCalls.find((c) => c.path === "/virtual/ini/hexagon-models.ini")?.content;
    expect(iniWritten).toContain("version = 1");
    expect(iniWritten).toContain("device = GPUOpenCL");
    expect(iniWritten).not.toContain("tensor-split =");
    expect(writeCalls.some((c) => c.path.includes("appdata") && c.path.endsWith("hexagon-models.ini"))).toBe(true);
    expect(writeCalls.some((c) => c.path.includes("ws") && c.path.endsWith("hexagon-models.ini"))).toBe(true);
  });

  it("generateModelsIni: genera INI completo con mmproj, clamp e filtra clip", async () => {
    const listDir = vi.fn(async () => [
      "Model-Dense-9B-Q4_0.gguf",
      "mmproj-Model-Dense-9B-f16.gguf",
      "clip-only.gguf",
    ]);
    const exec = vi.fn(async () => okExec(""));
    const parseGguf = vi.fn(async (target: string): Promise<GgufMetadata> => {
      if (target.includes("clip-only")) {
        return {
          architecture: "clip",
          model_name: "CLIP",
          context_length: 512,
          embedding_length: 768,
          block_count: 12,
          head_count: 12,
          head_count_kv: 12,
          expert_count: 0,
          expert_used_count: 0,
          sliding_window: 0,
          file_type: 1,
          file_size_bytes: 500_000_000,
          size_gb: 0.5,
          quant_name: "F16",
          is_moe: false,
        };
      }
      return {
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
      };
    });
    const res = await generateModelsIni({
      modelsDir: "/virtual/models",
      deps: { listDir, exists: async () => true, exec, parseGguf },
      timestamp: "2026-11-25T16:40:00Z",
    });
    expect(exec).not.toHaveBeenCalled();
    expect(res.modelCount).toBe(1);
    expect(res.iniContent).toContain("version = 1");
    expect(res.iniContent).toContain("[Model-Dense-9B-Q4_0]");
    expect(res.iniContent).toContain("ctx-size = 32768");
    expect(res.iniContent).toContain("mmproj = ");
    expect(res.iniContent).toContain("mmproj-Model-Dense-9B-f16.gguf");
    expect(res.iniContent).not.toContain("[clip-only]");

    await expect(
      generateModelsIni({
        modelsDir: "/virtual/empty",
        deps: { listDir: async () => [], exists: async () => true, exec },
      }),
    ).rejects.toThrow(/Nessun modello GGUF valido/);
  });

  it("propaga CERTIFIED e INCOMPATIBLE da models-registry.json a scanModels e syncDiscoveredModelsToIni", async () => {
    const registry = {
      "certified-custom": {
        modelId: "certified-custom",
        status: "certified" as const,
        device: "HTP0,GPUOpenCL",
        tensorSplit: "85,15",
        contextWindow: 131_072,
        metrics: { prefillTokPerSec: 600, genTokPerSec: 40, device: "HTP0,GPUOpenCL" },
        timestamp: "2026-11-25T00:00:00Z",
      },
      "already-in-ini-bad": {
        modelId: "already-in-ini-bad",
        status: "incompatible" as const,
        device: "HTP0",
        contextWindow: 16_384,
        error: "0xC0000005 access violation",
        timestamp: "2026-11-25T00:00:00Z",
      },
      "new-bad": {
        modelId: "new-bad",
        status: "incompatible" as const,
        device: "HTP0",
        contextWindow: 16_384,
        error: "FastRPC 0x200",
        timestamp: "2026-11-25T00:00:00Z",
      },
    };
    const storage = new Map<string, string>([
      ["/virtual/registry.json", JSON.stringify(registry)],
      [
        "/virtual/hexagon-models.ini",
        "[*]\nthreads = 12\n\n[already-in-ini-bad]\nmodel = /virtual/models/already-in-ini-bad.gguf\ndevice = HTP0\nctx-size = 32768\n",
      ],
    ]);
    const listDir = vi.fn(async () => [
      "certified-custom.gguf",
      "already-in-ini-bad.gguf",
      "new-bad.gguf",
    ]);
    const exists = vi.fn(async (p: string) => !p.endsWith("kilo.json"));
    const readFile = vi.fn(async (p: string) => storage.get(p) ?? "");
    const { fn: writeFile, calls: writes } = recordingWriteFile();

    const scanned = await scanModels({
      modelsDir: "/virtual/models",
      registryPath: "/virtual/registry.json",
      skipInspection: true,
      deps: { listDir, exists, exec: vi.fn(async () => okExec("")), readFile },
    });
    expect(scanned.find((m) => m.id === "certified-custom")).toMatchObject({
      status: "certified",
      device: "HTP0,GPUOpenCL",
      tensorSplit: "85,15",
      contextWindow: 131_072,
    });
    expect(scanned.find((m) => m.id === "new-bad")).toMatchObject({
      status: "incompatible",
      error: "FastRPC 0x200",
    });

    const syncRes = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/hexagon-models.ini",
      registryPath: "/virtual/registry.json",
      localAppData: "",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile,
        writeFile,
        exec: vi.fn(async () => okExec("")),
        mkdir: vi.fn(),
      },
    });
    expect(syncRes.iniUpdated).toBe(true);
    expect(syncRes.addedModels).toEqual(["certified-custom"]);
    expect(syncRes.removedModels).toEqual(["already-in-ini-bad"]);
    const iniWritten = writes.find((w) => w.path === "/virtual/hexagon-models.ini")!.content;
    expect(iniWritten).toContain("[certified-custom]");
    expect(iniWritten).toContain("tensor-split = 85,15");
    expect(iniWritten).not.toContain("[already-in-ini-bad]");
    expect(iniWritten).not.toContain("[new-bad]");
  });

  it("calculateOptimalConfig allinea IQ-Quants, IQ4_NL, MXFP4 e Type_36+ (TQ1_0/TQ2_0) con dev/ts/ctx sicuri", async () => {
    const { calculateOptimalConfig } = await import("../src/discovery.js");
    const baseMeta = {
      architecture: "llama",
      model_name: "Test",
      context_length: 131_072,
      embedding_length: 4096,
      block_count: 32,
      head_count: 32,
      head_count_kv: 8,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 5e9,
      size_gb: 5.0,
      quant_name: "Q4_0",
      is_moe: false,
    };

    const iq3 = calculateOptimalConfig({
      ...baseMeta,
      file_type: 20,
      quant_name: "IQ-Quants",
      size_gb: 4.2,
    });
    expect(iq3.device).toBe("GPUOpenCL");
    expect(iq3.strategy).toContain("IQ-Quants");

    const iq4nl = calculateOptimalConfig({
      ...baseMeta,
      file_type: 23,
      quant_name: "IQ4_NL",
      size_gb: 9.0,
    });
    expect(iq4nl.device).toBe("HTP0");
    expect(iq4nl.tensorSplit).toBeUndefined();
    expect(iq4nl.contextSize).toBe(65_536);

    const iq4nlFt25 = calculateOptimalConfig({
      ...baseMeta,
      file_type: 25,
      quant_name: "IQ-Quants",
      size_gb: 32.36,
      is_moe: true,
      expert_count: 256,
      expert_used_count: 8,
    });
    expect(iq4nlFt25.device).toBe("HTP0");

    const mxfp4MoE = calculateOptimalConfig({
      ...baseMeta,
      file_type: 38,
      quant_name: "MXFP4",
      is_moe: true,
      expert_count: 32,
      expert_used_count: 4,
      size_gb: 11.5,
    });
    expect(mxfp4MoE.device).toBe("GPUOpenCL");
    expect(mxfp4MoE.tensorSplit).toBeUndefined();
    expect(mxfp4MoE.strategy).toContain("MXFP4");

    const tq1DenseMed = calculateOptimalConfig({
      ...baseMeta,
      file_type: 36,
      quant_name: "TQ1_0",
      size_gb: 8.5,
    });
    expect(tq1DenseMed.device).toBe("HTP0");
    expect(tq1DenseMed.tensorSplit).toBeUndefined();
    expect(tq1DenseMed.contextSize).toBe(32_768);

    const tq2DenseGiant = calculateOptimalConfig({
      ...baseMeta,
      file_type: 37,
      quant_name: "TQ2_0",
      size_gb: 16.0,
    });
    expect(tq2DenseGiant.device).toBe("HTP0");
    expect(tq2DenseGiant.contextSize).toBe(32_768);

    const type39MoEGiant = calculateOptimalConfig({
      ...baseMeta,
      file_type: 39,
      quant_name: "Type_39",
      is_moe: true,
      expert_count: 64,
      expert_used_count: 8,
      size_gb: 18.0,
    });
    expect(type39MoEGiant.device).toBe("HTP0");
    expect(type39MoEGiant.tensorSplit).toBeUndefined();
    expect(type39MoEGiant.contextSize).toBe(32_768);
  });

  it("syncDiscoveredModelsToIni preserva commenti #/; delle sezioni mantenute, aggiorna metadati modificati e crea dir di userIni", async () => {
    const existingFiles = new Set([
      "/virtual/models",
      "/virtual/models/kept.gguf",
      "/virtual/models/mmproj-kept-f16.gguf",
      "/virtual/models/hexagon-models.ini",
    ]);
    const listDir = vi.fn(async () => ["kept.gguf", "mmproj-kept-f16.gguf"]);
    const exists = vi.fn(async (p: string) => existingFiles.has(p.replace(/[\\/]+/g, "/")));
    const existingIni = [
      "version = 1",
      "",
      "[*]",
      "threads = 12",
      "",
      "# Commento modello rimosso",
      "[removed-model]",
      "model = /virtual/models/missing.gguf",
      "device = HTP0",
      "ctx-size = 65536",
      "",
      "# Commento mantenuto hash",
      "; Commento mantenuto punto e virgola",
      "[kept]",
      "model = /virtual/models/kept.gguf",
      "device = HTP0",
      "ctx-size = 65536",
      "",
    ].join("\n");
    const storage = new Map<string, string>([
      ["/virtual/models/hexagon-models.ini", existingIni],
    ]);
    const mkdir = vi.fn(async () => {});

    const res = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      localAppData: "/virtual/appdata",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        exec: vi.fn(),
        mkdir,
      },
    });

    expect(res.iniUpdated).toBe(true);
    expect(res.removedModels).toEqual(["removed-model"]);
    expect(res.updatedModels).toEqual(["kept"]);
    expect(mkdir).toHaveBeenCalled();
    const written = storage.get("/virtual/models/hexagon-models.ini") ?? "";
    expect(written).not.toContain("[removed-model]");
    expect(written).toContain("mmproj =");

    // Verifica preservazione commenti # e ; quando una sezione precedente viene rimossa senza aggiornare la successiva
    const stableIni = [
      "[*]",
      "threads = 12",
      "",
      "# Da rimuovere",
      "[gone]",
      "model = /virtual/models/gone.gguf",
      "device = HTP0",
      "ctx-size = 65536",
      "",
      "# Commento # preservato",
      "; Commento ; preservato",
      "[kept]",
      "model = /virtual/models/kept.gguf",
      "device = HTP0",
      "ctx-size = 32768",
      "mmproj = /virtual/models/mmproj-kept-f16.gguf",
      "",
    ].join("\n");
    storage.set("/virtual/models/hexagon-models.ini", stableIni);
    const res2 = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        exec: vi.fn(),
        mkdir,
      },
    });
    expect(res2.iniUpdated).toBe(true);
    const written2 = storage.get("/virtual/models/hexagon-models.ini") ?? "";
    expect(written2).toContain("# Commento # preservato");
    expect(written2).toContain("; Commento ; preservato");
    expect(written2).not.toContain("[gone]");

    // Verifica aggiornamento su cambio device / tensorSplit e INI privo di sezioni
    const noHeaderStorage = new Map<string, string>([
      ["/virtual/models/hexagon-models.ini", "version = 1\n"],
    ]);
    const res3 = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile: async (p) => noHeaderStorage.get(p) ?? "",
        writeFile: async (p, c) => {
          noHeaderStorage.set(p, c);
        },
        exec: vi.fn(),
        mkdir,
      },
    });
    expect(res3.addedModels).toEqual(["kept"]);

    const diffDevIni = [
      "[kept]",
      "model = /virtual/models/kept.gguf",
      "device = GPUOpenCL",
      "tensor-split = 50,50",
      "ctx-size = 32768",
      "mmproj = /virtual/models/mmproj-kept-f16.gguf",
    ].join("\n");
    storage.set("/virtual/models/hexagon-models.ini", diffDevIni);
    const res4 = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        exec: vi.fn(),
        mkdir,
      },
    });
    expect(res4.updatedModels).toEqual(["kept"]);

    const diffMmprojIni = [
      "[kept]",
      "model = /virtual/models/kept.gguf",
      "device = HTP0",
      "ctx-size = 32768",
    ].join("\n");
    storage.set("/virtual/models/hexagon-models.ini", diffMmprojIni);
    const res5 = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      localAppData: "",
      skipInspection: true,
      deps: {
        listDir,
        exists,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        exec: vi.fn(),
      },
    });
    expect(res5.updatedModels).toEqual(["kept"]);
  });

  it("formatIniHeader, renderModelsIni e syncDiscoveredModelsToIni supportano RuntimeTuningConfig ed env HEXAGON_*", async () => {
    const defaultIni = formatIniHeader("2026-11-28T00:00:00Z");
    expect(defaultIni).toContain("load-mode = none");
    expect(defaultIni).toContain("cache-ram = 2048");
    expect(defaultIni).toContain("threads = 12");
    expect(defaultIni).not.toContain("cache-type-k");
    expect(defaultIni).not.toContain("cache-type-v");

    const customHeader = formatIniHeader("2026-11-28T00:00:00Z", {
      loadMode: "mmap",
      cacheRam: 4096,
      threads: 8,
      threadsBatch: 6,
      batchSize: 2048,
      ubatchSize: 256,
      cpuRange: "6-17",
      cpuStrict: true,
      cacheTypeK: "q8_0",
      cacheTypeV: "q4_0",
    });
    expect(customHeader).toContain("load-mode = mmap");
    expect(customHeader).toContain("cache-ram = 4096");
    expect(customHeader).toContain("threads = 8");
    expect(customHeader).toContain("threads-batch = 6");
    expect(customHeader).toContain("batch-size = 2048");
    expect(customHeader).toContain("ubatch-size = 256");
    expect(customHeader).toContain("cpu-range = 6-17");
    expect(customHeader).toContain("cpu-strict = 1");
    expect(customHeader).toContain("cache-type-k = q8_0");
    expect(customHeader).toContain("cache-type-v = q4_0");

    const rendered = renderModelsIni([], "2026-11-28T00:00:00Z", {
      loadMode: "mmap",
      cacheTypeK: "q8_0",
      cacheTypeV: "q8_0",
    });
    expect(rendered).toContain("load-mode = mmap");
    expect(rendered).toContain("cache-type-k = q8_0");
    expect(rendered).toContain("cache-type-v = q8_0");

    // Aggiorna [*] di un INI esistente tramite env HEXAGON_LOAD_MODE / HEXAGON_CACHE_RAM / HEXAGON_KV_CACHE_TYPE / HEXAGON_THREADS senza edit manuale
    const savedLoad = process.env.HEXAGON_LOAD_MODE;
    const savedCacheRam = process.env.HEXAGON_CACHE_RAM;
    const savedKv = process.env.HEXAGON_KV_CACHE_TYPE;
    const savedThreads = process.env.HEXAGON_THREADS;
    process.env.HEXAGON_LOAD_MODE = "mmap";
    process.env.HEXAGON_CACHE_RAM = "4096";
    process.env.HEXAGON_KV_CACHE_TYPE = "q8_0";
    process.env.HEXAGON_THREADS = "8";
    try {
      const storage = new Map<string, string>([
        [
          "/virtual/models/hexagon-models.ini",
          [
            "[*]",
            "flash-attn = on",
            "load-mode = mlock",
            "threads = 12",
            "",
            "[kept]",
            "model = /virtual/models/kept.gguf",
            "device = HTP0",
            "ctx-size = 32768",
            "",
          ].join("\n"),
        ],
      ]);
      const res = await syncDiscoveredModelsToIni({
        modelsDir: "/virtual/models",
        iniPath: "/virtual/models/hexagon-models.ini",
        localAppData: "",
        skipInspection: true,
        deps: {
          listDir: async () => ["kept.gguf"],
          exists: async (p) =>
            p === "/virtual/models" ||
            p === "/virtual/models/kept.gguf" ||
            p === "/virtual/models/hexagon-models.ini",
          readFile: async (p) => storage.get(p) ?? "",
          writeFile: async (p, c) => {
            storage.set(p, c);
          },
        },
      });
      expect(res.iniUpdated).toBe(true);
      const updated = storage.get("/virtual/models/hexagon-models.ini")!;
      expect(updated).toContain("load-mode = mmap");
      expect(updated).toContain("cache-ram = 4096");
      expect(updated).toContain("threads = 8");
      expect(updated).toContain("cache-type-k = q8_0");
      expect(updated).toContain("cache-type-v = q8_0");
    } finally {
      if (savedLoad === undefined) delete process.env.HEXAGON_LOAD_MODE;
      else process.env.HEXAGON_LOAD_MODE = savedLoad;
      if (savedCacheRam === undefined) delete process.env.HEXAGON_CACHE_RAM;
      else process.env.HEXAGON_CACHE_RAM = savedCacheRam;
      if (savedKv === undefined) delete process.env.HEXAGON_KV_CACHE_TYPE;
      else process.env.HEXAGON_KV_CACHE_TYPE = savedKv;
      if (savedThreads === undefined) delete process.env.HEXAGON_THREADS;
      else process.env.HEXAGON_THREADS = savedThreads;
    }

    // Prepende [*] quando INI esistente non ha sezione [*] e viene passato tuning
    const noGlobalStorage = new Map<string, string>([
      [
        "/virtual/models/hexagon-models.ini",
        "[kept]\nmodel = /virtual/models/kept.gguf\ndevice = HTP0\nctx-size = 32768\n",
      ],
    ]);
    await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      localAppData: "",
      skipInspection: true,
      tuning: { loadMode: "mmap" },
      deps: {
        listDir: async () => ["kept.gguf"],
        exists: async (p) =>
          p === "/virtual/models" ||
          p === "/virtual/models/kept.gguf" ||
          p === "/virtual/models/hexagon-models.ini",
        readFile: async (p) => noGlobalStorage.get(p) ?? "",
        writeFile: async (p, c) => {
          noGlobalStorage.set(p, c);
        },
      },
    });
    expect(noGlobalStorage.get("/virtual/models/hexagon-models.ini")).toContain("[*]\nload-mode = mmap");
  });

  it("scanModels e syncDiscoveredModelsToIni applicano automaticamente device/tensorSplit del vincitore autoTune", async () => {
    const storage = new Map<string, string>([
      [
        "/virtual/ini/hexagon-models.ini",
        "[*]\nload-mode = mlock\n\n[dense-med]\nmodel = /virtual/models/dense-med.gguf\ndevice = HTP0,GPUOpenCL\ntensor-split = 75,25\nctx-size = 65536\n",
      ],
    ]);
    const meta: GgufMetadata = {
      architecture: "qwen2",
      model_name: "Dense Med",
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
    let lastReport = "";
    const exec = vi.fn(async (_cmd: string, args: string[]) => {
      const dev = args[args.indexOf("-Device") + 1] ?? "";
      if (dev === "HTP0") {
        lastReport =
          "| Modello | Profilo | Test | Velocita' (t/s) |\n| :--- | :--- | :---: | ---: |\n" +
          "| `dense-med.gguf` | **HTP0 (100% NPU)** | `pp512` | **950** |\n" +
          "| `dense-med.gguf` | **HTP0 (100% NPU)** | `tg128` | **52** |\n";
      } else {
        lastReport =
          "| Modello | Profilo | Test | Velocita' (t/s) |\n| :--- | :--- | :---: | ---: |\n" +
          "| `dense-med.gguf` | **GPUOpenCL (100% GPU)** | `pp512` | **420** |\n" +
          "| `dense-med.gguf` | **GPUOpenCL (100% GPU)** | `tg128` | **30** |\n";
      }
      return okExec("");
    });
    const readFile = async (p: string) => (p.endsWith(".md") ? lastReport : storage.get(p) ?? "{}");
    const writeFile = async (p: string, c: string) => {
      storage.set(p, c);
    };

    const initialScan = await scanModels({
      modelsDir: "/virtual/models",
      registryPath: "/virtual/registry.json",
      deps: {
        listDir: async () => ["dense-med.gguf"],
        exists: async (p) => !p.endsWith("registry.json"),
        readFile,
        parseGguf: async () => meta,
      },
    });
    expect(initialScan[0].device).toBe("HTP0");
    expect(initialScan[0].tensorSplit).toBeUndefined();

    const qualified = await qualifyModel({
      model: initialScan[0],
      workspaceDir: "/virtual/ws",
      exec,
      readFile,
      writeFile,
      exists: async () => true,
      mkdir: async () => {},
      registryPath: "/virtual/registry.json",
      autoTune: true,
    });
    expect(qualified.device).toBe("HTP0");
    expect(qualified.tensorSplit).toBeUndefined();

    const syncRes = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/ini/hexagon-models.ini",
      registryPath: "/virtual/registry.json",
      localAppData: "",
      deps: {
        listDir: async () => ["dense-med.gguf"],
        exists: async (p) =>
          p === "/virtual/models" ||
          p === "/virtual/models/dense-med.gguf" ||
          p === "/virtual/ini/hexagon-models.ini" ||
          storage.has(p),
        readFile,
        writeFile,
        parseGguf: async () => meta,
      },
    });
    expect(syncRes.iniUpdated).toBe(true);
    expect(syncRes.updatedModels).toEqual(["dense-med"]);
    const updatedIni = storage.get("/virtual/ini/hexagon-models.ini")!;
    expect(updatedIni).toContain("device = HTP0");
    expect(updatedIni).not.toContain("tensor-split =");
  });

  it("esclude shard GGUF split secondari (per nome e per split_no > 0) da scanModels e generateModelsIni", async () => {
    const listDir = vi.fn(async () => [
      "Model-MoE-35B-Q4_K_M-00001-of-00002.gguf",
      "Model-MoE-35B-Q4_K_M-00002-of-00002.gguf",
      "renamed-secondary-shard.gguf",
    ]);
    const parseGguf = vi.fn(async (filePath: string): Promise<GgufMetadata> => {
      if (filePath.includes("renamed-secondary-shard")) {
        return {
          architecture: "",
          model_name: "",
          context_length: 0,
          embedding_length: 0,
          block_count: 0,
          head_count: 0,
          head_count_kv: 0,
          expert_count: 0,
          expert_used_count: 0,
          sliding_window: 0,
          file_type: 0,
          split_no: 1,
          split_count: 2,
          file_size_bytes: 10_000_000_000,
          size_gb: 9.31,
          quant_name: "F32",
          is_moe: false,
        };
      }
      return {
        architecture: "qwen4exp",
        model_name: "Model-MoE-35B",
        context_length: 131072,
        embedding_length: 4096,
        block_count: 40,
        head_count: 32,
        head_count_kv: 8,
        expert_count: 64,
        expert_used_count: 4,
        sliding_window: 0,
        file_type: 15,
        split_no: 0,
        split_count: 2,
        file_size_bytes: 24_000_000_000,
        size_gb: 22.35,
        quant_name: "K-Quants",
        is_moe: true,
        tokenizer_pre: "qwen4",
      };
    });

    const scanned = await scanModels({
      modelsDir: "/virtual/models",
      deps: { listDir, exists: async () => true, parseGguf },
    });
    expect(scanned.map((m) => m.id)).toEqual([
      "Model-MoE-35B-Q4_K_M-00001-of-00002",
      "renamed-secondary-shard",
    ]);
    expect(scanned[0].status).not.toBe("incompatible");
    expect(scanned[0].overrideKv).toBe("tokenizer.ggml.pre=str:qwen35");
    expect(scanned[1].status).toBe("incompatible");

    const iniRes = await generateModelsIni({
      modelsDir: "/virtual/models",
      deps: { listDir, exists: async () => true, parseGguf },
      timestamp: "2026-12-04T20:28:00Z",
    });
    expect(iniRes.modelCount).toBe(1);
    expect(iniRes.iniContent).toContain("[Model-MoE-35B-Q4_K_M-00001-of-00002]");
    expect(iniRes.iniContent).toContain("device = HTP0");
    expect(iniRes.iniContent).toContain("override-kv = tokenizer.ggml.pre=str:qwen35");
    expect(iniRes.iniContent).not.toContain("tensor-split = 95,5");
    expect(iniRes.iniContent).not.toContain("00002-of-00002");
    expect(iniRes.iniContent).not.toContain("renamed-secondary-shard");
  });

  it("preserva nGpuLayers/poll certificati dal registry e aggiorna sezione INI al cambio preset B1 <-> L08", async () => {
    const qwen4Meta: GgufMetadata = {
      architecture: "qwen4exp",
      model_name: "Qwen4 35B A3B",
      tokenizer_pre: "qwen4",
      context_length: 1_048_576,
      embedding_length: 2048,
      block_count: 41,
      head_count: 16,
      head_count_kv: 2,
      expert_count: 256,
      expert_used_count: 8,
      sliding_window: 0,
      file_type: 2,
      split_no: 0,
      split_count: 1,
      file_size_bytes: 32_171_284_768,
      size_gb: 29.96,
      quant_name: "Q4_0",
      is_moe: true,
    };
    const parseGguf = vi.fn(async () => qwen4Meta);
    const listDir = vi.fn(async () => ["Qwen4-35B-A3B-Q4_0.gguf"]);
    const iniPath = "/virtual/models/hexagon-models.ini";
    const storage = new Map<string, string>();
    const deps = {
      listDir,
      exists: async (p: string) => {
        const norm = p.replace(/[\\/]+/g, "/");
        return (
          norm === "/virtual/models" ||
          norm === "/virtual/models/Qwen4-35B-A3B-Q4_0.gguf" ||
          (norm === iniPath && storage.has(iniPath))
        );
      },
      readFile: async (p: string) => storage.get(p.replace(/[\\/]+/g, "/")) ?? "",
      writeFile: async (p: string, c: string) => {
        storage.set(p.replace(/[\\/]+/g, "/"), c);
      },
      parseGguf,
    };

    await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath,
      registry: {},
      tuning: { heavyMoePolicy: "efficiency" },
      deps,
    });
    expect(storage.get(iniPath)).toContain("device = HTP0,GPUOpenCL");
    expect(storage.get(iniPath)).toContain("tensor-split = 95,5");
    expect(storage.get(iniPath)).toContain("poll = 100");

    const switchRes = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath,
      registry: {},
      tuning: { heavyMoePolicy: "balanced" },
      deps,
    });
    expect(switchRes.updatedModels).toEqual(["Qwen4-35B-A3B-Q4_0"]);
    expect(storage.get(iniPath)).toContain("device = HTP0\n");
    expect(storage.get(iniPath)).toContain("n-gpu-layers = 8\n");
    expect(storage.get(iniPath)).toContain("poll = 100\n");

    const scannedCertL08 = await scanModels({
      modelsDir: "/virtual/models",
      registry: {
        "Qwen4-35B-A3B-Q4_0": {
          modelId: "Qwen4-35B-A3B-Q4_0",
          status: "certified",
          device: "HTP0",
          nGpuLayers: 8,
          poll: 100,
          contextWindow: 65536,
          timestamp: "2026-12-07T21:00:00Z",
        },
      },
      deps: { listDir, exists: async () => true, parseGguf },
    });
    expect(scannedCertL08[0].device).toBe("HTP0");
    expect(scannedCertL08[0].nGpuLayers).toBe(8);
    expect(scannedCertL08[0].poll).toBe(100);

    // Un preset esplicito HEXAGON_HEAVY_MOE_POLICY / tuning.heavyMoePolicy prevale sul vincitore certificato nel registry
    const forcedL08 = await scanModels({
      modelsDir: "/virtual/models",
      tuning: { heavyMoePolicy: "l08" as never },
      registry: {
        "Qwen4-35B-A3B-Q4_0": {
          modelId: "Qwen4-35B-A3B-Q4_0",
          status: "certified",
          device: "HTP0,GPUOpenCL",
          tensorSplit: "95,5",
          contextWindow: 65536,
          timestamp: "2026-12-07T21:00:00Z",
        },
      },
      deps: { listDir, exists: async () => true, parseGguf },
    });
    expect(forcedL08[0].device).toBe("HTP0");
    expect(forcedL08[0].tensorSplit).toBeUndefined();
    expect(forcedL08[0].nGpuLayers).toBe(8);
    expect(forcedL08[0].poll).toBe(100);
  });
});

describe("applySmallModelGpuRouting e sync INI per small_model", () => {
  it("sposta solo lo small_model compatto (<=6GB, distinto dal main) su GPUOpenCL lasciando HTP0 ai modelli pesanti/non-small", async () => {
    const sampleModels = [
      {
        id: "Qwen4-35B-A3B-Q4_0",
        fileName: "Qwen4-35B-A3B-Q4_0.gguf",
        filePath: "/m/Qwen4-35B-A3B-Q4_0.gguf",
        sizeGb: 29.96,
        status: "certified" as const,
        device: "HTP0,GPUOpenCL",
        tensorSplit: "95,5",
        contextWindow: 65536,
        strategy: "MoE",
      },
      {
        id: "MiniCPM5-2B-Q4_K_M",
        fileName: "MiniCPM5-2B-Q4_K_M.gguf",
        filePath: "/m/MiniCPM5-2B-Q4_K_M.gguf",
        sizeGb: 1.45,
        status: "untested" as const,
        device: "HTP0",
        contextWindow: 65536,
        strategy: "Dense Compatto",
      },
      {
        id: "Ornith-1.5-9B-Q4_0",
        fileName: "Ornith-1.5-9B-Q4_0.gguf",
        filePath: "/m/Ornith-1.5-9B-Q4_0.gguf",
        sizeGb: 5.11,
        status: "untested" as const,
        device: "HTP0",
        contextWindow: 65536,
        strategy: "Dense Compatto",
      },
    ];
    const routed = applySmallModelGpuRouting(sampleModels, "hexagon/MiniCPM5-2B-Q4_K_M", {
      mainModel: "Qwen4-35B-A3B-Q4_0",
    });
    expect(routed.find((m) => m.id === "MiniCPM5-2B-Q4_K_M")?.device).toBe("GPUOpenCL");
    expect(routed.find((m) => m.id === "Ornith-1.5-9B-Q4_0")?.device).toBe("HTP0");
    expect(routed.find((m) => m.id === "Qwen4-35B-A3B-Q4_0")?.device).toBe("HTP0,GPUOpenCL");

    // Se l'unico modello coincide con mainModel non lo degrada da HTP0 a GPUOpenCL
    const sameAsMain = applySmallModelGpuRouting([sampleModels[1]], "MiniCPM5-2B-Q4_K_M", {
      mainModel: "MiniCPM5-2B-Q4_K_M",
    });
    expect(sameAsMain[0].device).toBe("HTP0");

    // syncDiscoveredModelsToIni aggiorna un INI esistente con MiniCPM5 su HTP0 -> GPUOpenCL leggendo kilo.jsonc globale
    const storage = new Map<string, string>([
      [
        "/virtual/ws/kilo.json",
        JSON.stringify({ model: "hexagon/default", small_model: "hexagon/default" }),
      ],
      [
        "/virtual/cfg/kilo.jsonc",
        JSON.stringify({ small_model: "hexagon/MiniCPM5-2B-Q4_K_M" }),
      ],
      [
        "/virtual/models/hexagon-models.ini",
        [
          "[Qwen4-35B-A3B-Q4_0]",
          "model = /virtual/models/Qwen4-35B-A3B-Q4_0.gguf",
          "device = HTP0,GPUOpenCL",
          "tensor-split = 95,5",
          "ctx-size = 65536",
          "poll = 100",
          "",
          "[MiniCPM5-2B-Q4_K_M]",
          "model = /virtual/models/MiniCPM5-2B-Q4_K_M.gguf",
          "device = HTP0",
          "ctx-size = 65536",
          "",
        ].join("\n"),
      ],
    ]);
    const syncRes = await syncDiscoveredModelsToIni({
      modelsDir: "/virtual/models",
      iniPath: "/virtual/models/hexagon-models.ini",
      workspaceDir: "/virtual/ws",
      configDir: "/virtual/cfg",
      localAppData: "",
      skipInspection: true,
      deps: {
        listDir: async () => ["MiniCPM5-2B-Q4_K_M.gguf", "Qwen4-35B-A3B-Q4_0.gguf"],
        exists: async (p) =>
          p === "/virtual/models" ||
          p.endsWith(".gguf") ||
          storage.has(p),
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
      },
    });
    expect(syncRes.updatedModels).toContain("MiniCPM5-2B-Q4_K_M");
    const updatedIni = storage.get("/virtual/models/hexagon-models.ini")!;
    expect(updatedIni).toMatch(/\[MiniCPM5-2B-Q4_K_M\][\s\S]*device = GPUOpenCL/);
  });
});
