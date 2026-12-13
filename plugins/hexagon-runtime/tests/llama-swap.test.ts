import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeBackend, resolveBackendConfig } from "../src/backend.js";
import { runBootstrapCycle } from "../src/bootstrap.js";
import type { DiscoveredModel } from "../src/discovery.js";
import { bootstrapRuntime, createHexagonHooks } from "../src/index.js";
import {
  buildLlamaSwapArgs,
  DEFAULT_HEAVY_MODEL_THRESHOLD_GB,
  DEFAULT_LLAMA_SWAP_HEALTH_CHECK_TIMEOUT,
  DEFAULT_LLAMA_SWAP_TTL,
  escapeYamlString,
  extractModelIdsFromLlamaSwapYaml,
  findManagedLlamaSwapProcesses,
  generateLlamaSwapConfig,
  isManagedLlamaSwapProcess,
  parseOrchestratorKind,
  quoteShellCommandArg,
  renderLlamaSwapConfig,
  resolveConfiguredSmallModel,
  resolveLlamaSwapConfigPath,
  resolveLlamaSwapExecutable,
  resolveOrchestratorConfig,
  syncLlamaSwapConfig,
  syncLlamaSwapConfigFromIni,
} from "../src/llama-swap.js";
import {
  defaultPaths,
  ensureServer,
  listLlamaSwapProcesses,
  parseProcessListPayload,
  probeRouter,
  reloadServerIfStale,
  restartServer,
  stopServer,
} from "../src/process.js";
import { createHexagonTools } from "../src/tools.js";
import type { SpawnFn } from "../src/types.js";
import { validateKiloConfig } from "../src/validate.js";
import { startModelWatcher } from "../src/watcher.js";
import {
  ALL_RUNTIME_FILES,
  fakeResponse,
  GENIEX_VERSION_OUTPUT,
  LLAMA_VERSION_OUTPUT,
  okExec,
  recordingExec,
  recordingFetch,
  recordingSpawn,
  recordingWriteFile,
} from "./helpers.js";

const savedEnvOrchestrator = process.env.HEXAGON_ORCHESTRATOR;
const savedEnvSwapExe = process.env.HEXAGON_LLAMA_SWAP_EXE;

afterEach(() => {
  if (savedEnvOrchestrator === undefined) delete process.env.HEXAGON_ORCHESTRATOR;
  else process.env.HEXAGON_ORCHESTRATOR = savedEnvOrchestrator;
  if (savedEnvSwapExe === undefined) delete process.env.HEXAGON_LLAMA_SWAP_EXE;
  else process.env.HEXAGON_LLAMA_SWAP_EXE = savedEnvSwapExe;
});

function makeModelsFixture(): DiscoveredModel[] {
  return [
    {
      id: "Model-MoE-24B-Q4_K_M",
      fileName: "Model-MoE-24B-Q4_K_M.gguf",
      filePath: "C:\\Users\\Mario Rossi\\My Models\\MoE24\\Model-MoE-24B-Q4_K_M.gguf",
      sizeGb: 23.33,
      status: "certified",
      device: "HTP0,GPUOpenCL",
      tensorSplit: "85,15",
      contextWindow: 131_072,
      strategy: "MoE Gigante K-Quants",
    },
    {
      id: "Model-MoE-35B-Q4_0",
      fileName: "Model-MoE-35B-Q4_0.gguf",
      filePath: "C:\\Users\\Mario Rossi\\My Models\\MoE35\\Model-MoE-35B-Q4_0.gguf",
      sizeGb: 19.41,
      status: "untested",
      device: "HTP0,GPUOpenCL",
      tensorSplit: "50,50",
      contextWindow: 65_536,
      strategy: "MoE Gigante Q4_0",
      mmprojPath: "C:\\Users\\Mario Rossi\\My Models\\MoE35\\mmproj \"vision\"\\mmproj-moe35-f16.gguf",
    },
    {
      id: "Model-Dense-9B-Q4_0",
      fileName: "Model-Dense-9B-Q4_0.gguf",
      filePath: "C:\\Users\\Mario Rossi\\My Models\\Model-Dense-9B-Q4_0.gguf",
      sizeGb: 5.11,
      status: "certified",
      device: "HTP0",
      contextWindow: 65_536,
      strategy: "Dense Compatto",
    },
    {
      id: "Model-Small-2B-Q4_K_M",
      fileName: "Model-Small-2B-Q4_K_M.gguf",
      filePath: "C:\\Users\\Mario Rossi\\My Models\\Model-Small-2B-Q4_K_M.gguf",
      sizeGb: 1.45,
      status: "certified",
      device: "HTP0",
      contextWindow: 65_536,
      strategy: "Dense Compatto",
    },
    {
      id: "broken-clip-model",
      fileName: "broken-clip-model.gguf",
      filePath: "C:\\Users\\Mario Rossi\\My Models\\broken-clip-model.gguf",
      sizeGb: 18.0,
      status: "incompatible",
      device: "HTP0",
      contextWindow: 32_768,
      strategy: "Incompatibile",
    },
  ];
}

function swapHealthResponse(url: string, models: string[] = ["Model-Dense-9B-Q4_0"]) {
  if (url.endsWith("/health")) {
    return {
      status: 200,
      ok: true,
      json: async () => {
        throw new Error("plain text OK");
      },
      text: async () => "OK",
    };
  }
  return fakeResponse(200, { object: "list", data: models.map((id) => ({ id })) });
}

describe("llama-swap.ts — YAML deterministico, escaping Windows, gruppi RAM e TTL", () => {
  it("renderLlamaSwapConfig propaga overrideKv e poll nella YAML", () => {
    const baseModel = makeModelsFixture()[2];
    const yaml = renderLlamaSwapConfig(
      [{ ...baseModel, overrideKv: "tokenizer.ggml.pre=str:qwen35", poll: 100 }],
      {
        runtimeDir: "C:\\Program Files\\Hexagon Runtime\\bin",
        serverExe: "C:\\Program Files\\Hexagon Runtime\\bin\\llama-server.exe",
        tuning: { loadMode: "mlock" },
        aliases: {},
        env: {},
      },
    );
    expect(yaml).toContain("--override-kv tokenizer.ggml.pre=str:qwen35");
    expect(yaml).toContain("--poll 100");
  });

  it("renderLlamaSwapConfig genera YAML deterministico con percorsi Windows con spazi/backslash, MoE tensor-split, mmproj, esclusione incompatible, gruppi e ttl", () => {
    const models = makeModelsFixture();
    const opts = {
      runtimeDir: "C:\\Program Files\\Hexagon Runtime\\bin",
      serverExe: "C:\\Program Files\\Hexagon Runtime\\bin\\llama-server.exe",
      smallModel: "hexagon/Model-Small-2B-Q4_K_M",
      tuning: {
        loadMode: "mmap" as const,
        cacheTypeK: "q8_0" as const,
        cacheTypeV: "q4_0" as const,
        htpOpBatch: 1024,
        htpVtcmSize: "16M",
      },
      aliases: {
        "Model-Dense-9B-Q4_0": ["sample-default", "Model-MoE-24B-Q4_K_M"],
      },
      env: {},
      platform: "win32" as const,
    };

    const yaml1 = renderLlamaSwapConfig(models, opts);
    const yaml2 = renderLlamaSwapConfig(models, opts);
    expect(yaml1).toBe(yaml2);

    // Header e healthCheckTimeout
    expect(yaml1).toContain(`healthCheckTimeout: ${DEFAULT_LLAMA_SWAP_HEALTH_CHECK_TIMEOUT}`);
    expect(DEFAULT_HEAVY_MODEL_THRESHOLD_GB).toBe(13.5);
    expect(DEFAULT_LLAMA_SWAP_TTL).toBe(300);

    // Esclusione modelli incompatible
    expect(yaml1).not.toContain("broken-clip-model");

    // Verifica cmd con buildDirectArgs, --port ${PORT}, --host 127.0.0.1, tensor-split, mmproj e backslash/spazi escapati
    expect(yaml1).toContain("--host 127.0.0.1 --port ${PORT}");
    expect(yaml1).toContain("-lm mmap");
    expect(yaml1).toContain("-cram 2048");
    expect(yaml1).toContain("-ctk q8_0 -ctv q4_0");
    expect(yaml1).toContain("-dev HTP0,GPUOpenCL");
    expect(yaml1).toContain("-ts 85,15");
    expect(yaml1).toContain("-ts 50,50");
    expect(yaml1).toContain(
      String.raw`--mmproj \"C:\\Users\\Mario Rossi\\My Models\\MoE35\\mmproj \\\"vision\\\"\\mmproj-moe35-f16.gguf\"`,
    );
    expect(yaml1).toContain(
      String.raw`\"C:\\Program Files\\Hexagon Runtime\\bin\\llama-server.exe\"`,
    );
    expect(yaml1).toContain(
      String.raw`\"C:\\Users\\Mario Rossi\\My Models\\MoE24\\Model-MoE-24B-Q4_K_M.gguf\"`,
    );

    // Env per-modello
    expect(yaml1).toContain('"ADSP_LIBRARY_PATH=C:\\\\Program Files\\\\Hexagon Runtime\\\\bin"');
    expect(yaml1).toContain('"GGML_HEXAGON_OPBATCH=1024"');
    expect(yaml1).toContain('"GGML_HEXAGON_VTCM_SIZE=16M"');

    // TTL e aliases (senza collisione con ID esistenti)
    expect(yaml1).toContain("ttl: 300");
    expect(yaml1).toContain('- "sample-default"');
    expect(yaml1).toContain('- "Model-Dense-9B-Q4_0.gguf"');
    expect(yaml1).toContain('- "hexagon/Model-Dense-9B-Q4_0"');
    expect(yaml1).not.toContain('      - "Model-MoE-24B-Q4_K_M"\n    aliases');

    // Gruppi di esclusione mutua (>13.5 GB) e small_model persistente separato
    expect(yaml1).toContain("groups:\n");
    expect(yaml1).toContain("  heavy:\n    swap: true\n    exclusive: true\n    members:");
    expect(yaml1).toContain("  standard:\n    swap: true\n    exclusive: true\n    members:\n      - \"Model-Dense-9B-Q4_0\"");
    expect(yaml1).toContain("  small:\n    persistent: true\n    swap: false\n    exclusive: false\n    members:\n      - \"Model-Small-2B-Q4_K_M\"");

    // Estrazione model ID coerente
    expect(extractModelIdsFromLlamaSwapYaml(yaml1)).toEqual([
      "Model-MoE-24B-Q4_K_M",
      "Model-MoE-35B-Q4_0",
      "Model-Dense-9B-Q4_0",
      "Model-Small-2B-Q4_K_M",
    ]);
  });

  it("quoteShellCommandArg applica regole CommandLineToArgvW su Windows e shlex POSIX altrove", () => {
    expect(quoteShellCommandArg("${PORT}", "win32")).toBe("${PORT}");
    expect(quoteShellCommandArg("", "win32")).toBe('""');
    expect(quoteShellCommandArg("-lm", "win32")).toBe("-lm");
    expect(
      quoteShellCommandArg("^(per_layer_token_embd|token_embd)\\.weight$=CPU", "win32"),
    ).toBe('"^(per_layer_token_embd|token_embd)\\.weight$=CPU"');
    expect(quoteShellCommandArg("C:\\trailing\\dir\\", "win32")).toBe('"C:\\trailing\\dir\\\\"');
    expect(quoteShellCommandArg('foo\\"bar', "win32")).toBe('"foo\\\\\\"bar"');
    expect(quoteShellCommandArg('C:\\path\\with space\\"q', "linux")).toBe('"C:\\\\path\\\\with space\\\\\\"q"');

    const otRegex = "^(per_layer_token_embd|token_embd)\\.weight$=CPU";
    const qwenYaml = renderLlamaSwapConfig(
      [
        {
          id: "Qwen4-35B-A3B-Uncensored-Q4_0",
          fileName: "Qwen4-35B-A3B-Uncensored-Q4_0.gguf",
          filePath: "C:\\models\\Qwen4.gguf",
          sizeGb: 29.96,
          status: "certified",
          device: "HTP0,GPUOpenCL",
          tensorSplit: "95,5",
          contextWindow: 65536,
          poll: 100,
          extraFlags: {
            "cache-type-k": "f16",
            "cache-type-v": "f16",
            "override-tensor": otRegex,
            "reasoning-budget": "0",
            "cache-prompt": "true",
          },
        },
      ],
      {
        runtimeDir: "C:\\Users\\tester\\llama-cpp\\llama-bin-win-cpu-arm64",
        platform: "win32",
        env: {},
      },
    );
    expect(qwenYaml).toContain("-lm none -cram 2048");
    expect(qwenYaml).toContain(String.raw`-ot \"^(per_layer_token_embd|token_embd)\\.weight$=CPU\"`);
    expect(qwenYaml).toContain("-ts 95,5");
    expect(qwenYaml).toContain("--poll 100");
  });

  it("renderLlamaSwapConfig gestisce opzioni ttl/smallModelTtl/groups/chiavi speciali/lista vuota e validazione", () => {
    const emptyYaml = renderLlamaSwapConfig([], { env: {} });
    expect(emptyYaml).toContain("models: {}");
    expect(emptyYaml).not.toContain("groups:");
    expect(extractModelIdsFromLlamaSwapYaml(emptyYaml)).toEqual([]);

    const lightOnly: DiscoveredModel[] = [
      {
        id: "true",
        fileName: "true.gguf",
        filePath: "C:/m/true.gguf",
        sizeGb: 2.0,
        status: "certified",
        device: "HTP0",
        contextWindow: 65_536,
        strategy: "Dense",
      },
      {
        id: "model:colon",
        fileName: "model:colon.gguf",
        filePath: "",
        sizeGb: 4.0,
        status: "untested",
        device: "HTP0",
        contextWindow: 32_768,
        strategy: "Dense",
      },
    ];
    const noGroups = renderLlamaSwapConfig(lightOnly, {
      healthCheckTimeout: 90,
      ttl: 0,
      includeDefaultAliases: false,
      env: {},
    });
    expect(noGroups).toContain("healthCheckTimeout: 90");
    expect(noGroups).toContain("ttl: 0");
    expect(noGroups).toContain('  "true":');
    expect(noGroups).toContain('  "model:colon":');
    expect(noGroups).not.toContain("groups:");
    expect(noGroups).not.toContain("aliases:");
    expect(extractModelIdsFromLlamaSwapYaml(noGroups)).toEqual(["true", "model:colon"]);

    const customGroups = renderLlamaSwapConfig(makeModelsFixture(), {
      smallModel: "Model-Small-2B-Q4_K_M",
      smallModelTtl: 0,
      ttl: 180,
      groups: {
        custom: { swap: true, exclusive: false, members: ["Model-Dense-9B-Q4_0"] },
      },
      env: {},
    });
    expect(customGroups).toContain("ttl: 180");
    expect(customGroups).toContain("ttl: 0");
    expect(customGroups).toContain("  custom:");
    expect(
      renderLlamaSwapConfig(makeModelsFixture(), { groups: false, env: {} }),
    ).not.toContain("groups:");
    expect(
      renderLlamaSwapConfig(makeModelsFixture(), { groups: {}, env: {} }),
    ).not.toContain("groups:");

    expect(escapeYamlString("a\n\r\t\0\x07\"\\")).toBe('"a\\n\\r\\t\\0\\x07\\"\\\\"');
    expect(() => renderLlamaSwapConfig([], { healthCheckTimeout: 0 })).toThrow(/healthCheckTimeout/);
    expect(() => renderLlamaSwapConfig([], { ttl: -5 })).toThrow(/ttl/);
    expect(() => renderLlamaSwapConfig([], { smallModelTtl: -1 })).toThrow(/smallModelTtl/);

    expect(
      extractModelIdsFromLlamaSwapYaml(
        "# commento\nmodels:\n  'single''quote':\n    cmd: \"x\"\n  \"bad\\\\\":\n    ttl: 1\n  \"non\\json\":\n    ttl: 1\n  \"unclosed:\n    ttl: 1\ngroups:\n  g:\n    swap: true\n",
      ),
    ).toEqual(["single'quote", "bad\\", "non\\json"]);
    expect(extractModelIdsFromLlamaSwapYaml("")).toEqual([]);
  });

  it("generateLlamaSwapConfig e syncLlamaSwapConfig scrivono solo se il contenuto cambia", async () => {
    const files = new Map<string, string>();
    const dirs = new Set<string>(["/virtual/models"]);
    const exists = vi.fn(async (p: string) => files.has(p) || dirs.has(p));
    const readFile = vi.fn(async (p: string) => files.get(p) ?? "");
    const writeFile = vi.fn(async (p: string, c: string) => {
      files.set(p, c);
      dirs.add("/virtual/cfg");
    });
    const mkdir = vi.fn(async (p: string) => {
      dirs.add(p);
    });

    const res1 = await syncLlamaSwapConfig({
      modelsDir: "/virtual/models",
      configPath: "/virtual/cfg/llama-swap.yaml",
      runtimeDir: "/virtual/bin",
      skipInspection: true,
      env: {},
      deps: {
        listDir: async () => ["m1.gguf"],
        exists,
        readFile,
        writeFile,
        mkdir,
      },
    });
    expect(res1.created).toBe(true);
    expect(res1.updated).toBe(true);
    expect(res1.models).toEqual(["m1"]);
    expect(mkdir).toHaveBeenCalledWith("/virtual/cfg");
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Seconda sync identica: nessuna riscrittura per non triggerare --watch-config
    const res2 = await syncLlamaSwapConfig({
      modelsDir: "/virtual/models",
      configPath: "/virtual/cfg/llama-swap.yaml",
      runtimeDir: "/virtual/bin",
      skipInspection: true,
      env: {},
      deps: {
        listDir: async () => ["m1.gguf"],
        exists,
        readFile,
        writeFile,
        mkdir,
      },
    });
    expect(res2.updated).toBe(false);
    expect(res2.created).toBe(false);
    expect(writeFile).toHaveBeenCalledTimes(1);

    // Nessun modello valido: errore descrittivo
    await expect(
      generateLlamaSwapConfig({
        modelsDir: "/virtual/empty",
        deps: {
          listDir: async () => [],
          exists: async () => false,
        },
      }),
    ).rejects.toThrow(/Nessun modello GGUF valido/);

    // resolveConfiguredSmallModel: esplicito, BOM/jsonc, corrotto, assente
    expect(
      await resolveConfiguredSmallModel({
        explicitSmallModel: "hexagon/explicit-small",
        workspaceDir: "/ws",
        exists: async () => false,
        readFile: async () => "",
      }),
    ).toBe("hexagon/explicit-small");
    expect(
      await resolveConfiguredSmallModel({
        workspaceDir: "/ws",
        configDir: "/cfg",
        exists: async (p) => p.replace(/\\/g, "/").endsWith("/cfg/kilo.jsonc"),
        readFile: async () => '\uFEFF{\n  // commento\n  "small_model": "hexagon/from-bom",\n}',
      }),
    ).toBe("hexagon/from-bom");
    expect(
      await resolveConfiguredSmallModel({
        workspaceDir: "/ws",
        configDir: "/cfg",
        exists: async () => true,
        readFile: async () => "{broken json",
      }),
    ).toBeUndefined();

    // syncLlamaSwapConfigFromIni: tensorSplit, mmproj, idempotenza
    const iniMem = new Map<string, string>();
    const iniTextWithCram =
      "[*]\ncache-ram = 2048\n[m]\nmodel = C:\\m\\m.gguf\ndevice = HTP0,GPUOpenCL\ntensor-split = 80,20\ncache-ram = 0\nmmproj = C:\\m\\mm.gguf\n";
    const iniSync1 = await syncLlamaSwapConfigFromIni({
      iniText: iniTextWithCram,
      configPath: "/virtual/ini-swap.yaml",
      runtimeDir: "C:\\bin",
      env: {},
      deps: {
        exists: async (p) => iniMem.has(p) || p === "/virtual",
        readFile: async (p) => iniMem.get(p) ?? "",
        writeFile: async (p, c) => {
          iniMem.set(p, c);
        },
      },
    });
    expect(iniSync1.updated).toBe(true);
    expect(iniSync1.yamlContent).toContain("-cram 0");
    expect(iniSync1.yamlContent).toContain("-ts 80,20");
    expect(iniSync1.yamlContent).toContain("--mmproj");
    const iniSync2 = await syncLlamaSwapConfigFromIni({
      iniText: iniTextWithCram,
      configPath: "/virtual/ini-swap.yaml",
      runtimeDir: "C:\\bin",
      env: {},
      deps: {
        exists: async (p) => iniMem.has(p) || p === "/virtual",
        readFile: async (p) => iniMem.get(p) ?? "",
        writeFile: async (p, c) => {
          iniMem.set(p, c);
        },
      },
    });
    expect(iniSync2.updated).toBe(false);
  });

  it("syncLlamaSwapConfigFromIni popola sizeGb tramite stat (incluso fallback fs.stat) e stima da ID, generando il gruppo heavy", async () => {
    const iniMem = new Map<string, string>();
    const iniText = [
      "[custom-large]",
      "model = /models/custom-large.gguf",
      "device = HTP0,GPUOpenCL",
      "",
      "[Model-Dense-27B-Q4_0]",
      "model = /models/missing-27b.gguf",
      "device = HTP0,GPUOpenCL",
      "",
      "[zero-size-2b-model]",
      "model = /models/zero-size.gguf",
      "device = HTP0",
      "",
      "[Model-Dense-9B-Q4_0]",
      "model = /models/err-9b.gguf",
      "device = HTP0",
      "",
    ].join("\n");

    const statRes = await syncLlamaSwapConfigFromIni({
      iniText,
      configPath: "/virtual/heavy-swap.yaml",
      runtimeDir: "C:\\bin",
      env: {},
      deps: {
        exists: async (p) => iniMem.has(p) || p === "/virtual",
        readFile: async (p) => iniMem.get(p) ?? "",
        writeFile: async (p, c) => {
          iniMem.set(p, c);
        },
        stat: async (p) => {
          if (p === "/models/custom-large.gguf") return { size: 16 * 1_073_741_824 };
          if (p === "/models/zero-size.gguf") return { size: 0 };
          throw new Error("ENOENT");
        },
      },
    });

    expect(statRes.updated).toBe(true);
    // custom-large (16 GB via stat) e Model-Dense-27B-Q4_0 (15.12 GB stimati da ID) entrano in heavy; gli altri in standard
    expect(statRes.yamlContent).toContain(
      '  heavy:\n    swap: true\n    exclusive: true\n    members:\n      - "custom-large"\n      - "Model-Dense-27B-Q4_0"',
    );
    expect(statRes.yamlContent).toContain(
      '  standard:\n    swap: true\n    exclusive: true\n    members:\n      - "zero-size-2b-model"\n      - "Model-Dense-9B-Q4_0"',
    );

    // Verifica fallback automatico su node:fs/promises stat quando deps.stat e' omesso e il file esiste su disco
    const tempDir = mkdtempSync(join(tmpdir(), "hexagon-ini-stat-"));
    try {
      const realModelPath = join(tempDir, "real-small.gguf");
      writeFileSync(realModelPath, "1234", "utf-8");
      const swapOut = join(tempDir, "llama-swap.yaml");
      const diskFiles = new Map<string, string>();
      const diskRes = await syncLlamaSwapConfigFromIni({
        iniText: `[real-small]\nmodel = ${realModelPath}\ndevice = HTP0\n[Model-Dense-27B-Q4_0]\nmodel = ${join(tempDir, "absent-27b.gguf")}\ndevice = HTP0\n`,
        configPath: swapOut,
        runtimeDir: "C:\\bin",
        env: {},
        deps: {
          exists: async (p) => p === realModelPath || p === tempDir || diskFiles.has(p),
          readFile: async (p) => diskFiles.get(p) ?? "",
          writeFile: async (p, c) => {
            diskFiles.set(p, c);
          },
        },
      });
      expect(diskRes.yamlContent).toContain(
        '  heavy:\n    swap: true\n    exclusive: true\n    members:\n      - "Model-Dense-27B-Q4_0"',
      );
      expect(diskRes.yamlContent).toContain(
        '  standard:\n    swap: true\n    exclusive: true\n    members:\n      - "real-small"',
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("llama-swap.ts — buildLlamaSwapArgs, parsing orchestratore, risoluzione binario e config path", () => {
  it("parseOrchestratorKind e resolveOrchestratorConfig rispettano precedenza e default llama-server", () => {
    expect(parseOrchestratorKind("LLAMA-SERVER")).toBe("llama-server");
    expect(parseOrchestratorKind(" llama-swap ")).toBe("llama-swap");
    expect(() => parseOrchestratorKind("invalid", "--orchestrator")).toThrow(
      /Orchestratore non valido 'invalid' \(--orchestrator\)/,
    );
    expect(() => parseOrchestratorKind("bad")).toThrow(/valori supportati/);

    expect(resolveOrchestratorConfig({ env: {} })).toBe("llama-server");
    expect(resolveOrchestratorConfig({ env: { HEXAGON_ORCHESTRATOR: "llama-swap" } })).toBe(
      "llama-swap",
    );
    expect(
      resolveOrchestratorConfig({
        orchestrator: "llama-server",
        env: { HEXAGON_ORCHESTRATOR: "llama-swap" },
      }),
    ).toBe("llama-server");
    expect(
      resolveOrchestratorConfig({
        env: {},
        workspaceOptions: { orchestrator: "llama-swap" },
        globalOptions: { orchestrator: "llama-server" },
      }),
    ).toBe("llama-swap");
    expect(
      resolveOrchestratorConfig({
        env: {},
        workspaceOptions: {},
        globalOptions: { orchestrator: "llama-swap" },
      }),
    ).toBe("llama-swap");
  });

  it("resolveLlamaSwapConfigPath risolve workspace > LOCALAPPDATA > homedir", () => {
    expect(
      resolveLlamaSwapConfigPath({
        workspaceDir: "C:/ws",
        localAppData: "C:/Users/demo/AppData/Local",
        exists: (p) => p.includes("ws"),
      }),
    ).toBe("C:\\ws\\llama-swap.yaml");
    expect(
      resolveLlamaSwapConfigPath({
        workspaceDir: "C:/ws",
        localAppData: "C:/Users/demo/AppData/Local",
        exists: () => false,
      }),
    ).toBe("C:\\Users\\demo\\AppData\\Local\\Hexagon\\llama-swap.yaml");
    expect(
      resolveLlamaSwapConfigPath({
        workspaceDir: "C:/ws",
        localAppData: "",
        exists: () => false,
      }),
    ).toBe("C:\\ws\\llama-swap.yaml");

    const savedLocal = process.env.LOCALAPPDATA;
    delete process.env.LOCALAPPDATA;
    try {
      expect(resolveLlamaSwapConfigPath({ exists: () => false })).toContain("llama-swap.yaml");
    } finally {
      if (savedLocal !== undefined) process.env.LOCALAPPDATA = savedLocal;
    }
  });

  it("buildLlamaSwapArgs impone binding loopback rigoroso e --watch-config", () => {
    expect(
      buildLlamaSwapArgs({ configPath: "C:\\Hexagon\\llama-swap.yaml" }),
    ).toEqual([
      "--listen",
      "127.0.0.1:18803",
      "--config",
      "C:\\Hexagon\\llama-swap.yaml",
      "--watch-config",
    ]);
    expect(
      buildLlamaSwapArgs({
        configPath: "/etc/llama-swap.yaml",
        host: "::1",
        port: 19100,
        watchConfig: false,
      }),
    ).toEqual(["--listen", "[::1]:19100", "--config", "/etc/llama-swap.yaml"]);

    expect(() =>
      buildLlamaSwapArgs({ configPath: "c.yaml", host: "0.0.0.0", port: 18803 }),
    ).toThrow(/Binding non loopback rifiutato/);
    expect(() =>
      buildLlamaSwapArgs({ configPath: "c.yaml", host: "192.168.1.50", port: 18803 }),
    ).toThrow(/Binding non loopback rifiutato/);
    expect(() =>
      buildLlamaSwapArgs({ configPath: "c.yaml", host: "127.0.0.1", port: 0 }),
    ).toThrow(/Porta non valida/);
  });

  it("resolveLlamaSwapExecutable cerca opzione, HEXAGON_LLAMA_SWAP_EXE, PATH e fallisce chiaramente se assente", async () => {
    const byOpt = await resolveLlamaSwapExecutable({
      llamaSwapExe: "D:\\tools\\llama-swap.exe",
      exists: async (p) => p === "D:\\tools\\llama-swap.exe",
    });
    expect(byOpt).toEqual({ found: true, exePath: "D:\\tools\\llama-swap.exe", source: "option" });

    const missingOpt = await resolveLlamaSwapExecutable({
      llamaSwapExe: "D:\\missing\\llama-swap.exe",
      exists: async () => false,
    });
    expect(missingOpt.found).toBe(false);
    expect(missingOpt.reason).toContain("nessun download automatico");

    const byEnv = await resolveLlamaSwapExecutable({
      env: { HEXAGON_LLAMA_SWAP_EXE: "E:\\bin\\llama-swap.exe" },
      exists: async (p) => p === "E:\\bin\\llama-swap.exe",
    });
    expect(byEnv).toEqual({ found: true, exePath: "E:\\bin\\llama-swap.exe", source: "env" });

    const missingEnv = await resolveLlamaSwapExecutable({
      env: { HEXAGON_LLAMA_SWAP_EXE: "E:\\missing\\llama-swap.exe" },
      exists: async () => false,
    });
    expect(missingEnv.found).toBe(false);
    expect(missingEnv.reason).toContain("HEXAGON_LLAMA_SWAP_EXE");

    const byPath = await resolveLlamaSwapExecutable({
      env: { PATH: ';"C:\\Program Files\\llama-swap";C:\\Windows' },
      platform: "win32",
      exists: async (p) => p.replace(/\\/g, "/") === "C:/Program Files/llama-swap/llama-swap.exe",
    });
    expect(byPath.found).toBe(true);
    expect(byPath.source).toBe("path");

    const byWhich = await resolveLlamaSwapExecutable({
      env: { PATH: "/usr/bin" },
      platform: "linux",
      exists: async (p) => p === "/opt/bin/llama-swap",
      exec: async () => okExec("/opt/bin/llama-swap\n"),
    });
    expect(byWhich).toEqual({ found: true, exePath: "/opt/bin/llama-swap", source: "path" });

    const notFound = await resolveLlamaSwapExecutable({
      env: { PATH: "C:\\empty" },
      platform: "win32",
      exists: async () => false,
      exec: async () => {
        throw new Error("where failed");
      },
    });
    expect(notFound.found).toBe(false);
    expect(notFound.reason).toContain("PATH");
    expect(notFound.reason).toContain("HEXAGON_LLAMA_SWAP_EXE");
    expect(notFound.reason).toContain("nessun download automatico");
  });
});

describe("isManagedLlamaSwapProcess e probeRouter", () => {
  it("isManagedLlamaSwapProcess accetta solo istanze con ExecutablePath, --config e --listen allineati", () => {
    const valid = {
      pid: 7001,
      executablePath: "C:/tools/llama-swap.exe",
      commandLine:
        '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803 --config "C:/Users/My User/llama-swap.yaml" --watch-config',
    };
    const scope = {
      llamaSwapExe: "C:/tools/llama-swap.exe",
      configPath: "C:/Users/My User/llama-swap.yaml",
      host: "127.0.0.1",
      port: 18803,
    };

    expect(isManagedLlamaSwapProcess(valid, scope)).toBe(true);
    expect(isManagedLlamaSwapProcess(valid, {})).toBe(true);
    expect(
      isManagedLlamaSwapProcess(
        {
          pid: 7002,
          executablePath: "/usr/local/bin/llama-swap",
          commandLine:
            "/usr/local/bin/llama-swap --listen=[::1]:19000 --config=/etc/llama-swap.yaml",
        },
        { host: "::1", port: 19000, configPath: "/etc/llama-swap.yaml" },
      ),
    ).toBe(true);

    // Rifiuti rigorosi
    expect(isManagedLlamaSwapProcess({ ...valid, pid: 0 }, scope)).toBe(false);
    expect(isManagedLlamaSwapProcess({ ...valid, commandLine: "  " }, scope)).toBe(false);
    expect(isManagedLlamaSwapProcess({ ...valid, executablePath: undefined }, scope)).toBe(false);
    expect(
      isManagedLlamaSwapProcess({ ...valid, executablePath: "D:/other/llama-swap.exe" }, scope),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { pid: 10, executablePath: "C:/bin/llama-server.exe", commandLine: "llama-server.exe --listen 127.0.0.1:18803 --config c.yaml" },
        {},
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803 --config C:/other/other.yaml' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --config "C:/Users/My User/llama-swap.yaml"' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen invalid --config "C:/Users/My User/llama-swap.yaml"' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18804 --config "C:/Users/My User/llama-swap.yaml"' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen 0.0.0.0:18803 --config "C:/Users/My User/llama-swap.yaml"' },
        scope,
      ),
    ).toBe(false);
    expect(
      isManagedLlamaSwapProcess(
        { ...valid, commandLine: '"C:/tools/llama-swap.exe" --listen :18803 --config "C:/Users/My User/llama-swap.yaml"' },
        scope,
      ),
    ).toBe(false);

    expect(
      findManagedLlamaSwapProcesses(
        [
          valid,
          { ...valid, pid: 88, commandLine: '"C:/tools/llama-swap.exe" --listen 127.0.0.1:9999 --config x.yaml' },
        ],
        scope,
      ).map((p) => p.pid),
    ).toEqual([7001]);
  });

  it("probeRouter riconosce /v1/models e /health plain-text 'OK' (e JSON 'OK') esposti da llama-swap", async () => {
    const modelsProbe = await probeRouter({
      fetch: recordingFetch((call) => swapHealthResponse(call.url, ["m1"])).fn,
    });
    expect(modelsProbe).toEqual({ listening: true, identified: true });

    const plainHealthProbe = await probeRouter({
      host: "::1",
      port: 18803,
      fetch: async (url) => {
        if (url.endsWith("/v1/models")) return fakeResponse(404);
        return {
          status: 200,
          ok: true,
          json: async () => {
            throw new Error("not json");
          },
          text: async () => "OK\n",
        };
      },
    });
    expect(plainHealthProbe).toEqual({ listening: true, identified: true });

    const jsonStringOkProbe = await probeRouter({
      fetch: async (url) => {
        if (url.endsWith("/v1/models")) return fakeResponse(503);
        return fakeResponse(200, "OK");
      },
    });
    expect(jsonStringOkProbe).toEqual({ listening: true, identified: true });

    const jsonStatusEmptyTextProbe = await probeRouter({
      fetch: async (url) => {
        if (url.endsWith("/v1/models")) return fakeResponse(503);
        return {
          status: 200,
          ok: true,
          json: async () => ({ status: "ok" }),
          text: async () => "",
        };
      },
    });
    expect(jsonStatusEmptyTextProbe).toEqual({ listening: true, identified: true });

    const foreignTextProbe = await probeRouter({
      fetch: async (url) => {
        if (url.endsWith("/v1/models")) return fakeResponse(404);
        return {
          status: 200,
          ok: true,
          json: async () => {
            throw new Error("not json");
          },
          text: async () => "nginx welcome",
        };
      },
    });
    expect(foreignTextProbe).toEqual({ listening: true, identified: false });
  });
});

describe("Lifecycle process/bootstrap/watcher/tools con orchestrator llama-swap", () => {
  it("ensureServer avvia llama-swap su loopback, rifiuta porta occupata e fallisce se binario manca", async () => {
    const baseOpts = {
      orchestrator: "llama-swap" as const,
      runtimeDir: "C:\\bin",
      serverExe: "C:\\bin\\llama-server.exe",
      iniPath: "C:\\repo\\hexagon-models.ini",
      modelsDir: "C:\\models",
      llamaSwapConfigPath: "C:\\repo\\llama-swap.yaml",
    };

    // 1. Già attivo e identificato -> nessuna spawn
    const activeSpawn = recordingSpawn(1);
    const alreadyUp = await ensureServer({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url),
      spawn: activeSpawn.fn,
    });
    expect(alreadyUp.started).toBe(false);
    expect(alreadyUp.reason).toContain("llama-swap identificato");
    expect(activeSpawn.calls).toHaveLength(0);

    // 2. Processo estraneo sulla porta -> rifiuta
    await expect(
      ensureServer({
        ...baseOpts,
        fetch: async () => fakeResponse(200, { app: "foreign" }),
        spawn: activeSpawn.fn,
      }),
    ).rejects.toThrow(/non identificato come llama-swap/);

    // 3. Binario mancante -> errore chiaro senza download
    await expect(
      ensureServer({
        ...baseOpts,
        fetch: async () => {
          throw new Error("ECONNREFUSED");
        },
        spawn: activeSpawn.fn,
        exists: async () => false,
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
        env: { PATH: "" },
      }),
    ).rejects.toThrow(/Binario llama-swap non trovato nel PATH ne' in HEXAGON_LLAMA_SWAP_EXE/);

    // 4. Avvio riuscito via HEXAGON_LLAMA_SWAP_EXE
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(5555);
    const started = await ensureServer({
      ...baseOpts,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
      spawn,
      exists: async (p) => p === "C:\\tools\\llama-swap.exe",
      env: { HEXAGON_LLAMA_SWAP_EXE: "C:\\tools\\llama-swap.exe" },
      watchConfig: false,
    });
    expect(started.started).toBe(true);
    expect(started.pid).toBe(5555);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command).toBe("C:\\tools\\llama-swap.exe");
    expect(spawnCalls[0].args).toEqual([
      "--listen",
      "127.0.0.1:18803",
      "--config",
      "C:\\repo\\llama-swap.yaml",
    ]);
    expect(spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe("C:\\bin");
    expect(spawnCalls[0].options?.env?.LLAMA_ARG_LOG_FILE).toBeUndefined();
  });

  it("stopServer scoped e listLlamaSwapProcesses terminano solo llama-swap gestiti (Windows & Unix)", async () => {
    const winProcs = [
      {
        ProcessId: 3101,
        ParentProcessId: 1,
        ExecutablePath: "C:\\tools\\llama-swap.exe",
        CommandLine:
          '"C:\\tools\\llama-swap.exe" --listen 127.0.0.1:18803 --config C:\\cfg\\llama-swap.yaml --watch-config',
      },
      {
        ProcessId: 3102,
        ParentProcessId: 1,
        ExecutablePath: "C:\\tools\\llama-swap.exe",
        CommandLine:
          '"C:\\tools\\llama-swap.exe" --listen 127.0.0.1:19999 --config C:\\other\\llama-swap.yaml',
      },
    ];
    const winExec = recordingExec((call) =>
      call.command === "powershell" ? okExec(JSON.stringify(winProcs)) : okExec(""),
    );
    const stoppedWin = await stopServer({
      exec: winExec.fn,
      orchestrator: "llama-swap",
      llamaSwapExe: "C:\\tools\\llama-swap.exe",
      llamaSwapConfigPath: "C:\\cfg\\llama-swap.yaml",
      host: "127.0.0.1",
      port: 18803,
      platform: "win32",
    });
    expect(stoppedWin).toBe(true);
    expect(winExec.calls[1].command).toBe("taskkill");
    expect(winExec.calls[1].args).toEqual(["/F", "/T", "/PID", "3101"]);

    // Unix: include discendenti llama-server figli di llama-swap
    const unixPs = [
      "  401     1 /usr/bin/llama-swap --listen 127.0.0.1:18803 --config /etc/llama-swap.yaml --watch-config",
      "  402   401 /usr/bin/llama-server --port 5800 -m /m/a.gguf",
      "  403     1 /usr/bin/llama-swap --listen 127.0.0.1:9000 --config /etc/other.yaml",
    ].join("\n");
    expect(parseProcessListPayload(unixPs, ["llama-swap", "llama-server"])).toHaveLength(3);
    const unixExec = recordingExec((call) =>
      call.command === "ps" ? okExec(unixPs) : okExec(""),
    );
    const listed = await listLlamaSwapProcesses(unixExec.fn, "linux");
    expect(listed.map((p) => p.pid)).toEqual([401, 402, 403]);
    const stoppedUnix = await stopServer({
      exec: unixExec.fn,
      orchestrator: "llama-swap",
      llamaSwapExe: "/usr/bin/llama-swap",
      llamaSwapConfigPath: "/etc/llama-swap.yaml",
      host: "127.0.0.1",
      port: 18803,
      platform: "linux",
    });
    expect(stoppedUnix).toBe(true);
    expect(unixExec.calls[2].command).toBe("kill");
    expect(unixExec.calls[2].args).toEqual(["-TERM", "401", "402"]);
  });

  it("reloadServerIfStale sfrutta --watch-config evitando restart superflui e riavvia solo senza --watch-config o su forceRestart", async () => {
    const yamlTwoModels = [
      "healthCheckTimeout: 60",
      "models:",
      "  model-a:",
      '    cmd: "llama-server.exe"',
      "  model-b:",
      '    cmd: "llama-server.exe"',
      "",
    ].join("\n");

    const baseOpts = {
      orchestrator: "llama-swap" as const,
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/repo/hexagon-models.ini",
      modelsDir: "C:/models",
      llamaSwapExe: "C:/tools/llama-swap.exe",
      llamaSwapConfigPath: "C:/repo/llama-swap.yaml",
      exists: async () => true,
    };

    // 1. Già allineato
    const aligned = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url, ["model-a", "model-b"]),
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec("[]")).fn,
      readFile: async () => yamlTwoModels,
    });
    expect(aligned.reloaded).toBe(false);
    expect(aligned.reason).toContain("già allineati su llama-swap");

    // 2. Disallineato ma --watch-config attivo -> NESSUN restart del proxy!
    const watchedProc = [
      {
        ProcessId: 601,
        ParentProcessId: 1,
        ExecutablePath: "C:/tools/llama-swap.exe",
        CommandLine:
          '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803 --config C:/repo/llama-swap.yaml --watch-config',
      },
    ];
    const spawnWatch = recordingSpawn(999);
    const execWatch = recordingExec((c) =>
      c.command === "powershell" ? okExec(JSON.stringify(watchedProc)) : okExec(""),
    );
    const watchReload = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url, ["model-a"]),
      spawn: spawnWatch.fn,
      exec: execWatch.fn,
      readFile: async () => yamlTwoModels,
    });
    expect(watchReload.reloaded).toBe(false);
    expect(watchReload.watchConfigReload).toBe(true);
    expect(watchReload.missingModels).toEqual(["model-b"]);
    expect(spawnWatch.calls).toHaveLength(0);
    expect(execWatch.calls.some((c) => c.command === "taskkill")).toBe(false);

    // 3. Disallineato SENZA --watch-config -> riavvio scoped pulito
    const noWatchProc = [
      {
        ProcessId: 602,
        ParentProcessId: 1,
        ExecutablePath: "C:/tools/llama-swap.exe",
        CommandLine:
          '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803 --config C:/repo/llama-swap.yaml',
      },
    ];
    let killed = false;
    const spawnNoWatch = recordingSpawn(603);
    const execNoWatch = recordingExec((c) => {
      if (c.command === "powershell") return okExec(JSON.stringify(noWatchProc));
      killed = true;
      return okExec("");
    });
    const hardReload = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => {
        if (killed) throw new Error("ECONNREFUSED");
        return swapHealthResponse(url, ["model-a", "old-model"]);
      },
      spawn: spawnNoWatch.fn,
      exec: execNoWatch.fn,
      sleep: async () => {},
      readFile: async () => yamlTwoModels,
    });
    expect(hardReload.reloaded).toBe(true);
    expect(hardReload.missingModels).toEqual(["model-b"]);
    expect(hardReload.staleModels).toEqual(["old-model"]);
    expect(spawnNoWatch.calls).toHaveLength(1);

    // 4. Istanza non gestita sulla porta -> rifiuto riavvio
    const unmanagedReload = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url, ["model-a"]),
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec("[]")).fn,
      readFile: async () => yamlTwoModels,
    });
    expect(unmanagedReload.reloaded).toBe(false);
    expect(unmanagedReload.reason).toContain("non riconosciuto come llama-swap gestito");

    // 5. YAML illeggibile o vuoto
    const badRead = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url),
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec("[]")).fn,
      readFile: async () => {
        throw new Error("EACCES");
      },
    });
    expect(badRead.reason).toContain("Impossibile leggere llamaSwapConfigPath");

    const emptyYaml = await reloadServerIfStale({
      ...baseOpts,
      fetch: async (url) => swapHealthResponse(url),
      spawn: recordingSpawn().fn,
      exec: recordingExec(() => okExec("[]")).fn,
      readFile: async () => "models: {}\n",
    });
    expect(emptyYaml.reason).toContain("Nessun modello configurato in llama-swap.yaml");
  });

  it("restartServer riavvia in modo pulito llama-swap e attende /health 'OK' + /v1/models", async () => {
    let running = true;
    const proc = [
      {
        ProcessId: 801,
        ParentProcessId: 1,
        ExecutablePath: "C:/tools/llama-swap.exe",
        CommandLine:
          '"C:/tools/llama-swap.exe" --listen 127.0.0.1:18803 --config C:/repo/llama-swap.yaml --watch-config',
      },
    ];
    const { fn: spawnBase } = recordingSpawn(802);
    const spawn: SpawnFn = (cmd, args, opts) => {
      running = true;
      return spawnBase(cmd, args, opts);
    };
    const res = await restartServer({
      orchestrator: "llama-swap",
      runtimeDir: "C:/bin",
      serverExe: "C:/bin/llama-server.exe",
      iniPath: "C:/repo/hexagon-models.ini",
      modelsDir: "C:/models",
      llamaSwapExe: "C:/tools/llama-swap.exe",
      llamaSwapConfigPath: "C:/repo/llama-swap.yaml",
      exists: async () => true,
      exec: recordingExec((c) => {
        if (c.command === "powershell") return okExec(JSON.stringify(proc));
        running = false;
        return okExec("");
      }).fn,
      fetch: async (url) => {
        if (!running) throw new Error("ECONNREFUSED");
        return swapHealthResponse(url, ["Model-Dense-9B-Q4_0"]);
      },
      spawn,
      sleep: async () => {},
      now: () => 100,
    });
    expect(res.restarted).toBe(true);
    expect(res.stopped).toBe(true);
    expect(res.pid).toBe(802);
    expect(res.health.ready).toBe(true);
    expect(res.loadedModels).toEqual(["Model-Dense-9B-Q4_0"]);
  });

  it("bootstrapRuntime, runBootstrapCycle, watcher, tools e hooks funzionano end-to-end con orchestrator llama-swap e validateKiloConfig resta valido", async () => {
    const binPath = "D:/llama-bin";
    const swapExe = "C:/tools/llama-swap.exe";
    const swapConfigPath = "/virtual/repo/llama-swap.yaml";
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const kiloPath = "/virtual/repo/kilo.json";

    const storage = new Map<string, string>([
      [
        kiloPath,
        JSON.stringify({
          $schema: "https://app.kilo.ai/config.json",
          provider: {
            hexagon: {
              name: "Hexagon Local Runtime",
              npm: "@ai-sdk/openai-compatible",
              options: {
                baseURL: "http://127.0.0.1:18803/v1",
                apiKey: "local",
                backend: "llamacpp-native",
                binPath,
              },
            },
          },
          model: "hexagon/Model-MoE-24B-Q4_K_M",
          small_model: "hexagon/Model-Small-2B-Q4_K_M",
          permission: { edit: "ask", write: "ask", bash: "ask" },
        }),
      ],
    ]);

    let swapRunning = false;
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(9100);
    const spawn: SpawnFn = (cmd, args, opts) => {
      swapRunning = true;
      return spawnBase(cmd, args, opts);
    };
    const { fn: exec } = recordingExec((c) => {
      if (c.args.includes("--version")) return okExec(LLAMA_VERSION_OUTPUT);
      if (c.args.includes("--list-devices")) return okExec("HTP0\nGPUOpenCL\n");
      if (c.command === "powershell") {
        return okExec(
          JSON.stringify([
            {
              ProcessId: 9100,
              ParentProcessId: 1,
              ExecutablePath: swapExe,
              CommandLine: `"${swapExe}" --listen 127.0.0.1:18803 --config ${swapConfigPath} --watch-config`,
            },
          ]),
        );
      }
      if (c.command === "taskkill" || c.command === "kill") {
        swapRunning = false;
        return okExec("");
      }
      return okExec("");
    });
    const { fn: fetch } = recordingFetch((call) => {
      if (!swapRunning) throw new Error("ECONNREFUSED");
      return swapHealthResponse(call.url, ["Model-MoE-24B-Q4_K_M", "Model-Small-2B-Q4_K_M"]);
    });

    const parseGguf = vi.fn(async (filePath: string) => {
      if (filePath.includes("MoE-24B")) {
        return {
          architecture: "moe-swa",
          model_name: "Sample MoE",
          context_length: 131_072,
          embedding_length: 4096,
          block_count: 40,
          head_count: 32,
          head_count_kv: 8,
          expert_count: 16,
          expert_used_count: 4,
          sliding_window: 0,
          file_type: 15,
          file_size_bytes: 25_000_000_000,
          size_gb: 23.33,
          quant_name: "K-Quants",
          is_moe: true,
        };
      }
      return {
        architecture: "llama",
        model_name: "Model Small",
        context_length: 65_536,
        embedding_length: 2048,
        block_count: 24,
        head_count: 16,
        head_count_kv: 4,
        expert_count: 0,
        expert_used_count: 0,
        sliding_window: 0,
        file_type: 15,
        file_size_bytes: 1_550_000_000,
        size_gb: 1.45,
        quant_name: "K-Quants",
        is_moe: false,
      };
    });

    const exists = async (p: string) => {
      const norm = p.replace(/\\/g, "/");
      if (norm === swapExe || norm === `${binPath}/llama-server.exe` || norm === `${binPath}/llama-bench.exe`) {
        return true;
      }
      if (norm === modelsDir) return true;
      return storage.has(norm) || storage.has(p);
    };
    const readFile = async (p: string) => storage.get(p.replace(/\\/g, "/")) ?? storage.get(p) ?? "";
    const writeFile = async (p: string, c: string) => {
      storage.set(p.replace(/\\/g, "/"), c);
    };
    const listDir = async (d: string) =>
      d.includes("models") ? ["Model-MoE-24B-Q4_K_M.gguf", "Model-Small-2B-Q4_K_M.gguf"] : [];

    // 1. Bootstrap completo con orchestrator llama-swap
    const bootRes = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      backend: "llamacpp-native",
      binPath,
      modelsDir,
      iniPath,
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: swapConfigPath,
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists,
        readFile,
        writeFile,
        listDir,
        parseGguf,
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(bootRes.backend).toBe("llamacpp-native");
    expect(bootRes.server.started).toBe(true);
    expect(bootRes.health.ready).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command).toBe(swapExe);

    const writtenYaml = storage.get(swapConfigPath)!;
    expect(writtenYaml).toContain("Model-MoE-24B-Q4_K_M:");
    expect(writtenYaml).toContain("Model-Small-2B-Q4_K_M:");
    expect(writtenYaml).toContain("heavy:");
    expect(writtenYaml).toContain("small:\n    persistent: true");

    // kilo.json continua a validare senza modifiche allo schema
    const valRes = await validateKiloConfig(kiloPath, {
      exists,
      readFile,
      isDirectory: async () => false,
    });
    expect(valRes.valid).toBe(true);
    expect(valRes.issues).toEqual([]);

    // 2. Tools con orchestrator: "llama-swap"
    const tools = createHexagonTools({
      workspaceDir: "/virtual/repo",
      backend: "llamacpp-native",
      binPath,
      modelsDir,
      iniPath,
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: swapConfigPath,
      fetch,
      exec,
      spawn,
      exists,
      readFile,
      writeFile,
      listDir,
      parseGguf,
      mkdir: async () => {},
      sleep: async () => {},
      now: () => 0,
    });
    const statusJson = JSON.parse(await tools.hexagon_status.execute({}, undefined as never));
    expect(statusJson.orchestrator).toBe("llama-swap");
    expect(statusJson.router.ready).toBe(true);

    const syncJson = JSON.parse(await tools.hexagon_sync.execute({}, undefined as never));
    expect(syncJson.orchestrator).toBe("llama-swap");

    const restartJson = JSON.parse(await tools.hexagon_restart.execute({}, undefined as never));
    expect(restartJson.restarted).toBe(true);
    expect(restartJson.stopped).toBe(true);

    // 3. Watcher aggiorna llama-swap.yaml e sfrutta --watch-config senza uccidere llama-swap
    storage.delete(swapConfigPath);
    const watcher = startModelWatcher({
      modelsDir,
      workspaceDir: "/virtual/repo",
      iniPath,
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
      runtimeDir: binPath,
      serverExe: `${binPath}/llama-server.exe`,
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: swapConfigPath,
      smallModel: "Model-Small-2B-Q4_K_M",
      listDir,
      exists,
      exec,
      readFile,
      writeFile,
      parseGguf,
      mkdir: async () => {},
      fetch,
      spawn,
      sleep: async () => {},
      intervalMs: 100_000,
    });
    await watcher.checkNow();
    watcher.stop();
    expect(storage.has(swapConfigPath)).toBe(true);

    // 4. Fallback senza listDir in runBootstrapCycle (costruisce YAML da INI) + errore se llama-swap.exe manca
    const iniOnlyStorage = new Map<string, string>([
      [
        iniPath,
        "[*]\nthreads = 12\n\n[Model-Dense-9B-Q4_0]\nmodel = C:\\m\\Model-Dense.gguf\ndevice = HTP0\nctx-size = 65536\n",
      ],
    ]);
    await expect(
      runBootstrapCycle({
        backend: "llamacpp-native",
        binPath,
        workspaceDir: "/virtual/repo",
        runtimeDir: binPath,
        geniexDir: "/virtual/genie",
        geniexExe: "/virtual/genie/geniex.exe",
        serverExe: `${binPath}/llama-server.exe`,
        modelsDir: "/virtual/missing-models",
        iniPath,
        orchestrator: "llama-swap",
        llamaSwapConfigPath: "/virtual/repo/fallback-swap.yaml",
        env: { PATH: "" },
        deps: {
          exec,
          fetch: async () => {
            throw new Error("ECONNREFUSED");
          },
          spawn,
          exists: async (p) => {
            const norm = p.replace(/\\/g, "/");
            if (norm === `${binPath}/llama-server.exe` || norm === `${binPath}/llama-bench.exe`) {
              return true;
            }
            return iniOnlyStorage.has(norm);
          },
          readFile: async (p) => iniOnlyStorage.get(p.replace(/\\/g, "/")) ?? "",
          writeFile: async (p, c) => {
            iniOnlyStorage.set(p.replace(/\\/g, "/"), c);
          },
          sleep: async () => {},
          now: () => 0,
        },
      }),
    ).rejects.toThrow(/Binario llama-swap non trovato/);
    expect(iniOnlyStorage.get("/virtual/repo/fallback-swap.yaml")).toContain("Model-Dense-9B-Q4_0:");

    // 4b. ignoreCatalogErrors: true su fallimento syncLlamaSwapConfig
    const safeCycle = await runBootstrapCycle({
      backend: "llamacpp-native",
      binPath,
      workspaceDir: "/virtual/repo",
      runtimeDir: binPath,
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: `${binPath}/llama-server.exe`,
      modelsDir: "/virtual/missing-models",
      iniPath: "/virtual/missing.ini",
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: "/virtual/repo/fail-swap.yaml",
      ignoreIniErrors: true,
      ignoreCatalogErrors: true,
      ignoreServerErrors: true,
      deps: {
        exec,
        fetch: async (url) => swapHealthResponse(url),
        spawn,
        exists: async (p) => p === swapExe || p.endsWith("llama-server.exe"),
        readFile: async () => {
          throw new Error("read denied");
        },
        writeFile: async () => {
          throw new Error("write denied");
        },
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(safeCycle.orchestrator).toBe("llama-swap");

    // 5. resolveBackendConfig con orchestrator e createHexagonHooks con orchestrator llama-swap
    const resolvedCfg = await resolveBackendConfig({
      orchestrator: "llama-swap",
      env: { HEXAGON_LLAMA_SWAP_EXE: swapExe },
      workspaceDir: "/virtual/missing",
      configDir: "/virtual/missing",
    });
    expect(resolvedCfg.orchestrator).toBe("llama-swap");
    expect(resolvedCfg.llamaSwapExe).toBe(swapExe);

    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: swapConfigPath,
    });
    expect(hooks.tool?.hexagon_sync).toBeDefined();

    // 6. GeniexGraftBackend con geniex-graft + orchestrator: "llama-swap" su sync fallito ripristina llama-swap
    let graftRunning = true;
    const graftSpawn = recordingSpawn(9201);
    const graftExec = recordingExec((c) => {
      if (c.command === "powershell" && c.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(
          JSON.stringify([
            {
              ProcessId: 9200,
              ParentProcessId: 1,
              ExecutablePath: swapExe,
              CommandLine: `"${swapExe}" --listen 127.0.0.1:18803 --config ${swapConfigPath} --watch-config`,
            },
          ]),
        );
      }
      if (c.command === "taskkill") {
        graftRunning = false;
        return okExec("");
      }
      if (c.command === "powershell" && c.args.includes("-Apply")) {
        return { code: 1, stdout: '{"Error":"sync err"}', stderr: "" };
      }
      if (c.command.endsWith("geniex.exe")) return okExec(GENIEX_VERSION_OUTPUT);
      return okExec("version: 11000 (0000000)");
    });
    const graftBackend = createRuntimeBackend({
      kind: "geniex-graft",
      workspaceDir: "/virtual/repo",
      orchestrator: "llama-swap",
      llamaSwapExe: swapExe,
      llamaSwapConfigPath: swapConfigPath,
      platform: "win32",
      deps: {
        exec: graftExec.fn,
        fetch: async (url) => {
          if (!graftRunning) throw new Error("ECONNREFUSED");
          return swapHealthResponse(url);
        },
        spawn: graftSpawn.fn,
        exists: async () => true,
        readFile: async () => "",
        listDir: async () => ALL_RUNTIME_FILES,
      },
    });
    await expect(
      runBootstrapCycle({
        backend: graftBackend,
        workspaceDir: "/virtual/repo",
        runtimeDir: defaultPaths("/virtual/repo").binPath,
        geniexDir: defaultPaths("/virtual/repo").geniexDir,
        geniexExe: defaultPaths("/virtual/repo").geniexExe,
        serverExe: defaultPaths("/virtual/repo").serverExe,
        modelsDir,
        iniPath,
        orchestrator: "llama-swap",
        llamaSwapExe: swapExe,
        llamaSwapConfigPath: swapConfigPath,
        forceSync: true,
        syncFn: async () => {
          throw new Error("sync err");
        },
        deps: {
          exec: graftExec.fn,
          fetch: async (url) => {
            if (!graftRunning) throw new Error("ECONNREFUSED");
            return swapHealthResponse(url);
          },
          spawn: graftSpawn.fn,
          exists: async () => true,
          readFile: async () => "",
          listDir: async () => ALL_RUNTIME_FILES,
        },
      }),
    ).rejects.toThrow(/sync err/);
    expect(graftSpawn.calls).toHaveLength(1);
    expect(graftSpawn.calls[0].command).toBe(swapExe);
  });

  it("route small_model compatto su GPUOpenCL e impedisce persistent:true se un modello HTP0/pesante e' forzato", async () => {
    const models = makeModelsFixture().slice(0, 4);
    const gpuYaml = renderLlamaSwapConfig(models, {
      runtimeDir: "C:\\bin",
      serverExe: "C:\\bin\\llama-server.exe",
      smallModel: "hexagon/Model-Small-2B-Q4_K_M",
      env: {},
    });
    expect(gpuYaml).toMatch(/Model-Small-2B-Q4_K_M:[\s\S]*?-dev GPUOpenCL/);
    expect(gpuYaml).toContain("  small:\n    persistent: true");

    // Se un modello >6GB (es. Model-Dense-9B 10GB) o HTP0 non compatto viene forzato come smallModel, non deve restare persistent in parallelo
    const heavySmall = {
      ...models[2],
      id: "Model-Dense-12B-Q4_0",
      fileName: "Model-Dense-12B-Q4_0.gguf",
      sizeGb: 7.2,
      device: "HTP0",
    };
    const safeYaml = renderLlamaSwapConfig([models[0], heavySmall], {
      runtimeDir: "C:\\bin",
      serverExe: "C:\\bin\\llama-server.exe",
      smallModel: "Model-Dense-12B-Q4_0",
      env: {},
    });
    expect(safeYaml).not.toContain("  small:\n    persistent: true");
    expect(safeYaml).toContain('  standard:\n    swap: true\n    exclusive: true\n    members:\n      - "Model-Dense-12B-Q4_0"');

    // resolveConfiguredSmallModel salta hexagon/default in workspace/kilo.json e risolve kilo.jsonc globale
    const resolvedSmall = await resolveConfiguredSmallModel({
      workspaceDir: "/ws",
      configDir: "/cfg",
      exists: async (p) =>
        p.replace(/\\/g, "/").endsWith("/ws/kilo.json") ||
        p.replace(/\\/g, "/").endsWith("/cfg/kilo.jsonc"),
      readFile: async (p) =>
        p.replace(/\\/g, "/").endsWith("/ws/kilo.json")
          ? JSON.stringify({ small_model: "hexagon/default" })
          : JSON.stringify({ small_model: "hexagon/MiniCPM5-2B-Q4_K_M" }),
    });
    expect(resolvedSmall).toBe("hexagon/MiniCPM5-2B-Q4_K_M");
  });
});
