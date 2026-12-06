#!/usr/bin/env node
/**
 * cli.ts — Utility CLI nativa TypeScript per @hexagon/kilo-plugin.
 *
 * Gestisce configurazione Kilo, sync modelli/runtime, orchestratore (llama-server | llama-swap),
 * stato e validazione offline.
 * Uso:
 *   node dist/cli.js setup [--workspace [dir]] [--global] [--backend geniex-graft|llamacpp-native|geniex-native] [--orchestrator llama-server|llama-swap] [--bin-path dir] [--llama-swap-exe path] [--port 18803] [--host 127.0.0.1] [--models-dir dir] [--ini path] [--main-model id] [--small-model id] [--json]
 *   node dist/cli.js sync [--workspace [dir]] [--backend <kind>] [--orchestrator llama-server|llama-swap] [--swap-config path] [--llama-swap-exe path] [--models-dir dir] [--ini path] [--small-model id] [--ttl sec] [--health-check-timeout sec] [--dry-run] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--json]
 *   node dist/cli.js llama-swap [--workspace [dir]] [--models-dir dir] [--bin-path dir] [--ini path] [--swap-config path] [--small-model id] [--ttl sec] [--health-check-timeout sec] [--write] [--json]
 *   node dist/cli.js status [--check-runtime] [--backend <kind>] [--orchestrator llama-server|llama-swap] [--swap-config path] [--llama-swap-exe path] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--workspace [dir]]
 *   node dist/cli.js validate [--workspace [dir]] [--config path] [--portable] [--json]
 */
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertLoopbackHost,
  createRuntimeBackend,
  formatHttpHost,
  ORCHESTRATOR_KINDS,
  parseBackendKind,
  pickScopedBackendOverrides,
  resolveBackendConfig,
  RUNTIME_BACKEND_KINDS,
  type OrchestratorKind,
  type RuntimeBackendKind,
} from "./backend.js";
import { installProviderConfig } from "./config.js";
import {
  scanModels,
  syncDiscoveredModelsToIni,
  type DiscoveredModel,
} from "./discovery.js";
import { collectStatus, waitForHealth } from "./health.js";
import {
  generateLlamaSwapConfig,
  parseOrchestratorKind,
  resolveConfiguredSmallModel,
  resolveLlamaSwapConfigPath,
  resolveLlamaSwapExecutable,
  syncLlamaSwapConfig,
} from "./llama-swap.js";
import { nodeDeps } from "./os.js";
import {
  defaultLogsDir,
  defaultPaths,
  defaultServerLogPath,
  getLoadedModels,
  parseModelsIni,
  reloadServerIfStale,
  ROUTER_HOST,
  ROUTER_PORT,
} from "./process.js";
import { defaultRegistryPath } from "./qualify.js";
import { validateKiloConfig } from "./validate.js";

export interface ParsedFlags {
  hasWorkspace: boolean;
  workspaceArg?: string;
  isGlobal: boolean;
  backend?: RuntimeBackendKind;
  orchestrator?: OrchestratorKind;
  binPath?: string;
  port?: number;
  host?: string;
  modelsDir?: string;
  iniPath?: string;
  swapConfigPath?: string;
  llamaSwapExe?: string;
  ttl?: number;
  healthCheckTimeout?: number;
  mainModel?: string;
  smallModel?: string;
  configPath?: string;
  checkRuntime: boolean;
  write: boolean;
  dryRun: boolean;
  portable: boolean;
  json: boolean;
}

const FLAG_ALLOWED_VALUES: Readonly<Record<string, readonly string[]>> = {
  "--backend": RUNTIME_BACKEND_KINDS,
  "--orchestrator": ORCHESTRATOR_KINDS,
};

/** Legge il valore associato a una flag CLI, elencando eventuali valori ammessi se mancante. */
function readFlagValue(args: string[], idx: number, flag: string): string {
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) {
    const allowed = FLAG_ALLOWED_VALUES[flag];
    const allowedHint = allowed ? ` Valori ammessi: ${allowed.join(", ")}.` : "";
    throw new Error(`Opzione ${flag} richiede un valore.${allowedHint}`);
  }
  return next;
}

function parseIntFlag(raw: string, flag: string, min: number): number {
  const trimmed = raw.trim();
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(parsed) || parsed < min || String(parsed) !== trimmed) {
    throw new Error(`Valore non valido '${raw}' per ${flag} (atteso intero >= ${min}).`);
  }
  return parsed;
}

/** Analizza gli argomenti CLI successivi al sottocomando. */
export function parseFlags(args: string[]): ParsedFlags {
  const parsed: ParsedFlags = {
    hasWorkspace: false,
    isGlobal: false,
    checkRuntime: false,
    write: false,
    dryRun: false,
    portable: false,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace") {
      parsed.hasWorkspace = true;
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        parsed.workspaceArg = resolve(next);
        i++;
      }
    } else if (arg === "--global") {
      parsed.isGlobal = true;
    } else if (arg === "--check-runtime") {
      parsed.checkRuntime = true;
    } else if (arg === "--write") {
      parsed.write = true;
    } else if (arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (arg === "--portable") {
      parsed.portable = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--backend") {
      const raw = readFlagValue(args, i, "--backend");
      parsed.backend = parseBackendKind(raw, "--backend");
      i++;
    } else if (arg === "--orchestrator") {
      const raw = readFlagValue(args, i, "--orchestrator");
      parsed.orchestrator = parseOrchestratorKind(raw, "--orchestrator");
      i++;
    } else if (arg === "--bin-path") {
      const raw = readFlagValue(args, i, "--bin-path").trim();
      if (!raw) {
        throw new Error("Opzione --bin-path non puo' essere vuota.");
      }
      parsed.binPath = resolve(raw);
      i++;
    } else if (arg === "--port") {
      const raw = readFlagValue(args, i, "--port");
      const port = Number.parseInt(raw, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== raw.trim()) {
        throw new Error(`Porta non valida '${raw}' (atteso intero 1..65535).`);
      }
      parsed.port = port;
      i++;
    } else if (arg === "--host") {
      parsed.host = readFlagValue(args, i, "--host").trim();
      if (!parsed.host) {
        throw new Error("Opzione --host non puo' essere vuota.");
      }
      i++;
    } else if (arg === "--models-dir") {
      parsed.modelsDir = resolve(readFlagValue(args, i, "--models-dir"));
      i++;
    } else if (arg === "--ini") {
      parsed.iniPath = resolve(readFlagValue(args, i, "--ini"));
      i++;
    } else if (arg === "--swap-config" || arg === "--llama-swap-config") {
      parsed.swapConfigPath = resolve(readFlagValue(args, i, arg));
      i++;
    } else if (arg === "--llama-swap-exe") {
      const raw = readFlagValue(args, i, "--llama-swap-exe").trim();
      if (!raw) {
        throw new Error("Opzione --llama-swap-exe non puo' essere vuota.");
      }
      parsed.llamaSwapExe = resolve(raw);
      i++;
    } else if (arg === "--ttl") {
      parsed.ttl = parseIntFlag(readFlagValue(args, i, "--ttl"), "--ttl", 0);
      i++;
    } else if (arg === "--health-check-timeout") {
      parsed.healthCheckTimeout = parseIntFlag(
        readFlagValue(args, i, "--health-check-timeout"),
        "--health-check-timeout",
        1,
      );
      i++;
    } else if (arg === "--main-model") {
      parsed.mainModel = readFlagValue(args, i, "--main-model");
      i++;
    } else if (arg === "--small-model") {
      parsed.smallModel = readFlagValue(args, i, "--small-model");
      i++;
    } else if (arg === "--config") {
      parsed.configPath = resolve(readFlagValue(args, i, "--config"));
      i++;
    } else if (arg.startsWith("--")) {
      throw new Error(`Opzione sconosciuta: ${arg}`);
    }
  }
  return parsed;
}

async function resolveSmallModelFromConfig(
  explicitSmallModel: string | undefined,
  workspaceDir: string,
): Promise<string | undefined> {
  return resolveConfiguredSmallModel({
    explicitSmallModel,
    workspaceDir,
    exists: nodeDeps.exists,
    readFile: nodeDeps.readFile,
  });
}

async function readIniGlobalsIfPresent(iniPath: string): Promise<Record<string, string>> {
  if (!(await nodeDeps.exists(iniPath).catch(() => false))) return {};
  const iniText = await nodeDeps.readFile(iniPath).catch(() => "");
  return parseModelsIni(iniText).globals;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? "setup";
  const flags = parseFlags(args.slice(1));

  const workspaceDir = flags.isGlobal
    ? undefined
    : flags.hasWorkspace
      ? (flags.workspaceArg ?? process.cwd())
      : undefined;
  const activeWorkspace = flags.workspaceArg ?? process.cwd();

  if (command === "setup") {
    const targetScope = workspaceDir ? "workspace" : "global";
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      orchestrator: flags.orchestrator,
      llamaSwapExe: flags.llamaSwapExe,
      workspaceDir,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
    const scoped = pickScopedBackendOverrides(resolved, targetScope);
    const host = flags.host ?? resolved.host;
    const port = flags.port ?? resolved.port;
    if (resolved.kind === "geniex-native") {
      assertLoopbackHost(host, port, "geniex-native");
    }

    const paths = defaultPaths(activeWorkspace);
    const modelsDir = flags.modelsDir ?? paths.modelsDir;
    const iniPath = flags.iniPath ?? paths.iniPath;
    const registryPath = defaultRegistryPath();

    const liveModels = await getLoadedModels({
      fetch: nodeDeps.fetch,
      host,
      port,
      timeoutMs: 1_500,
    });

    let discoveredModels: DiscoveredModel[] | undefined;
    if (resolved.kind !== "geniex-native" && (await nodeDeps.exists(modelsDir).catch(() => false))) {
      discoveredModels = await scanModels({
        modelsDir,
        registryPath,
        deps: nodeDeps,
        skipInspection: true,
      }).catch(() => undefined);
    }

    const result = await installProviderConfig({
      workspaceDir,
      iniPath,
      registryPath,
      host: flags.host ?? (host !== ROUTER_HOST ? host : undefined),
      port: flags.port ?? (port !== ROUTER_PORT ? port : undefined),
      backend: scoped.backend,
      binPath: scoped.binPath,
      orchestrator: scoped.orchestrator,
      llamaSwapExe: scoped.llamaSwapExe,
      skipIni: resolved.kind === "geniex-native",
      mainModel: flags.mainModel,
      smallModel: flags.smallModel,
      liveModels,
      discoveredModels,
    });
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ...result,
            backend: resolved.kind,
            orchestrator: resolved.orchestrator,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      `[hexagon-plugin] Provider Hexagon configurato in: ${result.targetPath} (${workspaceDir ? "workspace" : "globale"}, backend ${resolved.kind}, orchestratore ${resolved.orchestrator}, endpoint http://${formatHttpHost(host)}:${port}/v1)`,
    );
    console.log(`[hexagon-plugin] Modelli registrati: ${result.modelCount}`);
    if (result.mainModel || result.smallModel) {
      console.log(
        `[hexagon-plugin] Preset attivi: model=${result.mainModel ?? "N/D"}, small_model=${result.smallModel ?? "N/D"} (explore/ask)`,
      );
    }
    return;
  }

  if (command === "llama-swap" || command === "swap-config") {
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      orchestrator: "llama-swap",
      llamaSwapExe: flags.llamaSwapExe,
      workspaceDir: activeWorkspace,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
    const paths = defaultPaths(activeWorkspace);
    const modelsDir = flags.modelsDir ?? paths.modelsDir;
    const iniPath = flags.iniPath ?? paths.iniPath;
    const swapConfigPath =
      flags.swapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: activeWorkspace });
    const globals = await readIniGlobalsIfPresent(iniPath);
    const smallModel = await resolveSmallModelFromConfig(flags.smallModel, activeWorkspace);
    const serverExe = join(resolved.binPath, "llama-server.exe");

    if (flags.write) {
      const syncRes = await syncLlamaSwapConfig({
        modelsDir,
        configPath: swapConfigPath,
        registryPath: defaultRegistryPath(),
        runtimeDir: resolved.binPath,
        serverExe,
        smallModel,
        ttl: flags.ttl,
        healthCheckTimeout: flags.healthCheckTimeout,
        globals,
        deps: nodeDeps,
      });
      if (flags.json) {
        console.log(JSON.stringify(syncRes, null, 2));
      } else {
        const verb = syncRes.created ? "creato" : syncRes.updated ? "aggiornato" : "gia' allineato";
        console.log(
          `[hexagon-plugin] File llama-swap.yaml ${verb} in: ${syncRes.configPath} (${syncRes.modelCount} modelli)`,
        );
      }
      return;
    }

    const generated = await generateLlamaSwapConfig({
      modelsDir,
      registryPath: defaultRegistryPath(),
      runtimeDir: resolved.binPath,
      serverExe,
      smallModel,
      ttl: flags.ttl,
      healthCheckTimeout: flags.healthCheckTimeout,
      globals,
      deps: nodeDeps,
    });
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            configPath: swapConfigPath,
            modelCount: generated.modelCount,
            models: generated.models.map((m) => m.id),
            yamlContent: generated.yamlContent,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(generated.yamlContent);
    }
    return;
  }

  if (command === "sync") {
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      orchestrator: flags.orchestrator,
      llamaSwapExe: flags.llamaSwapExe,
      workspaceDir: activeWorkspace,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
    const paths = defaultPaths(activeWorkspace);
    const modelsDir = flags.modelsDir ?? paths.modelsDir;
    const iniPath = flags.iniPath ?? paths.iniPath;
    const swapConfigPath =
      flags.swapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: activeWorkspace });
    const backend = createRuntimeBackend({
      kind: resolved.kind,
      workspaceDir: activeWorkspace,
      binPath: resolved.binPath,
      runtimeDir: resolved.binPath,
      geniexDir: paths.geniexDir,
      geniexExe: paths.geniexExe,
      host: resolved.host,
      port: resolved.port,
      orchestrator: resolved.orchestrator,
      llamaSwapExe: resolved.llamaSwapExe,
      llamaSwapConfigPath: swapConfigPath,
      deps: nodeDeps,
    });

    console.log(
      `[hexagon-plugin] Sincronizzazione modelli e verifica backend (${resolved.kind}, orchestratore ${resolved.orchestrator})...`,
    );

    if (!backend.supportsLocalIniCatalog) {
      const syncOutcome = await backend.syncRuntime();
      console.log(`[hexagon-plugin] ${syncOutcome.message}`);
      const liveModels = await getLoadedModels({
        fetch: nodeDeps.fetch,
        host: resolved.host,
        port: resolved.port,
        timeoutMs: 1_500,
      });
      if (liveModels.length > 0) {
        const scopedRemote = pickScopedBackendOverrides(
          resolved,
          workspaceDir ? "workspace" : "global",
        );
        const res = await installProviderConfig({
          workspaceDir,
          iniPath,
          registryPath: defaultRegistryPath(),
          host: resolved.host,
          port: resolved.port,
          backend: scopedRemote.backend,
          orchestrator: scopedRemote.orchestrator,
          llamaSwapExe: scopedRemote.llamaSwapExe,
          skipIni: true,
          liveModels,
        });
        console.log(
          `[hexagon-plugin] Modelli GenieX sincronizzati in Kilo (${res.targetPath}): ${liveModels.join(", ")}`,
        );
      } else {
        console.log("[hexagon-plugin] Nessun modello esposto rilevato su /v1/models.");
      }
      if (!syncOutcome.check.endpointReady) {
        process.exitCode = 1;
      }
      return;
    }

    if (resolved.orchestrator === "llama-swap" && flags.dryRun) {
      const globals = await readIniGlobalsIfPresent(iniPath);
      const smallModel = await resolveSmallModelFromConfig(flags.smallModel, activeWorkspace);
      const generated = await generateLlamaSwapConfig({
        modelsDir,
        registryPath: defaultRegistryPath(),
        runtimeDir: resolved.binPath,
        serverExe: join(resolved.binPath, "llama-server.exe"),
        smallModel,
        ttl: flags.ttl,
        healthCheckTimeout: flags.healthCheckTimeout,
        globals,
        deps: nodeDeps,
      });
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              configPath: swapConfigPath,
              modelCount: generated.modelCount,
              models: generated.models.map((m) => m.id),
              yamlContent: generated.yamlContent,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(generated.yamlContent);
      }
      return;
    }

    if (backend.kind === "llamacpp-native") {
      const syncOutcome = await backend.syncRuntime();
      console.log(`[hexagon-plugin] ${syncOutcome.message}`);
    }

    const scopedLocal = pickScopedBackendOverrides(resolved, "workspace");
    const res = await syncDiscoveredModelsToIni({
      modelsDir,
      iniPath,
      workspaceDir: paths.workspaceDir,
      registryPath: defaultRegistryPath(),
      host: resolved.host !== ROUTER_HOST ? resolved.host : undefined,
      port: resolved.port !== ROUTER_PORT ? resolved.port : undefined,
      backend: scopedLocal.backend,
      binPath: scopedLocal.binPath,
      orchestrator: scopedLocal.orchestrator,
      llamaSwapExe: scopedLocal.llamaSwapExe,
      deps: nodeDeps,
    });
    console.log(`[hexagon-plugin] Modelli totali nel catalogo: ${res.totalModels}`);
    if (res.addedModels.length > 0) {
      console.log(`[hexagon-plugin] Nuovi modelli aggiunti: ${res.addedModels.join(", ")}`);
    } else {
      console.log(`[hexagon-plugin] Nessun nuovo modello rilevato in ${modelsDir}`);
    }

    if (resolved.orchestrator === "llama-swap") {
      const globals = await readIniGlobalsIfPresent(iniPath);
      const smallModel = await resolveSmallModelFromConfig(flags.smallModel, activeWorkspace);
      const swapSync = await syncLlamaSwapConfig({
        modelsDir,
        configPath: swapConfigPath,
        registryPath: defaultRegistryPath(),
        runtimeDir: resolved.binPath,
        serverExe: join(resolved.binPath, "llama-server.exe"),
        smallModel,
        ttl: flags.ttl,
        healthCheckTimeout: flags.healthCheckTimeout,
        globals,
        deps: nodeDeps,
      });
      const swapState = swapSync.created ? "creato" : swapSync.updated ? "aggiornato" : "invariato";
      console.log(
        `[hexagon-plugin] Configurazione llama-swap (${swapState}): ${swapSync.configPath} (${swapSync.modelCount} modelli)`,
      );
    }

    const forceRestart = Boolean(
      res.updatedModels?.length ||
        (res.iniUpdated && res.addedModels.length === 0 && res.removedModels.length === 0),
    );
    const reload = await reloadServerIfStale({
      fetch: nodeDeps.fetch,
      spawn: nodeDeps.spawn,
      exec: nodeDeps.exec,
      readFile: nodeDeps.readFile,
      sleep: nodeDeps.sleep,
      exists: nodeDeps.exists,
      runtimeDir: resolved.binPath,
      serverExe: join(resolved.binPath, "llama-server.exe"),
      iniPath,
      modelsDir,
      host: resolved.host,
      port: resolved.port,
      orchestrator: resolved.orchestrator,
      llamaSwapExe: resolved.llamaSwapExe,
      llamaSwapConfigPath: swapConfigPath,
      ...(forceRestart ? { forceRestart: true } : {}),
    });
    if (reload.reloaded) {
      await waitForHealth({
        fetch: nodeDeps.fetch,
        url: `http://${formatHttpHost(resolved.host)}:${resolved.port}/health`,
        sleep: nodeDeps.sleep,
        now: nodeDeps.now,
      });
      console.log(`[hexagon-plugin] Router riavviato: ${reload.reason}`);
    } else {
      console.log(`[hexagon-plugin] Router allineato: ${reload.reason}`);
    }
    return;
  }

  if (command === "status") {
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      orchestrator: flags.orchestrator,
      llamaSwapExe: flags.llamaSwapExe,
      workspaceDir: activeWorkspace,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
    const status = await collectStatus({
      backend: resolved.kind,
      fetch: nodeDeps.fetch,
      host: resolved.host,
      port: resolved.port,
      logPath: defaultServerLogPath(),
      logsDir: defaultLogsDir(),
      readFile: nodeDeps.readFile,
      exists: nodeDeps.exists,
      listDir: nodeDeps.listDir,
    });
    if (resolved.orchestrator === "llama-swap") {
      (status as typeof status & { orchestrator?: OrchestratorKind }).orchestrator =
        resolved.orchestrator;
    }
    if (flags.checkRuntime) {
      const paths = defaultPaths(activeWorkspace);
      const swapConfigPath =
        flags.swapConfigPath ?? resolveLlamaSwapConfigPath({ workspaceDir: activeWorkspace });
      const backend = createRuntimeBackend({
        kind: resolved.kind,
        workspaceDir: activeWorkspace,
        binPath: resolved.binPath,
        runtimeDir: resolved.binPath,
        geniexDir: paths.geniexDir,
        geniexExe: paths.geniexExe,
        host: resolved.host,
        port: resolved.port,
        orchestrator: resolved.orchestrator,
        llamaSwapExe: resolved.llamaSwapExe,
        llamaSwapConfigPath: swapConfigPath,
        deps: nodeDeps,
      });
      status.runtime = backend.inspectRuntime
        ? await backend.inspectRuntime()
        : await backend.checkRuntime();
      if (resolved.orchestrator === "llama-swap") {
        const exeCheck = await resolveLlamaSwapExecutable({
          llamaSwapExe: resolved.llamaSwapExe,
          exists: nodeDeps.exists,
          exec: nodeDeps.exec,
        });
        (status as typeof status & { llamaSwap?: unknown }).llamaSwap = {
          installed: exeCheck.found,
          exePath: exeCheck.exePath,
          ...(exeCheck.source ? { source: exeCheck.source } : {}),
          ...(exeCheck.reason ? { error: exeCheck.reason } : {}),
          configPath: swapConfigPath,
          configExists: await nodeDeps.exists(swapConfigPath).catch(() => false),
        };
      }
    }
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (command === "validate") {
    const configPath = flags.configPath ?? join(activeWorkspace, "kilo.json");
    const result = await validateKiloConfig(configPath, { portable: flags.portable });
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.valid) {
      console.log("Configurazione kilo.json VALIDA e conforme alle regole di sicurezza offline.");
    } else {
      console.log("Errori rilevati in kilo.json:");
      for (const issue of result.issues) {
        console.log(` - ${issue}`);
      }
    }
    if (!result.valid) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(
    `Comando sconosciuto: ${command}. Comandi disponibili: setup, sync, llama-swap, status, validate`,
  );
  process.exit(1);
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(entry));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  void main().catch((err) => {
    console.error("[hexagon-plugin] Errore CLI:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
