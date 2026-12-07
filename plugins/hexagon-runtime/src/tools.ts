/**
 * tools.ts — Agent tool per Kilo: hexagon_status, hexagon_sync, hexagon_bench.
 *
 * La logica di report e' separata dai wrapper zod cosi' i test verificano
 * formattazione JSON e parsing senza il runtime Kilo.
 */
import { join } from "node:path";
import { tool } from "@kilocode/plugin";
import {
  createResolvedBackendContext,
  pickScopedBackendOverrides,
  resolveBackendConfig,
  type ConfigValueSource,
  type RuntimeBackend,
  type RuntimeBackendKind,
} from "./backend.js";
import {
  isBenchmarkActive,
  parseBenchReport,
  parseOptionalNumber,
  resetBenchmarkActiveForTests,
  resolveBenchScript,
  runBenchmark,
  type BenchmarkOptions,
  type BenchReport,
  type BenchRow,
} from "./benchmark.js";
import { runBootstrapCycle } from "./bootstrap.js";
import { installProviderConfig } from "./config.js";
import { scanModels } from "./discovery.js";
import { nodeExists, nodeIsDirectory, nodeListDir, nodeSpawn } from "./os.js";
import {
  defaultLogsDir,
  defaultPaths,
  defaultServerLogPath,
  getLoadedModels,
  ROUTER_HOST,
  ROUTER_PORT,
} from "./process.js";
import { collectStatus, type StatusOptions, type StatusReport, type OffloadInfo, type WarmUpInfo } from "./health.js";
import { qualifyModel } from "./qualify.js";
import type { RuntimeCheck, SyncOutcome } from "./sync.js";
import type { RuntimeTuningConfig } from "./tuning.js";
import type {
  ExecFn,
  ExistsFn,
  FetchFn,
  IsDirFn,
  ListDirFn,
  MkdirFn,
  NowFn,
  OrchestratorKind,
  ParseGgufFn,
  ReadFileFn,
  SleepFn,
  SpawnFn,
  WriteFileFn,
} from "./types.js";

export {
  collectStatus,
  isBenchmarkActive,
  parseBenchReport,
  parseOptionalNumber,
  resetBenchmarkActiveForTests,
  resolveBenchScript,
  runBenchmark,
  type BenchmarkOptions,
  type BenchReport,
  type BenchRow,
  type OffloadInfo,
  type StatusOptions,
  type StatusReport,
  type WarmUpInfo,
};

export interface HexagonToolDeps {
  fetch: FetchFn;
  exec: ExecFn;
  readFile: ReadFileFn;
  writeFile?: WriteFileFn;
  listDir?: ListDirFn;
  isDirectory?: IsDirFn;
  exists?: ExistsFn;
  mkdir?: MkdirFn;
  parseGguf?: ParseGgufFn;
  spawn?: SpawnFn;
  sleep?: SleepFn;
  now?: NowFn;
  modelsDir?: string;
  iniPath?: string;
  registryPath?: string;
  configDir?: string;
  logPath?: string;
  logsDir?: string;
  workspaceDir: string;
  backend?: RuntimeBackend | RuntimeBackendKind;
  binPath?: string;
  host?: string;
  port?: number;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  env?: NodeJS.ProcessEnv;
  sync?: (options: { force?: boolean; stopServer?: boolean }) => Promise<SyncOutcome>;
  checkRuntime?: () => Promise<RuntimeCheck>;
}

/** Definizioni tool Kilo (zod) con output JSON stabile. */
export function createHexagonTools(deps: HexagonToolDeps) {
  const resolveToolContext = async (
    options: { defaultSpawn?: boolean } = {},
  ): Promise<{
    backend: RuntimeBackend;
    host: string;
    port: number;
    binPath: string;
    orchestrator: OrchestratorKind;
    llamaSwapExe?: string;
    configuredBackend?: RuntimeBackendKind;
    configuredBinPath?: string;
    configuredOrchestrator?: OrchestratorKind;
    configuredLlamaSwapExe?: string;
    backendSource?: ConfigValueSource;
    binPathSource?: ConfigValueSource;
    orchestratorSource?: ConfigValueSource;
    llamaSwapExeSource?: ConfigValueSource;
  }> => {
    const paths = defaultPaths(deps.workspaceDir);
    const exists = deps.exists ?? nodeExists;
    const spawn = options.defaultSpawn ? (deps.spawn ?? nodeSpawn) : deps.spawn;
    if (deps.backend && typeof deps.backend === "object") {
      const resolved = await resolveBackendConfig({
        binPath: deps.binPath,
        host: deps.host,
        port: deps.port,
        orchestrator: deps.orchestrator,
        llamaSwapExe: deps.llamaSwapExe,
        env: deps.env,
        workspaceDir: deps.workspaceDir,
        configDir: deps.configDir,
        deps: { exists, readFile: deps.readFile },
      });
      return {
        backend: deps.backend,
        host: deps.host ?? ROUTER_HOST,
        port: deps.port ?? ROUTER_PORT,
        binPath: deps.binPath ?? paths.binPath,
        orchestrator: resolved.orchestrator,
        llamaSwapExe: resolved.llamaSwapExe,
        configuredBackend: deps.backend.kind,
        configuredBinPath: deps.binPath,
        configuredOrchestrator: resolved.configuredOrchestrator,
        configuredLlamaSwapExe: resolved.configuredLlamaSwapExe,
        backendSource: "option",
        binPathSource: deps.binPath ? "option" : undefined,
        orchestratorSource: resolved.orchestratorSource,
        llamaSwapExeSource: resolved.llamaSwapExeSource,
      };
    }

    const { resolved, backend } = await createResolvedBackendContext({
      backend: typeof deps.backend === "string" ? deps.backend : undefined,
      binPath: deps.binPath,
      host: deps.host,
      port: deps.port,
      orchestrator: deps.orchestrator,
      llamaSwapExe: deps.llamaSwapExe,
      env: deps.env,
      workspaceDir: deps.workspaceDir,
      configDir: deps.configDir,
      deps: { exists, readFile: deps.readFile },
      geniexDir: paths.geniexDir,
      geniexExe: paths.geniexExe,
      llamaSwapConfigPath: deps.llamaSwapConfigPath,
      backendDeps: {
        exec: deps.exec,
        fetch: deps.fetch,
        spawn,
        exists,
        readFile: deps.readFile,
        listDir: deps.listDir,
        mkdir: deps.mkdir,
        sleep: deps.sleep,
        now: deps.now,
      },
    });

    return {
      backend,
      host: resolved.host,
      port: resolved.port,
      binPath: resolved.binPath,
      orchestrator: resolved.orchestrator,
      llamaSwapExe: resolved.llamaSwapExe,
      configuredBackend: resolved.configuredBackend,
      configuredBinPath: resolved.configuredBinPath,
      configuredOrchestrator: resolved.configuredOrchestrator,
      configuredLlamaSwapExe: resolved.configuredLlamaSwapExe,
      backendSource: resolved.backendSource,
      binPathSource: resolved.binPathSource,
      orchestratorSource: resolved.orchestratorSource,
      llamaSwapExeSource: resolved.llamaSwapExeSource,
    };
  };

  return {
    hexagon_status: tool({
      description:
        "Stato del runtime Hexagon locale (Snapdragon X2 Elite): router llama-server " +
        "su 127.0.0.1:18803, latenza /health, modelli caricati, offload reale per-modello " +
        "(device, tensor-split, layer offloaded), tempi di warm-up HTP separati dal throughput " +
        "e allineamento binario GenieX (commit e SHA-256 DLL). " +
        "Se runtime.needsSync e' true, chiama direttamente " +
        "hexagon_sync senza eseguire comandi shell manuali.",
      args: {},
      async execute() {
        const { backend, host, port, orchestrator } = await resolveToolContext();
        const status = await collectStatus({
          backend: backend.kind,
          fetch: deps.fetch,
          host,
          port,
          now: deps.now,
          logPath: deps.logPath ?? defaultServerLogPath(),
          logsDir: deps.logsDir ?? defaultLogsDir(),
          readFile: deps.readFile,
          exists: deps.exists,
          listDir: deps.listDir,
        });
        status.backend = backend.kind;
        if (orchestrator === "llama-swap") {
          (status as StatusReport & { orchestrator?: OrchestratorKind }).orchestrator = orchestrator;
        }
        const checkFn = deps.checkRuntime ?? (() => backend.checkRuntime());
        status.runtime = await checkFn().catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        }));
        return JSON.stringify(status, null, 2);
      },
    }),
    hexagon_sync: tool({
      description:
        "Esegue in modo deterministico il riallineamento atomico del runtime llama.cpp ARM64 " +
        "al commit/DLL GenieX (stop scoped del solo Router gestito, swap con backup, sync modelli, " +
        "avvio e verifica /health).",
      args: {},
      async execute() {
        const { backend, host, port, binPath, orchestrator, llamaSwapExe } = await resolveToolContext();
        const paths = defaultPaths(deps.workspaceDir);
        const iniPath = deps.iniPath ?? paths.iniPath;
        const modelsDir = deps.modelsDir ?? paths.modelsDir;
        const cycle = await runBootstrapCycle({
          backend,
          binPath,
          workspaceDir: deps.workspaceDir,
          runtimeDir: binPath,
          geniexDir: paths.geniexDir,
          geniexExe: paths.geniexExe,
          serverExe: join(binPath, "llama-server.exe"),
          modelsDir,
          iniPath,
          registryPath: deps.registryPath,
          configDir: deps.configDir,
          logFile: deps.logPath,
          host,
          port,
          tuning: deps.tuning,
          orchestrator,
          llamaSwapExe,
          llamaSwapConfigPath: deps.llamaSwapConfigPath,
          env: deps.env,
          forceSync: true,
          ignoreIniErrors: true,
          ignoreCatalogErrors: true,
          ignoreServerErrors: true,
          syncFn: deps.sync,
          deps: {
            exec: deps.exec,
            fetch: deps.fetch,
            spawn: deps.spawn,
            exists: deps.exists ?? nodeExists,
            readFile: deps.readFile,
            writeFile: deps.writeFile,
            listDir: deps.listDir,
            mkdir: deps.mkdir,
            parseGguf: deps.parseGguf,
            sleep: deps.sleep,
            now: deps.now,
          },
        });
        const routerReloaded = cycle.server.started || cycle.reload.reloaded;
        return JSON.stringify(
          {
            backend: cycle.backend,
            ...(cycle.orchestrator ? { orchestrator: cycle.orchestrator } : {}),
            ...cycle.sync,
            ...(cycle.health ? { health: cycle.health } : {}),
            catalog: {
              ...cycle.catalog,
              routerReloaded,
            },
          },
          null,
          2,
        );
      },
    }),
    hexagon_restart: tool({
      description:
        "Arresta e riavvia in modo deterministico il router llama-server su 127.0.0.1:18803 " +
        "ricaricando hexagon-models.ini e verificando /health al termine.",
      args: {},
      async execute() {
        const { backend, host, port, orchestrator, llamaSwapExe } = await resolveToolContext({
          defaultSpawn: true,
        });
        const paths = defaultPaths(deps.workspaceDir);
        const res = await backend.restart({
          host,
          port,
          iniPath: deps.iniPath ?? paths.iniPath,
          modelsDir: deps.modelsDir ?? paths.modelsDir,
          logFile: deps.logPath ?? defaultServerLogPath(),
          tuning: deps.tuning,
          orchestrator,
          llamaSwapExe,
          llamaSwapConfigPath: deps.llamaSwapConfigPath,
          env: deps.env,
        });
        return JSON.stringify({ backend: backend.kind, ...res }, null, 2);
      },
    }),
    hexagon_bench: tool({
      description:
        "Esegue benchmark-hexagon.ps1 su un modello locale e restituisce i token/s " +
        "per profilo HTP0 (NPU) e GPUOpenCL.",
      args: {
        model: tool.schema
          .string()
          .optional()
          .describe("Alias del modello (es. <id-modello>) o file .gguf; default: tutti i modelli nella directory configurata"),
        device: tool.schema
          .string()
          .optional()
          .describe("Profilo device esplicito (es. HTP0 o HTP0,GPUOpenCL)"),
        tensorSplit: tool.schema
          .string()
          .optional()
          .describe("Pesi tensor-split (es. 85,15 o 75,25) se device multipli"),
      },
      async execute(args) {
        const { backend, configuredBinPath } = await resolveToolContext();
        if (!backend.supportsBenchmarkQualification) {
          return JSON.stringify(
            {
              error: `Benchmark locale (llama-bench.exe) non supportato dal backend '${backend.kind}'.`,
              backend: backend.kind,
            },
            null,
            2,
          );
        }
        const report = await runBenchmark({
          exec: deps.exec,
          readFile: deps.readFile,
          workspaceDir: deps.workspaceDir,
          binPath: configuredBinPath,
          modelsDir: deps.modelsDir,
          model: args.model,
          device: args.device,
          tensorSplit: args.tensorSplit,
        });
        return JSON.stringify(report, null, 2);
      },
    }),
    hexagon_setup: tool({
      description:
        "Configura o allinea il provider 'hexagon' nel file kilo.json o nella configurazione globale (~/.config/kilo/kilo.jsonc).",
      args: {
        workspace: tool.schema
          .boolean()
          .optional()
          .describe("Se true scrive kilo.json nel workspace locale; se false o omesso aggiorna la configurazione globale"),
      },
      async execute(args) {
        const {
          backend,
          host,
          port,
          configuredBackend,
          configuredBinPath,
          configuredOrchestrator,
          configuredLlamaSwapExe,
          backendSource,
          binPathSource,
          orchestratorSource,
          llamaSwapExeSource,
        } = await resolveToolContext();
        const scoped = pickScopedBackendOverrides(
          {
            configuredBackend,
            configuredBinPath,
            configuredOrchestrator,
            configuredLlamaSwapExe,
            backendSource,
            binPathSource,
            orchestratorSource,
            llamaSwapExeSource,
          },
          args.workspace ? "workspace" : "global",
        );
        const paths = defaultPaths(deps.workspaceDir);
        const liveModels =
          backend.kind === "geniex-native"
            ? await getLoadedModels({ fetch: deps.fetch, host, port, timeoutMs: 1_500 })
            : undefined;
        let discoveredModels: Awaited<ReturnType<typeof scanModels>> | undefined;
        const modelsDir = deps.modelsDir ?? paths.modelsDir;
        const listDir = deps.listDir ?? nodeListDir;
        const exists = deps.exists ?? nodeExists;
        const canScanModelsDir = Boolean(deps.listDir) || !deps.exists;
        if (
          backend.kind !== "geniex-native" &&
          canScanModelsDir &&
          (await exists(modelsDir).catch(() => false))
        ) {
          discoveredModels = await scanModels({
            modelsDir,
            registryPath: deps.registryPath,
            deps: {
              listDir,
              exists,
              exec: deps.exec,
              isDirectory: deps.isDirectory,
              readFile: deps.readFile,
            },
            skipInspection: true,
          }).catch(() => undefined);
        }
        const res = await installProviderConfig({
          workspaceDir: args.workspace ? deps.workspaceDir : undefined,
          configDir: deps.configDir,
          iniPath: deps.iniPath ?? paths.iniPath,
          registryPath: deps.registryPath,
          host: deps.host ?? (host !== ROUTER_HOST ? host : undefined),
          port: deps.port ?? (port !== ROUTER_PORT ? port : undefined),
          backend: scoped.backend,
          binPath: scoped.binPath,
          orchestrator: scoped.orchestrator,
          llamaSwapExe: scoped.llamaSwapExe,
          skipIni: backend.kind === "geniex-native",
          liveModels,
          discoveredModels,
          readFile: deps.readFile,
          writeFile: deps.writeFile,
          exists: deps.exists,
          mkdir: deps.mkdir,
          now: deps.now,
        });
        return JSON.stringify(res, null, 2);
      },
    }),
    hexagon_models: tool({
      description:
        "Elenca tutti i modelli GGUF presenti nella cache locale tramite scansione diretta su disco, " +
        "con percorso file, stato di certificazione (certified, untested o incompatible da models-registry.json), " +
        "dimensione in GB e allocazione hardware (HTP0/GPU). Risultato autorevole: non eseguire bash/ls per ricontrollare i file.",
      args: {},
      async execute() {
        const modelsDir = deps.modelsDir ?? defaultPaths(deps.workspaceDir).modelsDir;
        const listDir = deps.listDir ?? nodeListDir;
        const exists = deps.exists ?? nodeExists;
        const isDirectory = deps.isDirectory ?? nodeIsDirectory;
        const models = await scanModels({
          modelsDir,
          registryPath: deps.registryPath,
          deps: {
            listDir,
            exists,
            isDirectory,
            exec: deps.exec,
            readFile: deps.readFile,
            parseGguf: deps.parseGguf,
          },
        });
        return JSON.stringify(models, null, 2);
      },
    }),
    hexagon_qualify: tool({
      description:
        "Esegue il Qualification Gate hardware (benchmark e calibrazione) su un modello locale " +
        "per promuoverlo a CERTIFIED. Con autoTune=true confronta in sequenza fino a 3 profili " +
        "candidati sicuri secondo objective (balanced|decode|prefill). L'output include offload reale " +
        "(device, layer offloaded/totali, tensor-split), tempi di warm-up HTP separati dal throughput " +
        "steady-state, e metriche PMIC.",
      args: {
        model: tool.schema
          .string()
          .describe("Alias del modello da qualificare (es. <id-modello> o nome file .gguf)"),
        autoTune: tool.schema
          .boolean()
          .optional()
          .describe("Se true esegue in sequenza i profili candidati sicuri e seleziona il vincitore"),
        objective: tool.schema
          .enum(["balanced", "decode", "prefill"])
          .optional()
          .describe("Obiettivo di ottimizzazione autoTune: balanced (default), decode o prefill"),
      },
      async execute(args) {
        const { backend, configuredBinPath } = await resolveToolContext();
        if (!backend.supportsBenchmarkQualification) {
          return JSON.stringify(
            {
              error: `Qualification Gate (llama-bench.exe) non supportato dal backend '${backend.kind}'.`,
              backend: backend.kind,
            },
            null,
            2,
          );
        }
        const modelsDir = deps.modelsDir ?? defaultPaths(deps.workspaceDir).modelsDir;
        const listDir = deps.listDir ?? nodeListDir;
        const exists = deps.exists ?? nodeExists;
        const isDirectory = deps.isDirectory ?? nodeIsDirectory;
        const models = await scanModels({
          modelsDir,
          registryPath: deps.registryPath,
          deps: {
            listDir,
            exists,
            isDirectory,
            exec: deps.exec,
            readFile: deps.readFile,
            parseGguf: deps.parseGguf,
          },
        });
        const target = models.find((m) => m.id === args.model || m.fileName === args.model);
        if (!target) {
          return JSON.stringify({ error: `Modello '${args.model}' non trovato in ${modelsDir}` }, null, 2);
        }
        const profile = await qualifyModel({
          model: target,
          workspaceDir: deps.workspaceDir,
          modelsDir,
          binPath: configuredBinPath,
          exec: deps.exec,
          readFile: deps.readFile,
          writeFile: deps.writeFile,
          exists: deps.exists,
          mkdir: deps.mkdir,
          registryPath: deps.registryPath,
          autoTune: args.autoTune,
          objective: args.objective,
        });
        return JSON.stringify(profile, null, 2);
      },
    }),
  };
}
