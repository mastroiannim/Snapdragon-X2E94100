/**
 * index.ts — Plugin Kilo nativo per il runtime Hexagon (Snapdragon X2 Elite).
 *
 * Default export conforme al contratto @kilocode/plugin v1:
 *   Plugin = (input: PluginInput) => Promise<Hooks>
 * Il descrittore { id, server } richiesto dal piano di pivot e' esposto come
 * export nominale per introspection e test.
 *
 * Hook:
 * - config: configurazione dinamica del provider hexagon (catalogo INI/live +
 *   contesti testati), senza scrittura di kilo.json;
 * - event/session.created: bootstrap tramite il RuntimeBackend selezionato
 *   (geniex-graft | llamacpp-native | geniex-native) e watchdog di recupero;
 * - chat.params: reasoning_effort "none" sui modelli locali (tool-calling deterministico);
 * - tool: hexagon_status, hexagon_sync, hexagon_restart, hexagon_bench,
 *   hexagon_setup, hexagon_models, hexagon_qualify.
 */
import { join } from "node:path";
import type { Hooks, Plugin } from "@kilocode/plugin";
import {
  createRuntimeBackend,
  formatHttpHost,
  probeGeniexEndpoint,
  resolveBackendConfig,
  type ResolvedBackendConfig,
  type RuntimeBackendKind,
} from "./backend.js";
import { runBootstrapCycle, type BootstrapCycleResult } from "./bootstrap.js";
import { probeHealth, type HealthResult } from "./health.js";
import {
  buildCandidatePool,
  buildHexagonProvider,
  RECOMMENDED_MAIN_MODEL,
  RECOMMENDED_SMALL_MODEL,
  resolveConfiguredModelRef,
  selectBestModels,
  type ModelCandidateInfo,
} from "./config.js";
import { scanModels, type DiscoveredModel } from "./discovery.js";
import {
  isLocalModel,
  LOCAL_PROVIDER_ID,
  TESTED_CONTEXT_WINDOWS,
} from "./models.js";
import { nodeDeps } from "./os.js";
import {
  defaultLogsDir,
  defaultPaths,
  defaultServerLogPath,
  getLoadedModels,
  parseModelsIni,
  type EnsureIniResult,
  type EnsureServerResult,
  type ModelsIni,
} from "./process.js";
import {
  defaultRegistryPath,
  loadRegistry,
  type ModelsRegistry,
} from "./qualify.js";
import { type SyncOutcome } from "./sync.js";
import { createHexagonTools } from "./tools.js";
import type { MkdirFn, OsDeps } from "./types.js";
import {
  startWatchdog,
  type WatchdogHandle,
  type WatchdogOptions,
} from "./watchdog.js";
import {
  startModelWatcher,
  type ModelWatcher,
  type ModelWatcherOptions,
} from "./watcher.js";

export interface BootstrapResult {
  backend?: RuntimeBackendKind;
  sync: SyncOutcome;
  ini: EnsureIniResult;
  server: EnsureServerResult;
  health: HealthResult;
  catalog?: BootstrapCycleResult["catalog"];
  reload?: BootstrapCycleResult["reload"];
}

export interface RuntimeOptions {
  workspaceDir: string;
  deps?: Partial<OsDeps>;
  modelsDir?: string;
  iniPath?: string;
  registryPath?: string;
  configDir?: string;
  mkdir?: MkdirFn;
  backend?: RuntimeBackendKind;
  binPath?: string;
  host?: string;
  port?: number;
}

/**
 * Bootstrap completo e deterministico tramite l'adapter backend configurato.
 */
export async function bootstrapRuntime(
  options: RuntimeOptions,
): Promise<BootstrapResult> {
  const deps: OsDeps = { ...nodeDeps, ...options.deps };
  const paths = defaultPaths(options.workspaceDir);
  const iniPath = options.iniPath ?? paths.iniPath;
  const modelsDir = options.modelsDir ?? paths.modelsDir;
  const resolved = await resolveBackendConfig({
    backend: options.backend,
    binPath: options.binPath,
    host: options.host,
    port: options.port,
    workspaceDir: paths.workspaceDir,
    configDir: options.configDir,
    deps: { exists: deps.exists, readFile: deps.readFile },
  });
  const serverExe = join(resolved.binPath, "llama-server.exe");
  const result = await runBootstrapCycle({
    backend: resolved.kind,
    binPath: resolved.binPath,
    workspaceDir: paths.workspaceDir,
    runtimeDir: resolved.binPath,
    geniexDir: paths.geniexDir,
    geniexExe: paths.geniexExe,
    serverExe,
    modelsDir,
    iniPath,
    registryPath: options.registryPath,
    configDir: options.configDir,
    host: resolved.host,
    port: resolved.port,
    forceSync: false,
    ignoreIniErrors: false,
    ignoreCatalogErrors: true,
    ignoreServerErrors: false,
    deps: {
      exec: deps.exec,
      fetch: deps.fetch,
      spawn: deps.spawn,
      exists: deps.exists,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      listDir: deps.listDir,
      mkdir: options.mkdir,
      parseGguf: deps.parseGguf,
      sleep: deps.sleep,
      now: deps.now,
    },
  });
  return {
    backend: result.backend,
    sync: result.sync,
    ini: result.ini,
    server: result.server,
    health: result.health!,
    catalog: result.catalog,
    reload: result.reload,
  };
}

export interface HookOptions extends RuntimeOptions {
  /** Override iniettabile del bootstrap (test del hook session.created). */
  bootstrap?: () => Promise<unknown>;
  /** Intervallo del watchdog (default 15 s). */
  watchdogIntervalMs?: number;
  /** Factory iniettabile del watchdog (test del wiring). */
  startWatchdogFn?: (options: WatchdogOptions) => WatchdogHandle;
  /** Disabilita il watcher automatico dei modelli (utile nei test unitari). */
  disableModelWatcher?: boolean;
  /**
   * Consenso esplicito per l'esecuzione automatica dei benchmark in background.
   * Default: false. Se false o non definito, all'avvio del plugin non viene avviato
   * alcun benchmark in background, prevenendo la saturazione della memoria.
   */
  enableAutoBenchmark?: boolean;
  /** Factory iniettabile del model watcher (test del wiring). */
  startModelWatcherFn?: (options: ModelWatcherOptions) => ModelWatcher;
}

export function createHexagonHooks(options: HookOptions): Hooks {
  const workspaceDir = options.workspaceDir || process.cwd();
  const deps: OsDeps = { ...nodeDeps, ...options.deps };
  const paths = defaultPaths(workspaceDir);
  const iniPath = options.iniPath ?? paths.iniPath;
  const modelsDir = options.modelsDir ?? paths.modelsDir;
  const bootstrap =
    options.bootstrap ?? (() => bootstrapRuntime({ ...options, workspaceDir }));
  const startWatchdogFn = options.startWatchdogFn ?? startWatchdog;
  const startModelWatcherFn = options.startModelWatcherFn ?? startModelWatcher;

  let sessions = 0;
  let watchdog: WatchdogHandle | null = null;
  let modelWatcher: ModelWatcher | null = null;
  let bootstrapPromise: Promise<unknown> | null = null;

  const userConsentedAutoBenchmark =
    options.enableAutoBenchmark === true ||
    process.env.HEXAGON_ENABLE_AUTO_BENCHMARK === "1" ||
    process.env.HEXAGON_ENABLE_AUTO_BENCHMARK === "true";

  const canReadConfig = Boolean(options.deps?.readFile) || !options.deps;
  const resolveActiveConfig = (
    configOptions?: Record<string, unknown>,
  ): Promise<ResolvedBackendConfig> =>
    resolveBackendConfig({
      backend: options.backend,
      binPath: options.binPath,
      host: options.host,
      port: options.port,
      workspaceDir,
      configDir: options.configDir,
      configOptions,
      deps: canReadConfig
        ? { exists: deps.exists, readFile: deps.readFile }
        : { exists: async () => false, readFile: deps.readFile },
    });

  const makeBackend = (resolved: ResolvedBackendConfig) =>
    createRuntimeBackend({
      kind: resolved.kind,
      workspaceDir,
      binPath: resolved.binPath,
      runtimeDir: resolved.binPath,
      geniexDir: paths.geniexDir,
      geniexExe: paths.geniexExe,
      host: resolved.host,
      port: resolved.port,
      deps: {
        exec: deps.exec,
        fetch: deps.fetch,
        spawn: deps.spawn,
        exists: deps.exists,
        readFile: deps.readFile,
        listDir: deps.listDir,
        mkdir: options.mkdir,
        sleep: deps.sleep,
        now: deps.now,
      },
    });

  const recover = async (): Promise<void> => {
    const resolved = await resolveActiveConfig();
    const backend = makeBackend(resolved);
    await backend.ensureReady({
      host: resolved.host,
      port: resolved.port,
      modelsDir,
      iniPath,
      logFile: defaultServerLogPath(),
      ignoreServerErrors: false,
    });
  };

  const ensureWatchdog = (resolved: ResolvedBackendConfig): void => {
    if (watchdog) return;
    const probe = async (): Promise<"ready" | "loading" | "down"> => {
      if (resolved.kind === "geniex-native") {
        const res = await probeGeniexEndpoint({
          fetch: deps.fetch,
          host: resolved.host,
          port: resolved.port,
          now: deps.now,
        });
        if (!res.listening) return "down";
        return res.ready ? "ready" : "loading";
      }
      return probeHealth({
        fetch: deps.fetch,
        url: `http://${formatHttpHost(resolved.host)}:${resolved.port}/health`,
      });
    };
    watchdog = startWatchdogFn({
      probe,
      recover,
      intervalMs: options.watchdogIntervalMs,
      onError: (error: unknown) => {
        console.error("[hexagon-runtime] watchdog: recupero fallito:", error);
      },
    });
  };

  const stopWatchdog = (): void => {
    watchdog?.stop();
    watchdog = null;
  };

  const ensureModelWatcher = (resolved: ResolvedBackendConfig): void => {
    if (modelWatcher || options.disableModelWatcher || resolved.kind === "geniex-native") {
      return;
    }
    modelWatcher = startModelWatcherFn({
      modelsDir,
      workspaceDir: paths.workspaceDir,
      iniPath,
      registryPath: options.registryPath,
      configDir: options.configDir,
      mkdir: options.mkdir,
      fetch: deps.fetch,
      spawn: deps.spawn,
      runtimeDir: resolved.binPath,
      serverExe: join(resolved.binPath, "llama-server.exe"),
      sleep: deps.sleep,
      listDir: deps.listDir,
      exists: deps.exists,
      exec: deps.exec,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      parseGguf: deps.parseGguf,
      enableAutoBenchmark: userConsentedAutoBenchmark,
      onModelsDiscovered: (newModels) => {
        console.log(
          `[hexagon-runtime] Rilevati e configurati ${newModels.length} nuovi modelli: ${newModels.join(", ")}`,
        );
      },
      onQualified: (modelId, success) => {
        if (success) {
          console.log(`[hexagon-runtime] Modello ${modelId} qualificato con successo.`);
        }
      },
    });
    void modelWatcher?.checkNow?.();
  };

  const stopModelWatcher = (): void => {
    modelWatcher?.stop();
    modelWatcher = null;
  };

  const event: NonNullable<Hooks["event"]> = async ({ event }) => {
    if (event.type === "session.created") {
      sessions += 1;
      // Serializza il bootstrap: sessioni parallele non avviano sequenze concorrenti
      if (!bootstrapPromise) {
        bootstrapPromise = bootstrap()
          .then(async () => {
            const resolved = await resolveActiveConfig();
            if (sessions > 0) {
              ensureWatchdog(resolved);
              ensureModelWatcher(resolved);
            }
          })
          .catch((error: unknown) => {
            console.error("[hexagon-runtime] bootstrap runtime fallito:", error);
          })
          .finally(() => {
            bootstrapPromise = null;
          });
      }
    } else if (event.type === "session.deleted") {
      sessions = Math.max(0, sessions - 1);
      if (sessions === 0) {
        stopWatchdog();
        stopModelWatcher();
      }
    } else if (event.type === "server.instance.disposed") {
      sessions = 0;
      stopWatchdog();
      stopModelWatcher();
    }
  };

  const registryPath = options.registryPath ?? defaultRegistryPath();

  const config: NonNullable<Hooks["config"]> = async (input) => {
    const existing = input.provider?.[LOCAL_PROVIDER_ID];
    const resolved = await resolveActiveConfig(
      existing?.options as Record<string, unknown> | undefined,
    );

    let registry: ModelsRegistry | undefined;
    if (await deps.exists(registryPath)) {
      registry = await loadRegistry(registryPath, { readFile: deps.readFile });
    }

    let ini: ModelsIni | undefined;
    let discoveredModels: DiscoveredModel[] | undefined;
    let liveModels: string[] | undefined;

    if (resolved.kind === "geniex-native") {
      liveModels = await getLoadedModels({
        fetch: deps.fetch,
        host: resolved.host,
        port: resolved.port,
        timeoutMs: 1_500,
      }).catch(() => []);
    } else {
      if (await deps.exists(iniPath)) {
        const text = await deps.readFile(iniPath).catch(() => "");
        ini = parseModelsIni(text);
      }
      const canScanModelsDir = Boolean(options.deps?.listDir) || !options.deps;
      if (canScanModelsDir && (await deps.exists(modelsDir).catch(() => false))) {
        discoveredModels = await scanModels({
          modelsDir,
          registry,
          deps: {
            listDir: deps.listDir,
            exists: deps.exists,
            exec: deps.exec,
            isDirectory: deps.isDirectory,
            readFile: deps.readFile,
          },
          skipInspection: true,
        }).catch(() => undefined);
      }
    }

    const provider = buildHexagonProvider(ini, {
      host: resolved.host,
      port: resolved.port,
      liveModels,
      discoveredModels,
      registry,
      backend: resolved.configuredBackend,
      binPath: resolved.configuredBinPath,
      includeTestedDefaults: !(
        resolved.kind === "geniex-native" && (liveModels?.length ?? 0) > 0
      ),
    });

    const mergedModels = { ...existing?.models, ...provider.models };
    if (registry) {
      for (const [id, prof] of Object.entries(registry)) {
        if (prof?.status === "incompatible") {
          delete mergedModels[id];
        }
      }
    }
    // Il plugin e' l'autorita' hardware: sui modelli noti/certificati i contesti
    // prevalgono, gli INCOMPATIBLE vengono esclusi e le opzioni utente restano preservate.
    input.provider = {
      ...input.provider,
      [LOCAL_PROVIDER_ID]: {
        ...existing,
        name: existing?.name ?? provider.name,
        npm: provider.npm,
        options: existing?.options ?? provider.options,
        models: mergedModels,
      },
    };

    const { candidateMap, hasRealDiscovery } = buildCandidatePool({
      discoveredModels,
      ini,
      extraIds: [...(liveModels ?? []), ...Object.keys(existing?.models ?? {})],
      registry,
      testedIds: TESTED_CONTEXT_WINDOWS,
    });
    const selectionPool: ModelCandidateInfo[] = hasRealDiscovery
      ? [...candidateMap.values()]
      : Object.keys(mergedModels).map((id) => ({
          id,
          device: registry?.[id]?.device,
          status:
            registry?.[id]?.status === "certified" || id in TESTED_CONTEXT_WINDOWS
              ? "certified"
              : "untested",
        }));

    if (selectionPool.length > 0) {
      const selected = selectBestModels(selectionPool);
      input.model = resolveConfiguredModelRef({
        existingValue: input.model,
        discoveredId: selected.mainModel,
        legacyDefaultId: RECOMMENDED_MAIN_MODEL,
        hasRealDiscovery,
        candidateMap,
      });
      input.small_model = resolveConfiguredModelRef({
        existingValue: input.small_model,
        discoveredId: selected.smallModel,
        legacyDefaultId: RECOMMENDED_SMALL_MODEL,
        hasRealDiscovery,
        candidateMap,
      });
      const resolveAgent = (current?: string) =>
        resolveConfiguredModelRef({
          existingValue: current,
          discoveredId: selected.smallModel,
          legacyDefaultId: RECOMMENDED_SMALL_MODEL,
          hasRealDiscovery,
          candidateMap,
        });
      input.agent = {
        ...input.agent,
        explore: {
          ...input.agent?.explore,
          model: resolveAgent(input.agent?.explore?.model),
        },
        ask: {
          ...input.agent?.ask,
          model: resolveAgent(input.agent?.ask?.model),
        },
      };
    }
  };

  const chatParams: NonNullable<Hooks["chat.params"]> = async (input, output) => {
    if (isLocalModel(input.model.providerID)) {
      // Tool-calling deterministico sui modelli locali: niente reasoning libero.
      output.options.reasoning_effort = "none";
    }
  };

  return {
    event,
    config,
    "chat.params": chatParams,
    tool: createHexagonTools({
      fetch: deps.fetch,
      exec: deps.exec,
      spawn: deps.spawn,
      sleep: deps.sleep,
      now: deps.now,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      listDir: deps.listDir,
      exists: deps.exists,
      mkdir: options.mkdir,
      parseGguf: deps.parseGguf,
      modelsDir,
      iniPath,
      registryPath: options.registryPath,
      configDir: options.configDir,
      logPath: defaultServerLogPath(),
      logsDir: defaultLogsDir(),
      workspaceDir: paths.workspaceDir,
      backend: options.backend,
      binPath: options.binPath,
      host: options.host,
      port: options.port,
    }),
  };
}

/** Ingresso del plugin per il loader Kilo. */
export const pluginInit: Plugin = async (input) => {
  const workspaceDir =
    (input && (input.worktree || input.directory)) || process.cwd();
  return createHexagonHooks({ workspaceDir });
};

/** Descrittore stabile richiesto dal piano di pivot (introspection/test). */
export const plugin = { id: "hexagon-runtime", server: pluginInit } as const;

export default pluginInit;
