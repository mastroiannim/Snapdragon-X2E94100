/**
 * process.ts — Gestione processo llama-server.exe e routing locale.
 *
 * Porta router 18803 su 127.0.0.1. Se il server non e' attivo viene avviato
 * con ADSP_LIBRARY_PATH impostato tassativamente sulla directory runtime
 * (allocazione FastRPC/HTP). I parametri per HTP0 (NPU) e GPUOpenCL sono
 * letti da hexagon-models.ini.
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generateModelsIni } from "./discovery.js";
import { waitForHealth, type HealthResult } from "./health.js";
import {
  buildLlamaSwapArgs,
  extractModelIdsFromLlamaSwapYaml,
  findManagedLlamaSwapProcesses,
  isManagedLlamaSwapProcess,
  resolveLlamaSwapConfigPath,
  resolveLlamaSwapExecutable,
  type ManagedLlamaSwapScope,
} from "./llama-swap.js";
import { nodeExists, nodeListDir, nodeSpawn, nodeWriteFile } from "./os.js";
import type { ModelsRegistry } from "./qualify.js";
import {
  DEFAULT_RUNTIME_TUNING,
  resolveRuntimeTuningConfig,
  type KvCacheType,
  type LoadMode,
  type ResolvedRuntimeTuningConfig,
  type RuntimeTuningConfig,
} from "./tuning.js";
import {
  DEFAULT_ORCHESTRATOR_KIND,
  ORCHESTRATOR_KINDS,
  ROUTER_HOST,
  ROUTER_PORT,
  type ExecFn,
  type ExistsFn,
  type FetchFn,
  type IsDirFn,
  type ListDirFn,
  type MkdirFn,
  type NowFn,
  type OrchestratorKind,
  type ParseGgufFn,
  type ReadFileFn,
  type SleepFn,
  type SpawnFn,
  type WriteFileFn,
} from "./types.js";
import {
  estimateSizeGbFromId,
  fetchWithTimeout,
  formatHttpHost,
  getCliFlagValue,
  normalizePathForCompare,
  usesHtpDevice,
} from "./utils.js";

export type {
  KvCacheType,
  LoadMode,
  ManagedLlamaSwapScope,
  OrchestratorKind,
  ResolvedRuntimeTuningConfig,
  RuntimeTuningConfig,
};
export {
  DEFAULT_ORCHESTRATOR_KIND,
  DEFAULT_RUNTIME_TUNING,
  findManagedLlamaSwapProcesses,
  isManagedLlamaSwapProcess,
  ORCHESTRATOR_KINDS,
  resolveLlamaSwapConfigPath,
  resolveRuntimeTuningConfig,
  ROUTER_HOST,
  ROUTER_PORT,
};

export const BUNDLED_ASSETS_DIR = fileURLToPath(new URL("../assets", import.meta.url));
export const BUNDLED_INI_PATH = join(BUNDLED_ASSETS_DIR, "hexagon-models.ini");
export const BUNDLED_SCRIPTS_DIR = join(BUNDLED_ASSETS_DIR, "scripts");
export const BUNDLED_SYNC_SCRIPT = join(BUNDLED_SCRIPTS_DIR, "sync-geniex.ps1");
export const BUNDLED_BENCH_SCRIPT = join(BUNDLED_SCRIPTS_DIR, "benchmark-hexagon.ps1");

export interface ResolveIniOptions {
  workspaceDir?: string;
  localAppData?: string;
  exists?: (path: string) => boolean;
  /** Se true, consente il fallback read-only su BUNDLED_INI_PATH se presente su disco. */
  readOnly?: boolean;
}

/**
 * Risoluzione gerarchica di hexagon-models.ini:
 * 1. Override esplicito nel workspace: <workspaceDir>/hexagon-models.ini
 * 2. Override utente: %LOCALAPPDATA%/Hexagon/hexagon-models.ini
 * 3. In sola lettura (readOnly=true): default distribuito col plugin se presente
 * 4. Destinazione scrivibile predefinita: %LOCALAPPDATA%/Hexagon/hexagon-models.ini
 *    (o <workspaceDir>/hexagon-models.ini se LOCALAPPDATA non e' disponibile)
 */
export function resolveIniPath(options: ResolveIniOptions = {}): string {
  const exists = options.exists ?? existsSync;
  if (options.workspaceDir) {
    const wsIni = join(options.workspaceDir, "hexagon-models.ini");
    if (exists(wsIni)) return wsIni;
  }
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (localAppData) {
    const userIni = join(localAppData, "Hexagon", "hexagon-models.ini");
    if (exists(userIni)) return userIni;
  }
  if (options.readOnly && exists(BUNDLED_INI_PATH)) {
    return BUNDLED_INI_PATH;
  }
  if (localAppData) {
    return join(localAppData, "Hexagon", "hexagon-models.ini");
  }
  if (options.workspaceDir) {
    return join(options.workspaceDir, "hexagon-models.ini");
  }
  return join(homedir(), "AppData", "Local", "Hexagon", "hexagon-models.ini");
}

export interface ModelConfig {
  name: string;
  model: string;
  device: string;
  tensorSplit?: string;
  ctxSize?: number;
  nGpuLayers?: number;
  mmproj?: string;
  /** Altri flag della sezione INI preservati senza interpretarli. */
  flags: Record<string, string>;
}

export interface ModelsIni {
  globals: Record<string, string>;
  models: Record<string, ModelConfig>;
}

/** Parser INI minimale: sezioni [nome], default globali [*], commenti #/;. */
export function parseModelsIni(text?: string): ModelsIni {
  const globals: Record<string, string> = {};
  const models: Record<string, ModelConfig> = {};
  if (!text || typeof text !== "string") return { globals, models };
  let section: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = header[1];
      if (section !== "*" && !models[section]) {
        models[section] = { name: section, model: "", device: "HTP0", flags: {} };
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0 || section === null) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (section === "*") {
      globals[key] = value;
      continue;
    }
    const entry = models[section];
    switch (key) {
      case "model":
        entry.model = value;
        break;
      case "device":
        entry.device = value;
        break;
      case "tensor-split":
        entry.tensorSplit = value;
        break;
      case "ctx-size": {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed)) entry.ctxSize = parsed;
        break;
      }
      case "n-gpu-layers": {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed >= 0) entry.nGpuLayers = parsed;
        break;
      }
      case "mmproj":
        entry.mmproj = value;
        break;
      default:
        entry.flags[key] = value;
    }
  }
  return { globals, models };
}

export interface RouterArgsOptions {
  iniPath: string;
  modelsDir: string;
  port?: number;
  host?: string;
  modelsMax?: number;
}

/** Argomenti router: identici al_MODE Router di launch-hexagon.ps1. */
export function buildRouterArgs(options: RouterArgsOptions): string[] {
  return [
    "--host",
    options.host ?? ROUTER_HOST,
    "--port",
    String(options.port ?? ROUTER_PORT),
    "--jinja",
    "--agent",
    "-lv",
    "3",
    "--models-preset",
    options.iniPath,
    "--models-max",
    String(options.modelsMax ?? 2),
  ];
}

/**
 * Argomenti per un singolo modello (mode Direct): ctx-size e device dalla
 * sezione INI, default globali [*] per batching/threads/flash-attn e
 * override opzionali da `RuntimeTuningConfig` / variabili d'ambiente `HEXAGON_*`.
 */
export function buildDirectArgs(
  model: ModelConfig,
  globals: Record<string, string> = {},
  options: {
    port?: number | string;
    host?: string;
    tuning?: RuntimeTuningConfig;
    env?: NodeJS.ProcessEnv;
  } = {},
): string[] {
  const resolved = resolveRuntimeTuningConfig(
    options.tuning,
    options.env ?? process.env,
    globals,
  );
  const nglValue =
    model.nGpuLayers !== undefined
      ? String(model.nGpuLayers)
      : (model.flags["n-gpu-layers"] ??
        (model.device.trim().toLowerCase() === "none" ? "0" : (globals["n-gpu-layers"] ?? "999")));
  const args = [
    "--host",
    options.host ?? ROUTER_HOST,
    "--port",
    String(options.port ?? ROUTER_PORT),
    "--jinja",
    "--agent",
    "-np",
    "1",
    "-lm",
    model.flags["load-mode"] ?? resolved.loadMode,
    "-cram",
    model.flags["cache-ram"] ?? String(resolved.cacheRam),
    "-lv",
    "3",
    "-ngl",
    nglValue,
    "-c",
    String(model.ctxSize ?? 65_536),
    "--context-shift",
    "-b",
    String(resolved.batchSize),
    "-ub",
    String(resolved.ubatchSize),
    "-tb",
    String(resolved.threadsBatch),
    "-t",
    String(resolved.threads),
    "-fit",
    globals["fit"] ?? "off",
    "-dev",
    model.device,
    "-fa",
    globals["flash-attn"] ?? "on",
  ];
  if (resolved.cpuRange) {
    args.push("-Cr", resolved.cpuRange, "-Crb", resolved.cpuRange);
    if (resolved.cpuStrict !== undefined) {
      const strictFlag = resolved.cpuStrict ? "1" : "0";
      args.push("--cpu-strict", strictFlag, "--cpu-strict-batch", strictFlag);
    }
  }
  const cacheTypeK = model.flags["cache-type-k"] ?? resolved.cacheTypeK;
  const cacheTypeV = model.flags["cache-type-v"] ?? resolved.cacheTypeV;
  if (cacheTypeK) args.push("-ctk", cacheTypeK);
  if (cacheTypeV) args.push("-ctv", cacheTypeV);
  if (model.flags["override-tensor"]) args.push("-ot", model.flags["override-tensor"]);
  if (model.tensorSplit) args.push("-ts", model.tensorSplit);
  if (model.mmproj) args.push("--mmproj", model.mmproj);
  if (model.flags["override-kv"]) args.push("--override-kv", model.flags["override-kv"]);
  if (model.flags["reasoning-budget"] !== undefined) {
    args.push("--reasoning-budget", model.flags["reasoning-budget"]);
  }
  if (model.flags["spec-type"]) args.push("--spec-type", model.flags["spec-type"]);
  if (model.flags["spec-draft-n-max"]) {
    args.push("--spec-draft-n-max", model.flags["spec-draft-n-max"]);
  }
  if (model.flags["cache-prompt"] === "true") args.push("--cache-prompt");
  else if (model.flags["cache-prompt"] === "false") args.push("--no-cache-prompt");
  if (model.flags.poll) args.push("--poll", model.flags.poll);
  args.push("-m", model.model, "--alias", model.name);
  return args;
}

/** Directory log locale (%LOCALAPPDATA%/Hexagon/logs). */
export function defaultLogsDir(
  localAppData: string = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
): string {
  return join(localAppData, "Hexagon", "logs");
}

/** Percorso predefinito del file di log di llama-server.exe. */
export function defaultServerLogPath(
  localAppData?: string,
): string {
  return join(defaultLogsDir(localAppData), "llama-server.log");
}

/** Ambiente FastRPC/Hexagon: ADSP_LIBRARY_PATH e' obbligatorio per la NPU. */
export function serverEnv(
  runtimeDir: string,
  base: NodeJS.ProcessEnv = process.env,
  logFile?: string,
  tuning?: RuntimeTuningConfig,
): NodeJS.ProcessEnv {
  const resolved = resolveRuntimeTuningConfig(tuning, base);
  return {
    ...base,
    ADSP_LIBRARY_PATH: runtimeDir,
    GGML_HEXAGON_OPBATCH: String(resolved.htpOpBatch),
    GGML_HEXAGON_VTCM_SIZE: resolved.htpVtcmSize,
    ...(logFile ? { LLAMA_ARG_LOG_FILE: logFile } : {}),
  };
}

export interface ServerProbeOptions {
  fetch: FetchFn;
  port?: number;
  host?: string;
  timeoutMs?: number;
}

export async function isServerActive(options: ServerProbeOptions): Promise<boolean> {
  const host = formatHttpHost(options.host ?? ROUTER_HOST);
  const port = options.port ?? ROUTER_PORT;
  try {
    await fetchWithTimeout(options.fetch, `http://${host}:${port}/health`, options.timeoutMs ?? 1_500);
    return true;
  } catch {
    return false;
  }
}

export interface EnsureServerOptions {
  fetch: FetchFn;
  spawn: SpawnFn;
  runtimeDir: string;
  serverExe: string;
  iniPath: string;
  modelsDir: string;
  port?: number;
  host?: string;
  modelsMax?: number;
  logFile?: string;
  mkdir?: MkdirFn;
  tuning?: RuntimeTuningConfig;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
  watchConfig?: boolean;
  exists?: ExistsFn;
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface EnsureServerResult {
  started: boolean;
  pid?: number;
  reason: string;
}

export interface RouterProbe {
  /** Una qualsiasi risposta HTTP arriva sulla porta router. */
  listening: boolean;
  /** Il rispondente e' identificato come llama-server o llama-swap (shape /v1/models o /health). */
  identified: boolean;
}

function isIdentifiedHealthPayload(parsed: unknown, ok: boolean): boolean {
  if (parsed && typeof parsed === "object" && typeof (parsed as { status?: unknown }).status === "string") {
    return true;
  }
  return ok && parsed === "OK";
}

/**
 * Verifica d'identita' del router: non basta una risposta HTTP qualsiasi.
 * Riconosce sia `llama-server` che `llama-swap` dalla shape OpenAI di `/v1/models`
 * (`data` array o `object: "list"`) o, in fallback, da `/health` (`{ status: string }`
 * di llama-server oppure plain-text `"OK"` di llama-swap). Un processo estraneo che
 * risponde sulla porta viene segnalato, non sovrascritto.
 */
export async function probeRouter(options: ServerProbeOptions): Promise<RouterProbe> {
  const host = formatHttpHost(options.host ?? ROUTER_HOST);
  const port = options.port ?? ROUTER_PORT;
  const base = `http://${host}:${port}`;
  let listening = false;
  try {
    const models = await fetchWithTimeout(options.fetch, `${base}/v1/models`, options.timeoutMs ?? 1_500);
    listening = true;
    if (models.ok) {
      const body = (await models.json().catch(() => null)) as
        | { data?: unknown; object?: unknown }
        | null;
      if (body && (Array.isArray(body.data) || body.object === "list")) {
        return { listening: true, identified: true };
      }
    }
  } catch {
    /* nessuna risposta su /v1/models: si prova /health */
  }
  try {
    const health = await fetchWithTimeout(options.fetch, `${base}/health`, options.timeoutMs ?? 1_500);
    listening = true;
    const rawText = await health.text().catch(() => "");
    const trimmed = rawText.trim();
    if (trimmed) {
      if (health.ok && trimmed === "OK") {
        return { listening: true, identified: true };
      }
      try {
        if (isIdentifiedHealthPayload(JSON.parse(trimmed), health.ok)) {
          return { listening: true, identified: true };
        }
      } catch {
        /* testo non JSON diverso da "OK" */
      }
    } else {
      const body = (await health.json().catch(() => null)) as unknown;
      if (isIdentifiedHealthPayload(body, health.ok)) {
        return { listening: true, identified: true };
      }
    }
  } catch {
    /* nessuna risposta nemmeno su /health */
  }
  return { listening, identified: false };
}

/**
 * Avvia il server (llama-server o llama-swap) solo se la porta router e' libera.
 * Se risponde un processo identificato non interferisce; se risponde un processo
 * estraneo rifiuta l'avvio (niente spawn su una porta occupata).
 */
export async function ensureServer(
  options: EnsureServerOptions,
): Promise<EnsureServerResult> {
  const orchestrator = options.orchestrator ?? DEFAULT_ORCHESTRATOR_KIND;
  const label = orchestrator === "llama-swap" ? "llama-swap" : "llama-server";
  const probe = await probeRouter(options);
  if (probe.identified) {
    return {
      started: false,
      reason: `${label} identificato sulla porta router: nessuna interferenza`,
    };
  }
  if (probe.listening) {
    throw new Error(
      `Porta ${options.port ?? ROUTER_PORT} occupata da un processo non identificato ` +
      `come ${label}: avvio annullato per non interferire.`,
    );
  }
  if (orchestrator === "llama-swap") {
    const resolvedExe = await resolveLlamaSwapExecutable({
      llamaSwapExe: options.llamaSwapExe,
      env: options.env,
      platform: options.platform,
      exists: options.exists ?? nodeExists,
      exec: options.exec,
    });
    if (!resolvedExe.found) {
      throw new Error(resolvedExe.reason!);
    }
    const configPath = options.llamaSwapConfigPath ?? resolveLlamaSwapConfigPath();
    const args = buildLlamaSwapArgs({
      configPath,
      host: options.host,
      port: options.port,
      watchConfig: options.watchConfig,
    });
    const child = options.spawn(resolvedExe.exePath, args, {
      cwd: options.runtimeDir,
      env: serverEnv(options.runtimeDir, options.env ?? process.env, undefined, options.tuning),
      detached: true,
    });
    return {
      started: true,
      pid: child.pid,
      reason:
        options.watchConfig === false
          ? "llama-swap avviato su loopback con ADSP_LIBRARY_PATH"
          : "llama-swap avviato su loopback con ADSP_LIBRARY_PATH e --watch-config",
    };
  }
  const args = buildRouterArgs(options);
  if (options.logFile) {
    const logDir = dirname(options.logFile);
    if (options.mkdir) {
      await options.mkdir(logDir);
    } else if (options.spawn === nodeSpawn) {
      mkdirSync(logDir, { recursive: true });
    }
  }
  const child = options.spawn(options.serverExe, args, {
    cwd: options.runtimeDir,
    env: serverEnv(options.runtimeDir, options.env ?? process.env, options.logFile, options.tuning),
    detached: true,
  });
  return {
    started: true,
    pid: child.pid,
    reason: "llama-server avviato con ADSP_LIBRARY_PATH sulla directory runtime",
  };
}

export interface RouterProcessInfo {
  pid: number;
  parentPid?: number;
  executablePath?: string;
  commandLine?: string;
}

export interface ManagedRouterScope {
  serverExe?: string;
  iniPath?: string;
  modelsDir?: string;
  port?: number;
  host?: string;
}

export interface StopServerOptions extends ManagedRouterScope {
  exec: ExecFn;
  platform?: NodeJS.Platform;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  llamaSwapConfigPath?: string;
}

/** Tokenizza una command line gestendo argomenti quotati con apici doppi o singoli. */
export function tokenizeCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuote: '"' | "'" | null = null;
  let hasToken = false;

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function hasCliFlag(args: string[], flag: string): boolean {
  return args.some((a) => a === flag || a.startsWith(`${flag}=`));
}

/**
 * Verifica rigorosa che un processo llama-server corrisponda al Router gestito:
 * - ExecutablePath verificato rispetto a serverExe (se fornito);
 * - Esclude processi Direct-mode (-m / --model);
 * - Richiede --models-preset (allineato a iniPath se fornito) e --port allineato;
 * - Verifica --models-dir e --host se presenti nello scope.
 */
export function isManagedRouterProcess(
  proc: RouterProcessInfo,
  scope: ManagedRouterScope = {},
): boolean {
  if (!Number.isInteger(proc.pid) || proc.pid <= 0) return false;
  if (!proc.commandLine || !proc.commandLine.trim()) return false;

  const tokens = tokenizeCommandLine(proc.commandLine);
  if (tokens.length === 0) return false;

  const exeCandidate = proc.executablePath?.trim() || "";
  if (scope.serverExe) {
    if (!exeCandidate) return false;
    if (normalizePathForCompare(exeCandidate) !== normalizePathForCompare(scope.serverExe)) {
      return false;
    }
  } else {
    const exeName = normalizePathForCompare(exeCandidate || tokens[0]).split("/").pop() ?? "";
    if (exeName !== "llama-server.exe" && exeName !== "llama-server") {
      return false;
    }
  }

  const args = tokens.slice(1);
  if (hasCliFlag(args, "-m") || hasCliFlag(args, "--model")) {
    return false;
  }

  const preset = getCliFlagValue(args, "--models-preset");
  if (!preset) return false;
  if (scope.iniPath && normalizePathForCompare(preset) !== normalizePathForCompare(scope.iniPath)) {
    return false;
  }

  const port = getCliFlagValue(args, "--port");
  if (port !== String(scope.port ?? ROUTER_PORT)) {
    return false;
  }

  if (scope.modelsDir) {
    const modelsDirArg = getCliFlagValue(args, "--models-dir");
    if (modelsDirArg && normalizePathForCompare(modelsDirArg) !== normalizePathForCompare(scope.modelsDir)) {
      return false;
    }
  }

  if (scope.host) {
    const hostArg = getCliFlagValue(args, "--host");
    if (hostArg && hostArg.trim() !== scope.host.trim()) {
      return false;
    }
  }

  return true;
}

/** Parsing output JSON (PowerShell Get-CimInstance) o testuale (`ps`) dei processi router/orchestratore. */
export function parseProcessListPayload(
  stdout: string,
  allowedNames: readonly string[] = ["llama-server"],
): RouterProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      const out: RouterProcessInfo[] = [];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const rawPid = rec.ProcessId ?? rec.pid;
        const pid = typeof rawPid === "number" ? rawPid : Number.parseInt(String(rawPid ?? ""), 10);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const rawParent = rec.ParentProcessId ?? rec.parentPid;
        const parentPid =
          typeof rawParent === "number"
            ? rawParent
            : rawParent !== undefined
              ? Number.parseInt(String(rawParent), 10)
              : undefined;
        out.push({
          pid,
          ...(Number.isInteger(parentPid) ? { parentPid } : {}),
          executablePath:
            typeof (rec.ExecutablePath ?? rec.executablePath) === "string"
              ? String(rec.ExecutablePath ?? rec.executablePath)
              : undefined,
          commandLine:
            typeof (rec.CommandLine ?? rec.commandLine) === "string"
              ? String(rec.CommandLine ?? rec.commandLine)
              : undefined,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  const out: RouterProcessInfo[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const parentPid = Number.parseInt(match[2], 10);
    const commandLine = match[3].trim();
    const firstToken = tokenizeCommandLine(commandLine)[0] ?? "";
    const firstLower = firstToken.toLowerCase();
    if (!allowedNames.some((name) => firstLower.includes(name))) continue;
    out.push({
      pid,
      parentPid,
      executablePath: firstToken,
      commandLine,
    });
  }
  return out;
}

async function listProcessesByWindowsImage(
  imageName: string,
  unixNames: readonly string[],
  exec: ExecFn,
  platform: NodeJS.Platform = process.platform,
): Promise<RouterProcessInfo[]> {
  const isWin = platform === "win32";
  const cmd = isWin ? "powershell" : "ps";
  const args = isWin
    ? [
        "-NoProfile",
        "-Command",
        `$p = @(Get-CimInstance Win32_Process -Filter 'Name=''${imageName}''' -ErrorAction Stop | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine); ConvertTo-Json -InputObject $p -Compress`,
      ]
    : ["-eo", "pid=,ppid=,args="];
  const res = await exec(cmd, args, { timeoutMs: 15_000 });
  if (res.code !== 0) return [];
  return parseProcessListPayload(res.stdout, unixNames);
}

export async function listLlamaServerProcesses(
  exec: ExecFn,
  platform: NodeJS.Platform = process.platform,
): Promise<RouterProcessInfo[]> {
  return listProcessesByWindowsImage("llama-server.exe", ["llama-server"], exec, platform);
}

export async function listLlamaSwapProcesses(
  exec: ExecFn,
  platform: NodeJS.Platform = process.platform,
): Promise<RouterProcessInfo[]> {
  return listProcessesByWindowsImage(
    "llama-swap.exe",
    ["llama-swap", "llama-server"],
    exec,
    platform,
  );
}

export function findManagedRouterProcesses(
  processes: RouterProcessInfo[],
  scope: ManagedRouterScope = {},
): RouterProcessInfo[] {
  return processes.filter((proc) => isManagedRouterProcess(proc, scope));
}

function collectDescendantPids(allProcs: RouterProcessInfo[], rootPids: number[]): number[] {
  const seen = new Set<number>(rootPids);
  const queue = [...rootPids];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const proc of allProcs) {
      if (proc.parentPid === parent && !seen.has(proc.pid)) {
        seen.add(proc.pid);
        queue.push(proc.pid);
      }
    }
  }
  return [...seen];
}

async function stopMatchedRouterProcesses(
  allProcs: RouterProcessInfo[],
  managedRoots: RouterProcessInfo[],
  exec: ExecFn,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (managedRoots.length === 0) {
    return false;
  }
  const rootPids = managedRoots.map((p) => p.pid);
  if (platform === "win32") {
    const pidArgs = rootPids.flatMap((pid) => ["/PID", String(pid)]);
    const res = await exec("taskkill", ["/F", "/T", ...pidArgs]);
    return res.code === 0;
  }
  const pidsToKill = collectDescendantPids(allProcs, rootPids);
  const res = await exec("kill", ["-TERM", ...pidsToKill.map(String)]);
  return res.code === 0;
}

/**
 * Termina in modo scoped esclusivamente i processi Router / llama-swap gestiti
 * (verificati per ExecutablePath e argomenti di binding/configurazione). Non tocca
 * mai server Direct-mode o istanze utente estranee su altre porte/directory.
 */
export async function stopServer(options: StopServerOptions): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const orchestrator = options.orchestrator ?? DEFAULT_ORCHESTRATOR_KIND;
  try {
    if (orchestrator === "llama-swap") {
      const allProcs = await listLlamaSwapProcesses(options.exec, platform);
      const managedRoots = findManagedLlamaSwapProcesses(allProcs, {
        llamaSwapExe: options.llamaSwapExe,
        configPath: options.llamaSwapConfigPath,
        port: options.port,
        host: options.host,
      });
      return await stopMatchedRouterProcesses(allProcs, managedRoots, options.exec, platform);
    }
    const allProcs = await listLlamaServerProcesses(options.exec, platform);
    const managedRoots = findManagedRouterProcesses(allProcs, options);
    return await stopMatchedRouterProcesses(allProcs, managedRoots, options.exec, platform);
  } catch {
    return false;
  }
}

/**
 * Recupera l'elenco dei model ID correntemente serviti dall'endpoint /v1/models del router.
 */
export async function getLoadedModels(
  options: ServerProbeOptions,
): Promise<string[]> {
  const host = formatHttpHost(options.host ?? ROUTER_HOST);
  const port = options.port ?? ROUTER_PORT;
  try {
    const res = await fetchWithTimeout(
      options.fetch,
      `http://${host}:${port}/v1/models`,
      options.timeoutMs ?? 1_500,
    );
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as
        | { data?: Array<{ id?: string }> }
        | null;
      if (body && Array.isArray(body.data)) {
        return body.data.map((m) => m.id ?? "").filter(Boolean);
      }
    }
  } catch {
    /* router non risponde o errore di rete */
  }
  return [];
}

const COMPACT_SMALL_MODEL_MAX_GB = 6.0;
const HEAVY_MODEL_THRESHOLD_GB = 13.5;

export interface UnloadConflictingOptions {
  fetch: FetchFn;
  targetModelId: string;
  host?: string;
  port?: number;
  ini?: ModelsIni;
  timeoutMs?: number;
}

/**
 * In router `llama-server` mode (`--models-max >= 2`), unloads any already-loaded
 * model that would cause dual-HTP0 FastRPC/VTCM contention or dual-heavy RAM
 * saturation alongside `targetModelId`, while preserving a compact non-HTP
 * (`GPUOpenCL`) `small_model` co-resident with a heavy/HTP0 main model.
 */
export async function unloadConflictingRouterModels(
  options: UnloadConflictingOptions,
): Promise<string[]> {
  const host = formatHttpHost(options.host ?? ROUTER_HOST);
  const port = options.port ?? ROUTER_PORT;
  const baseUrl = `http://${host}:${port}`;
  const probeTimeout = options.timeoutMs ?? 1_500;

  let items: Array<{
    id?: string;
    status?: { value?: string; args?: unknown };
  }> = [];
  try {
    const res = await fetchWithTimeout(options.fetch, `${baseUrl}/models`, probeTimeout);
    if (!res.ok) return [];
    const body = (await res.json().catch(() => null)) as
      | { data?: Array<{ id?: string; status?: { value?: string; args?: unknown } }> }
      | null;
    if (!body || !Array.isArray(body.data)) return [];
    items = body.data;
  } catch {
    return [];
  }

  const activeOthers = items.filter(
    (item) =>
      typeof item.id === "string" &&
      item.id.length > 0 &&
      item.id !== options.targetModelId &&
      (item.status?.value === "loaded" || item.status?.value === "loading"),
  );
  if (activeOthers.length === 0) return [];

  const byId = new Map(items.filter((m) => m.id).map((m) => [m.id!, m]));
  const deviceOf = (modelId: string): string => {
    const entry = byId.get(modelId);
    const args = Array.isArray(entry?.status?.args)
      ? entry!.status!.args!.map((a) => String(a))
      : undefined;
    const fromArgs = args
      ? (getCliFlagValue(args, "--device") ?? getCliFlagValue(args, "-dev"))
      : undefined;
    return fromArgs ?? options.ini?.models[modelId]?.device ?? "";
  };

  const targetDevice = deviceOf(options.targetModelId);
  const targetUsesHtp = usesHtpDevice(targetDevice);
  const targetSizeGb = estimateSizeGbFromId(options.targetModelId);
  const targetIsHeavy = targetSizeGb > HEAVY_MODEL_THRESHOLD_GB;

  const unloaded: string[] = [];
  for (const other of activeOthers) {
    const otherId = other.id!;
    const otherDevice = deviceOf(otherId);
    const otherUsesHtp = usesHtpDevice(otherDevice);
    const otherSizeGb = estimateSizeGbFromId(otherId);
    const otherIsHeavy = otherSizeGb > HEAVY_MODEL_THRESHOLD_GB;

    const conflicts =
      (targetUsesHtp && otherUsesHtp) ||
      (targetIsHeavy && otherIsHeavy) ||
      (targetIsHeavy && otherSizeGb > COMPACT_SMALL_MODEL_MAX_GB) ||
      (otherIsHeavy && targetSizeGb > COMPACT_SMALL_MODEL_MAX_GB);
    if (!conflicts) continue;

    try {
      const unloadRes = await fetchWithTimeout(
        options.fetch,
        `${baseUrl}/models/unload`,
        Math.max(probeTimeout, 5_000),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: otherId }),
        },
      );
      if (unloadRes.ok) {
        unloaded.push(otherId);
      }
    } catch {
      /* best-effort: non blocca la chiamata chat se /models/unload fallisce */
    }
  }
  return unloaded;
}

export interface ReloadIfStaleOptions extends EnsureServerOptions {
  exec: ExecFn;
  readFile?: ReadFileFn;
  sleep?: SleepFn;
  platform?: NodeJS.Platform;
  forceRestart?: boolean;
}

export interface ReloadIfStaleResult {
  reloaded: boolean;
  watchConfigReload?: boolean;
  reason: string;
  missingModels: string[];
  staleModels?: string[];
}

export interface RestartServerOptions extends EnsureServerOptions {
  exec: ExecFn;
  sleep?: SleepFn;
  now?: NowFn;
  platform?: NodeJS.Platform;
}

export interface RestartServerResult {
  restarted: boolean;
  stopped: boolean;
  started: boolean;
  pid?: number;
  reason: string;
  health: HealthResult;
  loadedModels: string[];
}

/**
 * Riavvia in modo deterministico il router (llama-server o llama-swap):
 * stop scoped -> breve pausa -> avvio -> attesa /health -> lettura /v1/models.
 */
export async function restartServer(
  options: RestartServerOptions,
): Promise<RestartServerResult> {
  const stopped = await stopServer({
    exec: options.exec,
    orchestrator: options.orchestrator,
    serverExe: options.serverExe,
    iniPath: options.iniPath,
    modelsDir: options.modelsDir,
    llamaSwapExe: options.llamaSwapExe,
    llamaSwapConfigPath: options.llamaSwapConfigPath,
    port: options.port,
    host: options.host,
    platform: options.platform,
  });
  if (options.sleep) {
    await options.sleep(500);
  }
  const startRes = await ensureServer(options);
  const host = formatHttpHost(options.host ?? ROUTER_HOST);
  const port = options.port ?? ROUTER_PORT;
  const health = await waitForHealth({
    url: `http://${host}:${port}/health`,
    fetch: options.fetch,
    sleep: options.sleep,
    now: options.now,
  }).catch(() => ({ ready: false, attempts: 0, latencyMs: 0 }));
  const loadedModels = health.ready ? await getLoadedModels(options) : [];
  return {
    restarted: startRes.started,
    stopped,
    started: startRes.started,
    ...(startRes.pid !== undefined ? { pid: startRes.pid } : {}),
    reason: startRes.reason,
    health,
    loadedModels,
  };
}

async function restartAndSummarizeReload(
  options: ReloadIfStaleOptions,
  runningProcs: RouterProcessInfo[],
  managed: RouterProcessInfo[],
  label: string,
  missingModels: string[],
  staleModels: string[],
): Promise<ReloadIfStaleResult> {
  await stopMatchedRouterProcesses(
    runningProcs,
    managed,
    options.exec,
    options.platform ?? process.platform,
  ).catch(() => false);
  if (options.sleep) {
    await options.sleep(500);
  }
  await ensureServer(options);
  const parts: string[] = [];
  if (missingModels.length > 0) parts.push(`${missingModels.length} mancanti (${missingModels.join(", ")})`);
  if (staleModels.length > 0) parts.push(`${staleModels.length} rimossi (${staleModels.join(", ")})`);
  return {
    reloaded: true,
    reason:
      parts.length > 0
        ? `${label} riavviato per riallineare modelli: ${parts.join("; ")}`
        : `${label} riavviato per riallineare configurazione`,
    missingModels,
    staleModels,
  };
}

async function readConfiguredModelIds(
  options: ReloadIfStaleOptions,
  orchestrator: OrchestratorKind,
): Promise<{ ok: boolean; ids: string[]; errorReason?: string }> {
  if (!options.readFile) {
    return { ok: true, ids: [] };
  }
  if (orchestrator === "llama-swap" && options.llamaSwapConfigPath) {
    try {
      const yamlText = await options.readFile(options.llamaSwapConfigPath);
      return { ok: true, ids: extractModelIdsFromLlamaSwapYaml(yamlText) };
    } catch {
      return { ok: false, ids: [], errorReason: "Impossibile leggere llamaSwapConfigPath" };
    }
  }
  try {
    const iniText = await options.readFile(options.iniPath);
    return { ok: true, ids: Object.keys(parseModelsIni(iniText).models) };
  } catch {
    return { ok: false, ids: [], errorReason: "Impossibile leggere iniPath" };
  }
}

/**
 * Verifica se il router attivo e' disallineato rispetto ai modelli configurati
 * (in hexagon-models.ini o llama-swap.yaml).
 * - Per `llama-server`: se rileva differenze su un Router gestito, arresta e riavvia.
 * - Per `llama-swap`: se il processo gestito e' attivo con `--watch-config` (e `forceRestart`
 *   non e' richiesto), sfrutta l'hot-reload YAML senza riavviare inutilmente il proxy;
 *   altrimenti esegue il riavvio scoped pulito.
 */
export async function reloadServerIfStale(
  options: ReloadIfStaleOptions,
): Promise<ReloadIfStaleResult> {
  const orchestrator = options.orchestrator ?? DEFAULT_ORCHESTRATOR_KIND;
  const probe = await probeRouter(options);
  if (!probe.listening || !probe.identified) {
    const startRes = await ensureServer(options);
    return {
      reloaded: startRes.started,
      reason: startRes.reason,
      missingModels: [],
      staleModels: [],
    };
  }

  const configured = await readConfiguredModelIds(options, orchestrator);
  if (!configured.ok) {
    return {
      reloaded: false,
      reason: configured.errorReason!,
      missingModels: [],
      staleModels: [],
    };
  }
  const configuredModels = configured.ids;
  if (configuredModels.length === 0) {
    return {
      reloaded: false,
      reason:
        orchestrator === "llama-swap"
          ? "Nessun modello configurato in llama-swap.yaml"
          : "Nessun modello configurato nell'INI",
      missingModels: [],
      staleModels: [],
    };
  }

  const loadedModels = await getLoadedModels(options);
  const loadedSet = new Set(loadedModels);
  const configuredSet = new Set(configuredModels);
  const missingModels = configuredModels.filter((id) => !loadedSet.has(id));
  const staleModels = loadedModels.filter((id) => !configuredSet.has(id));

  if (missingModels.length === 0 && staleModels.length === 0 && !options.forceRestart) {
    return {
      reloaded: false,
      reason:
        orchestrator === "llama-swap"
          ? "Tutti i modelli configurati sono già allineati su llama-swap"
          : "Tutti i modelli configurati sono già allineati sul router",
      missingModels: [],
      staleModels: [],
    };
  }

  if (orchestrator === "llama-swap") {
    const runningProcs = await listLlamaSwapProcesses(
      options.exec,
      options.platform,
    ).catch(() => []);
    const managed = findManagedLlamaSwapProcesses(runningProcs, {
      llamaSwapExe: options.llamaSwapExe,
      configPath: options.llamaSwapConfigPath,
      port: options.port,
      host: options.host,
    });
    if (managed.length === 0) {
      return {
        reloaded: false,
        reason:
          "Server attivo sulla porta router non riconosciuto come llama-swap gestito " +
          "(ExecutablePath o argomenti non verificati): nessun riavvio eseguito",
        missingModels,
        staleModels,
      };
    }

    const watchConfigActive = managed.every((proc) =>
      hasCliFlag(tokenizeCommandLine(proc.commandLine ?? "").slice(1), "--watch-config"),
    );
    if (watchConfigActive && !options.forceRestart) {
      return {
        reloaded: false,
        watchConfigReload: true,
        reason:
          "llama-swap attivo con --watch-config: configurazione YAML aggiornata senza riavvio del proxy",
        missingModels,
        staleModels,
      };
    }

    return restartAndSummarizeReload(
      options,
      runningProcs,
      managed,
      "llama-swap",
      missingModels,
      staleModels,
    );
  }

  const scope: ManagedRouterScope = {
    serverExe: options.serverExe,
    iniPath: options.iniPath,
    modelsDir: options.modelsDir,
    port: options.port,
    host: options.host,
  };
  const runningProcs = await listLlamaServerProcesses(
    options.exec,
    options.platform,
  ).catch(() => []);
  const managed = findManagedRouterProcesses(runningProcs, scope);
  if (managed.length === 0) {
    return {
      reloaded: false,
      reason:
        "Server attivo sulla porta router non riconosciuto come Router gestito " +
        "(ExecutablePath o argomenti non verificati): nessun riavvio eseguito",
      missingModels,
      staleModels,
    };
  }

  return restartAndSummarizeReload(
    options,
    runningProcs,
    managed,
    "llama-server",
    missingModels,
    staleModels,
  );
}

/**
 * Estrae un payload JSON da stdout che puo' contenere diagnostica PowerShell
 * prima/dopo il JSON (ConvertTo-Json non compresso e' multi-riga).
 */
export function parseJsonPayload(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("output vuoto");
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    }
    throw new Error("payload JSON non trovato");
  }
}

export interface EnsureIniOptions {
  iniPath: string;
  workspaceDir: string;
  modelsDir?: string;
  exec: ExecFn;
  exists: ExistsFn;
  writeFile: WriteFileFn;
  readFile?: ReadFileFn;
  listDir?: ListDirFn;
  isDirectory?: IsDirFn;
  mkdir?: MkdirFn;
  parseGguf?: ParseGgufFn;
  inspectScript?: string;
  skipInspection?: boolean;
  registryPath?: string;
  registry?: ModelsRegistry;
  tuning?: RuntimeTuningConfig;
  smallModel?: string;
  configDir?: string;
}

export interface EnsureIniResult {
  generated: boolean;
  modelCount: number;
}

/**
 * Zero-setup INI: se hexagon-models.ini manca, lo genera interamente in TypeScript
 * tramite scanModels + calculateOptimalConfig (allineato 1:1 a Get-HexagonOptimalConfig),
 * senza dipendere da launch-hexagon.ps1.
 */
export async function ensureModelsIni(
  options: EnsureIniOptions,
): Promise<EnsureIniResult> {
  if (await options.exists(options.iniPath)) {
    return { generated: false, modelCount: 0 };
  }
  const modelsDir = options.modelsDir ?? defaultPaths(options.workspaceDir).modelsDir;
  const listDir = options.listDir ?? nodeListDir;
  const mkdir: MkdirFn =
    options.mkdir ??
    (options.writeFile !== nodeWriteFile
      ? async () => {}
      : (dirPath) => {
          mkdirSync(dirPath, { recursive: true });
        });

  const generated = await generateModelsIni({
    modelsDir,
    deps: {
      listDir,
      exists: options.exists,
      exec: options.exec,
      isDirectory: options.isDirectory,
      readFile: options.readFile,
      parseGguf: options.parseGguf,
    },
    inspectScript: options.inspectScript,
    skipInspection: options.skipInspection,
    registryPath: options.registryPath,
    registry: options.registry,
    tuning: options.tuning,
    smallModel: options.smallModel,
    workspaceDir: options.workspaceDir,
    configDir: options.configDir,
  });

  const targetDir = dirname(options.iniPath);
  if (!(await options.exists(targetDir))) {
    await mkdir(targetDir);
  }
  await options.writeFile(options.iniPath, generated.iniContent);
  return { generated: true, modelCount: generated.modelCount };
}

export interface HexagonPaths {
  workspaceDir: string;
  binPath: string;
  geniexDir: string;
  geniexExe: string;
  serverExe: string;
  modelsDir: string;
  iniPath: string;
  llamaSwapConfigPath: string;
}

/** Percorsi standard dello stack Hexagon su Windows ARM64. */
export function defaultPaths(
  workspaceDir?: string,
  home: string = homedir(),
  localAppData: string = process.env.LOCALAPPDATA || join(home, "AppData", "Local"),
  exists?: (path: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): HexagonPaths {
  const ws = workspaceDir && workspaceDir.length > 0 ? workspaceDir : process.cwd();
  const binPath = join(home, "llama-cpp", "llama-bin-win-cpu-arm64");
  const geniexDir = join(localAppData, "GenieX CLI");
  const envModelsDir = env?.HEXAGON_MODELS_DIR?.trim();
  return {
    workspaceDir: ws,
    binPath,
    geniexDir,
    geniexExe: join(geniexDir, "geniex.exe"),
    serverExe: join(binPath, "llama-server.exe"),
    modelsDir: envModelsDir || join(home, ".cache", "geniex", "models"),
    iniPath: resolveIniPath({ workspaceDir: ws, localAppData, exists }),
    llamaSwapConfigPath: resolveLlamaSwapConfigPath({ workspaceDir: ws, localAppData, exists }),
  };
}
