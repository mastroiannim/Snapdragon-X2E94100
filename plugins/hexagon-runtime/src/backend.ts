/**
 * backend.ts — Astrazione pluggabile dei backend runtime Hexagon.
 *
 * Supporta tre modalità operative dietro un contratto uniforme `RuntimeBackend`:
 * - `geniex-graft` (default): ricomposizione binaria GenieX <-> llama.cpp + llama-server.exe
 * - `llamacpp-native`: installazione standalone di llama-server.exe / llama-bench.exe senza GenieX
 * - `geniex-native`: endpoint OpenAI-compatible servito direttamente da GenieX (solo loopback)
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  GLOBAL_CONFIG_NAME,
  stripJsonComments,
  stripTrailingCommas,
} from "./config.js";
import {
  HEALTH_INTERVAL_MS,
  HEALTH_MAX_ATTEMPTS,
  waitForHealth,
  type HealthResult,
} from "./health.js";
import {
  parseOrchestratorKind,
  resolveLlamaSwapConfigPath,
  resolveOrchestratorConfig,
} from "./llama-swap.js";
import { nodeNow, nodeSleep } from "./os.js";
import {
  defaultPaths,
  defaultServerLogPath,
  ensureServer,
  probeRouter,
  reloadServerIfStale,
  restartServer,
  ROUTER_HOST,
  ROUTER_PORT,
  type EnsureServerResult,
  type ReloadIfStaleResult,
  type RestartServerResult,
} from "./process.js";
import {
  checkRuntime,
  ensureRuntime,
  extractLabeledField,
  extractLlamaCommit,
  inspectRuntimeStatus,
  resolveGeniexExecutable,
  type RuntimeCheck,
  type RuntimeDetails,
  type RuntimePaths,
  type SyncOutcome,
} from "./sync.js";
import {
  DEFAULT_BACKEND_KIND,
  DEFAULT_ORCHESTRATOR_KIND,
  ORCHESTRATOR_KINDS,
  RUNTIME_BACKEND_KINDS,
  type ExecFn,
  type ExistsFn,
  type FetchFn,
  type ListDirFn,
  type MkdirFn,
  type NowFn,
  type OrchestratorKind,
  type ReadFileFn,
  type RuntimeBackendKind,
  type SleepFn,
  type SpawnFn,
} from "./types.js";
import { isLoopbackUrl } from "./validate.js";
import type { RuntimeTuningConfig } from "./tuning.js";

export {
  DEFAULT_BACKEND_KIND,
  DEFAULT_ORCHESTRATOR_KIND,
  ORCHESTRATOR_KINDS,
  RUNTIME_BACKEND_KINDS,
  type OrchestratorKind,
  type RuntimeBackendKind,
};

export interface BackendDeps {
  exec: ExecFn;
  fetch: FetchFn;
  spawn?: SpawnFn;
  exists: ExistsFn;
  readFile: ReadFileFn;
  listDir?: ListDirFn;
  mkdir?: MkdirFn;
  sleep?: SleepFn;
  now?: NowFn;
}

export interface BackendReadyContext {
  host?: string;
  port?: number;
  modelsDir: string;
  iniPath: string;
  logFile?: string;
  modelsMax?: number;
  forceRestart?: boolean;
  ignoreServerErrors?: boolean;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface BackendReadyResult {
  server: EnsureServerResult;
  health?: HealthResult;
  reload: ReloadIfStaleResult;
}

export interface BackendRestartContext {
  host?: string;
  port?: number;
  modelsDir: string;
  iniPath: string;
  logFile?: string;
  modelsMax?: number;
  platform?: NodeJS.Platform;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface RuntimeBackend {
  kind: RuntimeBackendKind;
  checkRuntime(): Promise<RuntimeCheck>;
  syncRuntime(options?: { force?: boolean; stopServer?: boolean }): Promise<SyncOutcome>;
  ensureReady(ctx: BackendReadyContext): Promise<BackendReadyResult>;
  restart(ctx: BackendRestartContext): Promise<RestartServerResult>;
  supportsLocalIniCatalog: boolean;
  supportsBenchmarkQualification: boolean;
  inspectRuntime?(): Promise<RuntimeDetails | RuntimeCheck>;
}

export interface ResolveBackendConfigOptions {
  backend?: string;
  binPath?: string;
  host?: string;
  port?: number;
  orchestrator?: string;
  llamaSwapExe?: string;
  workspaceDir?: string;
  configDir?: string;
  configOptions?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
  deps?: {
    exists?: ExistsFn;
    readFile?: ReadFileFn;
  };
}

export type ConfigScope = "workspace" | "global";
export type ConfigValueSource = "option" | "env" | "workspace" | "global";

export interface ResolvedBackendConfig {
  kind: RuntimeBackendKind;
  binPath: string;
  host: string;
  port: number;
  orchestrator: OrchestratorKind;
  llamaSwapExe?: string;
  source: ConfigValueSource | "default";
  configuredBackend?: RuntimeBackendKind;
  configuredBinPath?: string;
  configuredOrchestrator?: OrchestratorKind;
  configuredLlamaSwapExe?: string;
  backendSource?: ConfigValueSource;
  binPathSource?: ConfigValueSource;
  orchestratorSource?: ConfigValueSource;
  llamaSwapExeSource?: ConfigValueSource;
}

/**
 * Filtra `configuredBackend`, `configuredBinPath`, `configuredOrchestrator` e
 * `configuredLlamaSwapExe` per la persistenza su `kilo.json` / `kilo.jsonc`:
 * accetta solo override espliciti (`option`) o valori gia' appartenenti allo stesso scope target,
 * impedendo la propagazione di percorsi locali da config globali o variabili d'ambiente nel workspace.
 */
export function pickScopedBackendOverrides(
  resolved: Pick<
    ResolvedBackendConfig,
    | "configuredBackend"
    | "configuredBinPath"
    | "configuredOrchestrator"
    | "configuredLlamaSwapExe"
    | "backendSource"
    | "binPathSource"
    | "orchestratorSource"
    | "llamaSwapExeSource"
  >,
  targetScope: ConfigScope,
): {
  backend?: RuntimeBackendKind;
  binPath?: string;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
} {
  const pick = <T>(val: T | undefined, src: ConfigValueSource | undefined): T | undefined =>
    src === "option" || src === targetScope ? val : undefined;
  return {
    backend: pick(resolved.configuredBackend, resolved.backendSource),
    binPath: pick(resolved.configuredBinPath, resolved.binPathSource),
    orchestrator: pick(resolved.configuredOrchestrator, resolved.orchestratorSource),
    llamaSwapExe: pick(resolved.configuredLlamaSwapExe, resolved.llamaSwapExeSource),
  };
}

export interface CreateRuntimeBackendOptions {
  kind?: RuntimeBackendKind;
  workspaceDir: string;
  binPath?: string;
  runtimeDir?: string;
  geniexDir?: string;
  geniexExe?: string;
  serverExe?: string;
  benchExe?: string;
  host?: string;
  port?: number;
  modelsMax?: number;
  resolveFromPath?: boolean;
  platform?: NodeJS.Platform;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  env?: NodeJS.ProcessEnv;
  deps: BackendDeps;
}

const NO_RELOAD: ReloadIfStaleResult = {
  reloaded: false,
  reason: "Nessun reload richiesto",
  missingModels: [],
  staleModels: [],
};

/** Valida e normalizza il nome di un backend runtime supportato. */
export function parseBackendKind(raw: string, sourceLabel?: string): RuntimeBackendKind {
  const normalized = raw.trim().toLowerCase();
  if ((RUNTIME_BACKEND_KINDS as readonly string[]).includes(normalized)) {
    return normalized as RuntimeBackendKind;
  }
  const suffix = sourceLabel ? ` (${sourceLabel})` : "";
  throw new Error(
    `Backend runtime non valido '${raw}'${suffix}: valori supportati: ${RUNTIME_BACKEND_KINDS.join(", ")}.`,
  );
}

/** Formattta un hostname per l'inserimento sicuro in URL HTTP (gestendo IPv6). */
export function formatHttpHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

/** Verifica rigorosamente che l'endpoint HTTP punti a loopback (127.0.0.1, localhost, ::1). */
export function assertLoopbackHost(
  host: string,
  port: number,
  contextLabel = "hexagon",
): void {
  const url = `http://${formatHttpHost(host)}:${port}/v1`;
  if (!isLoopbackUrl(url)) {
    throw new Error(
      `Endpoint non loopback rifiutato per ${contextLabel}: ${url} (consentiti solo 127.0.0.1, localhost, ::1).`,
    );
  }
}

function parseEndpointBaseUrl(rawUrl: unknown): { host: string; port: number } | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : ROUTER_PORT;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { host, port };
  } catch {
    return undefined;
  }
}

async function readHexagonProviderOptions(
  configPath: string,
  deps?: { exists?: ExistsFn; readFile?: ReadFileFn },
): Promise<Record<string, unknown> | undefined> {
  if (!deps?.exists || !deps?.readFile) {
    try {
      const { nodeExists, nodeReadFile } = await import("./os.js");
      return await readHexagonProviderOptions(configPath, {
        exists: nodeExists,
        readFile: nodeReadFile,
      });
    } catch {
      return undefined;
    }
  }
  let raw = "";
  try {
    if (!(await deps.exists(configPath))) return undefined;
    raw = await deps.readFile(configPath);
  } catch {
    return undefined;
  }
  if (!raw || !raw.trim()) return undefined;
  try {
    const noBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    const parsed = JSON.parse(stripTrailingCommas(stripJsonComments(noBom))) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const provider = (parsed as Record<string, unknown>).provider;
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) return undefined;
    const hexagon = (provider as Record<string, unknown>).hexagon;
    if (!hexagon || typeof hexagon !== "object" || Array.isArray(hexagon)) return undefined;
    const opts = (hexagon as Record<string, unknown>).options;
    if (!opts || typeof opts !== "object" || Array.isArray(opts)) return undefined;
    return opts as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

async function findFirstProviderOptions(
  candidates: string[],
  deps?: { exists?: ExistsFn; readFile?: ReadFileFn },
): Promise<Record<string, unknown> | undefined> {
  for (const candidate of candidates) {
    const opts = await readHexagonProviderOptions(candidate, deps);
    if (opts) return opts;
  }
  return undefined;
}

function resolveScopedValue<T>(
  sources: {
    option?: string;
    env?: string;
    workspace?: unknown;
    global?: unknown;
  },
  labels: { option: string; env: string },
  parse: (raw: string, sourceLabel: string) => T,
): { value?: T; source?: ConfigValueSource } {
  const entries: Array<{ raw: unknown; source: ConfigValueSource; label: string }> = [
    { raw: sources.option, source: "option", label: labels.option },
    { raw: sources.env, source: "env", label: labels.env },
    { raw: sources.workspace, source: "workspace", label: "config workspace" },
    { raw: sources.global, source: "global", label: "config globale" },
  ];
  for (const entry of entries) {
    const trimmed = typeof entry.raw === "string" ? entry.raw.trim() : "";
    if (trimmed) {
      return { value: parse(trimmed, entry.label), source: entry.source };
    }
  }
  return {};
}

/**
 * Risolve la configurazione del backend runtime, `binPath`, `orchestrator` e `llamaSwapExe`
 * rispettando la precedenza:
 * opzione esplicita/CLI > variabile `HEXAGON_*` > configurazione workspace > configurazione globale > default.
 */
export async function resolveBackendConfig(
  options: ResolveBackendConfigOptions = {},
): Promise<ResolvedBackendConfig> {
  const env = options.env ?? process.env;
  const wsDir = options.workspaceDir;
  const globalBase = options.configDir ?? join(homedir(), ".config", "kilo");

  const workspaceOpts =
    options.configOptions ??
    (wsDir
      ? await findFirstProviderOptions(
          [join(wsDir, "kilo.json"), join(wsDir, "kilo.jsonc")],
          options.deps,
        )
      : undefined);

  const globalOpts = await findFirstProviderOptions(
    [join(globalBase, GLOBAL_CONFIG_NAME), join(globalBase, "kilo.json")],
    options.deps,
  );

  const backendRes = resolveScopedValue(
    {
      option: options.backend,
      env: env.HEXAGON_BACKEND,
      workspace: workspaceOpts?.backend,
      global: globalOpts?.backend,
    },
    { option: "opzione/--backend", env: "HEXAGON_BACKEND" },
    parseBackendKind,
  );
  const kind = backendRes.value ?? DEFAULT_BACKEND_KIND;
  const source: ResolvedBackendConfig["source"] = backendRes.source ?? "default";

  const binPathRes = resolveScopedValue(
    {
      option: options.binPath,
      env: env.HEXAGON_BIN_PATH,
      workspace: workspaceOpts?.binPath,
      global: globalOpts?.binPath,
    },
    { option: "opzione/--bin-path", env: "HEXAGON_BIN_PATH" },
    (raw) => raw,
  );
  const binPath = binPathRes.value ?? defaultPaths(wsDir).binPath;

  const storedEndpoint =
    parseEndpointBaseUrl(workspaceOpts?.baseURL) ?? parseEndpointBaseUrl(globalOpts?.baseURL);
  const host = options.host?.trim() || storedEndpoint?.host || ROUTER_HOST;
  const port = options.port ?? storedEndpoint?.port ?? ROUTER_PORT;

  const orchestratorRes = resolveScopedValue(
    {
      option: options.orchestrator,
      env: env.HEXAGON_ORCHESTRATOR,
      workspace: workspaceOpts?.orchestrator,
      global: globalOpts?.orchestrator,
    },
    { option: "opzione/--orchestrator", env: "HEXAGON_ORCHESTRATOR" },
    parseOrchestratorKind,
  );
  const orchestrator = orchestratorRes.value ?? DEFAULT_ORCHESTRATOR_KIND;

  const llamaSwapExeRes = resolveScopedValue(
    {
      option: options.llamaSwapExe,
      env: env.HEXAGON_LLAMA_SWAP_EXE,
      workspace: workspaceOpts?.llamaSwapExe,
      global: globalOpts?.llamaSwapExe,
    },
    { option: "opzione/--llama-swap-exe", env: "HEXAGON_LLAMA_SWAP_EXE" },
    (raw) => raw,
  );

  return {
    kind,
    binPath,
    host,
    port,
    orchestrator,
    ...(llamaSwapExeRes.value ? { llamaSwapExe: llamaSwapExeRes.value } : {}),
    source,
    ...(backendRes.value ? { configuredBackend: backendRes.value } : {}),
    ...(binPathRes.value ? { configuredBinPath: binPathRes.value } : {}),
    ...(orchestratorRes.value ? { configuredOrchestrator: orchestratorRes.value } : {}),
    ...(llamaSwapExeRes.value ? { configuredLlamaSwapExe: llamaSwapExeRes.value } : {}),
    ...(backendRes.source ? { backendSource: backendRes.source } : {}),
    ...(binPathRes.source ? { binPathSource: binPathRes.source } : {}),
    ...(orchestratorRes.source ? { orchestratorSource: orchestratorRes.source } : {}),
    ...(llamaSwapExeRes.source ? { llamaSwapExeSource: llamaSwapExeRes.source } : {}),
  };
}

interface SharedLlamaServerParams {
  deps: BackendDeps;
  runtimeDir: string;
  serverExe: string;
  host: string;
  port: number;
  modelsDir: string;
  iniPath: string;
  logFile?: string;
  modelsMax?: number;
  forceRestart?: boolean;
  ignoreServerErrors?: boolean;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  verifyBeforeSpawn?: () => Promise<void>;
}

/** Flusso condiviso di readiness/reload per backend basati su llama-server.exe / llama-swap. */
async function ensureLlamaServerReady(
  params: SharedLlamaServerParams,
): Promise<BackendReadyResult> {
  const { deps, host, port } = params;
  const logFile = params.logFile ?? defaultServerLogPath();
  const orchestrator = params.orchestrator ?? DEFAULT_ORCHESTRATOR_KIND;

  let server: EnsureServerResult = {
    started: false,
    reason: "spawn non configurato",
  };
  let startFailed = false;

  if (deps.spawn) {
    const startPromise = (async (): Promise<EnsureServerResult> => {
      if (params.verifyBeforeSpawn) {
        const probe = await probeRouter({ fetch: deps.fetch, host, port });
        if (!probe.identified && !probe.listening) {
          await params.verifyBeforeSpawn();
        }
      }
      return ensureServer({
        fetch: deps.fetch,
        spawn: deps.spawn!,
        runtimeDir: params.runtimeDir,
        serverExe: params.serverExe,
        iniPath: params.iniPath,
        modelsDir: params.modelsDir,
        host,
        port,
        modelsMax: params.modelsMax,
        logFile,
        mkdir: deps.mkdir,
        tuning: params.tuning,
        orchestrator,
        llamaSwapExe: params.llamaSwapExe,
        llamaSwapConfigPath: params.llamaSwapConfigPath,
        watchConfig: params.watchConfig,
        exists: deps.exists,
        exec: deps.exec,
        env: params.env,
        platform: params.platform,
      });
    })();
    server = params.ignoreServerErrors
      ? await startPromise.catch((err) => {
          startFailed = true;
          return {
            started: false,
            reason: err instanceof Error ? err.message : String(err),
          };
        })
      : await startPromise;
  }

  let health: HealthResult | undefined;
  if (!startFailed) {
    const healthUrl = `http://${formatHttpHost(host)}:${port}/health`;
    const healthPromise = waitForHealth({
      fetch: deps.fetch,
      url: healthUrl,
      sleep: deps.sleep,
      now: deps.now,
    });
    health = params.ignoreServerErrors
      ? await healthPromise.catch(() => undefined)
      : await healthPromise;
  }

  let reload: ReloadIfStaleResult = { ...NO_RELOAD };
  if (!server.started && !startFailed && deps.spawn) {
    const reloadPromise = reloadServerIfStale({
      fetch: deps.fetch,
      spawn: deps.spawn,
      exec: deps.exec,
      readFile: deps.readFile,
      sleep: deps.sleep,
      runtimeDir: params.runtimeDir,
      serverExe: params.serverExe,
      iniPath: params.iniPath,
      modelsDir: params.modelsDir,
      host,
      port,
      modelsMax: params.modelsMax,
      logFile,
      tuning: params.tuning,
      orchestrator,
      llamaSwapExe: params.llamaSwapExe,
      llamaSwapConfigPath: params.llamaSwapConfigPath,
      watchConfig: params.watchConfig,
      forceRestart: params.forceRestart,
      exists: deps.exists,
      env: params.env,
      platform: params.platform,
    });
    reload = params.ignoreServerErrors
      ? await reloadPromise.catch((err) => ({
          reloaded: false,
          reason: err instanceof Error ? err.message : String(err),
          missingModels: [],
          staleModels: [],
        }))
      : await reloadPromise;

    if (reload.reloaded) {
      const healthUrl = `http://${formatHttpHost(host)}:${port}/health`;
      const postReloadHealth = waitForHealth({
        fetch: deps.fetch,
        url: healthUrl,
        sleep: deps.sleep,
        now: deps.now,
      });
      health = params.ignoreServerErrors
        ? await postReloadHealth.catch(() => undefined)
        : await postReloadHealth;
    }
  }

  return { server, ...(health ? { health } : {}), reload };
}

/**
 * Adapter `geniex-graft` (default): preserva integralmente il flusso attuale
 * di allineamento binario GenieX <-> llama.cpp e gestione llama-server.exe.
 */
export class GeniexGraftBackend implements RuntimeBackend {
  readonly kind = "geniex-graft" as const;
  readonly supportsLocalIniCatalog = true;
  readonly supportsBenchmarkQualification = true;

  private readonly workspaceDir: string;
  private readonly paths: RuntimePaths;
  private readonly geniexDir: string;
  private readonly defaultHost: string;
  private readonly defaultPort: number;
  private readonly modelsMax?: number;
  private readonly resolveFromPath?: boolean;
  private readonly tuning?: RuntimeTuningConfig;
  private readonly orchestrator: OrchestratorKind;
  private readonly llamaSwapExe?: string;
  private readonly llamaSwapConfigPath: string;
  private readonly watchConfig?: boolean;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly platform?: NodeJS.Platform;
  private readonly deps: BackendDeps;

  constructor(options: CreateRuntimeBackendOptions) {
    const defaults = defaultPaths(options.workspaceDir);
    const runtimeDir = options.runtimeDir ?? options.binPath ?? defaults.binPath;
    this.workspaceDir = options.workspaceDir;
    this.geniexDir = options.geniexDir ?? defaults.geniexDir;
    this.paths = {
      geniexExe: options.geniexExe ?? defaults.geniexExe,
      llamaServerExe: options.serverExe ?? join(runtimeDir, "llama-server.exe"),
      runtimeDir,
    };
    this.defaultHost = options.host ?? ROUTER_HOST;
    this.defaultPort = options.port ?? ROUTER_PORT;
    this.modelsMax = options.modelsMax;
    this.resolveFromPath = options.resolveFromPath;
    this.tuning = options.tuning;
    this.orchestrator = resolveOrchestratorConfig({
      orchestrator: options.orchestrator,
      env: options.env,
    });
    this.llamaSwapExe = options.llamaSwapExe;
    this.llamaSwapConfigPath =
      options.llamaSwapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: options.workspaceDir });
    this.watchConfig = options.watchConfig;
    this.env = options.env;
    this.platform = options.platform;
    this.deps = options.deps;
  }

  async checkRuntime(): Promise<RuntimeCheck> {
    const listDir = this.deps.listDir ?? (async () => []);
    const res = await checkRuntime(
      this.paths,
      { exec: this.deps.exec, exists: this.deps.exists, listDir },
      {
        workspaceDir: this.workspaceDir,
        geniexDir: this.geniexDir,
        resolveFromPath: this.resolveFromPath,
      },
    );
    return { ...res, backend: this.kind };
  }

  async inspectRuntime(): Promise<RuntimeDetails> {
    const listDir = this.deps.listDir ?? (async () => []);
    const details = await inspectRuntimeStatus(
      this.paths,
      { exec: this.deps.exec, exists: this.deps.exists, listDir },
      {
        workspaceDir: this.workspaceDir,
        geniexDir: this.geniexDir,
        resolveFromPath: this.resolveFromPath,
      },
    );
    return { ...details, backend: this.kind };
  }

  async syncRuntime(options?: { force?: boolean; stopServer?: boolean }): Promise<SyncOutcome> {
    const listDir = this.deps.listDir ?? (async () => []);
    return ensureRuntime({
      paths: this.paths,
      workspaceDir: this.workspaceDir,
      binPath: this.paths.runtimeDir,
      geniexDir: this.geniexDir,
      force: options?.force,
      stopServer: options?.stopServer ?? false,
      deps: { exec: this.deps.exec, exists: this.deps.exists, listDir },
    });
  }

  async ensureReady(ctx: BackendReadyContext): Promise<BackendReadyResult> {
    return ensureLlamaServerReady({
      deps: this.deps,
      runtimeDir: this.paths.runtimeDir,
      serverExe: this.paths.llamaServerExe,
      host: ctx.host ?? this.defaultHost,
      port: ctx.port ?? this.defaultPort,
      modelsDir: ctx.modelsDir,
      iniPath: ctx.iniPath,
      logFile: ctx.logFile,
      modelsMax: ctx.modelsMax ?? this.modelsMax,
      forceRestart: ctx.forceRestart,
      ignoreServerErrors: ctx.ignoreServerErrors,
      tuning: ctx.tuning ?? this.tuning,
      orchestrator: ctx.orchestrator ?? this.orchestrator,
      llamaSwapExe: ctx.llamaSwapExe ?? this.llamaSwapExe,
      llamaSwapConfigPath: ctx.llamaSwapConfigPath ?? this.llamaSwapConfigPath,
      watchConfig: ctx.watchConfig ?? this.watchConfig,
      env: ctx.env ?? this.env,
      platform: this.platform,
    });
  }

  async restart(ctx: BackendRestartContext): Promise<RestartServerResult> {
    if (!this.deps.spawn) {
      throw new Error("spawn non configurato per il riavvio del router llama-server");
    }
    return restartServer({
      fetch: this.deps.fetch,
      spawn: this.deps.spawn,
      exec: this.deps.exec,
      sleep: this.deps.sleep,
      now: this.deps.now,
      runtimeDir: this.paths.runtimeDir,
      serverExe: this.paths.llamaServerExe,
      iniPath: ctx.iniPath,
      modelsDir: ctx.modelsDir,
      host: ctx.host ?? this.defaultHost,
      port: ctx.port ?? this.defaultPort,
      modelsMax: ctx.modelsMax ?? this.modelsMax,
      logFile: ctx.logFile ?? defaultServerLogPath(),
      mkdir: this.deps.mkdir,
      platform: ctx.platform ?? this.platform,
      tuning: ctx.tuning ?? this.tuning,
      orchestrator: ctx.orchestrator ?? this.orchestrator,
      llamaSwapExe: ctx.llamaSwapExe ?? this.llamaSwapExe,
      llamaSwapConfigPath: ctx.llamaSwapConfigPath ?? this.llamaSwapConfigPath,
      watchConfig: ctx.watchConfig ?? this.watchConfig,
      exists: this.deps.exists,
      env: ctx.env ?? this.env,
    });
  }
}

/** Estrae i nomi dei device rilevati da `llama-server.exe --list-devices`. */
export function parseLlamaDevicesOutput(output: string): string[] {
  const devices: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^available devices:/i.test(line)) continue;
    devices.push(line);
  }
  return devices;
}

/**
 * Adapter `llamacpp-native`: usa un'installazione standalone di `llama-server.exe`
 * e `llama-bench.exe` senza dipendere da `geniex.exe` ne' invocare `sync-geniex.ps1`.
 */
export class LlamaCppNativeBackend implements RuntimeBackend {
  readonly kind = "llamacpp-native" as const;
  readonly supportsLocalIniCatalog = true;
  readonly supportsBenchmarkQualification = true;

  private readonly binPath: string;
  private readonly serverExe: string;
  private readonly benchExe: string;
  private readonly defaultHost: string;
  private readonly defaultPort: number;
  private readonly modelsMax?: number;
  private readonly platform: NodeJS.Platform;
  private readonly tuning?: RuntimeTuningConfig;
  private readonly orchestrator: OrchestratorKind;
  private readonly llamaSwapExe?: string;
  private readonly llamaSwapConfigPath: string;
  private readonly watchConfig?: boolean;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly deps: BackendDeps;

  constructor(options: CreateRuntimeBackendOptions) {
    const defaults = defaultPaths(options.workspaceDir);
    this.binPath = options.binPath ?? options.runtimeDir ?? defaults.binPath;
    this.serverExe = options.serverExe ?? join(this.binPath, "llama-server.exe");
    this.benchExe = options.benchExe ?? join(this.binPath, "llama-bench.exe");
    this.defaultHost = options.host ?? ROUTER_HOST;
    this.defaultPort = options.port ?? ROUTER_PORT;
    this.modelsMax = options.modelsMax;
    this.platform = options.platform ?? process.platform;
    this.tuning = options.tuning;
    this.orchestrator = resolveOrchestratorConfig({
      orchestrator: options.orchestrator,
      env: options.env,
    });
    this.llamaSwapExe = options.llamaSwapExe;
    this.llamaSwapConfigPath =
      options.llamaSwapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: options.workspaceDir });
    this.watchConfig = options.watchConfig;
    this.env = options.env;
    this.deps = options.deps;
  }

  private async resolveBinary(
    preferred: string,
    unixFallbackName: string,
  ): Promise<{ path: string; found: boolean }> {
    if (await this.deps.exists(preferred)) {
      return { path: preferred, found: true };
    }
    if (this.platform !== "win32") {
      const fallback = join(this.binPath, unixFallbackName);
      if (await this.deps.exists(fallback)) {
        return { path: fallback, found: true };
      }
    }
    return { path: preferred, found: false };
  }

  async checkRuntime(): Promise<RuntimeCheck> {
    const serverBin = await this.resolveBinary(this.serverExe, "llama-server");
    const benchBin = await this.resolveBinary(this.benchExe, "llama-bench");

    const missingFiles: string[] = [];
    if (!serverBin.found) missingFiles.push("llama-server.exe");
    if (!benchBin.found) missingFiles.push("llama-bench.exe");

    const errors: string[] = [];
    let llamaCommit: string | null = null;
    let llamaVersion: string | undefined;
    let devices: string[] = [];
    let versionOk = false;

    if (serverBin.found) {
      const env = { ...process.env, ADSP_LIBRARY_PATH: this.binPath };
      const verRes = await this.deps.exec(serverBin.path, ["--version"], {
        cwd: this.binPath,
        env,
        timeoutMs: 15_000,
      });
      if (verRes.code === 0) {
        versionOk = true;
        const output = `${verRes.stdout}\n${verRes.stderr}`;
        llamaCommit = extractLlamaCommit(output);
        llamaVersion = extractLabeledField(output, "version") ?? undefined;
      } else {
        errors.push(
          `llama-server.exe --version fallito (exit ${verRes.code}): ${verRes.stderr.trim() || verRes.stdout.trim() || "output vuoto"}`,
        );
      }

      const devRes = await this.deps.exec(serverBin.path, ["--list-devices"], {
        cwd: this.binPath,
        env,
        timeoutMs: 15_000,
      });
      if (devRes.code === 0) {
        devices = parseLlamaDevicesOutput(`${devRes.stdout}\n${devRes.stderr}`);
      } else {
        errors.push(
          `llama-server.exe --list-devices fallito (exit ${devRes.code}): ${devRes.stderr.trim() || devRes.stdout.trim() || "output vuoto"}`,
        );
      }
    } else {
      errors.push(`llama-server.exe non trovato in ${this.binPath}`);
    }

    return {
      backend: this.kind,
      binPath: this.binPath,
      geniexHash: null,
      llamaCommit,
      commitAligned: false,
      missingFiles,
      devices,
      llamaServerInstalled: serverBin.found,
      llamaBenchInstalled: benchBin.found,
      ...(llamaVersion ? { llamaVersion } : {}),
      ...(errors.length > 0 ? { scriptError: errors.join("; ") } : {}),
      needsSync: missingFiles.length > 0 || !versionOk,
    };
  }

  async inspectRuntime(): Promise<RuntimeDetails> {
    const check = await this.checkRuntime();
    return {
      ...check,
      geniexInstalled: false,
      geniexVersion: "Non richiesto (llamacpp-native)",
      qairtVersion: "N/A",
      llamaServerInstalled: Boolean(check.llamaServerInstalled),
      llamaServerVersion: check.llamaVersion ?? (check.llamaServerInstalled ? "Non rilevato" : "Assente"),
      allFilesAligned: check.missingFiles.length === 0 && !check.scriptError,
      catalogSignature: "N/A",
      ...(check.scriptError ? { error: check.scriptError } : {}),
    };
  }

  async syncRuntime(): Promise<SyncOutcome> {
    const check = await this.checkRuntime();
    const message =
      check.missingFiles.length > 0
        ? `Backend llamacpp-native (no-op): binari mancanti in ${this.binPath}: ${check.missingFiles.join(", ")}`
        : `Backend llamacpp-native attivo su ${this.binPath}: nessun innesto GenieX richiesto`;
    return {
      updated: false,
      message,
      files: [],
      check,
    };
  }

  async ensureReady(ctx: BackendReadyContext): Promise<BackendReadyResult> {
    const serverBin = await this.resolveBinary(this.serverExe, "llama-server");
    return ensureLlamaServerReady({
      deps: this.deps,
      runtimeDir: this.binPath,
      serverExe: serverBin.path,
      host: ctx.host ?? this.defaultHost,
      port: ctx.port ?? this.defaultPort,
      modelsDir: ctx.modelsDir,
      iniPath: ctx.iniPath,
      logFile: ctx.logFile,
      modelsMax: ctx.modelsMax ?? this.modelsMax,
      forceRestart: ctx.forceRestart,
      ignoreServerErrors: ctx.ignoreServerErrors,
      tuning: ctx.tuning ?? this.tuning,
      orchestrator: ctx.orchestrator ?? this.orchestrator,
      llamaSwapExe: ctx.llamaSwapExe ?? this.llamaSwapExe,
      llamaSwapConfigPath: ctx.llamaSwapConfigPath ?? this.llamaSwapConfigPath,
      watchConfig: ctx.watchConfig ?? this.watchConfig,
      env: ctx.env ?? this.env,
      platform: this.platform,
      verifyBeforeSpawn: async () => {
        if (!serverBin.found) {
          throw new Error(
            `llama-server.exe non trovato in ${this.binPath}: configurare --bin-path o HEXAGON_BIN_PATH.`,
          );
        }
      },
    });
  }

  async restart(ctx: BackendRestartContext): Promise<RestartServerResult> {
    if (!this.deps.spawn) {
      throw new Error("spawn non configurato per il riavvio di llama-server");
    }
    const serverBin = await this.resolveBinary(this.serverExe, "llama-server");
    return restartServer({
      fetch: this.deps.fetch,
      spawn: this.deps.spawn,
      exec: this.deps.exec,
      sleep: this.deps.sleep,
      now: this.deps.now,
      runtimeDir: this.binPath,
      serverExe: serverBin.path,
      iniPath: ctx.iniPath,
      modelsDir: ctx.modelsDir,
      host: ctx.host ?? this.defaultHost,
      port: ctx.port ?? this.defaultPort,
      modelsMax: ctx.modelsMax ?? this.modelsMax,
      logFile: ctx.logFile ?? defaultServerLogPath(),
      mkdir: this.deps.mkdir,
      platform: ctx.platform ?? this.platform,
      tuning: ctx.tuning ?? this.tuning,
      orchestrator: ctx.orchestrator ?? this.orchestrator,
      llamaSwapExe: ctx.llamaSwapExe ?? this.llamaSwapExe,
      llamaSwapConfigPath: ctx.llamaSwapConfigPath ?? this.llamaSwapConfigPath,
      watchConfig: ctx.watchConfig ?? this.watchConfig,
      exists: this.deps.exists,
      env: ctx.env ?? this.env,
    });
  }
}

export interface GeniexEndpointProbe {
  listening: boolean;
  identified: boolean;
  ready: boolean;
  healthOk: boolean;
  modelsOk: boolean;
  models: string[];
  latencyMs: number | null;
  error?: string;
}

async function fetchEndpointWithTimeout(
  fetchFn: FetchFn,
  url: string,
  timeoutMs = 1_500,
): Promise<import("./types.js").HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sonda un endpoint OpenAI-compatible servito direttamente da GenieX:
 * controlla `/v1/models` e `/health` per distinguere endpoint pronto,
 * warm-up in corso, porta occupata da processo estraneo o server down.
 */
export async function probeGeniexEndpoint(options: {
  fetch: FetchFn;
  host?: string;
  port?: number;
  timeoutMs?: number;
  now?: NowFn;
}): Promise<GeniexEndpointProbe> {
  const host = options.host ?? ROUTER_HOST;
  const port = options.port ?? ROUTER_PORT;
  assertLoopbackHost(host, port, "geniex-native");

  const now = options.now ?? nodeNow;
  const base = `http://${formatHttpHost(host)}:${port}`;
  const start = now();

  let listening = false;
  let identified = false;
  let modelsOk = false;
  let healthOk = false;
  let models: string[] = [];
  let lastError: string | undefined;

  try {
    const modelsRes = await fetchEndpointWithTimeout(
      options.fetch,
      `${base}/v1/models`,
      options.timeoutMs,
    );
    listening = true;
    if (modelsRes.ok) {
      const body = (await modelsRes.json().catch(() => null)) as
        | { object?: unknown; data?: Array<{ id?: string }> }
        | null;
      if (body && (Array.isArray(body.data) || body.object === "list")) {
        identified = true;
        modelsOk = true;
        models = (body.data ?? []).map((entry) => entry?.id ?? "").filter(Boolean);
      }
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
  }

  try {
    const healthRes = await fetchEndpointWithTimeout(
      options.fetch,
      `${base}/health`,
      options.timeoutMs,
    );
    listening = true;
    const body = (await healthRes.json().catch(() => null)) as
      | { status?: unknown; ok?: unknown }
      | null;
    if (healthRes.status === 200) {
      if ((body && (typeof body.status === "string" || body.ok === true)) || modelsOk) {
        identified = true;
        healthOk = true;
      }
    } else if (body && typeof body.status === "string") {
      identified = true;
    }
  } catch (err) {
    if (!lastError) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  const latencyMs = listening ? now() - start : null;
  const ready = identified && (healthOk || modelsOk);
  return {
    listening,
    identified,
    ready,
    healthOk,
    modelsOk,
    models,
    latencyMs,
    ...(!listening && lastError ? { error: lastError } : {}),
  };
}

/**
 * Adapter `geniex-native`: si collega a un endpoint OpenAI-compatible servito
 * direttamente da GenieX (host/porta configurabili, strettamente loopback).
 * Non esegue innesti binari, non spawna llama-server.exe e non tenta taskkill.
 */
export class GeniexNativeBackend implements RuntimeBackend {
  readonly kind = "geniex-native" as const;
  readonly supportsLocalIniCatalog = false;
  readonly supportsBenchmarkQualification = false;

  private readonly geniexDir: string;
  private readonly geniexExe: string;
  private readonly defaultHost: string;
  private readonly defaultPort: number;
  private readonly resolveFromPath?: boolean;
  private readonly deps: BackendDeps;

  constructor(options: CreateRuntimeBackendOptions) {
    const defaults = defaultPaths(options.workspaceDir);
    this.geniexDir = options.geniexDir ?? defaults.geniexDir;
    this.geniexExe = options.geniexExe ?? defaults.geniexExe;
    this.defaultHost = options.host ?? ROUTER_HOST;
    this.defaultPort = options.port ?? ROUTER_PORT;
    this.resolveFromPath = options.resolveFromPath;
    this.deps = options.deps;
    assertLoopbackHost(this.defaultHost, this.defaultPort, "geniex-native");
  }

  private async inspectGeniexBinary(): Promise<{
    found: boolean;
    geniexVersion: string;
    qairtVersion: string;
    geniexHash: string | null;
    error?: string;
  }> {
    const resolved = await resolveGeniexExecutable(
      { geniexExe: this.geniexExe, llamaServerExe: "", runtimeDir: "" },
      { exec: this.deps.exec, exists: this.deps.exists },
      { geniexDir: this.geniexDir, resolveFromPath: this.resolveFromPath },
    );
    if (!resolved.found) {
      return {
        found: false,
        geniexVersion: "Non rilevato",
        qairtVersion: "N/A",
        geniexHash: null,
        error: `geniex.exe non trovato in ${this.geniexExe}`,
      };
    }

    const genie = await this.deps.exec(resolved.geniexExe, ["--version", "--skip-update"], {
      cwd: resolved.geniexDir,
      timeoutMs: 15_000,
    });
    if (genie.code !== 0) {
      return {
        found: true,
        geniexVersion: "Errore lettura",
        qairtVersion: "N/A",
        geniexHash: null,
        error: `geniex.exe --version fallito (exit ${genie.code}): ${genie.stderr.trim() || genie.stdout.trim() || "output vuoto"}`,
      };
    }
    const output = `${genie.stdout}\n${genie.stderr}`;
    return {
      found: true,
      geniexVersion: extractLabeledField(output, "GenieX CLI Version") ?? "Non rilevato",
      qairtVersion: extractLabeledField(output, "QAIRT Runtime Version") ?? "N/A",
      geniexHash: extractLabeledField(output, "LlamaCPP Runtime Hash"),
    };
  }

  private buildEndpointDiagnostic(
    host: string,
    port: number,
    probe: GeniexEndpointProbe,
  ): string | undefined {
    const base = `http://${formatHttpHost(host)}:${port}`;
    if (!probe.listening) {
      const detail = probe.error ? ` (${probe.error})` : "";
      return `Endpoint GenieX non raggiungibile su ${base} (server down)${detail}: avviare il server OpenAI-compatible di GenieX; nessun spawn di llama-server.exe o kill eseguito.`;
    }
    if (!probe.identified) {
      return `Porta ${port} su ${host} occupata da un processo non riconosciuto come endpoint OpenAI-compatible GenieX (/health e /v1/models non validi): nessun kill o spawn eseguito.`;
    }
    if (!probe.ready) {
      return `Endpoint GenieX su ${base} in ascolto ma non ancora pronto (warm-up in corso).`;
    }
    return undefined;
  }

  async checkRuntime(): Promise<RuntimeCheck> {
    assertLoopbackHost(this.defaultHost, this.defaultPort, "geniex-native");
    const [genie, probe] = await Promise.all([
      this.inspectGeniexBinary(),
      probeGeniexEndpoint({
        fetch: this.deps.fetch,
        host: this.defaultHost,
        port: this.defaultPort,
        now: this.deps.now,
      }),
    ]);

    const errors: string[] = [];
    const missingFiles: string[] = [];
    if (!genie.found) missingFiles.push("geniex.exe");
    if (genie.error) errors.push(genie.error);

    const endpointDiag = this.buildEndpointDiagnostic(this.defaultHost, this.defaultPort, probe);
    if (endpointDiag) errors.push(endpointDiag);

    return {
      backend: this.kind,
      geniexHash: genie.geniexHash,
      llamaCommit: null,
      commitAligned: false,
      missingFiles,
      serverRunning: probe.listening,
      geniexInstalled: genie.found,
      endpointUrl: `http://${formatHttpHost(this.defaultHost)}:${this.defaultPort}/v1`,
      endpointIdentified: probe.identified,
      endpointReady: probe.ready,
      exposedModels: probe.models,
      ...(errors.length > 0 ? { scriptError: errors.join("; ") } : {}),
      needsSync: false,
    };
  }

  async inspectRuntime(): Promise<RuntimeDetails> {
    const [genie, check] = await Promise.all([
      this.inspectGeniexBinary(),
      this.checkRuntime(),
    ]);
    return {
      ...check,
      geniexInstalled: genie.found,
      geniexVersion: genie.geniexVersion,
      qairtVersion: genie.qairtVersion,
      llamaServerInstalled: false,
      llamaServerVersion: "N/A (geniex-native)",
      allFilesAligned: genie.found && Boolean(check.endpointReady),
      catalogSignature: "N/A",
      ...(check.scriptError ? { error: check.scriptError } : {}),
    };
  }

  async syncRuntime(): Promise<SyncOutcome> {
    const check = await this.checkRuntime();
    const modelsCount = check.exposedModels?.length ?? 0;
    const message = check.scriptError
      ? `Backend geniex-native: nessun innesto binario; ${check.scriptError}`
      : `Backend geniex-native attivo su ${check.endpointUrl} (${modelsCount} modelli esposti, nessun innesto binario richiesto)`;
    return {
      updated: false,
      message,
      files: [],
      check,
    };
  }

  async ensureReady(ctx: BackendReadyContext): Promise<BackendReadyResult> {
    const host = ctx.host ?? this.defaultHost;
    const port = ctx.port ?? this.defaultPort;
    assertLoopbackHost(host, port, "geniex-native");

    const sleep = this.deps.sleep ?? nodeSleep;
    const now = this.deps.now ?? nodeNow;
    const cycleStart = now();

    const firstProbe = await probeGeniexEndpoint({
      fetch: this.deps.fetch,
      host,
      port,
      now,
    });

    const failOrReturn = (reason: string): BackendReadyResult => {
      if (ctx.ignoreServerErrors) {
        return {
          server: { started: false, reason },
          reload: { reloaded: false, reason, missingModels: [], staleModels: [] },
        };
      }
      throw new Error(reason);
    };

    if (!firstProbe.listening || !firstProbe.identified) {
      return failOrReturn(this.buildEndpointDiagnostic(host, port, firstProbe)!);
    }

    let attempts = 1;
    let finalProbe = firstProbe;
    while (!finalProbe.ready && attempts < HEALTH_MAX_ATTEMPTS) {
      await sleep(HEALTH_INTERVAL_MS);
      attempts += 1;
      finalProbe = await probeGeniexEndpoint({
        fetch: this.deps.fetch,
        host,
        port,
        now,
      });
      if (!finalProbe.listening || !finalProbe.identified) {
        return failOrReturn(this.buildEndpointDiagnostic(host, port, finalProbe)!);
      }
    }

    if (!finalProbe.ready) {
      return failOrReturn(
        `Endpoint GenieX su http://${formatHttpHost(host)}:${port} non pronto dopo ${attempts} tentativi: nessun kill o spawn eseguito.`,
      );
    }

    const totalMs = now() - cycleStart;
    return {
      server: {
        started: false,
        reason: `Endpoint GenieX OpenAI-compatible pronto su http://${formatHttpHost(host)}:${port}`,
      },
      health: {
        ready: true,
        attempts,
        latencyMs: finalProbe.latencyMs ?? 0,
        ...(attempts > 1 ? { warmUpMs: totalMs } : {}),
      },
      reload: {
        reloaded: false,
        reason: "Endpoint gestito direttamente da GenieX",
        missingModels: [],
        staleModels: [],
      },
    };
  }

  async restart(ctx: BackendRestartContext): Promise<RestartServerResult> {
    const host = ctx.host ?? this.defaultHost;
    const port = ctx.port ?? this.defaultPort;
    assertLoopbackHost(host, port, "geniex-native");

    const probe = await probeGeniexEndpoint({
      fetch: this.deps.fetch,
      host,
      port,
      now: this.deps.now,
    });
    const diag = this.buildEndpointDiagnostic(host, port, probe);
    const reason = diag
      ? diag
      : `Backend geniex-native gestito esternamente da GenieX su http://${formatHttpHost(host)}:${port}: nessun arresto/riavvio processo eseguito.`;

    return {
      restarted: false,
      stopped: false,
      started: false,
      reason,
      health: {
        ready: probe.ready,
        attempts: 1,
        latencyMs: probe.latencyMs ?? 0,
      },
      loadedModels: probe.models,
    };
  }
}

/** Factory tipizzata per istanziare l'adapter runtime selezionato. */
export function createRuntimeBackend(
  options: CreateRuntimeBackendOptions,
): RuntimeBackend {
  const kind = options.kind ?? DEFAULT_BACKEND_KIND;
  switch (kind) {
    case "geniex-graft":
      return new GeniexGraftBackend(options);
    case "llamacpp-native":
      return new LlamaCppNativeBackend(options);
    case "geniex-native":
      return new GeniexNativeBackend(options);
  }
}
