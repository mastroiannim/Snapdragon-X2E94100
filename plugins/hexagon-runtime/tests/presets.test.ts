import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { syncDiscoveredModelsToIni, type DiscoveredModel } from "../src/discovery.js";
import {
  isEligibleForQwen4Preset,
  reconcileCertifiedPresetsOnStartup,
  reconcileIniTextWithCertifiedPresets,
} from "../src/presets.js";

function makeMemFs(initial: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initial));
  return {
    files,
    exists: async (p: string) => files.has(p),
    readFile: async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
    writeFile: async (p: string, c: string) => {
      files.set(p, c);
    },
    mkdir: async () => {},
  };
}

describe("isEligibleForQwen4Preset (selezione agnostica)", () => {
  it("seleziona qualsiasi modello qwen4 heavy MoE Q4_0 per famiglia/taglia/quant e ignora K-Quant o altri modelli", () => {
    const baseDiscovered: DiscoveredModel = {
      id: "Custom-Qwen4-Variant",
      fileName: "custom.gguf",
      filePath: "C:\\models\\custom.gguf",
      sizeGb: 29.96,
      status: "untested",
      device: "HTP0",
      contextWindow: 65536,
      strategy: "test",
      metadata: {
        architecture: "qwen4exp",
        quant_name: "Q4_0",
        file_type: 2,
        size_gb: 29.96,
        context_length: 131072,
      },
    };

    expect(
      isEligibleForQwen4Preset(
        { name: "Custom-Qwen4-Variant", model: "C:\\models\\custom.gguf", device: "HTP0", flags: {} },
        baseDiscovered,
      ),
    ).toBe(true);

    // K-Quant (Q3_K_S) escluso
    expect(
      isEligibleForQwen4Preset(
        { name: "Qwen4-35B-A3B-Q3_K_S", model: "C:\\models\\qwen4-q3.gguf", device: "HTP0", flags: {} },
        {
          ...baseDiscovered,
          id: "Qwen4-35B-A3B-Q3_K_S",
          sizeGb: 26.65,
          metadata: { architecture: "qwen4exp", quant_name: "K-Quants", file_type: 11, size_gb: 26.65, context_length: 131072 },
        },
      ),
    ).toBe(false);

    // Famiglia diversa (gpt-oss) esclusa
    expect(
      isEligibleForQwen4Preset(
        { name: "gpt-oss-20b-Q4_0", model: "C:\\models\\gpt-oss-20b-Q4_0.gguf", device: "GPUOpenCL", flags: {} },
      ),
    ).toBe(false);

    // Eventuale sezione legacy -Quiet esclusa dalla selezione primaria
    expect(
      isEligibleForQwen4Preset(
        { name: "Qwen4-35B-A3B-Q4_0-Quiet", model: "C:\\models\\q.gguf", device: "HTP0", flags: {} },
      ),
    ).toBe(false);

    // Fallback senza metadati GGUF usando taglia stimata 35B o banda heavy da tag parametri
    expect(
      isEligibleForQwen4Preset(
        { name: "Any-Qwen4-35B-A3B-Q4_0", model: "C:\\models\\any-qwen4-35b-q4_0.gguf", device: "HTP0", flags: {} },
      ),
    ).toBe(true);
    expect(
      isEligibleForQwen4Preset(
        { name: "Any-Qwen4-48B-Q4_0", model: "C:\\models\\any-qwen4-48b-q4_0.gguf", device: "HTP0", flags: {} },
      ),
    ).toBe(true);
  });
});

describe("reconcileCertifiedPresetsOnStartup", () => {
  it("aggiorna INI obsoleto per qualsiasi modello qwen4 heavy Q4_0, restando idempotente", async () => {
    const userHome = "C:\\Users\\tester";
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const b13171 = join(userHome, "llama-cpp", "llama-b13171-bin-win-opencl-adreno-arm64", "llama-server.exe");
    const b13041 = join(userHome, "llama-cpp", "llama-bin-win-cpu-arm64", "llama-server.exe");
    const modelId = "My-Qwen4-35B-A3B-Q4_0";

    const fs = makeMemFs({
      [b13171]: "exe",
      [b13041]: "exe",
      [iniPath]: [
        "[*]",
        "flash-attn = on",
        "",
        "# Vecchio commento",
        `[${modelId}]`,
        "model = C:\\models\\My-Qwen4-35B-A3B-Q4_0.gguf",
        "device = HTP0,GPUOpenCL",
        "tensor-split = 95,5",
        "ctx-size = 65536",
        "cache-ram = 8192",
        "override-kv = tokenizer.ggml.pre=str:qwen35",
        "poll = 100",
        "",
        "# Vecchio profilo Quiet da rimuovere",
        `[${modelId}-Quiet]`,
        `model = C:\\models\\My-Qwen4-35B-A3B-Q4_0.gguf`,
        "device = HTP0",
        "ctx-size = 65536",
        "",
      ].join("\n"),
    });

    const first = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      userHome,
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      mkdir: fs.mkdir,
    });

    expect(first).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: true,
      globalConfigUpdated: false,
      matchedModelIds: [modelId],
    });

    const updatedIni = fs.files.get(iniPath)!;
    expect(updatedIni).toContain(`[${modelId}]`);
    expect(updatedIni).toContain("device = HTP0,GPUOpenCL");
    expect(updatedIni).toContain("tensor-split = 95,5");
    expect(updatedIni).toContain("load-mode = none");
    expect(updatedIni).toContain("cache-ram = 0");
    expect(updatedIni).not.toContain("cache-ram = 8192");
    expect(updatedIni).toContain("reasoning-budget = 0");
    expect(updatedIni).toContain("poll = 100");
    expect(updatedIni).toContain("llama-bin-win-cpu-arm64\\llama-server.exe");
    expect(updatedIni).not.toContain("llama-b13171-bin-win-opencl-adreno-arm64");
    expect(updatedIni).not.toContain(`[${modelId}-Quiet]`);
    expect(updatedIni).not.toContain("spec-type = draft-mtp");
    expect(updatedIni).not.toContain("override-kv = tokenizer.ggml.pre=str:qwen35");

    const second = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      userHome,
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      mkdir: fs.mkdir,
    });
    expect(second).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: false,
      globalConfigUpdated: false,
      matchedModelIds: [modelId],
    });
  });

  it("ritorna false quando INI manca, e' vuoto o non contiene modelli idonei", async () => {
    const fs = makeMemFs({
      "C:\\empty.ini": "",
      "C:\\other.ini": "[OtherModel]\nmodel = C:\\m.gguf\ndevice = GPUOpenCL\n",
    });
    expect(
      await reconcileCertifiedPresetsOnStartup({
        iniPath: "C:\\missing.ini",
        exists: fs.exists,
        readFile: fs.readFile,
        writeFile: fs.writeFile,
      }),
    ).toEqual({ hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] });

    expect(
      await reconcileCertifiedPresetsOnStartup({
        iniPath: "C:\\empty.ini",
        exists: fs.exists,
        readFile: fs.readFile,
        writeFile: fs.writeFile,
      }),
    ).toEqual({ hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] });

    expect(
      await reconcileCertifiedPresetsOnStartup({
        iniPath: "C:\\other.ini",
        exists: fs.exists,
        readFile: fs.readFile,
        writeFile: fs.writeFile,
      }),
    ).toEqual({ hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] });

    expect(
      await reconcileIniTextWithCertifiedPresets("", { exists: async () => false }),
    ).toEqual({ hasCertifiedPresets: false, iniUpdated: false, iniText: "", matchedModelIds: [] });
  });

  it("reconcile riallinea un preset INI con override-kv legacy anche senza configurazione globale", async () => {
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const modelId = "Qwen4-35B-A3B-Q4_0";
    const alignedIni = [
      `[${modelId}]`,
      "model = C:\\models\\Qwen4-35B-A3B-Q4_0.gguf",
      "device = HTP0,GPUOpenCL",
      "tensor-split = 95,5",
      "ctx-size = 65536",
      "cache-type-k = f16",
      "cache-type-v = f16",
      "load-mode = none",
      "cache-ram = 0",
      "override-tensor = ^(per_layer_token_embd|token_embd)\\.weight$=CPU",
      "reasoning-budget = 0",
      "cache-prompt = true",
      "poll = 100",
      "",
    ].join("\n");
    const fs = makeMemFs({ [iniPath]: alignedIni });

    const aligned = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(aligned).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: false,
      globalConfigUpdated: false,
      matchedModelIds: [modelId],
    });

    fs.files.set(
      iniPath,
      alignedIni.replace("reasoning-budget = 0", "override-kv = tokenizer.ggml.pre=str:qwen35\nreasoning-budget = 0"),
    );
    const fixed = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(fixed.iniUpdated).toBe(true);
    expect(fixed.globalConfigUpdated).toBe(false);
    expect(fs.files.get(iniPath)!).not.toContain("override-kv = tokenizer.ggml.pre=str:qwen35");
  });

  it("syncDiscoveredModelsToIni non sovrascrive un preset qwen4 riconciliato su HTP0,GPUOpenCL 95,5 e reconcile sincronizza il workspace INI", async () => {
    const modelsDir = "C:\\models";
    const modelPath = join(modelsDir, "Qwen4-35B-A3B-Uncensored-Q4_0.gguf");
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const workspaceDir = "C:\\workspace\\Hexagon";
    const wsIni = join(workspaceDir, "hexagon-models.ini");

    const fs = makeMemFs({
      [modelPath]: "gguf",
      [iniPath]: [
        "[*]",
        "flash-attn = on",
        "",
        "[Qwen4-35B-A3B-Uncensored-Q4_0]",
        `model = ${modelPath}`,
        "device = GPUOpenCL",
        "ctx-size = 65536",
        "",
      ].join("\n"),
      [wsIni]: "[*]\nflash-attn = on\n",
    });

    const reconciled = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      workspaceDir,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(reconciled.iniUpdated).toBe(true);
    expect(fs.files.get(wsIni)).toContain("device = HTP0,GPUOpenCL");
    expect(fs.files.get(wsIni)).toContain("tensor-split = 95,5");
    expect(fs.files.get(wsIni)).toContain("load-mode = none");
    expect(fs.files.get(wsIni)).toContain("cache-ram = 0");

    // Verifica anche propagazione inversa (workspace -> %LOCALAPPDATA%\Hexagon\hexagon-models.ini)
    const inverseIni = fs.files.get(wsIni)!;
    fs.files.set(iniPath, "[*]\nflash-attn = on\n");
    await reconcileCertifiedPresetsOnStartup({
      iniPath: wsIni,
      workspaceDir,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(fs.files.get(iniPath)).toBe(inverseIni);

    const syncRes = await syncDiscoveredModelsToIni({
      modelsDir,
      iniPath,
      registry: {
        "Qwen4-35B-A3B-Uncensored-Q4_0": {
          modelId: "Qwen4-35B-A3B-Uncensored-Q4_0",
          status: "certified",
          device: "GPUOpenCL",
          contextWindow: 65536,
        },
      },
      deps: {
        listDir: async (dir) => (dir === modelsDir ? ["Qwen4-35B-A3B-Uncensored-Q4_0.gguf"] : []),
        exists: fs.exists,
        readFile: fs.readFile,
        writeFile: fs.writeFile,
        isDirectory: async () => false,
        parseGguf: async () => ({
          architecture: "qwen4exp",
          quant_name: "Q4_0",
          file_type: 2,
          size_gb: 29.96,
          context_length: 131072,
          is_moe: true,
        }),
      },
    });
    expect(syncRes.iniUpdated).toBe(false);
    expect(fs.files.get(iniPath)).toContain("device = HTP0,GPUOpenCL");
    expect(fs.files.get(iniPath)).toContain("tensor-split = 95,5");
    expect(fs.files.get(iniPath)).toContain("load-mode = none");
    expect(fs.files.get(iniPath)).toContain("cache-ram = 0");
  });

  it("reconcile corregge flag KV mancanti nel preset INI e resta idempotente", async () => {
    const modelsDir = "C:\\models";
    const modelId = "Qwen4-35B-A3B-Uncensored-Q4_0";
    const modelPath = join(modelsDir, `${modelId}.gguf`);
    const localAppData = "C:\\Users\\tester\\AppData\\Local";
    const iniPath = join(localAppData, "Hexagon", "hexagon-models.ini");

    const fs = makeMemFs({
      [modelPath]: "gguf",
      [iniPath]: [
        "[*]",
        "flash-attn = on",
        "",
        `[${modelId}]`,
        `model = ${modelPath}`,
        "ctx-size = 65536",
        "device = HTP0,GPUOpenCL",
        "tensor-split = 95,5",
        "reasoning-budget = 0",
        "load-mode = none",
        "cache-ram = 0",
        "poll = 100",
        "",
      ].join("\n"),
    });

    const first = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      localAppData,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(first.hasCertifiedPresets).toBe(true);
    expect(first.iniUpdated).toBe(true);
    expect(first.globalConfigUpdated).toBe(false);

    const updated = fs.files.get(iniPath)!;
    expect(updated).toContain("cache-type-k = f16");
    expect(updated).toContain("cache-type-v = f16");
    expect(updated).toContain("cache-prompt = true");
    expect(updated).toContain("override-tensor = ^(per_layer_token_embd|token_embd)\\.weight$=CPU");

    const second = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      localAppData,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(second.iniUpdated).toBe(false);
    expect(second.globalConfigUpdated).toBe(false);
  });
});
