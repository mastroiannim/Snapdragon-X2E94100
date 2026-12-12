/**
 * bootstrap.ts — Ciclo di bootstrap deterministico e unificato per il runtime Hexagon.
 *
 * Delega l'allineamento runtime, la readiness e il reload all'adapter `RuntimeBackend`
 * selezionato (`geniex-graft` | `llamacpp-native` | `geniex-native`), orchestrando
 * la sincronizzazione del catalogo locale (INI/GGUF) o remoto (/v1/models -> Kilo).
 */
import { basename, join } from "node:path";
import {
  createResolvedBackendContext,
  pickScopedBackendOverrides,
  type RuntimeBackend,
  type RuntimeBackendKind,
} from "./backend.js";
import { installProviderConfig } from "./config.js";
import {
  needsHardRestart,
  syncDiscoveredModelsToIni,
  type SyncModelsResult,
} from "./discovery.js";
import type { HealthResult } from "./health.js";
import {
  resolveConfiguredSmallModel,
  resolveLlamaSwapConfigPath,
  resolveOrchestratorConfig,
  syncLlamaSwapConfig,
  syncLlamaSwapConfigFromIni,
  type SyncLlamaSwapConfigResult,
} from "./llama-swap.js";
import { reconcileCertifiedPresetsOnStartup } from "./presets.js";
import {
  defaultServerLogPath,
  ensureModelsIni,
  ensureServer,
  getLoadedModels,
  parseModelsIni,
  ROUTER_HOST,
  ROUTER_PORT,
  stopServer,
  type EnsureIniResult,
  type EnsureServerResult,
  type ReloadIfStaleResult,
} from "./process.js";
import {
  ensureRuntime,
  type RuntimePaths,
  type SyncOutcome,
} from "./sync.js";
import type { RuntimeTuningConfig } from "./tuning.js";
import type {
  ExecFn,
  ExistsFn,
  FetchFn,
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

export interface BootstrapCycleDeps {
  exec: ExecFn;
  fetch: FetchFn;
  spawn?: SpawnFn;
  exists: ExistsFn;
  readFile: ReadFileFn;
  writeFile?: WriteFileFn;
  listDir?: ListDirFn;
  mkdir?: MkdirFn;
  parseGguf?: ParseGgufFn;
  sleep?: SleepFn;
  now?: NowFn;
}

export interface BootstrapCycleOptions {
  workspaceDir: string;
  runtimeDir: string;
  geniexDir: string;
  geniexExe: string;
  serverExe: string;
  modelsDir: string;
  iniPath: string;
  registryPath?: string;
  configDir?: string;
  logFile?: string;
  host?: string;
  port?: number;
  backend?: RuntimeBackend | RuntimeBackendKind;
  binPath?: string;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  smallModel?: string;
  ttl?: number;
  healthCheckTimeout?: number;
  env?: NodeJS.ProcessEnv;
  forceSync?: boolean;
  ignoreIniErrors?: boolean;
  ignoreCatalogErrors?: boolean;
  ignoreServerErrors?: boolean;
  deps: BootstrapCycleDeps;
  syncFn?: (options: { force?: boolean; stopServer?: boolean }) => Promise<SyncOutcome>;
}

export interface BootstrapCycleResult {
  backend: RuntimeBackendKind;
  orchestrator?: OrchestratorKind;
  sync: SyncOutcome;
  ini: EnsureIniResult;
  catalog: SyncModelsResult;
  llamaSwapConfig?: SyncLlamaSwapConfigResult;
  server: EnsureServerResult;
  health?: HealthResult;
  reload: ReloadIfStaleResult;
}

const EMPTY_CATALOG: SyncModelsResult = {
  addedModels: [],
  removedModels: [],
  totalModels: 0,
  iniUpdated: false,
};

async function resolveCycleBackend(options: BootstrapCycleOptions): Promise<{
  backend: RuntimeBackend;
  host: string;
  port: number;
  runtimeDir: string;
  serverExe: string;
  orchestrator: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath: string;
  configuredBackend?: RuntimeBackendKind;
  configuredBinPath?: string;
  configuredOrchestrator?: OrchestratorKind;
  configuredLlamaSwapExe?: string;
}> {
  const { deps } = options;
  const llamaSwapConfigPath =
    options.llamaSwapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: options.workspaceDir });

  if (options.backend && typeof options.backend === "object") {
    const orchestrator = resolveOrchestratorConfig({
      orchestrator: options.orchestrator,
      env: options.env,
    });
    const effectiveBinPath = options.binPath ?? options.runtimeDir;
    const effectiveServerExe =
      effectiveBinPath !== options.runtimeDir
        ? join(effectiveBinPath, basename(options.serverExe))
        : options.serverExe;
    return {
      backend: options.backend,
      host: options.host ?? ROUTER_HOST,
      port: options.port ?? ROUTER_PORT,
      runtimeDir: effectiveBinPath,
      serverExe: effectiveServerExe,
      orchestrator,
      llamaSwapExe: options.llamaSwapExe,
      llamaSwapConfigPath,
      configuredBackend: options.backend.kind,
      configuredBinPath: options.binPath,
    };
  }

  const { resolved, backend } = await createResolvedBackendContext({
    backend: options.backend,
    binPath: options.binPath,
    host: options.host,
    port: options.port,
    orchestrator: options.orchestrator,
    llamaSwapExe: options.llamaSwapExe,
    env: options.env,
    workspaceDir: options.workspaceDir,
    configDir: options.configDir,
    deps: { exists: deps.exists, readFile: deps.readFile },
    runtimeDir: options.runtimeDir,
    geniexDir: options.geniexDir,
    geniexExe: options.geniexExe,
    serverExe: options.serverExe,
    tuning: options.tuning,
    llamaSwapConfigPath,
    watchConfig: options.watchConfig,
    backendDeps: {
      exec: deps.exec,
      fetch: deps.fetch,
      spawn: deps.spawn,
      exists: deps.exists,
      readFile: deps.readFile,
      listDir: deps.listDir,
      mkdir: deps.mkdir,
      sleep: deps.sleep,
      now: deps.now,
    },
  });

  const effectiveBinPath = options.binPath ?? resolved.configuredBinPath ?? options.runtimeDir;
  const effectiveServerExe =
    effectiveBinPath !== options.runtimeDir
      ? join(effectiveBinPath, basename(options.serverExe))
      : options.serverExe;

  const scoped = pickScopedBackendOverrides(resolved, "workspace");

  return {
    backend,
    host: resolved.host,
    port: resolved.port,
    runtimeDir: effectiveBinPath,
    serverExe: effectiveServerExe,
    orchestrator: resolved.orchestrator,
    llamaSwapExe: resolved.llamaSwapExe,
    llamaSwapConfigPath,
    configuredBackend: scoped.backend,
    configuredBinPath: scoped.binPath,
    configuredOrchestrator: scoped.orchestrator,
    configuredLlamaSwapExe: scoped.llamaSwapExe,
  };
}

export async function runBootstrapCycle(
  options: BootstrapCycleOptions,
): Promise<BootstrapCycleResult> {
  const { deps } = options;
  const {
    backend,
    host,
    port,
    runtimeDir,
    serverExe,
    orchestrator,
    llamaSwapExe,
    llamaSwapConfigPath,
    configuredBackend,
    configuredBinPath,
    configuredOrchestrator,
    configuredLlamaSwapExe,
  } = await resolveCycleBackend(options);

  const runtimePaths: RuntimePaths = {
    geniexExe: options.geniexExe,
    llamaServerExe: serverExe,
    runtimeDir,
  };

  let stoppedManagedForSync = false;
  let sync: SyncOutcome;

  try {
    if (options.syncFn) {
      if (options.forceSync && backend.kind === "geniex-graft") {
        stoppedManagedForSync = await stopServer({
          exec: deps.exec,
          orchestrator,
          serverExe,
          iniPath: options.iniPath,
          modelsDir: options.modelsDir,
          llamaSwapExe,
          llamaSwapConfigPath,
          host,
          port,
        });
      }
      sync = await options.syncFn({ force: options.forceSync });
    } else if (backend.kind === "geniex-graft") {
      const listDir = deps.listDir ?? (async () => []);
      const syncDeps = { exec: deps.exec, exists: deps.exists, listDir };
      const before = await backend.checkRuntime();

      if (options.forceSync || before.needsSync) {
        stoppedManagedForSync = await stopServer({
          exec: deps.exec,
          orchestrator,
          serverExe,
          iniPath: options.iniPath,
          modelsDir: options.modelsDir,
          llamaSwapExe,
          llamaSwapConfigPath,
          host,
          port,
        });
        sync = await ensureRuntime({
          paths: runtimePaths,
          workspaceDir: options.workspaceDir,
          binPath: runtimeDir,
          geniexDir: options.geniexDir,
          force: true,
          stopServer: false,
          beforeCheck: before,
          deps: syncDeps,
        });
      } else {
        sync = {
          updated: false,
          message: "Runtime gia' allineato al commit GenieX",
          files: [],
          check: before,
        };
      }
    } else {
      sync = await backend.syncRuntime({
        force: options.forceSync,
        stopServer: false,
      });
    }
  } catch (err) {
    if (stoppedManagedForSync && deps.spawn) {
      await ensureServer({
        fetch: deps.fetch,
        spawn: deps.spawn,
        runtimeDir,
        serverExe,
        iniPath: options.iniPath,
        modelsDir: options.modelsDir,
        host,
        port,
        logFile: options.logFile ?? defaultServerLogPath(),
        tuning: options.tuning,
        orchestrator,
        llamaSwapExe,
        llamaSwapConfigPath,
        watchConfig: options.watchConfig,
        exists: deps.exists,
        exec: deps.exec,
        env: options.env,
      }).catch(() => {});
    }
    throw err;
  }

  let ini: EnsureIniResult = { generated: false, modelCount: 0 };
  let catalog: SyncModelsResult = { ...EMPTY_CATALOG };
  let llamaSwapConfig: SyncLlamaSwapConfigResult | undefined;

  if (backend.supportsLocalIniCatalog && deps.writeFile) {
    const resolvedSmallModel = await resolveConfiguredSmallModel({
      explicitSmallModel: options.smallModel,
      workspaceDir: options.workspaceDir,
      configDir: options.configDir,
      exists: deps.exists,
      readFile: deps.readFile,
    });
    const iniPromise = ensureModelsIni({
      iniPath: options.iniPath,
      workspaceDir: options.workspaceDir,
      configDir: options.configDir,
      modelsDir: options.modelsDir,
      exec: deps.exec,
      exists: deps.exists,
      writeFile: deps.writeFile,
      readFile: deps.readFile,
      listDir: deps.listDir,
      mkdir: deps.mkdir,
      parseGguf: deps.parseGguf,
      registryPath: options.registryPath,
      tuning: options.tuning,
      smallModel: resolvedSmallModel,
    });
    ini = options.ignoreIniErrors
      ? await iniPromise.catch(() => ({ generated: false, modelCount: 0 }))
      : await iniPromise;

    if (!ini.generated && deps.listDir) {
      const syncPromise = syncDiscoveredModelsToIni({
        modelsDir: options.modelsDir,
        iniPath: options.iniPath,
        workspaceDir: options.workspaceDir,
        configDir: options.configDir,
        registryPath: options.registryPath,
        host: host !== ROUTER_HOST ? host : undefined,
        port: port !== ROUTER_PORT ? port : undefined,
        backend: configuredBackend,
        binPath: configuredBinPath,
        orchestrator: configuredOrchestrator,
        llamaSwapExe: configuredLlamaSwapExe,
        tuning: options.tuning,
        smallModel: resolvedSmallModel,
        deps: {
          listDir: deps.listDir,
          exists: deps.exists,
          readFile: deps.readFile,
          writeFile: deps.writeFile,
          exec: deps.exec,
          mkdir: deps.mkdir,
          parseGguf: deps.parseGguf,
        },
      });
      catalog = options.ignoreCatalogErrors
        ? await syncPromise.catch(() => ({ ...EMPTY_CATALOG }))
        : await syncPromise;
    }

    const presetSyncPromise = reconcileCertifiedPresetsOnStartup({
      iniPath: options.iniPath,
      workspaceDir: options.workspaceDir,
      configDir: options.configDir,
      registryPath: options.registryPath,
      host: host !== ROUTER_HOST ? host : undefined,
      port: port !== ROUTER_PORT ? port : undefined,
      backend: configuredBackend,
      binPath: configuredBinPath,
      orchestrator: configuredOrchestrator,
      llamaSwapExe: configuredLlamaSwapExe,
      exists: deps.exists,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      mkdir: deps.mkdir,
    });
    const presetSync = options.ignoreIniErrors
      ? await presetSyncPromise.catch(() => ({
          hasCertifiedPresets: false,
          iniUpdated: false,
          globalConfigUpdated: false,
          matchedModelIds: [],
        }))
      : await presetSyncPromise;

    if (orchestrator === "llama-swap") {
      const syncSwapPromise = (async (): Promise<SyncLlamaSwapConfigResult> => {
        const iniText = (await deps.exists(options.iniPath))
          ? await deps.readFile(options.iniPath).catch(() => "")
          : "";
        const parsedIni = parseModelsIni(iniText);
        const sharedOpts = {
          configPath: llamaSwapConfigPath,
          registryPath: options.registryPath,
          runtimeDir,
          serverExe,
          smallModel: resolvedSmallModel,
          ttl: options.ttl,
          healthCheckTimeout: options.healthCheckTimeout,
          globals: parsedIni.globals,
          tuning: options.tuning,
          env: options.env,
          deps: {
            listDir: deps.listDir,
            exists: deps.exists,
            readFile: deps.readFile,
            writeFile: deps.writeFile!,
            exec: deps.exec,
            mkdir: deps.mkdir,
            parseGguf: deps.parseGguf,
          },
        };
        if (!presetSync.hasCertifiedPresets && deps.listDir && (await deps.exists(options.modelsDir))) {
          return syncLlamaSwapConfig({
            ...sharedOpts,
            modelsDir: options.modelsDir,
          });
        }
        return syncLlamaSwapConfigFromIni({
          ...sharedOpts,
          iniText,
        });
      })();
      llamaSwapConfig =
        options.ignoreCatalogErrors || options.ignoreIniErrors
          ? await syncSwapPromise.catch(() => undefined)
          : await syncSwapPromise;
    }
  }

  const forceRestart = needsHardRestart(catalog);
  const ready = await backend.ensureReady({
    host,
    port,
    modelsDir: options.modelsDir,
    iniPath: options.iniPath,
    logFile: options.logFile,
    ignoreServerErrors: options.ignoreServerErrors,
    tuning: options.tuning,
    orchestrator,
    llamaSwapExe,
    llamaSwapConfigPath,
    watchConfig: options.watchConfig,
    ...(forceRestart ? { forceRestart: true } : {}),
    env: options.env,
  });

  if (!backend.supportsLocalIniCatalog && deps.writeFile) {
    const syncRemoteCatalog = async (): Promise<SyncModelsResult> => {
      const liveModels = await getLoadedModels({
        fetch: deps.fetch,
        host,
        port,
        timeoutMs: 1_500,
      });
      if (liveModels.length === 0) {
        return { ...EMPTY_CATALOG };
      }
      await installProviderConfig({
        workspaceDir: options.workspaceDir,
        configDir: options.configDir,
        registryPath: options.registryPath,
        host: host !== ROUTER_HOST ? host : undefined,
        port: port !== ROUTER_PORT ? port : undefined,
        backend: configuredBackend,
        orchestrator: configuredOrchestrator,
        llamaSwapExe: configuredLlamaSwapExe,
        skipIni: true,
        liveModels,
        readFile: deps.readFile,
        writeFile: deps.writeFile!,
        exists: deps.exists,
        mkdir: deps.mkdir,
        now: deps.now,
      });
      return {
        addedModels: liveModels,
        removedModels: [],
        totalModels: liveModels.length,
        iniUpdated: false,
      };
    };
    catalog = options.ignoreCatalogErrors
      ? await syncRemoteCatalog().catch(() => ({ ...EMPTY_CATALOG }))
      : await syncRemoteCatalog();
  }

  return {
    backend: backend.kind,
    ...(orchestrator === "llama-swap" ? { orchestrator } : {}),
    sync,
    ini,
    catalog,
    ...(llamaSwapConfig ? { llamaSwapConfig } : {}),
    server: ready.server,
    ...(ready.health ? { health: ready.health } : {}),
    reload: ready.reload,
  };
}
