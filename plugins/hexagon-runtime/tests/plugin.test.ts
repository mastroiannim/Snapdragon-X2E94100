import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Hooks, PluginInput } from "@kilocode/plugin";
import pluginInit, {
  bootstrapRuntime,
  createHexagonHooks,
  formatHexagonToolTitle,
  plugin,
  resolveReasoningEffort,
} from "../src/index.js";
import * as pluginEntryModule from "../src/plugin.js";
import {
  DEFAULT_COMPACTION_CONFIG,
  dedupePluginSpecifiers,
  installProviderConfig,
  resolveCompactionConfig,
} from "../src/config.js";
import { defaultPaths } from "../src/process.js";
import type { WatchdogOptions } from "../src/watchdog.js";
import type { ModelWatcherOptions } from "../src/watcher.js";
import type { SpawnFn } from "../src/types.js";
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
  routerResponse,
} from "./helpers.js";

type EventInput = Parameters<NonNullable<Hooks["event"]>>[0]["event"];
type ChatParamsInput = Parameters<NonNullable<Hooks["chat.params"]>>[0];
type ChatParamsOutput = Parameters<NonNullable<Hooks["chat.params"]>>[1];
type ConfigInput = Parameters<NonNullable<Hooks["config"]>>[0];

function fakePluginInput(overrides: Partial<PluginInput> = {}): PluginInput {
  return {
    client: {} as PluginInput["client"],
    project: {} as PluginInput["project"],
    directory: "/virtual/repo/dir",
    worktree: "/virtual/repo",
    serverUrl: new URL("http://127.0.0.1:4096"),
    $: {} as PluginInput["$"],
    ...overrides,
  };
}

function chatIO(providerID: string, overrides?: { agent?: string; modelID?: string; id?: string; reasoningEffort?: unknown }) {
  const input = {
    sessionID: "s1",
    agent: overrides?.agent ?? "build",
    model: {
      providerID,
      ...(overrides?.id ? { id: overrides.id } : {}),
      modelID: overrides?.modelID ?? "Model-Dense-9B-Q4_0",
    },
    provider: { source: "config", info: {}, options: {} },
    message: {},
  } as unknown as ChatParamsInput;
  const output: ChatParamsOutput = {
    temperature: 0.7,
    topP: 1,
    topK: 0,
    options:
      overrides?.reasoningEffort !== undefined
        ? { reasoning_effort: overrides.reasoningEffort }
        : {},
  };
  return { input, output };
}

describe("descrittore e ingresso del plugin", () => {
  it("espone { id: hexagon-runtime, server } come export nominale e plugin.ts esporta solo default", () => {
    expect(plugin.id).toBe("hexagon-runtime");
    expect(plugin.server).toBe(pluginInit);
    expect(Object.keys(pluginEntryModule)).toEqual(["default"]);
    expect(pluginEntryModule.default).toBe(pluginInit);
  });

  it("pluginInit ritorna gli hook con i sette tool agent", async () => {
    const hooks = await pluginInit(fakePluginInput());
    expect(Object.keys(hooks.tool ?? {}).sort()).toEqual([
      "hexagon_bench",
      "hexagon_models",
      "hexagon_qualify",
      "hexagon_restart",
      "hexagon_setup",
      "hexagon_status",
      "hexagon_sync",
    ]);
    expect(typeof hooks["chat.params"]).toBe("function");
    expect(typeof hooks["tool.execute.after"]).toBe("function");
    expect(typeof hooks.event).toBe("function");
    expect(typeof hooks.config).toBe("function");
  });

  it("worktree e directory vuoti: fallback su process.cwd()", async () => {
    const hooks = await pluginInit(fakePluginInput({ worktree: "", directory: "" }));
    expect(hooks.tool).toBeDefined();
  });
});

describe("hook chat.params", () => {
  it("modello locale: reasoningEffort e reasoning_effort none per tool-calling deterministico", async () => {
    const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo" });
    const { input, output } = chatIO("hexagon");
    await hooks["chat.params"]!(input, output);
    expect(output.options.reasoningEffort).toBe("none");
    expect(output.options.reasoning_effort).toBe("none");
    expect(output.temperature).toBe(0.7);
  });

  it("provider remoto: nessuna mutazione", async () => {
    const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo" });
    const { input, output } = chatIO("openai");
    await hooks["chat.params"]!(input, output);
    expect(output.options).toEqual({});
  });

  it("reasoningEffort preserve: non tocca output.options.reasoning_effort", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      reasoningEffort: "preserve",
    });

    const ioUnset = chatIO("hexagon");
    await hooks["chat.params"]!(ioUnset.input, ioUnset.output);
    expect("reasoning_effort" in ioUnset.output.options).toBe(false);

    const ioPreset = chatIO("hexagon", { reasoningEffort: "high" });
    await hooks["chat.params"]!(ioPreset.input, ioPreset.output);
    expect(ioPreset.output.options.reasoning_effort).toBe("high");
  });

  it("reasoningEffort supporta override scalare, per agente e per modello", async () => {
    const hooksScalar = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      reasoningEffort: "medium",
    });
    const scalarIo = chatIO("hexagon");
    await hooksScalar["chat.params"]!(scalarIo.input, scalarIo.output);
    expect(scalarIo.output.options.reasoning_effort).toBe("medium");

    const hooksPolicy = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      reasoningEffort: {
        default: "none",
        agents: { plan: "high", debug: "low" },
        models: { "Model-Dense-27B-Q4_0": "medium" },
      },
    });

    const planIo = chatIO("hexagon", { agent: "plan" });
    await hooksPolicy["chat.params"]!(planIo.input, planIo.output);
    expect(planIo.output.options.reasoning_effort).toBe("high");

    const debugIo = chatIO("hexagon", { agent: "debug" });
    await hooksPolicy["chat.params"]!(debugIo.input, debugIo.output);
    expect(debugIo.output.options.reasoning_effort).toBe("low");

    const modelIo = chatIO("hexagon", { agent: "code", id: "Model-Dense-27B-Q4_0" });
    await hooksPolicy["chat.params"]!(modelIo.input, modelIo.output);
    expect(modelIo.output.options.reasoning_effort).toBe("medium");

    const defaultIo = chatIO("hexagon", { agent: "code", modelID: "Model-Dense-9B-Q4_0" });
    await hooksPolicy["chat.params"]!(defaultIo.input, defaultIo.output);
    expect(defaultIo.output.options.reasoning_effort).toBe("none");
  });

  it("HEXAGON_REASONING_EFFORT* env e validazione errori", async () => {
    const saved = process.env.HEXAGON_REASONING_EFFORT;
    const savedAgents = process.env.HEXAGON_REASONING_EFFORT_AGENTS;
    const savedModels = process.env.HEXAGON_REASONING_EFFORT_MODELS;
    process.env.HEXAGON_REASONING_EFFORT = "preserve";
    try {
      const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo" });
      const io = chatIO("hexagon", { reasoningEffort: "low" });
      await hooks["chat.params"]!(io.input, io.output);
      expect(io.output.options.reasoning_effort).toBe("low");

      process.env.HEXAGON_REASONING_EFFORT = '{"default":"none","agents":{"plan":"medium"}}';
      process.env.HEXAGON_REASONING_EFFORT_MODELS = "Model-Dense-27B-Q4_0=high";
      const ioPlan = chatIO("hexagon", { agent: "plan" });
      await hooks["chat.params"]!(ioPlan.input, ioPlan.output);
      expect(ioPlan.output.options.reasoning_effort).toBe("medium");

      const ioModel = chatIO("hexagon", { agent: "code", id: "Model-Dense-27B-Q4_0" });
      await hooks["chat.params"]!(ioModel.input, ioModel.output);
      expect(ioModel.output.options.reasoning_effort).toBe("high");
    } finally {
      if (saved === undefined) delete process.env.HEXAGON_REASONING_EFFORT;
      else process.env.HEXAGON_REASONING_EFFORT = saved;
      if (savedAgents === undefined) delete process.env.HEXAGON_REASONING_EFFORT_AGENTS;
      else process.env.HEXAGON_REASONING_EFFORT_AGENTS = savedAgents;
      if (savedModels === undefined) delete process.env.HEXAGON_REASONING_EFFORT_MODELS;
      else process.env.HEXAGON_REASONING_EFFORT_MODELS = savedModels;
    }

    expect(() =>
      createHexagonHooks({
        workspaceDir: "/virtual/repo",
        reasoningEffort: "invalid" as never,
      }),
    ).toThrow(/reasoning_effort/);

    expect(
      resolveReasoningEffort({
        env: {
          HEXAGON_REASONING_EFFORT_AGENTS: "plan=medium;debug=low",
          HEXAGON_REASONING_EFFORT_MODELS: '{"ModelDense":"none"}',
        },
        agent: "debug",
      }),
    ).toBe("low");
    expect(() =>
      resolveReasoningEffort({ env: { HEXAGON_REASONING_EFFORT_AGENTS: "broken" } }),
    ).toThrow(/chiave=valore/);
    expect(() =>
      resolveReasoningEffort({ policy: "{bad-json" as never }),
    ).toThrow(/JSON non valido/);
    expect(() =>
      resolveReasoningEffort({ policy: 42 as never }),
    ).toThrow(/Policy opzione reasoningEffort non valida/);
    expect(() =>
      resolveReasoningEffort({ env: { HEXAGON_REASONING_EFFORT_AGENTS: "{bad" } }),
    ).toThrow(/JSON non valido/);
    expect(() =>
      resolveReasoningEffort({ policy: { agents: ["bad"] as never } }),
    ).toThrow(/atteso oggetto/);
    expect(
      resolveReasoningEffort({
        policy: { models: { "Model-Dense-9B-Q4_0": "medium" } },
        modelId: "hexagon/Model-Dense-9B-Q4_0",
      }),
    ).toBe("medium");
    expect(
      resolveReasoningEffort({
        providerOptions: { reasoningEffort: "low" },
        env: { HEXAGON_REASONING_EFFORT: "  " },
      }),
    ).toBe("low");
  });

  it("createHexagonHooks isola options.env da process.env per HEXAGON_REASONING_EFFORT* e HEXAGON_ENABLE_AUTO_BENCHMARK", async () => {
    const savedBench = process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
    const savedEffort = process.env.HEXAGON_REASONING_EFFORT;
    const savedAgents = process.env.HEXAGON_REASONING_EFFORT_AGENTS;
    const savedModels = process.env.HEXAGON_REASONING_EFFORT_MODELS;

    process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = "1";
    process.env.HEXAGON_REASONING_EFFORT = "high";
    process.env.HEXAGON_REASONING_EFFORT_AGENTS = "build=high";
    process.env.HEXAGON_REASONING_EFFORT_MODELS = "Model-Dense-9B-Q4_0=high";

    try {
      let capturedOpts: ModelWatcherOptions | undefined;
      const hooksIsolatedEmpty = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        env: {},
        bootstrap: async () => undefined,
        startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
        startModelWatcherFn: (opts) => {
          capturedOpts = opts;
          return { checkNow: vi.fn(async () => []), stop: vi.fn() };
        },
      });

      const ioIsolated = chatIO("hexagon");
      await hooksIsolatedEmpty["chat.params"]!(ioIsolated.input, ioIsolated.output);
      expect(ioIsolated.output.options.reasoning_effort).toBe("none");

      await hooksIsolatedEmpty.event!({ event: { type: "session.created" } as EventInput });
      await vi.waitFor(() => expect(capturedOpts).toBeDefined());
      expect(capturedOpts?.enableAutoBenchmark).toBe(false);
      await hooksIsolatedEmpty.event!({ event: { type: "server.instance.disposed" } as EventInput });
    } finally {
      if (savedBench === undefined) delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
      else process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = savedBench;
      if (savedEffort === undefined) delete process.env.HEXAGON_REASONING_EFFORT;
      else process.env.HEXAGON_REASONING_EFFORT = savedEffort;
      if (savedAgents === undefined) delete process.env.HEXAGON_REASONING_EFFORT_AGENTS;
      else process.env.HEXAGON_REASONING_EFFORT_AGENTS = savedAgents;
      if (savedModels === undefined) delete process.env.HEXAGON_REASONING_EFFORT_MODELS;
      else process.env.HEXAGON_REASONING_EFFORT_MODELS = savedModels;
    }

    let capturedEnabledOpts: ModelWatcherOptions | undefined;
    const hooksCustomEnv = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      env: {
        HEXAGON_ENABLE_AUTO_BENCHMARK: "true",
        HEXAGON_REASONING_EFFORT: "medium",
        HEXAGON_REASONING_EFFORT_AGENTS: "plan=high",
      },
      bootstrap: async () => undefined,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      startModelWatcherFn: (opts) => {
        capturedEnabledOpts = opts;
        return { checkNow: vi.fn(async () => []), stop: vi.fn() };
      },
    });

    const ioBuild = chatIO("hexagon", { agent: "build" });
    await hooksCustomEnv["chat.params"]!(ioBuild.input, ioBuild.output);
    expect(ioBuild.output.options.reasoning_effort).toBe("medium");

    const ioPlan = chatIO("hexagon", { agent: "plan" });
    await hooksCustomEnv["chat.params"]!(ioPlan.input, ioPlan.output);
    expect(ioPlan.output.options.reasoning_effort).toBe("high");

    await hooksCustomEnv.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(capturedEnabledOpts).toBeDefined());
    expect(capturedEnabledOpts?.enableAutoBenchmark).toBe(true);
    await hooksCustomEnv.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });
});

describe("hook event / session.created", () => {
  it("avvia il bootstrap alla creazione sessione", async () => {
    const bootstrap = vi.fn(async () => undefined);
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap,
      disableModelWatcher: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
    });
    await hooks.event!({
      event: { type: "session.created" } as EventInput,
    });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    await hooks.event!({
      event: { type: "server.instance.disposed" } as EventInput,
    });
  });

  it("altri eventi non avviano il bootstrap", async () => {
    const bootstrap = vi.fn(async () => undefined);
    const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo", bootstrap });
    await hooks.event!({
      event: { type: "session.updated" } as EventInput,
    });
    expect(bootstrap).not.toHaveBeenCalled();
  });

  it("bootstrap fallito: errore loggato, nessuna eccezione non gestita", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const bootstrap = vi.fn(async () => {
      throw new Error("NPU non disponibile");
    });
    const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo", bootstrap });
    await hooks.event!({
      event: { type: "session.created" } as EventInput,
    });
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(String(errorSpy.mock.calls[0][1])).toContain("NPU non disponibile");
    errorSpy.mockRestore();
  });

  it("bootstrap di default: session.created esegue il wiring reale con deps iniettate", async () => {
    const { fn: exec } = recordingExec((call) =>
      okExec(
        call.command.endsWith("geniex.exe")
          ? GENIEX_VERSION_OUTPUT
          : LLAMA_VERSION_OUTPUT,
      ),
    );
    const { fn: fetch, calls } = recordingFetch((call) => routerResponse(call.url));
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      configDir: "/virtual/config",
      registryPath: "/virtual/registry.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn: recordingSpawn(111).fn,
        readFile: async () => "",
        writeFile: async () => {},
        exists: async () => true,
        listDir: async () => ALL_RUNTIME_FILES,
        sleep: async () => {},
        now: () => 0,
      },
    });
    await hooks.event!({
      event: { type: "session.created" } as EventInput,
    });
    await vi.waitFor(() =>
      expect(calls.some((call) => call.url.endsWith("/health"))).toBe(true),
    );
    await hooks.event!({
      event: { type: "server.instance.disposed" } as EventInput,
    });
  });

  it("session.created (default): avvia il model watcher con enableAutoBenchmark: false e nessun benchmark", async () => {
    const saved = process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
    delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
    try {
      let capturedOpts: ModelWatcherOptions | undefined;
      const stopWatcher = vi.fn();
      const watcherFactory = vi.fn((opts: ModelWatcherOptions) => {
        capturedOpts = opts;
        return {
          checkNow: vi.fn(async () => []),
          stop: stopWatcher,
        };
      });
      const hooks = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        bootstrap: async () => undefined,
        startModelWatcherFn: watcherFactory,
        startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      });
      await hooks.event!({
        event: { type: "session.created" } as EventInput,
      });
      await vi.waitFor(() => expect(watcherFactory).toHaveBeenCalledTimes(1));
      expect(capturedOpts?.enableAutoBenchmark).toBe(false);
      await hooks.event!({
        event: { type: "server.instance.disposed" } as EventInput,
      });
      expect(stopWatcher).toHaveBeenCalledTimes(1);
    } finally {
      if (saved === undefined) delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
      else process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = saved;
    }
  });

  it("session.created (default): watcher reale sincronizza INI e reload router senza mai lanciare benchmark", async () => {
    const saved = process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
    delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const registryPath = "/virtual/registry.json";
    const storage = new Map<string, string>([
      [iniPath, "[*]\nthreads = 12\n"],
    ]);
    let spawnedOnce = false;

    const { fn: exec, calls: execCalls } = recordingExec(() => okExec(""));
    const parseGguf = vi.fn(async () => ({
      architecture: "qwen35",
      model_name: "Untested Model",
      context_length: 32768,
      embedding_length: 4096,
      block_count: 32,
      head_count: 16,
      head_count_kv: 4,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 4_000_000_000,
      size_gb: 3.72,
      quant_name: "Q4_0",
      is_moe: false,
    }));
    const { fn: fetch } = recordingFetch((call) => {
      if (!spawnedOnce) throw new Error("ECONNREFUSED");
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(8181);
    const spawn: SpawnFn = (command, args, opts) => {
      spawnedOnce = true;
      return spawnBase(command, args, opts);
    };

    const hooks = createHexagonHooks({
      workspaceDir: paths.workspaceDir,
      modelsDir,
      iniPath,
      registryPath,
      configDir: "/virtual/config",
      mkdir: async () => {},
      bootstrap: async () => undefined,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      deps: {
        exec,
        fetch,
        spawn,
        listDir: async () => ["untested-model.gguf"],
        exists: async (p) =>
          p === modelsDir || p === iniPath || storage.has(p),
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, content) => {
          storage.set(p, content);
        },
        parseGguf,
        sleep: async () => {},
        now: () => 0,
      },
    });

    try {
      await hooks.event!({
        event: { type: "session.created" } as EventInput,
      });
      await vi.waitFor(() =>
        expect(storage.get(iniPath)).toContain("[untested-model]"),
      );
      await vi.waitFor(() => expect(spawnCalls).toHaveLength(1));
      await vi.waitFor(() =>
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining("Benchmark automatico ignorato"),
        ),
      );
      expect(
        execCalls.some((c) =>
          c.args.some((a) => a.includes("benchmark-hexagon") || a.includes("inspect-gguf")),
        ),
      ).toBe(false);
      expect(storage.has(registryPath)).toBe(false);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("Rilevati e configurati 1 nuovi modelli: untested-model"),
      );
    } finally {
      await hooks.event!({
        event: { type: "server.instance.disposed" } as EventInput,
      });
      logSpy.mockRestore();
      warnSpy.mockRestore();
      if (saved === undefined) delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
      else process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = saved;
    }
  });

  it("session.created con enableAutoBenchmark: avvia il model watcher con true e logga callback", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    let capturedOpts: ModelWatcherOptions | undefined;
    const stopWatcher = vi.fn();
    const watcherFactory = vi.fn((opts: ModelWatcherOptions) => {
      capturedOpts = opts;
      return {
        checkNow: vi.fn(async () => []),
        stop: stopWatcher,
      };
    });
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      enableAutoBenchmark: true,
      startModelWatcherFn: watcherFactory,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
    });
    await hooks.event!({
      event: { type: "session.created" } as EventInput,
    });
    await vi.waitFor(() => expect(watcherFactory).toHaveBeenCalledTimes(1));
    expect(capturedOpts?.enableAutoBenchmark).toBe(true);

    capturedOpts!.onModelsDiscovered!(["m1", "m2"]);
    capturedOpts!.onQualified!("m1", true);
    capturedOpts!.onQualified!("m2", false);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("Rilevati e configurati 2 nuovi modelli"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("qualificato con successo"));
    await hooks.event!({
      event: { type: "server.instance.disposed" } as EventInput,
    });
    expect(stopWatcher).toHaveBeenCalledTimes(1);
    logSpy.mockRestore();
  });

  it.each(["1", "true"])(
    "session.created con HEXAGON_ENABLE_AUTO_BENCHMARK=%s avvia con enableAutoBenchmark: true e ferma model watcher",
    async (envVal) => {
      const saved = process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
      process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = envVal;
      try {
        let capturedOpts: ModelWatcherOptions | undefined;
        const stopWatcher = vi.fn();
        const watcherFactory = vi.fn((opts: ModelWatcherOptions) => {
          capturedOpts = opts;
          return {
            checkNow: vi.fn(async () => []),
            stop: stopWatcher,
          };
        });
        const hooks = createHexagonHooks({
          workspaceDir: "",
          bootstrap: async () => undefined,
          startModelWatcherFn: watcherFactory,
          startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
        });
        await hooks.event!({
          event: { type: "session.created" } as EventInput,
        });
        await vi.waitFor(() => expect(watcherFactory).toHaveBeenCalledTimes(1));
        expect(capturedOpts?.enableAutoBenchmark).toBe(true);
        await hooks.event!({
          event: { type: "session.deleted" } as EventInput,
        });
        expect(stopWatcher).toHaveBeenCalledTimes(1);
      } finally {
        if (saved === undefined) delete process.env.HEXAGON_ENABLE_AUTO_BENCHMARK;
        else process.env.HEXAGON_ENABLE_AUTO_BENCHMARK = saved;
      }
    },
  );

  it("disableModelWatcher: true impedisce avvio del watcher sia di default che con enableAutoBenchmark", async () => {
    const watcherFactory = vi.fn();
    for (const enableAutoBenchmark of [false, true]) {
      const hooks = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        bootstrap: async () => undefined,
        enableAutoBenchmark,
        disableModelWatcher: true,
        startModelWatcherFn: watcherFactory,
        startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      });
      await hooks.event!({
        event: { type: "session.created" } as EventInput,
      });
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(watcherFactory).not.toHaveBeenCalled();
  });

  it("session.created concorrenti: bootstrap serializzato e nessun avvio parallelo", async () => {
    let resolveBootstrap: () => void;
    const bootstrapPromise = new Promise<void>((resolve) => {
      resolveBootstrap = resolve;
    });
    const bootstrap = vi.fn(() => bootstrapPromise);
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap,
      disableModelWatcher: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
    });
    const ev1 = hooks.event!({ event: { type: "session.created" } as EventInput });
    const ev2 = hooks.event!({ event: { type: "session.created" } as EventInput });
    expect(bootstrap).toHaveBeenCalledTimes(1);
    resolveBootstrap!();
    await Promise.all([ev1, ev2]);
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("session.created -> session.deleted prima della risoluzione di bootstrap non avvia watchdog ne' modelWatcher", async () => {
    let resolveBootstrap: () => void;
    const bootstrapPromise = new Promise<void>((resolve) => {
      resolveBootstrap = resolve;
    });
    const startWatchdogFn = vi.fn(() => ({ stop: vi.fn(), running: true }));
    const startModelWatcherFn = vi.fn(() => ({ stop: vi.fn(), checkNow: vi.fn(async () => []) }));
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: () => bootstrapPromise,
      enableAutoBenchmark: true,
      startWatchdogFn,
      startModelWatcherFn,
    });

    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await hooks.event!({ event: { type: "session.deleted" } as EventInput });
    resolveBootstrap!();
    await new Promise((r) => setTimeout(r, 15));

    expect(startWatchdogFn).not.toHaveBeenCalled();
    expect(startModelWatcherFn).not.toHaveBeenCalled();
  });
});

describe("bootstrapRuntime", () => {
  function runtimeDeps(options: { aligned: boolean; serverUp: boolean }) {
    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell") {
        return okExec('{"Message":"runtime allineato","Files":["ggml-hexagon.dll"]}');
      }
      if (call.command.endsWith("geniex.exe")) {
        return okExec(
          options.aligned
            ? GENIEX_VERSION_OUTPUT
            : "LlamaCPP Runtime Hash: abcdef123\n",
        );
      }
      return okExec(LLAMA_VERSION_OUTPUT);
    });
    let serverDown = !options.serverUp;
    const { fn: fetch } = recordingFetch((call) => {
      if (serverDown) {
        throw new Error("ECONNREFUSED");
      }
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(777);
    const spawn: SpawnFn = (command, args, spawnOptions) => {
      serverDown = false;
      return spawnBase(command, args, spawnOptions);
    };
    const deps = {
      exec,
      fetch,
      spawn,
      exists: async () => true,
      listDir: async () => ALL_RUNTIME_FILES,
      readFile: async () => "",
      writeFile: async () => {},
      sleep: async () => {},
      now: () => 0,
    };
    return { deps, calls, spawnCalls };
  }

  it("tutto allineato e server attivo: nessuna azione distruttiva (anche se listDir/reload falliscono)", async () => {
    const { deps, spawnCalls } = runtimeDeps({ aligned: true, serverUp: true });
    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        ...deps,
        listDir: async (dir) => {
          if (dir.includes("models")) throw new Error("models dir unreadable");
          return ALL_RUNTIME_FILES;
        },
        readFile: async () => {
          throw new Error("ini unreadable");
        },
      },
    });
    expect(result.sync.updated).toBe(false);
    expect(result.ini.generated).toBe(false);
    expect(result.server.started).toBe(false);
    expect(result.health.ready).toBe(true);
    expect(spawnCalls).toHaveLength(0);
  });

  it("disallineato e server spento: sync + avvio con ADSP_LIBRARY_PATH + health", async () => {
    const { deps, calls, spawnCalls } = runtimeDeps({
      aligned: false,
      serverUp: false,
    });
    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps,
    });
    expect(result.sync.updated).toBe(true);
    expect(result.server.started).toBe(true);
    expect(result.server.pid).toBe(777);
    expect(result.health.ready).toBe(true);
    expect(calls.some((call) => call.command === "powershell")).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    const spawn = spawnCalls[0];
    expect(spawn.command.endsWith("llama-server.exe")).toBe(true);
    expect(spawn.options?.env?.ADSP_LIBRARY_PATH).toContain(
      "llama-bin-win-cpu-arm64",
    );
    expect(
      spawn.args[spawn.args.indexOf("--models-preset") + 1],
    ).toContain("hexagon-models.ini");
  });

  it("INI assente: generazione zero-setup in TypeScript senza launch-hexagon.ps1 ne' inspect-gguf.ps1", async () => {
    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell") {
        return okExec('{"Message":"allineato","Files":[]}');
      }
      return okExec(
        call.command.endsWith("geniex.exe")
          ? GENIEX_VERSION_OUTPUT
          : LLAMA_VERSION_OUTPUT,
      );
    });
    const parseGguf = vi.fn(async () => ({
      architecture: "qwen35",
      model_name: "Fixture Model",
      context_length: 65536,
      embedding_length: 4096,
      block_count: 32,
      head_count: 16,
      head_count_kv: 4,
      expert_count: 0,
      expert_used_count: 0,
      sliding_window: 0,
      file_type: 2,
      file_size_bytes: 5_000_000_000,
      size_gb: 4.66,
      quant_name: "Q4_0",
      is_moe: false,
    }));
    const { fn: writeFile, calls: writes } = recordingWriteFile();
    const { fn: fetch } = recordingFetch((call) => routerResponse(call.url));
    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        exec,
        fetch,
        parseGguf,
        readFile: async () => "",
        writeFile,
        exists: async (path) => !path.endsWith("hexagon-models.ini"),
        listDir: async (dir) =>
          dir.includes("models") ? ["fixture.gguf"] : ALL_RUNTIME_FILES,
        spawn: recordingSpawn().fn,
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(result.ini.generated).toBe(true);
    expect(result.ini.modelCount).toBe(1);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toContain("hexagon-models.ini");
    expect(writes[0].content).toContain("[fixture]");
    expect(writes[0].content).toContain("device = HTP0");
    expect(calls.some((c) => c.args.some((a) => a.includes("launch-hexagon.ps1")))).toBe(false);
    expect(calls.some((c) => c.args.some((a) => a.includes("inspect-gguf.ps1")))).toBe(false);
    expect(parseGguf).toHaveBeenCalledTimes(1);
  });

  it("NESSUN DOPPIO RIAVVIO durante update runtime + nuova discovery su Router gestito attivo", async () => {
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const storage = new Map<string, string>([
      [
        iniPath,
        "[*]\nthreads = 12\n\n[Model-Dense-9B-Q4_0]\nmodel = /virtual/models/Model-Dense-9B-Q4_0.gguf\ndevice = HTP0\nctx-size = 65536\n",
      ],
    ]);
    let synced = false;
    let serverRunning = true;
    const events: string[] = [];

    const runningRouterProc = [
      {
        ProcessId: 9001,
        ParentProcessId: 1,
        ExecutablePath: paths.serverExe,
        CommandLine: `"${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
      },
    ];

    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(serverRunning ? JSON.stringify(runningRouterProc) : "[]");
      }
      if (call.command === "ps") {
        return okExec(
          serverRunning
            ? `9001 1 "${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`
            : "",
        );
      }
      if (call.command === "taskkill" || call.command === "kill") {
        events.push("stopServer");
        serverRunning = false;
        return okExec("");
      }
      if (call.command === "powershell" && call.args.includes("-Apply")) {
        events.push("sync-geniex");
        synced = true;
        return okExec('{"Message":"runtime aggiornato","Files":["ggml-hexagon.dll"]}');
      }
      if (call.command.endsWith("geniex.exe")) {
        return okExec(GENIEX_VERSION_OUTPUT);
      }
      return okExec(synced ? LLAMA_VERSION_OUTPUT : "version: 11000 (0000000)");
    });

    const { fn: fetch } = recordingFetch((call) => {
      if (!serverRunning) throw new Error("ECONNREFUSED");
      if (call.url.endsWith("/v1/models")) {
        const ini = storage.get(iniPath) ?? "";
        const ids = ini.includes("[nuovo-modello]")
          ? ["Model-Dense-9B-Q4_0", "nuovo-modello"]
          : ["Model-Dense-9B-Q4_0"];
        return {
          status: 200,
          ok: true,
          json: async () => ({ object: "list", data: ids.map((id) => ({ id })) }),
          text: async () => "",
        };
      }
      return routerResponse(call.url);
    });

    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(9002);
    const spawn: SpawnFn = (command, args, opts) => {
      events.push("spawnServer");
      serverRunning = true;
      return spawnBase(command, args, opts);
    };

    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir,
      iniPath,
      configDir: "/virtual/config",
      registryPath: "/virtual/registry.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => !p.endsWith("kilo.json"),
        listDir: async (d) =>
          d.includes("models")
            ? ["Model-Dense-9B-Q4_0.gguf", "nuovo-modello.gguf"]
            : ALL_RUNTIME_FILES,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          if (p === iniPath) events.push("updateIni");
          storage.set(p, c);
        },
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(result.sync.updated).toBe(true);
    expect(result.catalog?.addedModels).toEqual(["nuovo-modello"]);
    expect(result.server.started).toBe(true);
    expect(result.reload?.reloaded).toBe(false);
    // Verifica: 1 solo stop, -NoStopServer a sync-geniex, update INI prima di spawn, 1 solo avvio!
    expect(events).toEqual(["stopServer", "sync-geniex", "updateIni", "spawnServer"]);
    expect(spawnCalls).toHaveLength(1);
    const applyCall = calls.find((c) => c.args.includes("-Apply"));
    expect(applyCall?.args).toContain("-NoStopServer");
  });

  it("bootstrapRuntime allineato + nuova discovery: waitForHealth prima di reloadServerIfStale e nessun riavvio su Direct-mode", async () => {
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const storage = new Map<string, string>([
      [
        iniPath,
        "[*]\nthreads = 12\n\n[Model-Dense-9B-Q4_0]\nmodel = /virtual/models/Model-Dense-9B-Q4_0.gguf\ndevice = HTP0\nctx-size = 65536\n",
      ],
    ]);
    const directProc = [
      {
        ProcessId: 9111,
        ParentProcessId: 1,
        ExecutablePath: paths.serverExe,
        CommandLine: `"${paths.serverExe}" --port 18803 -m /virtual/models/Model-Dense-9B-Q4_0.gguf`,
      },
    ];
    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(JSON.stringify(directProc));
      }
      if (call.command === "ps") {
        return okExec(`9111 1 "${paths.serverExe}" --port 18803 -m /virtual/models/Model-Dense-9B-Q4_0.gguf`);
      }
      if (call.command.endsWith("geniex.exe")) return okExec(GENIEX_VERSION_OUTPUT);
      return okExec(LLAMA_VERSION_OUTPUT);
    });
    const { fn: fetch } = recordingFetch((call) =>
      call.url.endsWith("/v1/models")
        ? fakeResponse(200, { object: "list", data: [{ id: "Model-Dense-9B-Q4_0" }] })
        : routerResponse(call.url),
    );
    const { fn: spawn, calls: spawnCalls } = recordingSpawn();

    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir,
      iniPath,
      configDir: "/virtual/config",
      registryPath: "/virtual/registry.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => !p.endsWith("kilo.json"),
        listDir: async (d) =>
          d.includes("models") ? ["Model-Dense-9B-Q4_0.gguf", "extra.gguf"] : ALL_RUNTIME_FILES,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(result.catalog?.addedModels).toEqual(["extra"]);
    expect(result.reload?.reloaded).toBe(false);
    expect(result.reload?.missingModels).toEqual(["extra"]);
    expect(spawnCalls).toHaveLength(0);
    expect(calls.some((c) => c.command === "taskkill" || c.command === "kill")).toBe(false);
  });

  it("bootstrapRuntime allineato + nuova discovery su Router gestito: reload post-health e waitForHealth", async () => {
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const storage = new Map<string, string>([
      [
        iniPath,
        "[*]\nthreads = 12\n\n[Model-Dense-9B-Q4_0]\nmodel = /virtual/models/Model-Dense-9B-Q4_0.gguf\ndevice = HTP0\nctx-size = 65536\n",
      ],
    ]);
    let serverRunning = true;
    let reloadedOnce = false;
    const routerProc = [
      {
        ProcessId: 9333,
        ParentProcessId: 1,
        ExecutablePath: paths.serverExe,
        CommandLine: `"${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
      },
    ];
    const { fn: exec } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(JSON.stringify(routerProc));
      }
      if (call.command === "ps") {
        return okExec(
          `9333 1 "${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
        );
      }
      if (call.command === "taskkill" || call.command === "kill") {
        serverRunning = false;
        return okExec("");
      }
      if (call.command.endsWith("geniex.exe")) return okExec(GENIEX_VERSION_OUTPUT);
      return okExec(LLAMA_VERSION_OUTPUT);
    });
    const { fn: fetch, calls: fetchCalls } = recordingFetch((call) => {
      if (!serverRunning) throw new Error("ECONNREFUSED");
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, {
          object: "list",
          data: reloadedOnce
            ? [{ id: "Model-Dense-9B-Q4_0" }, { id: "extra" }]
            : [{ id: "Model-Dense-9B-Q4_0" }],
        });
      }
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(9334);
    const spawn: SpawnFn = (command, args, opts) => {
      serverRunning = true;
      reloadedOnce = true;
      return spawnBase(command, args, opts);
    };

    const result = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir,
      iniPath,
      configDir: "/virtual/config",
      registryPath: "/virtual/registry.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => !p.endsWith("kilo.json"),
        listDir: async (d) =>
          d.includes("models") ? ["Model-Dense-9B-Q4_0.gguf", "extra.gguf"] : ALL_RUNTIME_FILES,
        readFile: async (p) => storage.get(p) ?? "",
        writeFile: async (p, c) => {
          storage.set(p, c);
        },
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(result.sync.updated).toBe(false);
    expect(result.catalog?.addedModels).toEqual(["extra"]);
    expect(result.reload?.reloaded).toBe(true);
    expect(result.reload?.missingModels).toEqual(["extra"]);
    expect(result.health.ready).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(fetchCalls.filter((c) => c.url.endsWith("/health")).length).toBeGreaterThanOrEqual(2);
  });

  it("bootstrapRuntime tenta ripristino server se ensureRuntime fallisce dopo stopServer scoped", async () => {
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    let serverUp = true;
    const routerProc = [
      {
        ProcessId: 9222,
        ParentProcessId: 1,
        ExecutablePath: paths.serverExe,
        CommandLine: `"${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
      },
    ];
    const { fn: exec } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(JSON.stringify(routerProc));
      }
      if (call.command === "ps") {
        return okExec(
          `9222 1 "${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
        );
      }
      if (call.command === "taskkill" || call.command === "kill") {
        serverUp = false;
        return okExec("");
      }
      if (call.command === "powershell" && call.args.includes("-Apply")) {
        return { code: 1, stdout: '{"Error":"download fallito"}', stderr: "" };
      }
      if (call.command.endsWith("geniex.exe")) return okExec(GENIEX_VERSION_OUTPUT);
      return okExec("version: 11000 (0000000)");
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(9223);
    await expect(
      bootstrapRuntime({
        workspaceDir: "/virtual/repo",
        modelsDir,
        iniPath,
        deps: {
          exec,
          fetch: async () => {
            if (!serverUp) throw new Error("down");
            return routerResponse("http://127.0.0.1:18803/health");
          },
          spawn,
          exists: async () => true,
          listDir: async () => ALL_RUNTIME_FILES,
          readFile: async () => "",
          writeFile: async () => {},
          sleep: async () => {},
          now: () => 0,
        },
      }),
    ).rejects.toThrow(/download fallito/);
    expect(spawnCalls).toHaveLength(1);
  });

  it("runBootstrapCycle copre fallback senza listDir e propagazione errori catalogo se non ignorati", async () => {
    const { runBootstrapCycle } = await import("../src/bootstrap.js");
    const paths = defaultPaths("/virtual/repo");
    const { fn: exec } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.includes("-Apply")) {
        return okExec('{"Message":"allineato","Files":[]}');
      }
      return call.command.endsWith("geniex.exe")
        ? okExec(GENIEX_VERSION_OUTPUT)
        : okExec(LLAMA_VERSION_OUTPUT);
    });
    const cycleNoListDir = await runBootstrapCycle({
      workspaceDir: paths.workspaceDir,
      runtimeDir: paths.binPath,
      geniexDir: paths.geniexDir,
      geniexExe: paths.geniexExe,
      serverExe: paths.serverExe,
      modelsDir: paths.modelsDir,
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        exec,
        fetch: recordingFetch((c) => routerResponse(c.url)).fn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(cycleNoListDir.sync.updated).toBe(true);
    expect(cycleNoListDir.health?.ready).toBe(true);

    await expect(
      runBootstrapCycle({
        workspaceDir: paths.workspaceDir,
        runtimeDir: paths.binPath,
        geniexDir: paths.geniexDir,
        geniexExe: paths.geniexExe,
        serverExe: paths.serverExe,
        modelsDir: paths.modelsDir,
        iniPath: "/virtual/repo/hexagon-models.ini",
        ignoreCatalogErrors: false,
        deps: {
          exec,
          fetch: recordingFetch((c) => routerResponse(c.url)).fn,
          exists: async () => true,
          readFile: async () => "",
          writeFile: async () => {},
          listDir: async (d) => {
            if (d.includes("models")) throw new Error("catalog fail");
            return ALL_RUNTIME_FILES;
          },
          sleep: async () => {},
          now: () => 0,
        },
      }),
    ).rejects.toThrow(/catalog fail/);
  });
});

describe("hook config: provider hexagon dinamico", () => {
  const INI_TEXT =
    "[*]\nthreads = 12\n[Model-Dense-9B-Q4_0]\nmodel = /virtual/m/Model-Dense.gguf\ndevice = HTP0\nctx-size = 4096\n[extra-model]\nmodel = /virtual/m/extra.gguf\ndevice = HTP0,GPUOpenCL\nctx-size = 32768\n";

  function configDeps(iniExists: boolean) {
    return {
      exists: async (path: string) => iniExists && path.endsWith("hexagon-models.ini"),
      readFile: async () => INI_TEXT,
    };
  }

  it("inietta provider e modelli INI senza modelli phantom e senza toccare kilo.json", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: configDeps(true),
    });
    const input = {} as ConfigInput;
    await hooks.config!(input);
    const provider = input.provider?.hexagon;
    expect(provider?.npm).toBe("@ai-sdk/openai-compatible");
    expect(provider?.options?.baseURL).toBe("http://127.0.0.1:18803/v1");
    expect(Object.keys(provider?.models ?? {})).toEqual([
      "Model-Dense-9B-Q4_0",
      "extra-model",
    ]);
    expect(provider?.models?.["Model-Dense-9B-Q4_0"].limit).toEqual({
      context: 4096,
      output: 2048,
    });
    expect(provider?.models?.["extra-model"].limit).toEqual({
      context: 32768,
      output: 8192,
    });
    expect(provider?.models?.["extra-model"].name).toBe(
      "extra-model (HTP0,GPUOpenCL)",
    );
    expect(input.model).toBe("hexagon/extra-model");
    expect(input.small_model).toBe("hexagon/Model-Dense-9B-Q4_0");
    expect(input.agent?.explore?.model).toBe("hexagon/Model-Dense-9B-Q4_0");
    expect(input.agent?.ask?.model).toBe("hexagon/Model-Dense-9B-Q4_0");
  });

  it("INI assente: nessun modello phantom iniettato", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: configDeps(false),
    });
    const input = {} as ConfigInput;
    await hooks.config!(input);
    expect(Object.keys(input.provider?.hexagon?.models ?? {})).toHaveLength(0);
  });

  it("opzioni utente e modelli ignoti preservati; scelta modello utente rispettata", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: configDeps(true),
    });
    const input = {
      model: "hexagon/Model-Custom-24B-Q4_K_M",
      small_model: "hexagon/Model-Small-2B-Q4_K_M",
      provider: {
        hexagon: {
          name: "Mio Hexagon",
          options: { baseURL: "http://127.0.0.1:19999/v1", apiKey: "custom" },
          models: { "modello-utente": { name: "Utente" } },
        },
        altro: { npm: "@ai-sdk/openai-compatible" },
      },
    } as unknown as ConfigInput;
    await hooks.config!(input);
    const provider = input.provider?.hexagon;
    expect(provider?.name).toBe("Mio Hexagon");
    expect(provider?.options?.baseURL).toBe("http://127.0.0.1:19999/v1");
    expect(provider?.options?.apiKey).toBe("custom");
    expect(provider?.models?.["modello-utente"]).toEqual({ name: "Utente" });
    expect(provider?.models?.["Model-Dense-9B-Q4_0"]).toBeDefined();
    expect(input.provider?.altro).toBeDefined();
    expect(input.model).toBe("hexagon/Model-Custom-24B-Q4_K_M");
  });

  it("readFile fallito: nessun crash, models vuoto", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        exists: async () => true,
        readFile: async () => {
          throw new Error("EACCES");
        },
      },
    });
    const input = {} as ConfigInput;
    await hooks.config!(input);
    expect(Object.keys(input.provider?.hexagon?.models ?? {})).toHaveLength(0);
  });

  it("hook config propaga CERTIFIED e rimuove INCOMPATIBLE da models-registry.json", async () => {
    const regPath = "/virtual/registry/models-registry.json";
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/hexagon-models.ini",
      registryPath: regPath,
      deps: {
        exists: async (p) => p === "/virtual/repo/hexagon-models.ini" || p === regPath,
        readFile: async (p) =>
          p === regPath
            ? JSON.stringify({
                "Model-Dense-9B-Q4_0": {
                  modelId: "Model-Dense-9B-Q4_0",
                  status: "incompatible",
                  device: "HTP0",
                  contextWindow: 65536,
                  error: "Crash 0x200",
                  timestamp: "2026-11-25T00:00:00Z",
                },
                "extra-model": {
                  modelId: "extra-model",
                  status: "certified",
                  device: "HTP0,GPUOpenCL",
                  contextWindow: 131_072,
                  timestamp: "2026-11-25T00:00:00Z",
                },
              })
            : INI_TEXT,
      },
    });
    const input = {
      provider: {
        hexagon: {
          models: {
            "Model-Dense-9B-Q4_0": { name: "stale" },
          },
        },
      },
    } as unknown as ConfigInput;
    await hooks.config!(input);
    const models = input.provider?.hexagon?.models;
    expect(models?.["Model-Dense-9B-Q4_0"]).toBeUndefined();
    expect(models?.["extra-model"]).toEqual({
      name: "extra-model (HTP0,GPUOpenCL)",
      limit: { context: 131_072, output: 16_384 },
    });
    expect(input.model).toBe("hexagon/extra-model");
  });

  it("auto-discovery da cache differenzia model, small_model e agenti explore/ask quando il modello configurato è assente", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/cache/models",
      iniPath: "/virtual/repo/missing.ini",
      deps: {
        exists: async (p) => p === "/virtual/cache/models",
        listDir: async () => [
          "Model-Dense-27B-Q4_0.gguf",
          "Model-Lite-4B-Q4_K_M.gguf",
          "custom-ask.gguf",
        ],
        readFile: async () => "",
      },
    });
    const input = {
      model: "hexagon/Model-Dense-9B-Q4_0",
      small_model: "hexagon/Model-Small-2B-Q4_K_M",
      agent: {
        explore: { model: "hexagon/Model-Small-2B-Q4_K_M" },
        ask: { model: "hexagon/custom-ask" },
      },
    } as unknown as ConfigInput;
    await hooks.config!(input);
    expect(input.model).toBe("hexagon/Model-Dense-27B-Q4_0");
    expect(input.small_model).toBe("hexagon/Model-Lite-4B-Q4_K_M");
    expect(input.agent?.explore?.model).toBe("hexagon/Model-Lite-4B-Q4_K_M");
    expect(input.agent?.ask?.model).toBe("hexagon/custom-ask");
    expect(input.provider?.hexagon?.models?.["Model-Dense-27B-Q4_0"]).toBeDefined();
  });

  it("rimuove modelli eliminati da disco (kilo.jsonc/INI/registry) e aggiorna riferimenti hexagon/* stantii", async () => {
    const regPath = "/virtual/registry/models-registry.json";
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/cache/models",
      iniPath,
      registryPath: regPath,
      deps: {
        exists: async (p) =>
          p === "/virtual/cache/models" || p === iniPath || p === regPath,
        listDir: async () => [
          "Model-Dense-27B-Q4_0.gguf",
          "Model-Lite-4B-Q4_K_M.gguf",
        ],
        readFile: async (p) =>
          p === regPath
            ? JSON.stringify({
                "Model-Retired-24B-Q4_K_M": {
                  modelId: "Model-Retired-24B-Q4_K_M",
                  status: "certified",
                  device: "HTP0",
                  contextWindow: 131_072,
                  timestamp: "2026-12-05T00:00:00Z",
                },
              })
            : "[Model-Retired-24B-Q4_K_M]\nmodel = retired.gguf\ndevice = HTP0\nctx-size = 131072\n[Model-Dense-27B-Q4_0]\nmodel = dense-27b.gguf\ndevice = HTP0\nctx-size = 65536\n",
      },
    });
    const input = {
      model: "hexagon/Model-Retired-24B-Q4_K_M",
      small_model: "hexagon/Model-Retired-24B-Q4_K_M",
      provider: {
        hexagon: {
          models: {
            "Model-Retired-24B-Q4_K_M": {
              name: "Model-Retired-24B-Q4_K_M (HTP0)",
              limit: { context: 131_072, output: 16_384 },
            },
          },
        },
      },
      agent: {
        explore: { model: "hexagon/Model-Retired-24B-Q4_K_M" },
        ask: { model: "alibaba/external-keep" },
      },
    } as unknown as ConfigInput;
    await hooks.config!(input);
    expect(input.provider?.hexagon?.models?.["Model-Retired-24B-Q4_K_M"]).toBeUndefined();
    expect(Object.keys(input.provider?.hexagon?.models ?? {})).toEqual([
      "Model-Dense-27B-Q4_0",
      "Model-Lite-4B-Q4_K_M",
    ]);
    expect(input.model).toBe("hexagon/Model-Dense-27B-Q4_0");
    expect(input.small_model).toBe("hexagon/Model-Lite-4B-Q4_K_M");
    expect(input.agent?.explore?.model).toBe("hexagon/Model-Lite-4B-Q4_K_M");
    expect(input.agent?.ask?.model).toBe("alibaba/external-keep");

    // Se la cache viene svuotata, elimina anche gli ultimi residui e resetta a hexagon/default
    const emptyHooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/cache/empty",
      iniPath: "/virtual/repo/missing.ini",
      deps: {
        exists: async (p) => p === "/virtual/cache/empty",
        listDir: async () => [],
        readFile: async () => "",
      },
    });
    const emptyInput = {
      model: "hexagon/Model-Retired-24B-Q4_K_M",
      small_model: "hexagon/Model-Retired-24B-Q4_K_M",
      provider: {
        hexagon: {
          models: {
            "Model-Retired-24B-Q4_K_M": {
              name: "Model-Retired-24B-Q4_K_M (HTP0)",
              limit: { context: 131_072, output: 16_384 },
            },
          },
        },
      },
    } as unknown as ConfigInput;
    await emptyHooks.config!(emptyInput);
    expect(emptyInput.provider?.hexagon?.models).toEqual({});
    expect(emptyInput.model).toBe("hexagon/default");
    expect(emptyInput.small_model).toBe("hexagon/default");
  });
});

describe("wiring watchdog negli hook", () => {
  function watchdogSpy() {
    const stop = vi.fn();
    const factory = vi.fn((_options: WatchdogOptions) => ({
      stop,
      running: true,
    }));
    return { factory, stop };
  }

  it("session.created con bootstrap riuscito: watchdog avviato una sola volta", async () => {
    const { factory } = watchdogSpy();
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: factory,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    expect(factory.mock.calls[0][0].intervalMs).toBeUndefined();
    expect(typeof factory.mock.calls[0][0].probe).toBe("function");
    expect(typeof factory.mock.calls[0][0].recover).toBe("function");
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("session.deleted: watchdog fermo solo quando l'ultima sessione chiude", async () => {
    const { factory, stop } = watchdogSpy();
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: factory,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    await hooks.event!({ event: { type: "session.deleted" } as EventInput });
    expect(stop).not.toHaveBeenCalled();
    await hooks.event!({ event: { type: "session.deleted" } as EventInput });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("server.instance.disposed: watchdog fermato sempre", async () => {
    const { factory, stop } = watchdogSpy();
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: factory,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    await hooks.event!({
      event: { type: "server.instance.disposed" } as EventInput,
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("bootstrap fallito: nessun watchdog", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { factory } = watchdogSpy();
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => {
        throw new Error("geniex assente");
      },
      disableModelWatcher: true,
      startWatchdogFn: factory,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled());
    expect(factory).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("intervallo personalizzato inoltrato alla factory", async () => {
    const { factory } = watchdogSpy();
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: factory,
      watchdogIntervalMs: 5000,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(1));
    expect(factory.mock.calls[0][0].intervalMs).toBe(5000);
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("onError del watchdog: recupero fallito loggato", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let captured: WatchdogOptions | undefined;
    const factory = (opts: WatchdogOptions) => {
      captured = opts;
      return { stop: vi.fn(), running: true };
    };
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: factory,
    });
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(captured).toBeDefined());
    captured!.onError!(new Error("porta occupata"));
    expect(errorSpy).toHaveBeenCalled();
    expect(String(errorSpy.mock.calls[0][1])).toContain("porta occupata");
    errorSpy.mockRestore();
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("watchdog reale: server down al tick -> recover con ensureServer + health", async () => {
    vi.useFakeTimers();
    try {
      let serverDown = true;
      const { fn: fetch } = recordingFetch((call) => {
        if (serverDown) throw new Error("ECONNREFUSED");
        return routerResponse(call.url);
      });
      const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(555);
      const spawn: SpawnFn = (command, args, spawnOptions) => {
        serverDown = false;
        return spawnBase(command, args, spawnOptions);
      };
      const hooks = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        bootstrap: async () => undefined,
        disableModelWatcher: true,
        watchdogIntervalMs: 1000,
        deps: {
          fetch,
          spawn,
          exists: async () => true,
          listDir: async () => ALL_RUNTIME_FILES,
          sleep: async () => {},
          now: () => 0,
        },
      });
      await hooks.event!({ event: { type: "session.created" } as EventInput });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toContain(
        "llama-bin-win-cpu-arm64",
      );
      await hooks.event!({
        event: { type: "server.instance.disposed" } as EventInput,
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(spawnCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("geniex-native: session.created non avvia il watchdog di recovery", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { factory } = watchdogSpy();
    const watcherFactory = vi.fn(() => ({ stop: vi.fn(), checkNow: vi.fn(async () => []) }));
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      backend: "geniex-native",
      bootstrap: async () => undefined,
      startWatchdogFn: factory,
      startModelWatcherFn: watcherFactory,
      deps: {
        exists: async () => false,
        readFile: async () => "",
      },
    });
    try {
      await hooks.event!({ event: { type: "session.created" } as EventInput });
      await new Promise((r) => setTimeout(r, 15));
      expect(factory).not.toHaveBeenCalled();
      expect(watcherFactory).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("wiring tool sync e status negli hook", () => {
  it("hexagon_sync e hexagon_status usano workspaceDir e deps iniettate", async () => {
    const { fn: exec, calls } = recordingExec((call) => {
      if (call.command === "powershell") {
        return okExec('{"Message":"forzato","Files":[]}');
      }
      return okExec(
        call.command.endsWith("geniex.exe")
          ? GENIEX_VERSION_OUTPUT
          : LLAMA_VERSION_OUTPUT,
      );
    });
    const { fn: fetch } = recordingFetch((call) => routerResponse(call.url));
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      configDir: "/virtual/config",
      registryPath: "/virtual/registry.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn: recordingSpawn(222).fn,
        readFile: async () => "[*]\nthreads = 12\n",
        writeFile: async () => {},
        sleep: async () => {},
        now: () => 0,
        exists: async () => true,
        listDir: async () => ALL_RUNTIME_FILES,
      },
    });
    const parsed = JSON.parse(
      await hooks.tool!.hexagon_sync.execute({}, undefined as never),
    );
    expect(parsed.updated).toBe(true);
    expect(parsed.message).toBe("forzato");
    const applyCall = calls.find(
      (call) => call.command === "powershell" && call.args.includes("-Apply"),
    );
    expect(applyCall?.args[applyCall.args.indexOf("-File") + 1]).toContain(
      "sync-geniex.ps1",
    );
    expect(applyCall?.args).toContain("-NoStopServer");

    const status = JSON.parse(
      await hooks.tool!.hexagon_status.execute({}, undefined as never),
    );
    expect(status.router.ready).toBe(true);
    expect(status.runtime.commitAligned).toBe(true);
  });

  it("client.app.log instrada i log del plugin senza scrivere su console stdout/stderr", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const appLog = vi.fn(async () => undefined);
    let capturedWatcherOpts: ModelWatcherOptions | undefined;

    try {
      const hooks = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        client: { app: { log: appLog } } as unknown as PluginInput["client"],
        bootstrap: async () => {
          throw new Error("boom");
        },
      });
      await hooks.event!({ event: { type: "session.created" } as EventInput });
      await vi.waitFor(() => expect(appLog).toHaveBeenCalled());
      expect(appLog).toHaveBeenCalledWith({
        body: {
          service: "hexagon-runtime",
          level: "error",
          message: expect.stringContaining("boom"),
        },
      });

      const hooksOk = createHexagonHooks({
        workspaceDir: "/virtual/repo",
        client: { app: { log: appLog } } as unknown as PluginInput["client"],
        bootstrap: async () => undefined,
        startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
        startModelWatcherFn: (opts) => {
          capturedWatcherOpts = opts;
          return { checkNow: vi.fn(async () => []), stop: vi.fn() };
        },
      });
      await hooksOk.event!({ event: { type: "session.created" } as EventInput });
      await vi.waitFor(() => expect(capturedWatcherOpts).toBeDefined());
      capturedWatcherOpts!.onModelsDiscovered!(["m1"]);
      capturedWatcherOpts!.onQualified!("m1", true);
      capturedWatcherOpts!.onUntestedIgnored!(["u1"], "Avviso test");
      expect(appLog).toHaveBeenCalledWith({
        body: { service: "hexagon-runtime", level: "info", message: expect.stringContaining("m1") },
      });
      expect(appLog).toHaveBeenCalledWith({
        body: { service: "hexagon-runtime", level: "warn", message: "Avviso test" },
      });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
      await hooksOk.event!({ event: { type: "server.instance.disposed" } as EventInput });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("tool.execute.after valorizza titoli leggibili per tutti i tool hexagon_*", async () => {
    const hooks = createHexagonHooks({ workspaceDir: "/virtual/repo" });
    const after = hooks["tool.execute.after"]!;

    const runAfter = async (tool: string, payload: unknown, initialTitle = "") => {
      const output = {
        title: initialTitle,
        output: typeof payload === "string" ? payload : JSON.stringify(payload),
        metadata: {},
      };
      await after({ tool, sessionID: "s1", callID: "c1", args: {} }, output);
      return output.title;
    };

    expect(await runAfter("bash", { ok: true }, "orig")).toBe("orig");
    expect(await runAfter("hexagon_status", "not-json", "orig")).toBe("orig");
    expect(await runAfter("hexagon_status", "42", "orig")).toBe("orig");
    expect(await runAfter("hexagon_models", [])).toBe("Nessun modello GGUF in cache");
    expect(
      await runAfter("hexagon_models", [
        { status: "certified" },
        { status: "untested" },
        { status: "incompatible" },
      ]),
    ).toBe("3 modelli GGUF (1 certificati, 1 non testati, 1 incompatibili)");
    expect(
      await runAfter("hexagon_status", {
        backend: "geniex-graft",
        router: { ready: true, active: true },
        latencyMs: 2,
        loadedModels: ["a", "b"],
        runtime: { needsSync: true },
      }),
    ).toBe("Router pronto (2 modelli, 2 ms, geniex-graft, sync richiesto)");
    expect(
      await runAfter("hexagon_status", {
        backend: "geniex-graft",
        router: { ready: false, active: true },
        latencyMs: null,
        loadedModels: [],
      }),
    ).toBe("Router in warm-up (geniex-graft)");
    expect(
      await runAfter("hexagon_status", {
        router: { ready: false, active: false },
      }),
    ).toBe("Router offline (hexagon)");
    expect(
      await runAfter("hexagon_sync", {
        message: "Allineato",
        catalog: { totalModels: 5 },
      }),
    ).toBe("Allineato (5 modelli)");
    expect(await runAfter("hexagon_sync", {})).toBe("Sync completato");
    expect(await runAfter("hexagon_restart", { loadedModels: ["a"] })).toBe(
      "Router riavviato (1 modelli)",
    );
    expect(
      await runAfter("hexagon_bench", { model: "m1", results: [1, 2] }),
    ).toBe("Benchmark m1 (2 risultati)");
    expect(await runAfter("hexagon_bench", {})).toBe("Benchmark suite (0 risultati)");
    expect(
      await runAfter("hexagon_setup", { updated: true, modelCount: 4 }),
    ).toBe("Configurazione aggiornata (4 modelli)");
    expect(
      await runAfter("hexagon_setup", { updated: false }),
    ).toBe("Configurazione allineata (0 modelli)");
    expect(
      await runAfter("hexagon_qualify", {
        modelId: "m1",
        status: "certified",
        device: "HTP0",
      }),
    ).toBe("m1: certified (HTP0)");
    expect(await runAfter("hexagon_qualify", {})).toBe("modello: completato");
    expect(await runAfter("hexagon_qualify", { error: "Modello non trovato" })).toBe(
      "Modello non trovato",
    );
    expect(formatHexagonToolTitle("hexagon_unknown", "{}")).toBeUndefined();
  });
});

describe("sincronizzazione router su config e barriera chat.params", () => {
  it("autoBootstrapOnConfig avvia il bootstrap su hooks.config senza duplicarlo su session.created", async () => {
    let resolveBoot!: () => void;
    const bootstrapFn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveBoot = resolve;
        }),
    );
    const watchdogFactory = vi.fn(() => ({ stop: vi.fn(), running: true }));
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      iniPath: "/virtual/repo/missing.ini",
      modelsDir: "/virtual/cache/models",
      autoBootstrapOnConfig: true,
      disableModelWatcher: true,
      startWatchdogFn: watchdogFactory,
      bootstrap: bootstrapFn,
      deps: {
        exists: async () => false,
        readFile: async () => "",
      },
    });

    await hooks.config!({} as ConfigInput);
    expect(bootstrapFn).toHaveBeenCalledTimes(1);

    // session.created concorrente con bootstrap avviato da config non lancia un secondo bootstrap
    await hooks.event!({ event: { type: "session.created" } as EventInput });
    expect(bootstrapFn).toHaveBeenCalledTimes(1);

    resolveBoot();
    await vi.waitFor(() => expect(watchdogFactory).toHaveBeenCalledTimes(1));
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("chat.params attende il bootstrap in corso prima di lasciar partire la richiesta al router", async () => {
    let settledOrder: string[] = [];
    let resolveBoot!: () => void;
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      disableModelWatcher: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      bootstrap: () =>
        new Promise<void>((resolve) => {
          resolveBoot = () => {
            settledOrder.push("bootstrap");
            resolve();
          };
        }),
      deps: {
        exists: async () => false,
        readFile: async () => "",
      },
    });

    await hooks.event!({ event: { type: "session.created" } as EventInput });
    const io = chatIO("hexagon", { id: "Model-Any-Local-Q4_0" });
    let chatDone = false;
    const chatPromise = hooks["chat.params"]!(io.input, io.output).then(() => {
      chatDone = true;
      settledOrder.push("chat.params");
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(chatDone).toBe(false);

    resolveBoot();
    await chatPromise;
    expect(chatDone).toBe(true);
    expect(settledOrder).toEqual(["bootstrap", "chat.params"]);
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("ensureModelReadyOnChat riallinea un router stantio se un nuovo modello locale su disco manca da /v1/models", async () => {
    const modelsDir = "/virtual/cache/models";
    let routerHasNewModel = false;

    const { fn: fetch } = recordingFetch((call) => {
      if (call.url.endsWith("/v1/models")) {
        const list = routerHasNewModel
          ? [{ id: "Model-Base-4B-Q4_0" }, { id: "Model-Fresh-35B-Q4_0" }]
          : [{ id: "Model-Base-4B-Q4_0" }];
        return fakeResponse(200, { object: "list", data: list });
      }
      return fakeResponse(200, { status: "ok" });
    });

    const bootstrapFn = vi.fn(async () => {
      // Simula il reload iniziale: prima chiamata porta su solo Model-Base-4B-Q4_0,
      // seconda chiamata (quando arriva un modello appena scoperto) allinea anche Model-Fresh-35B-Q4_0
      if (bootstrapFn.mock.calls.length >= 2) {
        routerHasNewModel = true;
      }
    });

    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      modelsDir,
      iniPath: "/virtual/repo/hexagon-models.ini",
      autoBootstrapOnConfig: true,
      ensureModelReadyOnChat: true,
      disableModelWatcher: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      bootstrap: bootstrapFn,
      deps: {
        fetch,
        exists: async (p) => p === modelsDir,
        listDir: async (p) =>
          p === modelsDir ? ["Model-Base-4B-Q4_0.gguf", "Model-Fresh-35B-Q4_0.gguf"] : [],
        readFile: async () => "",
      },
    });

    await hooks.config!({} as ConfigInput);
    expect(bootstrapFn).toHaveBeenCalledTimes(1);

    // Richiesta per Model-Fresh-35B-Q4_0 assente su /v1/models ma presente in modelsDir -> re-bootstrap prima di chat.params
    const freshIo = chatIO("hexagon", { id: "Model-Fresh-35B-Q4_0" });
    await hooks["chat.params"]!(freshIo.input, freshIo.output);
    expect(bootstrapFn).toHaveBeenCalledTimes(2);
    expect(routerHasNewModel).toBe(true);

    // Richiesta successiva per modello gia' esposto su /v1/models -> nessun nuovo bootstrap
    const okIo = chatIO("hexagon", { id: "Model-Fresh-35B-Q4_0" });
    await hooks["chat.params"]!(okIo.input, okIo.output);
    expect(bootstrapFn).toHaveBeenCalledTimes(2);

    // Modello inesistente su disco e assente su /v1/models con router online -> non riavvia inutilmente il router
    const bogusIo = chatIO("hexagon", { id: "Model-NonExistent-Ghost" });
    await hooks["chat.params"]!(bogusIo.input, bogusIo.output);
    expect(bootstrapFn).toHaveBeenCalledTimes(2);
  });

  it("hooks.config eredita timeout 600000 su options esistenti prive di timeout e ensureModelReadyOnChat scarica modelli HTP0 in conflitto", async () => {
    const unloadTargets: string[] = [];
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url.endsWith("/models/unload")) {
        const parsed = JSON.parse(String(call.init?.body ?? "{}")) as { model?: string };
        if (parsed.model) unloadTargets.push(parsed.model);
        return fakeResponse(200, { success: true });
      }
      if (call.url.endsWith("/models")) {
        return fakeResponse(200, {
          object: "list",
          data: [
            {
              id: "Qwen4-35B-A3B-Q4_0",
              status: { value: "unloaded", args: ["--device", "HTP0,GPUOpenCL"] },
            },
            {
              id: "Ornith-1.5-9B-Q4_0",
              status: { value: "loaded", args: ["--device", "HTP0"] },
            },
            {
              id: "MiniCPM5-2B-Q4_K_M",
              status: { value: "loaded", args: ["--device", "GPUOpenCL"] },
            },
          ],
        });
      }
      return fakeResponse(200, { status: "ok" });
    });

    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      disableModelWatcher: true,
      ensureModelReadyOnChat: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      bootstrap: async () => undefined,
      deps: {
        fetch,
        exists: async () => false,
        readFile: async () => "",
      },
    });

    const input = {
      provider: {
        hexagon: {
          name: "Hexagon Local Runtime",
          options: { baseURL: "http://127.0.0.1:18803/v1", apiKey: "local" },
          models: {},
        },
      },
    } as unknown as ConfigInput;
    await hooks.config!(input);
    expect((input.provider?.hexagon?.options as Record<string, unknown>).timeout).toBe(600_000);

    await hooks.event!({ event: { type: "session.created" } as EventInput });
    const io = chatIO("hexagon", { id: "Qwen4-35B-A3B-Q4_0" });
    await hooks["chat.params"]!(io.input, io.output);
    expect(unloadTargets).toEqual(["Ornith-1.5-9B-Q4_0"]);
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("hooks.config inietta compaction default quando assente e preserva compaction esplicito", async () => {
    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      disableModelWatcher: true,
      startWatchdogFn: () => ({ stop: vi.fn(), running: true }),
      bootstrap: async () => undefined,
      deps: {
        fetch: async () => fakeResponse(200, { object: "list", data: [] }),
        exists: async () => false,
        readFile: async () => "",
      },
    });

    const defaultInput = {} as ConfigInput & { compaction?: unknown };
    await hooks.config!(defaultInput);
    expect(defaultInput.compaction).toEqual(DEFAULT_COMPACTION_CONFIG);
    expect(resolveCompactionConfig(undefined)).toEqual(DEFAULT_COMPACTION_CONFIG);

    const customInput = {
      compaction: {
        auto: true,
        prune: false,
        keep: { tokens: 4000 },
        buffer: 4096,
      },
    } as unknown as ConfigInput & { compaction?: unknown };
    await hooks.config!(customInput);
    expect(customInput.compaction).toEqual({
      auto: true,
      prune: false,
      keep: { tokens: 4000 },
      buffer: 4096,
    });
  });

  it("installProviderConfig imposta compaction di default e deduplica plugin path con drive-letter Windows diverse", async () => {
    const files = new Map<string, string>();
    const configDir = "C:\\Users\\tester\\.config\\kilo";
    const globalPath = join(configDir, "kilo.jsonc");
    const modelsDir = "C:\\models";
    const modelPath = join(modelsDir, "Qwen4-35B-A3B-Q4_0.gguf");
    const iniPath = "C:\\Users\\tester\\AppData\\Local\\Hexagon\\hexagon-models.ini";

    const rawPluginDir = join(import.meta.dirname, "..").replace(/\\/g, "/");
    const upperVariant = rawPluginDir.replace(/^[a-z]:/i, (m) => m.toUpperCase());
    const lowerVariant = `${rawPluginDir.replace(/^[a-z]:/i, (m) => m.toLowerCase())}/`;

    files.set(
      globalPath,
      JSON.stringify({
        plugin: [upperVariant, lowerVariant, "@other/plugin"],
      }),
    );
    files.set(
      iniPath,
      `[Qwen4-35B-A3B-Q4_0]\nmodel = ${modelPath}\nctx-size = 65536\ndevice = HTP0,GPUOpenCL\n`,
    );
    files.set(modelPath, "gguf");

    expect(
      dedupePluginSpecifiers([
        "C:/Users/demo/plugin",
        "c:/Users/demo/plugin",
        "@other/plugin",
      ]),
    ).toEqual(["C:/Users/demo/plugin", "@other/plugin"]);

    await installProviderConfig({
      configDir,
      modelsDir,
      iniPath,
      exists: async (p) => files.has(p) || p === modelsDir || p === modelPath,
      listDir: async (p) => (p === modelsDir ? ["Qwen4-35B-A3B-Q4_0.gguf"] : []),
      isDirectory: async (p) => p === modelsDir,
      readFile: async (p) => files.get(p) ?? "",
      writeFile: async (p, c) => {
        files.set(p, c);
      },
      mkdir: async () => undefined,
    });

    const written = JSON.parse(files.get(globalPath)!) as {
      plugin?: string[];
      compaction?: unknown;
      provider?: { hexagon?: { models?: Record<string, { limit?: { context?: number; output?: number } }> } };
    };
    expect(written.plugin).toHaveLength(2);
    expect(written.plugin).toContain("@other/plugin");
    expect(written.compaction).toEqual(DEFAULT_COMPACTION_CONFIG);
    expect(written.provider?.hexagon?.models?.["Qwen4-35B-A3B-Q4_0"]?.limit).toEqual({
      context: 65_536,
      output: 8_192,
    });
  });
});
