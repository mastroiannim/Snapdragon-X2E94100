#!/usr/bin/env node
/**
 * cli.ts — Utility CLI nativa TypeScript per @hexagon/kilo-plugin.
 *
 * Gestisce configurazione Kilo, sync modelli/runtime, stato e validazione offline.
 * Uso:
 *   node dist/cli.js setup [--workspace [dir]] [--global] [--backend geniex-graft|llamacpp-native|geniex-native] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--models-dir dir] [--ini path] [--main-model id] [--small-model id] [--json]
 *   node dist/cli.js sync [--workspace [dir]] [--backend <kind>] [--bin-path dir] [--port 18803] [--host 127.0.0.1]
 *   node dist/cli.js status [--check-runtime] [--backend <kind>] [--bin-path dir] [--port 18803] [--host 127.0.0.1] [--workspace [dir]]
 *   node dist/cli.js validate [--workspace [dir]] [--config path] [--json]
 */
import { join, resolve } from "node:path";
import {
  assertLoopbackHost,
  createRuntimeBackend,
  formatHttpHost,
  parseBackendKind,
  resolveBackendConfig,
  type RuntimeBackendKind,
} from "./backend.js";
import { installProviderConfig } from "./config.js";
import {
  scanModels,
  syncDiscoveredModelsToIni,
  type DiscoveredModel,
} from "./discovery.js";
import { collectStatus } from "./health.js";
import { nodeDeps } from "./os.js";
import {
  defaultLogsDir,
  defaultPaths,
  defaultServerLogPath,
  getLoadedModels,
  reloadServerIfStale,
  ROUTER_HOST,
  ROUTER_PORT,
} from "./process.js";
import { defaultRegistryPath } from "./qualify.js";
import { validateKiloConfig } from "./validate.js";

interface ParsedFlags {
  hasWorkspace: boolean;
  workspaceArg?: string;
  isGlobal: boolean;
  backend?: RuntimeBackendKind;
  binPath?: string;
  port?: number;
  host?: string;
  modelsDir?: string;
  iniPath?: string;
  mainModel?: string;
  smallModel?: string;
  configPath?: string;
  checkRuntime: boolean;
  json: boolean;
}

function readFlagValue(args: string[], idx: number, flag: string): string {
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new Error(`Opzione ${flag} richiede un valore.`);
  }
  return next;
}

function parseFlags(args: string[]): ParsedFlags {
  const parsed: ParsedFlags = {
    hasWorkspace: false,
    isGlobal: false,
    checkRuntime: false,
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
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--backend") {
      const raw = readFlagValue(args, i, "--backend");
      parsed.backend = parseBackendKind(raw, "--backend");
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
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      workspaceDir: activeWorkspace,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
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
      backend: resolved.configuredBackend,
      binPath: resolved.configuredBinPath,
      skipIni: resolved.kind === "geniex-native",
      mainModel: flags.mainModel,
      smallModel: flags.smallModel,
      liveModels,
      discoveredModels,
    });
    if (flags.json) {
      console.log(JSON.stringify({ ...result, backend: resolved.kind }, null, 2));
      return;
    }
    console.log(
      `[hexagon-plugin] Provider Hexagon configurato in: ${result.targetPath} (${workspaceDir ? "workspace" : "globale"}, backend ${resolved.kind}, endpoint http://${formatHttpHost(host)}:${port}/v1)`,
    );
    console.log(`[hexagon-plugin] Modelli registrati: ${result.modelCount}`);
    if (result.mainModel || result.smallModel) {
      console.log(
        `[hexagon-plugin] Preset attivi: model=${result.mainModel ?? "N/D"}, small_model=${result.smallModel ?? "N/D"} (explore/ask)`,
      );
    }
    return;
  }

  if (command === "sync") {
    const resolved = await resolveBackendConfig({
      backend: flags.backend,
      binPath: flags.binPath,
      host: flags.host,
      port: flags.port,
      workspaceDir: activeWorkspace,
      deps: { exists: nodeDeps.exists, readFile: nodeDeps.readFile },
    });
    const paths = defaultPaths(activeWorkspace);
    const modelsDir = flags.modelsDir ?? paths.modelsDir;
    const iniPath = flags.iniPath ?? paths.iniPath;
    const backend = createRuntimeBackend({
      kind: resolved.kind,
      workspaceDir: activeWorkspace,
      binPath: resolved.binPath,
      runtimeDir: resolved.binPath,
      geniexDir: paths.geniexDir,
      geniexExe: paths.geniexExe,
      host: resolved.host,
      port: resolved.port,
      deps: nodeDeps,
    });

    console.log(`[hexagon-plugin] Sincronizzazione modelli e verifica backend (${resolved.kind})...`);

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
        const res = await installProviderConfig({
          workspaceDir,
          iniPath,
          registryPath: defaultRegistryPath(),
          host: resolved.host,
          port: resolved.port,
          backend: resolved.kind,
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

    if (backend.kind === "llamacpp-native") {
      const syncOutcome = await backend.syncRuntime();
      console.log(`[hexagon-plugin] ${syncOutcome.message}`);
    }

    const res = await syncDiscoveredModelsToIni({
      modelsDir,
      iniPath,
      workspaceDir: paths.workspaceDir,
      registryPath: defaultRegistryPath(),
      host: resolved.host,
      port: resolved.port,
      backend: resolved.configuredBackend,
      binPath: resolved.configuredBinPath,
      deps: nodeDeps,
    });
    console.log(`[hexagon-plugin] Modelli totali nel catalogo: ${res.totalModels}`);
    if (res.addedModels.length > 0) {
      console.log(`[hexagon-plugin] Nuovi modelli aggiunti: ${res.addedModels.join(", ")}`);
    } else {
      console.log("[hexagon-plugin] Nessun nuovo modello rilevato in .cache/geniex/models");
    }
    const reload = await reloadServerIfStale({
      fetch: nodeDeps.fetch,
      spawn: nodeDeps.spawn,
      exec: nodeDeps.exec,
      readFile: nodeDeps.readFile,
      sleep: nodeDeps.sleep,
      runtimeDir: resolved.binPath,
      serverExe: join(resolved.binPath, "llama-server.exe"),
      iniPath,
      modelsDir,
      host: resolved.host,
      port: resolved.port,
    });
    if (reload.reloaded) {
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
    if (flags.checkRuntime) {
      const paths = defaultPaths(activeWorkspace);
      const backend = createRuntimeBackend({
        kind: resolved.kind,
        workspaceDir: activeWorkspace,
        binPath: resolved.binPath,
        runtimeDir: resolved.binPath,
        geniexDir: paths.geniexDir,
        geniexExe: paths.geniexExe,
        host: resolved.host,
        port: resolved.port,
        deps: nodeDeps,
      });
      status.runtime = backend.inspectRuntime
        ? await backend.inspectRuntime()
        : await backend.checkRuntime();
    }
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  if (command === "validate") {
    const configPath = flags.configPath ?? join(activeWorkspace, "kilo.json");
    const result = await validateKiloConfig(configPath);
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
    `Comando sconosciuto: ${command}. Comandi disponibili: setup, sync, status, validate`,
  );
  process.exit(1);
}

void main().catch((err) => {
  console.error("[hexagon-plugin] Errore CLI:", err instanceof Error ? err.message : err);
  process.exit(1);
});
