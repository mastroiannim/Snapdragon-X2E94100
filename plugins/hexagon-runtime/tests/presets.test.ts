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
  it("aggiorna INI obsoleto e kilo.jsonc globale per qualsiasi modello qwen4 heavy Q4_0, restando idempotente", async () => {
    const userHome = "C:\\Users\\tester";
    const configDir = "C:\\Users\\tester\\.config\\kilo";
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const globalCfg = join(configDir, "kilo.jsonc");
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
      [globalCfg]: JSON.stringify({
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:18803/v1", apiKey: "local" },
            models: {
              [modelId]: { name: "old", limit: { context: 65536, output: 16384 } },
              [`${modelId}-Quiet`]: { name: "old quiet", limit: { context: 65536, output: 16384 } },
            },
          },
        },
      }),
    });

    const first = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      userHome,
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      mkdir: fs.mkdir,
    });

    expect(first).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: true,
      globalConfigUpdated: true,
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

    const updatedGlobal = JSON.parse(fs.files.get(globalCfg)!);
    expect(updatedGlobal.provider.hexagon.models[modelId]).toBeDefined();
    expect(updatedGlobal.provider.hexagon.models[modelId].name).toContain("(HTP0,GPUOpenCL)");
    expect(updatedGlobal.provider.hexagon.models[`${modelId}-Quiet`]).toBeUndefined();

    const second = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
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

    // Etichetta obsoleta "(GPUOpenCL)" in kilo.jsonc viene riallineata anche se l'INI e' gia' aggiornato
    updatedGlobal.provider.hexagon.models[modelId].name = "Old Label (GPUOpenCL)";
    fs.files.set(globalCfg, JSON.stringify(updatedGlobal));
    const third = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      userHome,
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      mkdir: fs.mkdir,
    });
    expect(third).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: false,
      globalConfigUpdated: true,
      matchedModelIds: [modelId],
    });
    expect(JSON.parse(fs.files.get(globalCfg)!).provider.hexagon.models[modelId].name).toContain("(HTP0,GPUOpenCL)");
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

  it("sincronizza kilo.json se mancante del preset o con legacy Quiet e gestisce JSONC corrotto o assente", async () => {
    const configDir = "C:\\Users\\tester\\.config\\kilo";
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const globalJson = join(configDir, "kilo.json");
    const modelId = "Qwen4-35B-A3B-Q4_0";

    const fs = makeMemFs({
      [iniPath]: [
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
      ].join("\n"),
      [globalJson]: JSON.stringify({
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:18803/v1", apiKey: "local" },
            models: {},
          },
        },
      }),
    });

    const res = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(res).toEqual({
      hasCertifiedPresets: true,
      iniUpdated: false,
      globalConfigUpdated: true,
      matchedModelIds: [modelId],
    });

    // Voce legacy -Quiet presente in kilo.json viene rimossa anche se INI e' gia' allineato
    const withLegacyQuiet = JSON.parse(fs.files.get(globalJson)!);
    withLegacyQuiet.provider.hexagon.models[`${modelId}-Quiet`] = { name: "legacy", limit: { context: 65536, output: 16384 } };
    fs.files.set(globalJson, JSON.stringify(withLegacyQuiet));
    const resLegacyQuiet = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(resLegacyQuiet.globalConfigUpdated).toBe(true);
    expect(JSON.parse(fs.files.get(globalJson)!).provider.hexagon.models[`${modelId}-Quiet`]).toBeUndefined();

    fs.files.set(globalJson, "{ invalid");
    const resCorrupt = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(resCorrupt.globalConfigUpdated).toBe(false);

    fs.files.delete(globalJson);
    fs.files.set(
      iniPath,
      fs.files.get(iniPath)!.replace("reasoning-budget = 0", "override-kv = tokenizer.ggml.pre=str:qwen35\nreasoning-budget = 0"),
    );
    const resNoCfg = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(resNoCfg.iniUpdated).toBe(true);
    expect(resNoCfg.globalConfigUpdated).toBe(false);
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

  it("reconcileCertifiedPresetsOnStartup risincronizza kilo.jsonc globale se limit.output e' 16384 o manca compaction", async () => {
    const modelsDir = "C:\\models";
    const modelId = "Qwen4-35B-A3B-Uncensored-Q4_0";
    const modelPath = join(modelsDir, `${modelId}.gguf`);
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";
    const configDir = "C:\\Users\\tester\\.config\\kilo";
    const globalCfgPath = join(configDir, "kilo.jsonc");

    const fs = makeMemFs({
      [modelPath]: "gguf",
      [iniPath]: [
        "[*]",
        "flash-attn = on",
        "kv-cache-type-k = f16",
        "kv-cache-type-v = f16",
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
      [globalCfgPath]: JSON.stringify({
        provider: {
          hexagon: {
            models: {
              [modelId]: {
                name: `${modelId} (HTP0,GPUOpenCL)`,
                limit: { context: 65536, output: 16384 },
              },
            },
          },
        },
      }),
    });

    await reconcileCertifiedPresetsOnStartup({
      iniPath,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });

    const first = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(first.iniUpdated).toBe(false);
    expect(first.globalConfigUpdated).toBe(true);

    const synced = JSON.parse(fs.files.get(globalCfgPath)!) as {
      compaction?: { auto?: boolean; prune?: boolean; keep?: { tokens?: number }; buffer?: number };
      provider: { hexagon: { models: Record<string, { limit?: { context?: number; output?: number } }> } };
    };
    expect(synced.provider.hexagon.models[modelId]?.limit).toEqual({ context: 65536, output: 8192 });
    expect(synced.compaction).toEqual({
      auto: true,
      prune: true,
      keep: { tokens: 6000 },
      buffer: 8192,
    });

    const second = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(second.globalConfigUpdated).toBe(false);

    delete synced.compaction;
    fs.files.set(globalCfgPath, JSON.stringify(synced));
    const third = await reconcileCertifiedPresetsOnStartup({
      iniPath,
      configDir,
      localAppData: "C:\\Users\\tester\\AppData\\Local",
      userHome: "C:\\Users\\no-binaries",
      exists: fs.exists,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
    });
    expect(third.globalConfigUpdated).toBe(true);
  });
});
