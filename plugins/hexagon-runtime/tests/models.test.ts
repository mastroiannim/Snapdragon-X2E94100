import { describe, expect, it } from "vitest";
import {
  buildHexagonProvider,
  contextWindowFor,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  isLocalModel,
  listKnownModels,
  LOCAL_PROVIDER_ID,
  outputLimitFor,
  TESTED_CONTEXT_WINDOWS,
} from "../src/models.js";
import { parseModelsIni } from "../src/process.js";

describe("TESTED_CONTEXT_WINDOWS", () => {
  it("non pre-registra modelli locali statici (catalogo vuoto di default)", () => {
    expect(TESTED_CONTEXT_WINDOWS).toEqual({});
  });
});

describe("isLocalModel", () => {
  it("riconosce il provider hexagon", () => {
    expect(isLocalModel("hexagon")).toBe(true);
    expect(LOCAL_PROVIDER_ID).toBe("hexagon");
  });
  it("esclude provider remoti", () => {
    expect(isLocalModel("openai")).toBe(false);
    expect(isLocalModel("")).toBe(false);
  });
});

describe("contextWindowFor", () => {
  const ini = parseModelsIni(
    "[modello-a]\nctx-size = 4096\n[altro-modello]\nctx-size = 32768\n[senza-ctx]\nmodel = x.gguf\n",
  );
  const registry = {
    "modello-a": {
      modelId: "modello-a",
      status: "certified" as const,
      device: "HTP0",
      contextWindow: 131_072,
      timestamp: "2026-12-05T00:00:00Z",
    },
  };

  it("il contesto certificato in models-registry.json ha precedenza sull'INI", () => {
    expect(contextWindowFor("modello-a", ini, registry)).toBe(131_072);
  });
  it("modelli non certificati: ctx-size dall'INI", () => {
    expect(contextWindowFor("modello-a", ini)).toBe(4096);
    expect(contextWindowFor("altro-modello", ini)).toBe(32_768);
  });
  it("fallback prudente senza INI o senza ctx-size", () => {
    expect(contextWindowFor("sconosciuto")).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(contextWindowFor("senza-ctx", ini)).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(DEFAULT_CONTEXT_WINDOW).toBe(65_536);
  });
});

describe("listKnownModels", () => {
  it("nessun modello phantom senza INI o registry", () => {
    expect(listKnownModels()).toEqual([]);
  });

  it("unione INI + registry senza duplicati e device preservato", () => {
    const ini = parseModelsIni(
      "[modello-alpha]\ndevice = HTP0\nctx-size = 65536\n[extra]\ndevice = HTP0,GPUOpenCL\nctx-size = 8192\n",
    );
    const registry = {
      "modello-alpha": {
        modelId: "modello-alpha",
        status: "certified" as const,
        device: "HTP0",
        contextWindow: 65_536,
        timestamp: "2026-12-05T00:00:00Z",
      },
    };
    const models = listKnownModels(ini, registry);
    expect(models).toHaveLength(2);
    const alpha = models.find((model) => model.id === "modello-alpha");
    expect(alpha?.tested).toBe(true);
    expect(alpha?.status).toBe("certified");
    expect(alpha?.contextWindow).toBe(65_536);
    expect(alpha?.device).toBe("HTP0");
    const extra = models.find((model) => model.id === "extra");
    expect(extra?.tested).toBe(false);
    expect(extra?.status).toBe("untested");
    expect(extra?.contextWindow).toBe(8192);
    expect(extra?.device).toBe("HTP0,GPUOpenCL");
  });
});

describe("outputLimitFor", () => {
  it("proporziona il limite di output alla context window", () => {
    expect(outputLimitFor(4096)).toBe(2048);
    expect(outputLimitFor(8192)).toBe(4096);
    expect(outputLimitFor(32768)).toBe(8192);
    expect(outputLimitFor(65536)).toBe(16384);
    expect(outputLimitFor(131072)).toBe(16384);
  });
  it("contesti piccoli: minimo 1024", () => {
    expect(outputLimitFor(1024)).toBe(1024);
    expect(outputLimitFor(512)).toBe(1024);
  });
});

describe("buildHexagonProvider", () => {
  it("senza INI/registry: provider loopback OpenAI-compatible con models vuoto", () => {
    const provider = buildHexagonProvider();
    expect(provider.name).toBe("Hexagon Local Runtime");
    expect(provider.npm).toBe("@ai-sdk/openai-compatible");
    expect(provider.options).toEqual({
      baseURL: "http://127.0.0.1:18803/v1",
      apiKey: "local",
      timeout: DEFAULT_PROVIDER_TIMEOUT_MS,
    });
    expect(DEFAULT_PROVIDER_TIMEOUT_MS).toBe(600_000);
    expect(provider.models).toEqual({});
  });

  it("con INI: popola i soli modelli effettivamente configurati", () => {
    const ini = parseModelsIni(
      "[modello-base]\ndevice = HTP0\nctx-size = 4096\n[extra]\ndevice = HTP0,GPUOpenCL\nctx-size = 32768\n",
    );
    const provider = buildHexagonProvider(ini);
    expect(Object.keys(provider.models)).toEqual(["modello-base", "extra"]);
    expect(provider.models["modello-base"]).toEqual({
      name: "modello-base (HTP0)",
      limit: { context: 4096, output: 2048 },
    });
    expect(provider.models["extra"]).toEqual({
      name: "extra (HTP0,GPUOpenCL)",
      limit: { context: 32768, output: 8192 },
    });
  });

  it("propaga CERTIFIED e esclude INCOMPATIBLE da models-registry.json", () => {
    const ini = parseModelsIni(
      "[modello-incompat]\ndevice = HTP0\nctx-size = 65536\n[custom-cert]\ndevice = HTP0\nctx-size = 32768\n[broken-model]\ndevice = HTP0,GPUOpenCL\nctx-size = 65536\n[incompat-ini-fallback]\ndevice = GPUOpenCL\nctx-size = 16384\n[cert-ini-fallback]\ndevice = GPUOpenCL\nctx-size = 32768\n",
    );
    const registry = {
      "modello-incompat": {
        modelId: "modello-incompat",
        status: "incompatible" as const,
        device: "HTP0",
        contextWindow: 65536,
        error: "Crash test",
        timestamp: "2026-11-25T00:00:00Z",
      },
      "custom-cert": {
        modelId: "custom-cert",
        status: "certified" as const,
        device: "HTP0,GPUOpenCL",
        contextWindow: 131_072,
        timestamp: "2026-11-25T00:00:00Z",
      },
      "broken-model": {
        modelId: "broken-model",
        status: "incompatible" as const,
        device: "HTP0,GPUOpenCL",
        contextWindow: 65536,
        error: "0xC0000005",
        timestamp: "2026-11-25T00:00:00Z",
      },
      "registry-only-cert": {
        modelId: "registry-only-cert",
        status: "certified" as const,
        device: "GPUOpenCL",
        contextWindow: 65536,
        timestamp: "2026-11-25T00:00:00Z",
      },
      "registry-only-incompat": {
        modelId: "registry-only-incompat",
        status: "incompatible" as const,
        device: "HTP0",
        contextWindow: 16384,
        timestamp: "2026-11-25T00:00:00Z",
      },
      "zero-ctx-cert": {
        modelId: "zero-ctx-cert",
        status: "certified" as const,
        device: "HTP0",
        contextWindow: 0,
        timestamp: "2026-11-25T00:00:00Z",
      },
      "incompat-ini-fallback": {
        modelId: "incompat-ini-fallback",
        status: "incompatible" as const,
        device: "",
        contextWindow: 0,
        timestamp: "2026-11-25T00:00:00Z",
      },
      "cert-ini-fallback": {
        modelId: "cert-ini-fallback",
        status: "certified" as const,
        device: "",
        contextWindow: 0,
        timestamp: "2026-11-25T00:00:00Z",
      },
    };

    expect(contextWindowFor("custom-cert", ini, registry)).toBe(131_072);
    const known = listKnownModels(ini, registry);
    expect(known.find((m) => m.id === "modello-incompat")?.status).toBe("incompatible");
    expect(known.find((m) => m.id === "zero-ctx-cert")?.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(known.find((m) => m.id === "incompat-ini-fallback")?.device).toBe("GPUOpenCL");
    expect(known.find((m) => m.id === "cert-ini-fallback")?.device).toBe("GPUOpenCL");
    expect(known.find((m) => m.id === "custom-cert")).toMatchObject({
      status: "certified",
      tested: true,
      device: "HTP0,GPUOpenCL",
      contextWindow: 131_072,
    });
    expect(known.find((m) => m.id === "registry-only-cert")?.status).toBe("certified");

    const provider = buildHexagonProvider(ini, registry);
    expect(provider.models["modello-incompat"]).toBeUndefined();
    expect(provider.models["broken-model"]).toBeUndefined();
    expect(provider.models["registry-only-incompat"]).toBeUndefined();
    expect(provider.models["incompat-ini-fallback"]).toBeUndefined();
    expect(provider.models["custom-cert"]).toEqual({
      name: "custom-cert (HTP0,GPUOpenCL)",
      limit: { context: 131_072, output: 16_384 },
    });
    expect(provider.models["registry-only-cert"]).toEqual({
      name: "registry-only-cert (GPUOpenCL)",
      limit: { context: 65_536, output: 16_384 },
    });
  });
});
