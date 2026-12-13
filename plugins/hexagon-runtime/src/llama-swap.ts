/**
 * llama-swap.ts — Generazione YAML deterministica e gestione orchestratore llama-swap.
 *
 * Fornisce un'alternativa opzionale a `llama-server --models-preset` per scenari
 * multi-modello intensivi su memoria unificata (48 GB), con gruppi di esclusione
 * mutua (>13.5 GB), convivenza persistente dello small_model e unload per TTL.
 */
import { existsSync, mkdirSync } from "node:fs";
import { stat as fsStat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { selectBestModels } from "./config.js";
import { applySmallModelGpuRouting, scanModels, type DiscoveredModel, type ScanDeps } from "./discovery.js";
import { nodeListDir, nodeWriteFile } from "./os.js";
import {
  buildDirectArgs,
  defaultPaths,
  parseModelsIni,
  tokenizeCommandLine,
  type RouterProcessInfo,
} from "./process.js";
import { defaultRegistryPath, loadRegistry, type ModelsRegistry } from "./qualify.js";
import { getHardwarePolicy, resolveRuntimeTuningConfig, type RuntimeTuningConfig } from "./tuning.js";
import {
  DEFAULT_ORCHESTRATOR_KIND,
  ORCHESTRATOR_KINDS,
  ROUTER_HOST,
  ROUTER_PORT,
  type ExecFn,
  type ExistsFn,
  type IsDirFn,
  type ListDirFn,
  type MkdirFn,
  type OrchestratorKind,
  type ParseGgufFn,
  type ReadFileFn,
  type WriteFileFn,
} from "./types.js";
import {
  estimateSizeGbFromId,
  formatHttpHost,
  getCliFlagValue,
  isLoopbackUrl,
  normalizeModelRefId,
  normalizePathForCompare,
  readKiloConfigChain,
  resolveScopedValue,
  usesHtpDevice,
} from "./utils.js";

export { DEFAULT_ORCHESTRATOR_KIND, ORCHESTRATOR_KINDS, type OrchestratorKind };

export const DEFAULT_LLAMA_SWAP_HEALTH_CHECK_TIMEOUT = 60;
export const DEFAULT_LLAMA_SWAP_TTL = 300;
export const DEFAULT_HEAVY_MODEL_THRESHOLD_GB = 13.5;
export const DEFAULT_LLAMA_SWAP_CONFIG_NAME = "llama-swap.yaml";

export interface LlamaSwapGroupConfig {
  swap?: boolean;
  exclusive?: boolean;
  persistent?: boolean;
  members: string[];
}

export interface LlamaSwapConfigOptions {
  /** Directory runtime contenente le DLL Hexagon (ADSP_LIBRARY_PATH). */
  runtimeDir?: string;
  /** Percorso dell'eseguibile llama-server (default: <runtimeDir>/llama-server.exe). */
  serverExe?: string;
  /** Timeout health check per il warm-up HTP in secondi (default: 60). */
  healthCheckTimeout?: number;
  /** TTL inattivita' in secondi prima dell'unload (default: 300; 0 disabilita). */
  ttl?: number;
  /** TTL dedicato opzionale per lo small_model (default: eredita ttl). */
  smallModelTtl?: number;
  /** Soglia in GB oltre cui i modelli entrano nel gruppo esclusivo (default: 13.5). */
  heavyThresholdGb?: number;
  /** Modello leggero da mantenere persistente/convivente in gruppo separato. */
  smallModel?: string;
  /** Override esplicito gruppi o false per omettere la sezione groups. */
  groups?: Record<string, LlamaSwapGroupConfig> | false;
  /** Alias espliciti per model ID. */
  aliases?: Record<string, string[]>;
  /** Se true (default), aggiunge alias non conflittuali (fileName e hexagon/<id>). */
  includeDefaultAliases?: boolean;
  /** Globali INI [*] propagati a buildDirectArgs. */
  globals?: Record<string, string>;
  /** Override tuning runtime (threads, batch, loadMode, cacheRam, opbatch, vtcm). */
  tuning?: RuntimeTuningConfig;
  /** Ambiente usato per risolvere eventuali HEXAGON_* (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Piattaforma target per il quoting `cmd:` (default: process.platform). */
  platform?: NodeJS.Platform;
}

export interface LlamaSwapArgsOptions {
  configPath: string;
  host?: string;
  port?: number;
  watchConfig?: boolean;
}

export interface ManagedLlamaSwapScope {
  llamaSwapExe?: string;
  configPath?: string;
  port?: number;
  host?: string;
}

export interface ResolveLlamaSwapOptions {
  llamaSwapExe?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  exists: ExistsFn;
  exec?: ExecFn;
}

export interface ResolvedLlamaSwapExecutable {
  found: boolean;
  exePath: string;
  source?: "option" | "env" | "path";
  reason?: string;
}

export interface ResolveLlamaSwapConfigPathOptions {
  workspaceDir?: string;
  localAppData?: string;
  exists?: (path: string) => boolean;
}

/** Valida e normalizza il tipo di orchestratore locale (`llama-server` | `llama-swap`). */
export function parseOrchestratorKind(
  raw: string,
  sourceLabel?: string,
): OrchestratorKind {
  const normalized = raw.trim().toLowerCase();
  if ((ORCHESTRATOR_KINDS as readonly string[]).includes(normalized)) {
    return normalized as OrchestratorKind;
  }
  const suffix = sourceLabel ? ` (${sourceLabel})` : "";
  throw new Error(
    `Orchestratore non valido '${raw}'${suffix}: valori supportati: ${ORCHESTRATOR_KINDS.join(", ")}.`,
  );
}

/**
 * Risolve l'orchestratore attivo con precedenza:
 * opzione esplicita/CLI > `HEXAGON_ORCHESTRATOR` > config workspace (`provider.hexagon.options.orchestrator`) > config globale > `"llama-server"`.
 */
export function resolveOrchestratorConfig(options: {
  orchestrator?: string;
  env?: NodeJS.ProcessEnv;
  workspaceOptions?: Record<string, unknown>;
  globalOptions?: Record<string, unknown>;
} = {}): OrchestratorKind {
  return (
    resolveScopedValue(
      {
        option: options.orchestrator,
        env: (options.env ?? process.env).HEXAGON_ORCHESTRATOR,
        workspace: options.workspaceOptions?.orchestrator,
        global: options.globalOptions?.orchestrator,
      },
      { option: "opzione/--orchestrator", env: "HEXAGON_ORCHESTRATOR" },
      parseOrchestratorKind,
    ).value ?? DEFAULT_ORCHESTRATOR_KIND
  );
}

/**
 * Risoluzione gerarchica di `llama-swap.yaml`:
 * 1. Override nel workspace: `<workspaceDir>/llama-swap.yaml` se esistente
 * 2. Override utente: `%LOCALAPPDATA%/Hexagon/llama-swap.yaml`
 * 3. Fallback su `%LOCALAPPDATA%/Hexagon/llama-swap.yaml` (o workspace se LOCALAPPDATA assente)
 */
export function resolveLlamaSwapConfigPath(
  options: ResolveLlamaSwapConfigPathOptions = {},
): string {
  const exists = options.exists ?? existsSync;
  if (options.workspaceDir) {
    const wsCfg = join(options.workspaceDir, DEFAULT_LLAMA_SWAP_CONFIG_NAME);
    if (exists(wsCfg)) return wsCfg;
  }
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (localAppData) {
    return join(localAppData, "Hexagon", DEFAULT_LLAMA_SWAP_CONFIG_NAME);
  }
  if (options.workspaceDir) {
    return join(options.workspaceDir, DEFAULT_LLAMA_SWAP_CONFIG_NAME);
  }
  return join(homedir(), "AppData", "Local", "Hexagon", DEFAULT_LLAMA_SWAP_CONFIG_NAME);
}

/** Formattta un host per `--listen` gestendo IPv6 con parentesi quadre. */
export const formatListenHost = formatHttpHost;

/** Verifica rigorosamente che l'endpoint di ascolto punti solo a loopback. */
export function assertLlamaSwapLoopback(host: string, port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Porta non valida per llama-swap: ${String(port)} (atteso intero 1..65535).`);
  }
  const url = `http://${formatListenHost(host)}:${port}/v1`;
  if (!isLoopbackUrl(url)) {
    throw new Error(
      `Binding non loopback rifiutato per llama-swap: ${host}:${port} (consentiti solo 127.0.0.1, localhost, ::1).`,
    );
  }
}

/**
 * Costruisce gli argomenti CLI sicuri per `llama-swap`, imponendo il binding
 * rigoroso su loopback (`--listen 127.0.0.1:<port> --config <path> --watch-config`).
 */
export function buildLlamaSwapArgs(options: LlamaSwapArgsOptions): string[] {
  const host = (options.host ?? ROUTER_HOST).trim();
  const port = options.port ?? ROUTER_PORT;
  assertLlamaSwapLoopback(host, port);

  const args = [
    "--listen",
    `${formatListenHost(host)}:${port}`,
    "--config",
    options.configPath,
  ];
  if (options.watchConfig !== false) {
    args.push("--watch-config");
  }
  return args;
}

/**
 * Risolve il binario `llama-swap` esclusivamente da opzione esplicita,
 * `HEXAGON_LLAMA_SWAP_EXE` o `PATH` (nessun download automatico non verificato).
 */
export async function resolveLlamaSwapExecutable(
  options: ResolveLlamaSwapOptions,
): Promise<ResolvedLlamaSwapExecutable> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isWin = platform === "win32";

  const explicitExe = options.llamaSwapExe?.trim();
  if (explicitExe) {
    if (await options.exists(explicitExe)) {
      return { found: true, exePath: explicitExe, source: "option" };
    }
    return {
      found: false,
      exePath: explicitExe,
      reason:
        `Binario llama-swap non trovato in '${explicitExe}'. ` +
        "Verificare il percorso configurato o impostare HEXAGON_LLAMA_SWAP_EXE / PATH " +
        "(nessun download automatico consentito).",
    };
  }

  const envExe = env.HEXAGON_LLAMA_SWAP_EXE?.trim();
  if (envExe) {
    if (await options.exists(envExe)) {
      return { found: true, exePath: envExe, source: "env" };
    }
    return {
      found: false,
      exePath: envExe,
      reason:
        `Binario llama-swap non trovato al percorso HEXAGON_LLAMA_SWAP_EXE='${envExe}'. ` +
        "Verificare il file o installare llama-swap manualmente nel PATH (nessun download automatico consentito).",
    };
  }

  const exeNames = isWin ? ["llama-swap.exe"] : ["llama-swap"];
  const delimiter = isWin ? ";" : ":";
  const rawPath = env.PATH ?? env.Path ?? "";
  for (const dirEntry of rawPath.split(delimiter)) {
    const dir = dirEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const exeName of exeNames) {
      const candidate = join(dir, exeName);
      if (await options.exists(candidate)) {
        return { found: true, exePath: candidate, source: "path" };
      }
    }
  }

  if (options.exec) {
    const lookupCmd = isWin ? "where.exe" : "which";
    try {
      const res = await options.exec(lookupCmd, [exeNames[0]], { timeoutMs: 5_000 });
      const firstMatch = res.code === 0 ? res.stdout.trim().split(/\r?\n/)[0]?.trim() : "";
      if (firstMatch && (await options.exists(firstMatch))) {
        return { found: true, exePath: firstMatch, source: "path" };
      }
    } catch {
      /* comando lookup non disponibile o binario assente nel PATH */
    }
  }

  return {
    found: false,
    exePath: exeNames[0],
    reason:
      "Binario llama-swap non trovato nel PATH ne' in HEXAGON_LLAMA_SWAP_EXE " +
      "(nessun download automatico consentito). Installare llama-swap manualmente " +
      "e impostare HEXAGON_LLAMA_SWAP_EXE oppure aggiungerlo al PATH.",
  };
}

function parseListenEndpoint(rawListen: string): { host: string; port: string } | null {
  const trimmed = rawListen.trim();
  const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (ipv6Match) {
    return { host: ipv6Match[1].trim(), port: ipv6Match[2] };
  }
  const ipv4Match = /^([^:]*):(\d+)$/.exec(trimmed);
  if (ipv4Match) {
    return { host: ipv4Match[1].trim(), port: ipv4Match[2] };
  }
  return null;
}

/**
 * Verifica rigorosa che un processo `llama-swap` corrisponda all'istanza gestita:
 * - `ExecutablePath` (`llama-swap.exe` / `llama-swap`, o allineato a `scope.llamaSwapExe`);
 * - `--config` presente e allineato a `scope.configPath` (se fornito);
 * - `--listen` presente e allineato a host + porta dello scope.
 */
export function isManagedLlamaSwapProcess(
  proc: RouterProcessInfo,
  scope: ManagedLlamaSwapScope = {},
): boolean {
  if (!Number.isInteger(proc.pid) || proc.pid <= 0) return false;
  if (!proc.commandLine || !proc.commandLine.trim()) return false;

  const tokens = tokenizeCommandLine(proc.commandLine);
  if (tokens.length === 0) return false;

  const exeCandidate = proc.executablePath?.trim() || "";
  if (scope.llamaSwapExe) {
    if (!exeCandidate) return false;
    if (normalizePathForCompare(exeCandidate) !== normalizePathForCompare(scope.llamaSwapExe)) {
      return false;
    }
  } else {
    const exeName = normalizePathForCompare(exeCandidate || tokens[0]).split("/").pop() ?? "";
    if (exeName !== "llama-swap.exe" && exeName !== "llama-swap") {
      return false;
    }
  }

  const args = tokens.slice(1);
  const configArg = getCliFlagValue(args, "--config");
  if (!configArg) return false;
  if (scope.configPath && normalizePathForCompare(configArg) !== normalizePathForCompare(scope.configPath)) {
    return false;
  }

  const listenArg = getCliFlagValue(args, "--listen");
  if (!listenArg) return false;
  const parsedListen = parseListenEndpoint(listenArg);
  if (!parsedListen) return false;

  const expectedPort = String(scope.port ?? ROUTER_PORT);
  if (parsedListen.port !== expectedPort) {
    return false;
  }

  const expectedHost = (scope.host ?? ROUTER_HOST).trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (parsedListen.host.toLowerCase() !== expectedHost) {
    return false;
  }

  return true;
}

export function findManagedLlamaSwapProcesses(
  processes: RouterProcessInfo[],
  scope: ManagedLlamaSwapScope = {},
): RouterProcessInfo[] {
  return processes.filter((proc) => isManagedLlamaSwapProcess(proc, scope));
}

const YAML_RESERVED_BARE = new Set([
  "true",
  "false",
  "null",
  "yes",
  "no",
  "on",
  "off",
  "y",
  "n",
]);

/** Serializza una stringa come scalare YAML double-quoted sicuro per backslash/spazi/escape. */
export function escapeYamlString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const code = ch.charCodeAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\0") out += "\\0";
    else if (code < 0x20 || code === 0x7f) {
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

function formatYamlKey(key: string): string {
  if (
    /^[A-Za-z0-9._-]+$/.test(key) &&
    !YAML_RESERVED_BARE.has(key.toLowerCase()) &&
    !/^-?\d+(?:\.\d+)?$/.test(key)
  ) {
    return key;
  }
  return escapeYamlString(key);
}

/**
 * Quota un argomento per la stringa `cmd:` di `llama-swap`:
 * lascia invariato `${PORT}`, mantiene leggibili flag/numeri semplici e applica
 * le regole `CommandLineToArgvW` su Windows (backslash letterale salvo prima di `"`
 * o alla fine della stringa quotata) oppure l'escaping shlex POSIX altrove.
 */
export function quoteShellCommandArg(
  arg: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (arg === "${PORT}") return "${PORT}";
  if (arg === "") return '""';
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) {
    return arg;
  }
  if (platform !== "win32") {
    let out = '"';
    for (let i = 0; i < arg.length; i++) {
      const ch = arg[i];
      out += ch === "\\" || ch === '"' ? `\\${ch}` : ch;
    }
    out += '"';
    return out;
  }
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += `${"\\".repeat(backslashes * 2 + 1)}"`;
      backslashes = 0;
    } else {
      out += `${"\\".repeat(backslashes)}${ch}`;
      backslashes = 0;
    }
  }
  out += `${"\\".repeat(backslashes * 2)}"`;
  return out;
}

function isCompactCoResidentSmall(model: DiscoveredModel): boolean {
  if (usesHtpDevice(model.device)) return false;
  const compactMax = getHardwarePolicy().memoryBandsGb.denseCompactMax;
  const estGb = model.sizeGb > 0 ? model.sizeGb : estimateSizeGbFromId(model.id);
  return estGb <= compactMax;
}

function resolveGroupsForModels(
  validModels: DiscoveredModel[],
  options: LlamaSwapConfigOptions,
): Record<string, LlamaSwapGroupConfig> | undefined {
  if (options.groups === false) return undefined;
  if (options.groups) {
    return Object.keys(options.groups).length > 0 ? options.groups : undefined;
  }

  const threshold = options.heavyThresholdGb ?? DEFAULT_HEAVY_MODEL_THRESHOLD_GB;
  const validById = new Map(validModels.map((m) => [m.id, m]));
  const rawSmall = normalizeModelRefId(options.smallModel);
  const candidateSmall = rawSmall && rawSmall !== "default" ? validById.get(rawSmall) : undefined;
  const smallId =
    candidateSmall && isCompactCoResidentSmall(candidateSmall) ? candidateSmall.id : undefined;

  const heavyMembers: string[] = [];
  const standardMembers: string[] = [];

  for (const model of validModels) {
    if (model.id === smallId) continue;
    if (model.sizeGb > threshold) {
      heavyMembers.push(model.id);
    } else {
      standardMembers.push(model.id);
    }
  }

  if (heavyMembers.length === 0 && !smallId) {
    return undefined;
  }

  const groups: Record<string, LlamaSwapGroupConfig> = {};
  if (heavyMembers.length > 0) {
    groups.heavy = {
      swap: true,
      exclusive: true,
      members: heavyMembers,
    };
  }
  if (standardMembers.length > 0) {
    groups.standard = {
      swap: true,
      exclusive: true,
      members: standardMembers,
    };
  }
  if (smallId) {
    groups.small = {
      persistent: true,
      swap: false,
      exclusive: false,
      members: [smallId],
    };
  }
  return groups;
}

function validateNonNegativeInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Valore ${name} non valido (${String(value)}): atteso intero >= 0.`);
  }
  return value;
}

function validatePositiveInt(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Valore ${name} non valido (${String(value)}): atteso intero > 0.`);
  }
  return value;
}

/**
 * Serializza in YAML deterministico la configurazione `llama-swap` per i modelli
 * scoperti (escludendo `status === "incompatible"`), riusando `buildDirectArgs()`.
 */
export function renderLlamaSwapConfig(
  models: DiscoveredModel[],
  options: LlamaSwapConfigOptions = {},
): string {
  const healthCheckTimeout = validatePositiveInt(
    options.healthCheckTimeout,
    DEFAULT_LLAMA_SWAP_HEALTH_CHECK_TIMEOUT,
    "healthCheckTimeout",
  );
  const defaultTtl = validateNonNegativeInt(options.ttl, DEFAULT_LLAMA_SWAP_TTL, "ttl");
  const smallModelTtl =
    options.smallModelTtl !== undefined
      ? validateNonNegativeInt(options.smallModelTtl, defaultTtl, "smallModelTtl")
      : defaultTtl;

  const runtimeDir = options.runtimeDir ?? defaultPaths().binPath;
  const serverExe = options.serverExe ?? join(runtimeDir, "llama-server.exe");
  const env = options.env ?? process.env;
  const globals = options.globals ?? {};
  const resolvedTuning = resolveRuntimeTuningConfig(options.tuning, env, globals);

  const rawValidModels = models.filter((m) => m.status !== "incompatible");
  const mainModel =
    rawValidModels.length > 1
      ? selectBestModels(
          rawValidModels.map((m) => ({
            id: m.id,
            sizeGb: m.sizeGb,
            device: m.device,
            isMoE: m.metadata?.is_moe,
            status: m.status,
            genTokPerSec: m.metrics?.genTokPerSec,
          })),
        ).mainModel
      : rawValidModels[0]?.id;
  const validModels = applySmallModelGpuRouting(rawValidModels, options.smallModel, {
    mainModel,
  });
  const smallId = normalizeModelRefId(options.smallModel);
  const includeDefaultAliases = options.includeDefaultAliases !== false;

  // Pre-popola gli ID esistenti per prevenire collisioni con gli alias
  const usedModelNames = new Set(validModels.map((m) => m.id));

  const lines: string[] = [
    "# Configurazione llama-swap generata da @hexagon/kilo-plugin",
    `healthCheckTimeout: ${healthCheckTimeout}`,
    "",
  ];

  if (validModels.length === 0) {
    lines.push("models: {}");
  } else {
    lines.push("models:");
    for (const model of validModels) {
      const modelFlags: Record<string, string> = { ...(model.extraFlags ?? {}) };
      if (model.overrideKv) modelFlags["override-kv"] = model.overrideKv;
      if (model.poll !== undefined) modelFlags.poll = String(model.poll);
      const directArgs = buildDirectArgs(
        {
          name: model.id,
          model: model.filePath,
          device: model.device,
          ...(model.tensorSplit ? { tensorSplit: model.tensorSplit } : {}),
          ...(model.nGpuLayers !== undefined ? { nGpuLayers: model.nGpuLayers } : {}),
          ctxSize: model.contextWindow,
          ...(model.mmprojPath ? { mmproj: model.mmprojPath } : {}),
          flags: modelFlags,
        },
        globals,
        {
          host: ROUTER_HOST,
          port: "${PORT}",
          tuning: options.tuning,
          env,
        },
      );
      const effectiveServerExe = model.serverExe ?? serverExe;
      const cmdString = [effectiveServerExe, ...directArgs]
        .map((arg) => quoteShellCommandArg(arg, options.platform))
        .join(" ");

      const modelEnv = [
        `ADSP_LIBRARY_PATH=${runtimeDir}`,
        `GGML_HEXAGON_OPBATCH=${resolvedTuning.htpOpBatch}`,
        `GGML_HEXAGON_VTCM_SIZE=${resolvedTuning.htpVtcmSize}`,
      ];

      const rawAliases: string[] = [...(options.aliases?.[model.id] ?? [])];
      if (includeDefaultAliases) {
        if (model.fileName && model.fileName !== model.id) {
          rawAliases.push(model.fileName);
        }
        rawAliases.push(`hexagon/${model.id}`);
      }
      const uniqueAliases: string[] = [];
      for (const candidate of rawAliases) {
        const clean = candidate.trim();
        if (!clean || usedModelNames.has(clean)) continue;
        usedModelNames.add(clean);
        uniqueAliases.push(clean);
      }

      const modelTtl = smallId && model.id === smallId ? smallModelTtl : defaultTtl;

      lines.push(`  ${formatYamlKey(model.id)}:`);
      lines.push(`    cmd: ${escapeYamlString(cmdString)}`);
      lines.push("    env:");
      for (const entry of modelEnv) {
        lines.push(`      - ${escapeYamlString(entry)}`);
      }
      lines.push(`    ttl: ${modelTtl}`);
      if (uniqueAliases.length > 0) {
        lines.push("    aliases:");
        for (const alias of uniqueAliases) {
          lines.push(`      - ${escapeYamlString(alias)}`);
        }
      }
    }
  }

  const groups = resolveGroupsForModels(validModels, options);
  if (groups && Object.keys(groups).length > 0) {
    lines.push("");
    lines.push("groups:");
    for (const [groupName, group] of Object.entries(groups)) {
      lines.push(`  ${formatYamlKey(groupName)}:`);
      if (group.persistent !== undefined) {
        lines.push(`    persistent: ${group.persistent}`);
      }
      if (group.swap !== undefined) {
        lines.push(`    swap: ${group.swap}`);
      }
      if (group.exclusive !== undefined) {
        lines.push(`    exclusive: ${group.exclusive}`);
      }
      lines.push("    members:");
      for (const member of group.members) {
        lines.push(`      - ${escapeYamlString(member)}`);
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function unquoteYamlKeyToken(rawKey: string): string {
  const s = rawKey.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s) as string;
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function findYamlMappingColon(line: string): number {
  let inQuote: string | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuote === '"') {
      escaped = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (inQuote === null) inQuote = ch;
      else if (inQuote === ch) inQuote = null;
      continue;
    }
    if (ch === ":" && inQuote === null) {
      if (i + 1 === line.length || /\s/.test(line[i + 1])) {
        return i;
      }
    }
  }
  return -1;
}

/** Estrae gli ID modello dalla sezione `models:` di un file `llama-swap.yaml`. */
export function extractModelIdsFromLlamaSwapYaml(yamlText: string): string[] {
  if (!yamlText || typeof yamlText !== "string") return [];
  const lines = yamlText.split(/\r?\n/);
  let inModels = false;
  let modelIndent = -1;
  const ids: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inModels) {
      if (indent === 0 && /^models\s*:/.test(trimmed)) {
        const rest = trimmed.slice(trimmed.indexOf(":") + 1).trim();
        if (rest === "{}") return [];
        inModels = true;
      }
      continue;
    }

    if (indent === 0) break;
    if (modelIndent < 0) modelIndent = indent;

    if (indent === modelIndent && !trimmed.startsWith("-")) {
      const colonIdx = findYamlMappingColon(trimmed);
      if (colonIdx > 0) {
        const key = unquoteYamlKeyToken(trimmed.slice(0, colonIdx));
        if (key) ids.push(key);
      }
    }
  }
  return ids;
}

export interface GenerateLlamaSwapOptions extends LlamaSwapConfigOptions {
  modelsDir: string;
  deps: ScanDeps;
  registryPath?: string;
  registry?: ModelsRegistry;
  skipInspection?: boolean;
  inspectScript?: string;
}

export interface GenerateLlamaSwapResult {
  yamlContent: string;
  models: DiscoveredModel[];
  modelCount: number;
}

/** Scansiona i modelli GGUF locali e genera `llama-swap.yaml` escludendo i modelli incompatibili. */
export async function generateLlamaSwapConfig(
  options: GenerateLlamaSwapOptions,
): Promise<GenerateLlamaSwapResult> {
  const discovered = await scanModels({
    modelsDir: options.modelsDir,
    deps: options.deps,
    registryPath: options.registryPath,
    registry: options.registry,
    skipInspection: options.skipInspection,
    inspectScript: options.inspectScript,
    tuning: options.tuning,
  });
  const validModels = discovered.filter((m) => m.status !== "incompatible");
  if (validModels.length === 0) {
    throw new Error(
      `Nessun modello GGUF valido trovato in ${options.modelsDir}: ` +
        "copiare o scaricare un modello .gguf (es. via geniex pull oppure indicando --models-dir) prima di generare llama-swap.yaml.",
    );
  }
  return {
    yamlContent: renderLlamaSwapConfig(validModels, options),
    models: validModels,
    modelCount: validModels.length,
  };
}

export interface SyncLlamaSwapConfigDeps {
  listDir?: ListDirFn;
  exists: ExistsFn;
  readFile: ReadFileFn;
  writeFile: WriteFileFn;
  exec?: ExecFn;
  mkdir?: MkdirFn;
  isDirectory?: IsDirFn;
  parseGguf?: ParseGgufFn;
  stat?: (path: string) => Promise<{ size: number }> | { size: number };
}

export interface SyncLlamaSwapConfigOptions extends LlamaSwapConfigOptions {
  modelsDir: string;
  configPath: string;
  registryPath?: string;
  registry?: ModelsRegistry;
  skipInspection?: boolean;
  deps: SyncLlamaSwapConfigDeps;
}

export interface SyncLlamaSwapConfigResult {
  updated: boolean;
  created: boolean;
  configPath: string;
  modelCount: number;
  models: string[];
  yamlContent: string;
}

async function writeYamlIfChanged(options: {
  configPath: string;
  yamlContent: string;
  models: string[];
  exists: ExistsFn;
  readFile: ReadFileFn;
  writeFile: WriteFileFn;
  mkdir?: MkdirFn;
}): Promise<SyncLlamaSwapConfigResult> {
  const { configPath, yamlContent, models, exists, readFile, writeFile, mkdir } = options;
  const existed = await exists(configPath);
  if (existed) {
    const existing = await readFile(configPath).catch(() => "");
    if (existing === yamlContent) {
      return {
        updated: false,
        created: false,
        configPath,
        modelCount: models.length,
        models,
        yamlContent,
      };
    }
  }

  const parentDir = dirname(configPath);
  if (!(await exists(parentDir))) {
    if (mkdir) {
      await mkdir(parentDir);
    } else if (writeFile === nodeWriteFile) {
      mkdirSync(parentDir, { recursive: true });
    }
  }
  await writeFile(configPath, yamlContent);

  return {
    updated: true,
    created: !existed,
    configPath,
    modelCount: models.length,
    models,
    yamlContent,
  };
}

/**
 * Risolve il riferimento `small_model` da override esplicito oppure dai file
 * `kilo.json`/`kilo.jsonc` (workspace o directory globale).
 */
export async function resolveConfiguredSmallModel(options: {
  explicitSmallModel?: string;
  workspaceDir: string;
  configDir?: string;
  exists: ExistsFn;
  readFile: ReadFileFn;
}): Promise<string | undefined> {
  if (options.explicitSmallModel?.trim()) {
    return options.explicitSmallModel.trim();
  }
  const chain = await readKiloConfigChain({
    workspaceDir: options.workspaceDir,
    configDir: options.configDir,
    exists: options.exists,
    readFile: options.readFile,
  });
  let placeholderFallback: string | undefined;
  for (const entry of chain) {
    const smallModel = entry.data.small_model;
    if (typeof smallModel === "string" && smallModel.trim()) {
      const trimmed = smallModel.trim();
      const bare = normalizeModelRefId(trimmed);
      if (bare && bare !== "default") {
        return trimmed;
      }
      placeholderFallback ??= trimmed;
    }
  }
  return placeholderFallback;
}

/**
 * Sincronizza in modo idempotente `llama-swap.yaml` su disco: riscrive il file solo
 * se il contenuto YAML deterministico cambia (evitando reload superflui di `--watch-config`).
 */
export async function syncLlamaSwapConfig(
  options: SyncLlamaSwapConfigOptions,
): Promise<SyncLlamaSwapConfigResult> {
  const { deps, configPath } = options;
  const listDir = deps.listDir ?? nodeListDir;
  const registry =
    options.registry ??
    (await loadRegistry(options.registryPath ?? defaultRegistryPath(), {
      readFile: deps.readFile,
    }));

  const generated = await generateLlamaSwapConfig({
    ...options,
    registry,
    deps: {
      listDir,
      exists: deps.exists,
      exec: deps.exec,
      isDirectory: deps.isDirectory,
      readFile: deps.readFile,
      parseGguf: deps.parseGguf,
    },
  });

  return writeYamlIfChanged({
    configPath,
    yamlContent: generated.yamlContent,
    models: generated.models.map((m) => m.id),
    exists: deps.exists,
    readFile: deps.readFile,
    writeFile: deps.writeFile,
    mkdir: deps.mkdir,
  });
}

async function resolveIniModelSizeGb(
  modelId: string,
  modelPath: string,
  deps: Pick<SyncLlamaSwapConfigDeps, "exists" | "stat">,
): Promise<number> {
  try {
    const statFn = deps.stat ?? ((await deps.exists(modelPath)) ? fsStat : undefined);
    if (statFn) {
      const st = await statFn(modelPath);
      if (st && typeof st.size === "number" && Number.isFinite(st.size) && st.size > 0) {
        return Math.round((st.size / 1_073_741_824) * 100) / 100;
      }
    }
  } catch {
    /* file assente o illeggibile: usa la stima dal nome/ID del modello */
  }
  return estimateSizeGbFromId(modelId);
}

/**
 * Fallback sincronizzazione `llama-swap.yaml` da `hexagon-models.ini` quando la
 * directory modelli non e' accessibile/disponibile via `listDir`.
 * Per classificare i modelli nel gruppo esclusivo `heavy` (`> 13.5 GB`), determina `sizeGb`
 * tramite dimensione reale su disco (`deps.stat` o `node:fs/promises` `stat` se accessibile)
 * oppure, se non disponibile, tramite stima parametrica dal nome/ID (`estimateSizeGbFromId`).
 */
export async function syncLlamaSwapConfigFromIni(
  options: Omit<SyncLlamaSwapConfigOptions, "modelsDir"> & { iniText: string },
): Promise<SyncLlamaSwapConfigResult> {
  const parsedIni = parseModelsIni(options.iniText);
  const iniEntries = Object.values(parsedIni.models).filter((m) => Boolean(m.model));
  const iniModels: DiscoveredModel[] = await Promise.all(
    iniEntries.map(async (m) => ({
      id: m.name,
      fileName: `${m.name}.gguf`,
      filePath: m.model,
      sizeGb: await resolveIniModelSizeGb(m.name, m.model, options.deps),
      status: "untested" as const,
      device: m.device,
      tensorSplit: m.tensorSplit,
      ...(m.nGpuLayers !== undefined ? { nGpuLayers: m.nGpuLayers } : {}),
      contextWindow: m.ctxSize ?? 65_536,
      strategy: "INI",
      ...(m.flags["override-kv"] ? { overrideKv: m.flags["override-kv"] } : {}),
      ...(m.flags.poll && /^\d+$/.test(m.flags.poll.trim())
        ? { poll: Number.parseInt(m.flags.poll.trim(), 10) }
        : {}),
      ...(Object.keys(m.flags).length > 0 ? { extraFlags: m.flags } : {}),
      ...(m.flags["server-exe"] ? { serverExe: m.flags["server-exe"] } : {}),
      mmprojPath: m.mmproj,
    })),
  );
  const yamlContent = renderLlamaSwapConfig(iniModels, {
    ...options,
    globals: options.globals ?? parsedIni.globals,
  });
  return writeYamlIfChanged({
    configPath: options.configPath,
    yamlContent,
    models: iniModels.map((m) => m.id),
    exists: options.deps.exists,
    readFile: options.deps.readFile,
    writeFile: options.deps.writeFile,
    mkdir: options.deps.mkdir,
  });
}
