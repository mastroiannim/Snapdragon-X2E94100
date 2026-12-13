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
import type { Hooks, Plugin, PluginInput } from "@kilocode/plugin";
import {
  createRuntimeBackend,
  formatHttpHost,
  resolveBackendConfig,
  type ResolvedBackendConfig,
  type RuntimeBackendKind,
} from "./backend.js";
import { runBootstrapCycle, type BootstrapCycleResult } from "./bootstrap.js";
import { probeHealth, type HealthResult } from "./health.js";
import {
  buildCandidatePool,
  buildHexagonProvider,
  DEFAULT_MODEL_ID,
  resolveCompactionConfig,
  resolveModelAssignments,
  selectBestModels,
  type KiloCompactionConfig,
  type ModelCandidateInfo,
} from "./config.js";
import { scanModels, type DiscoveredModel } from "./discovery.js";
import {
  isLocalModel,
  LOCAL_PROVIDER_ID,
} from "./models.js";
import { nodeDeps } from "./os.js";
import {
  defaultLogsDir,
  defaultPaths,
  defaultServerLogPath,
  getLoadedModels,
  parseModelsIni,
  unloadConflictingRouterModels,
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
import type { RuntimeTuningConfig } from "./tuning.js";
import type { MkdirFn, OrchestratorKind, OsDeps } from "./types.js";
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

export const REASONING_EFFORT_VALUES = [
  "none",
  "low",
  "medium",
  "high",
  "preserve",
] as const;

export type ReasoningEffortValue = (typeof REASONING_EFFORT_VALUES)[number];

export interface ReasoningEffortPolicy {
  /** Default globale per i modelli del provider locale hexagon (default: "none"). */
  default?: ReasoningEffortValue;
  /** Override per agente (es. { plan: "medium", debug: "low" }). */
  agents?: Record<string, ReasoningEffortValue>;
  /** Override per modelID (es. { "<id-modello>": "medium" }). */
  models?: Record<string, ReasoningEffortValue>;
}

export type ReasoningEffortPolicyInput = ReasoningEffortValue | ReasoningEffortPolicy;

function parseReasoningEffortValue(raw: unknown, sourceLabel: string): ReasoningEffortValue {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if ((REASONING_EFFORT_VALUES as readonly string[]).includes(normalized)) {
    return normalized as ReasoningEffortValue;
  }
  throw new Error(
    `Valore reasoning_effort non valido '${String(raw)}' (${sourceLabel}): valori ammessi: ${REASONING_EFFORT_VALUES.join(", ")}.`,
  );
}

function parseJsonObject(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${label} JSON non valido: ${msg}`);
  }
}

function parseReasoningEffortMap(
  raw: unknown,
  sourceLabel: string,
): Record<string, ReasoningEffortValue> {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    if (trimmed.startsWith("{")) {
      obj = parseJsonObject(trimmed, `Mappa ${sourceLabel}`);
    } else {
      const parsedMap: Record<string, ReasoningEffortValue> = {};
      for (const pair of trimmed.split(/[;,]/)) {
        const cleanPair = pair.trim();
        if (!cleanPair) continue;
        const eqIdx = cleanPair.indexOf("=");
        if (eqIdx <= 0) {
          throw new Error(
            `Coppia '${cleanPair}' non valida in ${sourceLabel} (atteso 'chiave=valore').`,
          );
        }
        const key = cleanPair.slice(0, eqIdx).trim();
        const val = cleanPair.slice(eqIdx + 1).trim();
        parsedMap[key] = parseReasoningEffortValue(val, `${sourceLabel}[${key}]`);
      }
      return parsedMap;
    }
  }

  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error(`Mappa ${sourceLabel} non valida: atteso oggetto chiave -> reasoning_effort.`);
  }
  const out: Record<string, ReasoningEffortValue> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const cleanKey = k.trim();
    if (cleanKey) {
      out[cleanKey] = parseReasoningEffortValue(v, `${sourceLabel}.${cleanKey}`);
    }
  }
  return out;
}

function normalizeReasoningEffortPolicy(
  input: unknown,
  sourceLabel: string,
): ReasoningEffortPolicy | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{")) {
      return normalizeReasoningEffortPolicy(
        parseJsonObject(trimmed, `Policy ${sourceLabel}`),
        sourceLabel,
      );
    }
    return { default: parseReasoningEffortValue(trimmed, sourceLabel) };
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new Error(
      `Policy ${sourceLabel} non valida: attesa stringa (${REASONING_EFFORT_VALUES.join("|")}) o oggetto { default, agents, models }.`,
    );
  }
  const rec = input as Record<string, unknown>;
  const policy: ReasoningEffortPolicy = {};
  if (rec.default !== undefined) {
    policy.default = parseReasoningEffortValue(rec.default, `${sourceLabel}.default`);
  }
  if (rec.agents !== undefined) {
    policy.agents = parseReasoningEffortMap(rec.agents, `${sourceLabel}.agents`);
  }
  if (rec.models !== undefined) {
    policy.models = parseReasoningEffortMap(rec.models, `${sourceLabel}.models`);
  }
  return policy;
}

function readEnvReasoningEffortPolicy(env: NodeJS.ProcessEnv): ReasoningEffortPolicy | undefined {
  const basePolicy = normalizeReasoningEffortPolicy(
    env.HEXAGON_REASONING_EFFORT,
    "HEXAGON_REASONING_EFFORT",
  );
  const envAgents = env.HEXAGON_REASONING_EFFORT_AGENTS?.trim()
    ? parseReasoningEffortMap(
        env.HEXAGON_REASONING_EFFORT_AGENTS,
        "HEXAGON_REASONING_EFFORT_AGENTS",
      )
    : undefined;
  const envModels = env.HEXAGON_REASONING_EFFORT_MODELS?.trim()
    ? parseReasoningEffortMap(
        env.HEXAGON_REASONING_EFFORT_MODELS,
        "HEXAGON_REASONING_EFFORT_MODELS",
      )
    : undefined;

  if (!basePolicy && !envAgents && !envModels) return undefined;
  return {
    ...(basePolicy?.default !== undefined ? { default: basePolicy.default } : {}),
    ...((basePolicy?.agents || envAgents)
      ? { agents: { ...basePolicy?.agents, ...envAgents } }
      : {}),
    ...((basePolicy?.models || envModels)
      ? { models: { ...basePolicy?.models, ...envModels } }
      : {}),
  };
}

/**
 * Risolve la policy effettiva di `reasoning_effort` con precedenza:
 * `options.policy` > env `HEXAGON_REASONING_EFFORT*` > `providerOptions.reasoningEffort` > `"none"`.
 * All'interno della policy: override `agents[agent]` > `models[modelId]` > `default` > `"none"`.
 */
export function resolveReasoningEffort(options: {
  policy?: ReasoningEffortPolicyInput;
  providerOptions?: Record<string, unknown>;
  agent?: string;
  modelId?: string;
  env?: NodeJS.ProcessEnv;
} = {}): ReasoningEffortValue {
  const optionPolicy = normalizeReasoningEffortPolicy(
    options.policy,
    "opzione reasoningEffort",
  );
  const envPolicy = readEnvReasoningEffortPolicy(options.env ?? process.env);
  const providerPolicy = normalizeReasoningEffortPolicy(
    options.providerOptions?.reasoningEffort,
    "provider.hexagon.options.reasoningEffort",
  );

  const defaultEffort =
    optionPolicy?.default ??
    envPolicy?.default ??
    providerPolicy?.default ??
    "none";
  const agentsMap: Record<string, ReasoningEffortValue> = {
    ...providerPolicy?.agents,
    ...envPolicy?.agents,
    ...optionPolicy?.agents,
  };
  const modelsMap: Record<string, ReasoningEffortValue> = {
    ...providerPolicy?.models,
    ...envPolicy?.models,
    ...optionPolicy?.models,
  };

  const agentKey = options.agent?.trim();
  if (agentKey && agentKey in agentsMap) {
    return agentsMap[agentKey];
  }
  const modelKey = options.modelId?.trim();
  if (modelKey) {
    if (modelKey in modelsMap) return modelsMap[modelKey];
    const stripped = modelKey.replace(/^hexagon\//i, "");
    if (stripped in modelsMap) return modelsMap[stripped];
  }
  return defaultEffort;
}

export interface BootstrapResult {
  backend?: RuntimeBackendKind;
  sync: SyncOutcome;
  ini: EnsureIniResult;
  server: EnsureServerResult;
  health: HealthResult;
  catalog?: BootstrapCycleResult["catalog"];
  reload?: BootstrapCycleResult["reload"];
}

/**
 * Opzioni di configurazione per il bootstrap del runtime Hexagon.
 *
 * La proprietà `env` controlla in modo isolato tutte le variabili d'ambiente `HEXAGON_*`
 * lette dal plugin (inclusi `HEXAGON_BACKEND`, `HEXAGON_BIN_PATH`, `HEXAGON_ORCHESTRATOR`,
 * `HEXAGON_LLAMA_SWAP_EXE`, `HEXAGON_ENABLE_AUTO_BENCHMARK`, `HEXAGON_REASONING_EFFORT*`
 * e i parametri di tuning runtime), usando `process.env` come fallback predefinito.
 */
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
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  /** Ambiente isolato per leggere tutte le variabili `HEXAGON_*` al posto di `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Bootstrap completo e deterministico tramite l'adapter backend configurato.
 */
export async function bootstrapRuntime(
  options: RuntimeOptions,
): Promise<BootstrapResult> {
  const deps: OsDeps = { ...nodeDeps, ...options.deps };
  const paths = defaultPaths(
    options.workspaceDir,
    undefined,
    undefined,
    undefined,
    options.env ?? process.env,
  );
  const iniPath = options.iniPath ?? paths.iniPath;
  const modelsDir = options.modelsDir ?? paths.modelsDir;
  const resolved = await resolveBackendConfig({
    backend: options.backend,
    binPath: options.binPath,
    host: options.host,
    port: options.port,
    orchestrator: options.orchestrator,
    llamaSwapExe: options.llamaSwapExe,
    env: options.env,
    workspaceDir: paths.workspaceDir,
    configDir: options.configDir,
    deps: { exists: deps.exists, readFile: deps.readFile },
  });
  const serverExe = join(resolved.binPath, "llama-server.exe");
  const result = await runBootstrapCycle({
    backend: options.backend,
    binPath: options.binPath,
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
    tuning: options.tuning,
    orchestrator: options.orchestrator,
    llamaSwapExe: options.llamaSwapExe,
    llamaSwapConfigPath: options.llamaSwapConfigPath,
    env: options.env,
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

/**
 * Opzioni estese per gli hook del plugin Kilo (`createHexagonHooks`).
 *
 * Eredita `env` da {@link RuntimeOptions}: se fornito, tutte le variabili `HEXAGON_*`
 * lette dagli hook (inclusi `HEXAGON_ENABLE_AUTO_BENCHMARK` e `HEXAGON_REASONING_EFFORT*`)
 * vengono risolte in modo isolato da `options.env` invece che da `process.env`.
 */
export interface HookOptions extends RuntimeOptions {
  /** Client SDK Kilo opzionale (usato da pluginInit per log strutturati senza sporcare la TUI). */
  client?: PluginInput["client"];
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
  /**
   * Policy `reasoning_effort` per i modelli locali `hexagon/*`.
   * Default retrocompatibile: `"none"`. Usa `"preserve"` per non alterare `output.options.reasoning_effort`
   * o una mappa `{ default, agents, models }` per abilitare il reasoning selettivamente (es. `plan`, `debug`).
   */
  reasoningEffort?: ReasoningEffortPolicyInput;
  /** Avvia il bootstrap in background gia' su hook `config` (abilitato da `pluginInit`). */
  autoBootstrapOnConfig?: boolean;
  /** Attende il bootstrap e verifica `/v1/models` prima di inviare una richiesta chat locale (abilitato da `pluginInit`). */
  ensureModelReadyOnChat?: boolean;
}

/** Formatta un titolo sintetico leggibile per i tool hexagon_* nell'hook tool.execute.after. */
export function formatHexagonToolTitle(
  toolName: string,
  rawOutput: string,
): string | undefined {
  if (!toolName.startsWith("hexagon_")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;

  if (toolName === "hexagon_models" && Array.isArray(parsed)) {
    if (parsed.length === 0) return "Nessun modello GGUF in cache";
    let certified = 0;
    let untested = 0;
    let incompatible = 0;
    for (const item of parsed as Array<{ status?: unknown }>) {
      if (item?.status === "certified") certified++;
      else if (item?.status === "incompatible") incompatible++;
      else untested++;
    }
    const parts = [`${certified} certificati`, `${untested} non testati`];
    if (incompatible > 0) parts.push(`${incompatible} incompatibili`);
    return `${parsed.length} modelli GGUF (${parts.join(", ")})`;
  }

  const rec = parsed as Record<string, unknown>;
  if (typeof rec.error === "string" && rec.error) {
    return rec.error;
  }

  switch (toolName) {
    case "hexagon_status": {
      const router = rec.router as { ready?: unknown; active?: unknown } | undefined;
      const loaded = Array.isArray(rec.loadedModels) ? rec.loadedModels.length : 0;
      const backend = typeof rec.backend === "string" ? rec.backend : "hexagon";
      const latency = typeof rec.latencyMs === "number" ? `${rec.latencyMs} ms` : "n/d";
      const rt = rec.runtime as { needsSync?: unknown } | undefined;
      const syncNote = rt?.needsSync ? ", sync richiesto" : "";
      if (router?.ready) return `Router pronto (${loaded} modelli, ${latency}, ${backend}${syncNote})`;
      if (router?.active) return `Router in warm-up (${backend})`;
      return `Router offline (${backend})`;
    }
    case "hexagon_sync": {
      const msg = typeof rec.message === "string" ? rec.message : "Sync completato";
      const cat = rec.catalog as { totalModels?: unknown } | undefined;
      const total = typeof cat?.totalModels === "number" ? ` (${cat.totalModels} modelli)` : "";
      return `${msg}${total}`;
    }
    case "hexagon_restart": {
      const loaded = Array.isArray(rec.loadedModels) ? rec.loadedModels.length : 0;
      return `Router riavviato (${loaded} modelli)`;
    }
    case "hexagon_bench": {
      const model = typeof rec.model === "string" && rec.model ? rec.model : "suite";
      const count = Array.isArray(rec.results) ? rec.results.length : 0;
      return `Benchmark ${model} (${count} risultati)`;
    }
    case "hexagon_setup": {
      const count = typeof rec.modelCount === "number" ? rec.modelCount : 0;
      return `${rec.updated ? "Configurazione aggiornata" : "Configurazione allineata"} (${count} modelli)`;
    }
    case "hexagon_qualify": {
      const modelId = typeof rec.modelId === "string" ? rec.modelId : "modello";
      const status = typeof rec.status === "string" ? rec.status : "completato";
      const device = typeof rec.device === "string" ? ` (${rec.device})` : "";
      return `${modelId}: ${status}${device}`;
    }
    default:
      return undefined;
  }
}

export function createHexagonHooks(options: HookOptions): Hooks {
  if (options.reasoningEffort !== undefined) {
    normalizeReasoningEffortPolicy(options.reasoningEffort, "opzione reasoningEffort");
  }
  const workspaceDir = options.workspaceDir || process.cwd();
  const effectiveEnv = options.env ?? process.env;
  const deps: OsDeps = { ...nodeDeps, ...options.deps };
  const paths = defaultPaths(workspaceDir, undefined, undefined, undefined, effectiveEnv);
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
  let bootstrapCompleted = false;
  let chatReadyPromise: Promise<void> | null = null;

  const appClient = (
    options.client as
      | {
          app?: {
            log?: (opts: {
              body: {
                service: string;
                level: "debug" | "info" | "warn" | "error";
                message: string;
              };
            }) => unknown;
          };
        }
      | undefined
  )?.app;
  const emitLog = (
    level: "info" | "warn" | "error",
    message: string,
    error?: unknown,
  ): void => {
    if (typeof appClient?.log === "function") {
      const suffix = error !== undefined ? ` ${error instanceof Error ? error.message : String(error)}` : "";
      Promise.resolve(
        appClient.log({
          body: {
            service: "hexagon-runtime",
            level,
            message: `${message}${suffix}`,
          },
        }),
      ).catch(() => {});
      return;
    }
    if (level === "error") {
      console.error(message, error);
    } else if (level === "warn") {
      console.warn(message);
    } else {
      console.log(message);
    }
  };
  const userConsentedAutoBenchmark =
    options.enableAutoBenchmark === true ||
    effectiveEnv.HEXAGON_ENABLE_AUTO_BENCHMARK === "1" ||
    effectiveEnv.HEXAGON_ENABLE_AUTO_BENCHMARK === "true";

  const canReadConfig = Boolean(options.deps?.readFile) || !options.deps;
  const resolveActiveConfig = (
    configOptions?: Record<string, unknown>,
  ): Promise<ResolvedBackendConfig> =>
    resolveBackendConfig({
      backend: options.backend,
      binPath: options.binPath,
      host: options.host,
      port: options.port,
      orchestrator: options.orchestrator,
      llamaSwapExe: options.llamaSwapExe,
      env: effectiveEnv,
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
      tuning: options.tuning,
      orchestrator: resolved.orchestrator,
      llamaSwapExe: resolved.llamaSwapExe,
      llamaSwapConfigPath: options.llamaSwapConfigPath,
      env: effectiveEnv,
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
      tuning: options.tuning,
      env: effectiveEnv,
    });
  };

  const ensureWatchdog = (resolved: ResolvedBackendConfig): void => {
    if (watchdog || resolved.kind === "geniex-native") return;
    const probe = (): Promise<"ready" | "loading" | "down"> =>
      probeHealth({
        fetch: deps.fetch,
        url: `http://${formatHttpHost(resolved.host)}:${resolved.port}/health`,
      });
    watchdog = startWatchdogFn({
      probe,
      recover,
      intervalMs: options.watchdogIntervalMs,
      onError: (error: unknown) => {
        emitLog("error", "[hexagon-runtime] watchdog: recupero fallito:", error);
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
      orchestrator: resolved.orchestrator,
      llamaSwapExe: resolved.llamaSwapExe,
      llamaSwapConfigPath: options.llamaSwapConfigPath ?? paths.llamaSwapConfigPath,
      tuning: options.tuning,
      env: effectiveEnv,
      listDir: deps.listDir,
      exists: deps.exists,
      exec: deps.exec,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      parseGguf: deps.parseGguf,
      enableAutoBenchmark: userConsentedAutoBenchmark,
      onModelsDiscovered: (newModels) => {
        emitLog(
          "info",
          `[hexagon-runtime] Rilevati e configurati ${newModels.length} nuovi modelli: ${newModels.join(", ")}`,
        );
      },
      onQualified: (modelId, success) => {
        if (success) {
          emitLog("info", `[hexagon-runtime] Modello ${modelId} qualificato con successo.`);
        }
      },
      onUntestedIgnored: (_modelIds, message) => {
        emitLog("warn", message);
      },
    });
    void modelWatcher?.checkNow?.();
  };

  const stopModelWatcher = (): void => {
    modelWatcher?.stop();
    modelWatcher = null;
  };

  const startBootstrap = (): Promise<unknown> => {
    // Serializza il bootstrap: config e sessioni parallele condividono la stessa sequenza
    if (!bootstrapPromise) {
      bootstrapPromise = bootstrap()
        .then(async (res) => {
          bootstrapCompleted = true;
          const resolved = await resolveActiveConfig();
          if (sessions > 0) {
            ensureWatchdog(resolved);
            ensureModelWatcher(resolved);
          }
          return res;
        })
        .catch((error: unknown) => {
          emitLog("error", "[hexagon-runtime] bootstrap runtime fallito:", error);
        })
        .finally(() => {
          bootstrapPromise = null;
        });
    }
    return bootstrapPromise;
  };

  const ensureModelAvailableForChat = async (
    targetModelId: string,
    providerOptions: Record<string, unknown> | undefined,
  ): Promise<void> => {
    if (bootstrapPromise) {
      await bootstrapPromise.catch(() => {});
    }
    if (!options.ensureModelReadyOnChat) {
      return;
    }
    while (chatReadyPromise) {
      await chatReadyPromise.catch(() => {});
    }
    const run = (async (): Promise<void> => {
      let ranBootstrapJustNow = false;
      if (!bootstrapCompleted) {
        await startBootstrap();
        ranBootstrapJustNow = true;
      }
      const resolved = await resolveActiveConfig(providerOptions);
      const loaded = await getLoadedModels({
        fetch: deps.fetch,
        host: resolved.host,
        port: resolved.port,
        timeoutMs: 1_500,
      });
      const checkSpecificModel =
        Boolean(targetModelId) && targetModelId !== DEFAULT_MODEL_ID;
      const routerReady = loaded.length > 0;
      const modelPresent = !checkSpecificModel || loaded.includes(targetModelId);
      if (routerReady && modelPresent) {
        if (checkSpecificModel && resolved.orchestrator === "llama-server" && resolved.kind !== "geniex-native") {
          await unloadConflictingRouterModels({
            fetch: deps.fetch,
            host: resolved.host,
            port: resolved.port,
            targetModelId,
          });
        }
        return;
      }
      if (ranBootstrapJustNow && !routerReady) {
        return;
      }

      // Router offline o modello appena scoperto assente su /v1/models: riallinea prima della richiesta LLM
      let shouldRebootstrap = !routerReady;
      if (!shouldRebootstrap && checkSpecificModel && resolved.kind !== "geniex-native") {
        const iniText = (await deps.exists(iniPath).catch(() => false))
          ? await deps.readFile(iniPath).catch(() => "")
          : "";
        const iniIds = new Set(Object.keys(parseModelsIni(iniText).models));
        if (iniIds.has(targetModelId)) {
          shouldRebootstrap = true;
        } else if (await deps.exists(modelsDir).catch(() => false)) {
          const reg = (await deps.exists(registryPath).catch(() => false))
            ? await loadRegistry(registryPath, { readFile: deps.readFile }).catch(() => undefined)
            : undefined;
          const scanned = await scanModels({
            modelsDir,
            registry: reg,
            deps: {
              listDir: deps.listDir,
              exists: deps.exists,
              exec: deps.exec,
              isDirectory: deps.isDirectory,
              readFile: deps.readFile,
              parseGguf: deps.parseGguf,
            },
            skipInspection: true,
          }).catch(() => []);
          shouldRebootstrap = scanned.some((m) => m.id === targetModelId);
        }
      }
      if (shouldRebootstrap) {
        bootstrapCompleted = false;
        await startBootstrap();
      }
      if (checkSpecificModel && resolved.orchestrator === "llama-server" && resolved.kind !== "geniex-native") {
        await unloadConflictingRouterModels({
          fetch: deps.fetch,
          host: resolved.host,
          port: resolved.port,
          targetModelId,
        });
      }
    })().finally(() => {
      if (chatReadyPromise === run) {
        chatReadyPromise = null;
      }
    });
    chatReadyPromise = run;
    await run;
  };

  const event: NonNullable<Hooks["event"]> = async ({ event }) => {
    if (event.type === "session.created") {
      sessions += 1;
      if (bootstrapCompleted && !bootstrapPromise) {
        void resolveActiveConfig()
          .then((resolved) => {
            if (sessions > 0) {
              ensureWatchdog(resolved);
              ensureModelWatcher(resolved);
            }
          })
          .catch(() => {});
      } else {
        void startBootstrap();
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
    let liveCatalogReached = false;

    if (resolved.kind === "geniex-native") {
      liveModels = await getLoadedModels({
        fetch: deps.fetch,
        host: resolved.host,
        port: resolved.port,
      });
      liveCatalogReached = liveModels.length > 0;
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

    const hasAuthoritativeCatalog =
      resolved.kind === "geniex-native"
        ? liveCatalogReached
        : discoveredModels !== undefined;

    const provider = buildHexagonProvider(ini, {
      host: resolved.host,
      port: resolved.port,
      liveModels,
      discoveredModels,
      registry,
      backend: resolved.configuredBackend,
      binPath: resolved.configuredBinPath,
      orchestrator: resolved.configuredOrchestrator,
      llamaSwapExe: resolved.configuredLlamaSwapExe,
      includeTestedDefaults: !(
        resolved.kind === "geniex-native" && (liveModels?.length ?? 0) > 0
      ),
    });

    const mergedModels = hasAuthoritativeCatalog
      ? { ...provider.models }
      : { ...existing?.models, ...provider.models };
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
        options: existing?.options
          ? {
              ...existing.options,
              ...(typeof (existing.options as Record<string, unknown>).timeout !== "number"
                ? { timeout: provider.options.timeout }
                : {}),
            }
          : provider.options,
        models: mergedModels,
      },
    };

    const { candidateMap, hasRealDiscovery } = buildCandidatePool({
      discoveredModels,
      ini,
      extraIds: hasAuthoritativeCatalog
        ? (liveModels ?? [])
        : [...(liveModels ?? []), ...Object.keys(existing?.models ?? {})],
      registry,
    });
    const selectionPool: ModelCandidateInfo[] = hasRealDiscovery
      ? [...candidateMap.values()]
      : Object.keys(mergedModels).map((id) => ({
          id,
          device: registry?.[id]?.device,
          status: registry?.[id]?.status === "certified" ? "certified" : "untested",
        }));

    if (selectionPool.length > 0 || hasAuthoritativeCatalog) {
      const selected = selectBestModels(selectionPool);
      const assignments = resolveModelAssignments({
        existingModel: input.model,
        existingSmallModel: input.small_model,
        existingAgents: input.agent,
        selectedMainModel: selected.mainModel,
        selectedSmallModel: selected.smallModel,
        hasRealDiscovery,
        pruneMissingHexagonRef: hasAuthoritativeCatalog,
        candidateMap,
      });
      input.model = assignments.model;
      input.small_model = assignments.small_model;
      input.agent = assignments.agent;
    }

    const inputWithCompaction = input as typeof input & { compaction?: KiloCompactionConfig };
    inputWithCompaction.compaction = resolveCompactionConfig(inputWithCompaction.compaction);

    if (options.autoBootstrapOnConfig) {
      void startBootstrap();
    }
  };

  const chatParams: NonNullable<Hooks["chat.params"]> = async (input, output) => {
    if (!isLocalModel(input.model.providerID)) {
      return;
    }
    const modelId =
      input.model.id ||
      (input.model as unknown as { modelID?: string }).modelID ||
      "";
    const providerOpts = input.provider?.options as Record<string, unknown> | undefined;
    const effort = resolveReasoningEffort({
      policy: options.reasoningEffort,
      providerOptions: providerOpts,
      agent: input.agent,
      modelId,
      env: effectiveEnv,
    });
    if (effort !== "preserve") {
      // @ai-sdk/openai-compatible legge camelCase (reasoningEffort) e sovrascrive reasoning_effort
      output.options.reasoningEffort = effort;
      output.options.reasoning_effort = effort;
    }
    await ensureModelAvailableForChat(modelId, providerOpts);
  };

  const toolExecuteAfter: NonNullable<Hooks["tool.execute.after"]> = async (
    input,
    output,
  ) => {
    const title = formatHexagonToolTitle(input.tool, output.output);
    if (title) {
      output.title = title;
    }
  };

  return {
    event,
    config,
    "chat.params": chatParams,
    "tool.execute.after": toolExecuteAfter,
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
      tuning: options.tuning,
      orchestrator: options.orchestrator,
      llamaSwapExe: options.llamaSwapExe,
      llamaSwapConfigPath: options.llamaSwapConfigPath,
      env: effectiveEnv,
    }),
  };
}

/** Ingresso del plugin per il loader Kilo. */
export const pluginInit: Plugin = async (input) => {
  const workspaceDir =
    (input && (input.worktree || input.directory)) || process.cwd();
  return createHexagonHooks({
    workspaceDir,
    client: input?.client,
    autoBootstrapOnConfig: true,
    ensureModelReadyOnChat: true,
  });
};

/** Descrittore stabile richiesto dal piano di pivot (introspection/test). */
export const plugin = { id: "hexagon-runtime", server: pluginInit } as const;

export default pluginInit;
