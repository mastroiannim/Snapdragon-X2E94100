/**
 * watcher.ts — Monitoraggio in background della cache modelli per qualificazione automatica.
 *
 * Scansiona la directory modelli (.cache/geniex/models) e, non appena rileva un nuovo file
 * GGUF non testato, avvia la qualificazione empirica in background senza bloccare la sessione.
 */
import {
  needsHardRestart,
  scanModels,
  syncDiscoveredModelsToIni,
  type DiscoveredModel,
} from "./discovery.js";
import {
  resolveConfiguredSmallModel,
  syncLlamaSwapConfig,
  syncLlamaSwapConfigFromIni,
} from "./llama-swap.js";
import { reconcileCertifiedPresetsOnStartup } from "./presets.js";
import { parseModelsIni, reloadServerIfStale } from "./process.js";
import { loadRegistry, qualifyModel, type ModelsRegistry } from "./qualify.js";
import type { RuntimeTuningConfig } from "./tuning.js";
import type {
  ExecFn,
  ExistsFn,
  FetchFn,
  ListDirFn,
  MkdirFn,
  OrchestratorKind,
  ParseGgufFn,
  ReadFileFn,
  SpawnFn,
  WriteFileFn,
} from "./types.js";

export interface ModelWatcherDeps {
  modelsDir: string;
  workspaceDir: string;
  listDir: ListDirFn;
  exists: ExistsFn;
  exec: ExecFn;
  readFile: ReadFileFn;
  writeFile?: WriteFileFn;
  parseGguf?: ParseGgufFn;
  onQualified?: (modelId: string, success: boolean) => void;
  onModelsDiscovered?: (newModels: string[]) => void;
  onUntestedIgnored?: (modelIds: string[], message: string) => void;
  onError?: (error: unknown) => void;
}

export interface ModelWatcherOptions extends ModelWatcherDeps {
  intervalMs?: number;
  registryPath?: string;
  iniPath?: string;
  configDir?: string;
  mkdir?: MkdirFn;
  fetch?: FetchFn;
  spawn?: SpawnFn;
  runtimeDir?: string;
  serverExe?: string;
  sleep?: (ms: number) => Promise<void>;
  /** Consenso esplicito dell'utente per eseguire benchmark empirici automatici in background. Default: false. */
  enableAutoBenchmark?: boolean;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  smallModel?: string;
  tuning?: RuntimeTuningConfig;
  env?: NodeJS.ProcessEnv;
}

export interface ModelWatcher {
  checkNow: () => Promise<DiscoveredModel[]>;
  stop: () => void;
}

export const WATCHER_DEFAULT_INTERVAL_MS = 60_000;

/**
 * Avvia il watcher periodico in background.
 */
export function startModelWatcher(options: ModelWatcherOptions): ModelWatcher {
  const interval = options.intervalMs ?? WATCHER_DEFAULT_INTERVAL_MS;
  let running = false;
  let stopped = false;
  let lastUntestedSignature = "";

  const syncCatalogAndReload = async (notifyDiscovery: boolean): Promise<void> => {
    if (!options.writeFile || !options.iniPath) return;
    try {
      const smallModel =
        options.smallModel ??
        (await resolveConfiguredSmallModel({
          workspaceDir: options.workspaceDir,
          configDir: options.configDir,
          exists: options.exists,
          readFile: options.readFile,
        }));
      const syncRes = await syncDiscoveredModelsToIni({
        modelsDir: options.modelsDir,
        iniPath: options.iniPath,
        workspaceDir: options.workspaceDir,
        configDir: options.configDir,
        registryPath: options.registryPath,
        smallModel,
        deps: {
          listDir: options.listDir,
          exists: options.exists,
          readFile: options.readFile,
          writeFile: options.writeFile,
          exec: options.exec,
          mkdir: options.mkdir,
          parseGguf: options.parseGguf,
        },
      });
      const presetSync = await reconcileCertifiedPresetsOnStartup({
        iniPath: options.iniPath,
        workspaceDir: options.workspaceDir,
        configDir: options.configDir,
        registryPath: options.registryPath,
        orchestrator: options.orchestrator,
        llamaSwapExe: options.llamaSwapExe,
        exists: options.exists,
        readFile: options.readFile,
        writeFile: options.writeFile,
        mkdir: options.mkdir,
      }).catch(() => ({
        hasCertifiedPresets: false,
        iniUpdated: false,
        globalConfigUpdated: false,
        matchedModelIds: [] as string[],
      }));
      if (notifyDiscovery && syncRes.addedModels.length > 0 && options.onModelsDiscovered) {
        options.onModelsDiscovered(syncRes.addedModels);
      }
      let swapUpdated = false;
      if (options.orchestrator === "llama-swap" && options.llamaSwapConfigPath) {
        const swapExisted = await options.exists(options.llamaSwapConfigPath);
        if (syncRes.iniUpdated || presetSync.iniUpdated || !swapExisted) {
          const sharedSwapOpts = {
            configPath: options.llamaSwapConfigPath,
            registryPath: options.registryPath,
            runtimeDir: options.runtimeDir,
            serverExe: options.serverExe,
            smallModel,
            tuning: options.tuning,
            env: options.env,
            deps: {
              listDir: options.listDir,
              exists: options.exists,
              readFile: options.readFile,
              writeFile: options.writeFile,
              exec: options.exec,
              mkdir: options.mkdir,
              parseGguf: options.parseGguf,
            },
          };
          const swapRes = presetSync.hasCertifiedPresets
            ? await syncLlamaSwapConfigFromIni({
                ...sharedSwapOpts,
                iniText: await options.readFile(options.iniPath).catch(() => ""),
                globals: parseModelsIni(await options.readFile(options.iniPath).catch(() => "")).globals,
              })
            : await syncLlamaSwapConfig({
                ...sharedSwapOpts,
                modelsDir: options.modelsDir,
              });
          swapUpdated = swapRes.updated;
        }
      }
      if (
        (syncRes.iniUpdated || presetSync.iniUpdated || swapUpdated) &&
        options.fetch &&
        options.spawn &&
        options.runtimeDir &&
        options.serverExe
      ) {
        await reloadServerIfStale({
          fetch: options.fetch,
          spawn: options.spawn,
          exec: options.exec,
          readFile: options.readFile,
          sleep: options.sleep,
          runtimeDir: options.runtimeDir,
          serverExe: options.serverExe,
          iniPath: options.iniPath,
          modelsDir: options.modelsDir,
          orchestrator: options.orchestrator,
          llamaSwapExe: options.llamaSwapExe,
          llamaSwapConfigPath: options.llamaSwapConfigPath,
          ...(needsHardRestart(syncRes) ? { forceRestart: true } : {}),
          exists: options.exists,
          env: options.env,
        });
      }
    } catch (syncErr) {
      if (options.onError) options.onError(syncErr);
    }
  };

  const checkNow = async (): Promise<DiscoveredModel[]> => {
    if (running || stopped) return [];
    running = true;
    try {
      // 1. Sincronizzazione automatica e leggera del catalogo modelli (senza benchmark)
      await syncCatalogAndReload(true);

      const registry: ModelsRegistry = await loadRegistry(options.registryPath, {
        readFile: options.readFile,
      });

      const discovered = await scanModels({
        modelsDir: options.modelsDir,
        deps: {
          listDir: options.listDir,
          exists: options.exists,
          exec: options.exec,
          readFile: options.readFile,
          parseGguf: options.parseGguf,
        },
        registry,
      });

      const untested = discovered.filter((m) => m.status === "untested");
      let markedIncompatible = false;
      if (options.enableAutoBenchmark) {
        for (const model of untested) {
          if (stopped) break;
          // Qualifica in background SOLO SE c'e' espresso consenso dell'utente
          const res = await qualifyModel({
            model,
            workspaceDir: options.workspaceDir,
            modelsDir: options.modelsDir,
            exec: options.exec,
            readFile: options.readFile,
            writeFile: options.writeFile,
            exists: options.exists,
            mkdir: options.mkdir,
            registryPath: options.registryPath,
          });
          if (res.status === "incompatible") {
            markedIncompatible = true;
          }
          if (options.onQualified) {
            options.onQualified(model.id, res.status === "certified");
          }
        }
      } else if (untested.length > 0) {
        const signature = untested.map((m) => m.id).sort().join("\0");
        if (signature !== lastUntestedSignature) {
          lastUntestedSignature = signature;
          const message =
            `[hexagon-runtime] Rilevati ${untested.length} modelli non testati. ` +
            "Benchmark automatico ignorato (richiede consenso esplicito per evitare saturazione memoria).";
          if (options.onUntestedIgnored) {
            options.onUntestedIgnored(
              untested.map((m) => m.id),
              message,
            );
          } else {
            console.warn(message);
          }
        }
      } else {
        lastUntestedSignature = "";
      }

      if (markedIncompatible && !stopped) {
        await syncCatalogAndReload(false);
      }

      return discovered;
    } catch (error) {
      if (options.onError) options.onError(error);
      return [];
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void checkNow();
  }, interval);

  return {
    checkNow,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
