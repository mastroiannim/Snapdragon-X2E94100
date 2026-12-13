/**
 * config.ts — Generatore e sincronizzatore nativo TypeScript per la configurazione Kilo Code.
 *
 * Gestisce la configurazione del provider "hexagon" su loopback (127.0.0.1:18803)
 * e i contesti estesi (65k-131k) per Kilo Code CLI / IDE.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DiscoveredModel } from "./discovery.js";
import { isNonPrimarySplitFile } from "./gguf.js";
import {
  buildHexagonProvider as baseBuildHexagonProvider,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  outputLimitFor,
  type HexagonProviderConfig,
} from "./models.js";
import {
  BUNDLED_INI_PATH,
  defaultPaths,
  parseModelsIni,
  resolveIniPath,
  ROUTER_HOST,
  ROUTER_PORT,
  type ModelsIni,
} from "./process.js";
import {
  defaultRegistryPath,
  loadRegistry,
  type ModelsRegistry,
} from "./qualify.js";
import type {
  MkdirFn,
  NowFn,
  OrchestratorKind,
  ReadFileFn,
  RuntimeBackendKind,
  WriteFileFn,
} from "./types.js";
import {
  estimateSizeGbFromId,
  normalizePathForCompare,
  parseJsonc,
} from "./utils.js";

export { estimateSizeGbFromId, stripJsonComments, stripTrailingCommas } from "./utils.js";

export const DEFAULT_MODEL_ID = "default";
export const LEGACY_DEFAULT_MODEL_IDS: ReadonlySet<string> = new Set([
  DEFAULT_MODEL_ID,
]);

export interface ModelCandidateInfo {
  id: string;
  sizeGb?: number;
  device?: string;
  isMoE?: boolean;
  status?: "certified" | "untested" | "incompatible";
  prefillTokPerSec?: number;
  genTokPerSec?: number;
}

export interface SelectedModels {
  mainModel: string;
  smallModel: string;
}

/** Stima approssimativa della dimensione in GB dal tag parametri nel nome (es. 27B, 9B, 2B, 0.8B). */
function effectiveSizeGb(c: ModelCandidateInfo): number {
  if (typeof c.sizeGb === "number" && Number.isFinite(c.sizeGb) && c.sizeGb > 0) {
    return c.sizeGb;
  }
  return estimateSizeGbFromId(c.id);
}

function scoreMainCandidate(c: ModelCandidateInfo): number {
  let score = 0;
  if (c.status === "certified") score += 60;
  if (typeof c.genTokPerSec === "number" && c.genTokPerSec >= 10) score += 30;
  else if (typeof c.genTokPerSec === "number" && c.genTokPerSec > 0) score += 15;

  const gb = effectiveSizeGb(c);
  if (gb >= 4.0 && gb <= 24.0) {
    score += 80;
    if (gb >= 4.5 && gb <= 18.0) score += 25;
  } else if (gb > 24.0) {
    score += 55;
  } else if (gb >= 2.0) {
    score -= 20;
  } else {
    // Evita che modelli minuscoli (<2 GB, es. 0.8B) battano un 8B-27B come mainModel
    score -= 120;
  }

  if (c.isMoE && (c.device === "HTP0" || c.device?.includes("HTP0"))) {
    score += 15;
  }
  if (/coder|instruct/i.test(c.id)) {
    score += 10;
  }
  return score;
}

function scoreSmallCandidate(c: ModelCandidateInfo, mainModel: string): number {
  let score = 0;
  if (c.id !== mainModel) score += 100;
  if (c.status === "certified") score += 50;

  const gb = effectiveSizeGb(c);
  if (gb >= 1.0 && gb <= 6.0) {
    score += 60;
  } else if (gb > 0 && gb < 1.0) {
    score += 40;
  } else if (gb <= 13.5) {
    score += 10;
  } else {
    score -= 40;
  }

  if (c.device === "GPUOpenCL") score += 25;
  if (typeof c.genTokPerSec === "number" && c.genTokPerSec >= 20) score += 15;
  return score;
}

/**
 * Seleziona dinamicamente la coppia (mainModel, smallModel) migliore disponibile
 * tra i modelli effettivamente presenti in locale, in modo completamente agnostico
 * rispetto ai nomi di specifici modelli.
 */
export function selectBestModels(
  candidates: ModelCandidateInfo[],
  fallbackMain = DEFAULT_MODEL_ID,
): SelectedModels {
  const valid = candidates.filter((c) => c.id && c.status !== "incompatible");
  if (valid.length === 0) {
    return { mainModel: fallbackMain, smallModel: fallbackMain };
  }

  const mainModel = [...valid].sort((a, b) => {
    const diff = scoreMainCandidate(b) - scoreMainCandidate(a);
    if (diff !== 0) return diff;
    const sizeDiff = effectiveSizeGb(b) - effectiveSizeGb(a);
    if (Math.abs(sizeDiff) > 0.25) return sizeDiff;
    return a.id.localeCompare(b.id);
  })[0].id;

  const smallModel = [...valid].sort((a, b) => {
    const diff = scoreSmallCandidate(b, mainModel) - scoreSmallCandidate(a, mainModel);
    if (diff !== 0) return diff;
    const sizeDiff = effectiveSizeGb(a) - effectiveSizeGb(b);
    if (Math.abs(sizeDiff) > 0.25) return sizeDiff;
    return a.id.localeCompare(b.id);
  })[0].id;

  return { mainModel, smallModel };
}
export const GLOBAL_CONFIG_NAME = "kilo.jsonc";
export const RESOLVED_PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url))
  .replace(/\\/g, "/")
  .replace(/\/+$/, "");

export function resolvePluginSpecifier(
  options: {
    workspaceDir?: string;
    pluginSpecifier?: string;
    exists?: (path: string) => boolean;
  } = {},
): string {
  if (options.pluginSpecifier) return options.pluginSpecifier;
  const exists = options.exists ?? existsSync;
  if (
    options.workspaceDir &&
    exists(join(options.workspaceDir, "plugins", "hexagon-runtime"))
  ) {
    return "./plugins/hexagon-runtime";
  }
  return RESOLVED_PLUGIN_DIR;
}

export { outputLimitFor as calculateOutputLimit, outputLimitFor };

export interface BuildCandidatePoolOptions {
  discoveredModels?: DiscoveredModel[];
  ini?: ModelsIni;
  extraIds?: string[];
  registry?: ModelsRegistry;
  testedIds?: Readonly<Record<string, number>>;
}

/**
 * Raccoglie i candidati reali (cache GGUF, INI, router live/config esistente),
 * escludendo i modelli marcati incompatible e fondendo metriche dal registro.
 */
export function buildCandidatePool(options: BuildCandidatePoolOptions): {
  candidateMap: Map<string, ModelCandidateInfo>;
  hasRealDiscovery: boolean;
} {
  const candidateMap = new Map<string, ModelCandidateInfo>();
  const registry = options.registry;
  const testedIds = options.testedIds;
  const hasDiscoveredSnapshot = options.discoveredModels !== undefined;
  const discoveredIds = new Set((options.discoveredModels ?? []).map((m) => m.id));
  const incompatibleDiscovered = new Set(
    (options.discoveredModels ?? [])
      .filter((m) => m.status === "incompatible")
      .map((m) => m.id),
  );

  const addCandidate = (
    id: string,
    partial: Omit<ModelCandidateInfo, "id" | "status" | "prefillTokPerSec" | "genTokPerSec"> & {
      status?: ModelCandidateInfo["status"];
      prefillTokPerSec?: number;
      genTokPerSec?: number;
    },
  ) => {
    if (!id || candidateMap.has(id)) return;
    const reg = registry?.[id];
    if (
      reg?.status === "incompatible" ||
      partial.status === "incompatible" ||
      incompatibleDiscovered.has(id)
    ) {
      return;
    }
    const isTested = testedIds ? id in testedIds : false;
    candidateMap.set(id, {
      id,
      sizeGb: partial.sizeGb,
      device: reg?.device || partial.device,
      isMoE: partial.isMoE,
      status: reg?.status === "certified" || isTested ? "certified" : (partial.status ?? "untested"),
      prefillTokPerSec: reg?.metrics?.prefillTokPerSec ?? partial.prefillTokPerSec,
      genTokPerSec: reg?.metrics?.genTokPerSec ?? partial.genTokPerSec,
    });
  };

  for (const m of options.discoveredModels ?? []) {
    addCandidate(m.id, {
      sizeGb: m.sizeGb,
      device: m.device,
      isMoE: m.metadata?.is_moe,
      status: m.status,
      prefillTokPerSec: m.metrics?.prefillTokPerSec,
      genTokPerSec: m.metrics?.genTokPerSec,
    });
  }
  for (const [id, cfg] of Object.entries(options.ini?.models ?? {})) {
    if (hasDiscoveredSnapshot && !discoveredIds.has(id)) continue;
    addCandidate(id, { device: cfg.device });
  }
  for (const id of options.extraIds ?? []) {
    addCandidate(id, {});
  }

  return { candidateMap, hasRealDiscovery: candidateMap.size > 0 };
}

/**
 * Risolve un riferimento modello (model, small_model o agente): usa override esplicito
 * se presente, sostituisce il default legacy (o qualsiasi `hexagon/*` rimosso quando
 * `pruneMissingHexagonRef` e' attivo) se assente dai modelli reali, altrimenti preserva.
 */
export function resolveConfiguredModelRef(options: {
  existingValue: string | undefined;
  explicitOverride?: string;
  discoveredId: string;
  legacyDefaultId?: string;
  hasRealDiscovery: boolean;
  pruneMissingHexagonRef?: boolean;
  candidateMap: Map<string, ModelCandidateInfo>;
}): string {
  if (options.explicitOverride) return `hexagon/${options.explicitOverride}`;
  if (!options.existingValue) return `hexagon/${options.discoveredId}`;
  if (options.existingValue.startsWith("hexagon/")) {
    const existingId = options.existingValue.slice("hexagon/".length);
    const isLegacyOrDefault =
      LEGACY_DEFAULT_MODEL_IDS.has(existingId) ||
      (options.legacyDefaultId !== undefined && existingId === options.legacyDefaultId);
    const missingFromDiscovery = !options.candidateMap.has(existingId);
    if (
      (options.hasRealDiscovery && missingFromDiscovery && (isLegacyOrDefault || options.pruneMissingHexagonRef)) ||
      (!options.hasRealDiscovery && options.pruneMissingHexagonRef && missingFromDiscovery)
    ) {
      return `hexagon/${options.discoveredId}`;
    }
  }
  return options.existingValue;
}

/**
 * Costruisce l'oggetto provider per Kilo Code con host, porta, modelli live opzionali
 * e stato dal registro models-registry.json.
 */
export function buildHexagonProvider(
  ini?: ModelsIni,
  options: {
    host?: string;
    port?: number;
    liveModels?: string[];
    discoveredModels?: DiscoveredModel[];
    registry?: ModelsRegistry;
    timeout?: number;
    backend?: RuntimeBackendKind;
    binPath?: string;
    orchestrator?: OrchestratorKind;
    llamaSwapExe?: string;
    includeTestedDefaults?: boolean;
  } = {},
): HexagonProviderConfig {
  const base: HexagonProviderConfig =
    options.includeTestedDefaults === false
      ? {
          name: "Hexagon Local Runtime",
          npm: "@ai-sdk/openai-compatible",
          options: {
            baseURL: `http://${ROUTER_HOST}:${ROUTER_PORT}/v1`,
            apiKey: "local",
            timeout: DEFAULT_PROVIDER_TIMEOUT_MS,
          },
          models: {},
        }
      : baseBuildHexagonProvider(ini, options.registry);
  if (options.discoveredModels !== undefined) {
    const validDiscoveredIds = new Set(
      options.discoveredModels
        .filter((m) => m.id && m.status !== "incompatible" && options.registry?.[m.id]?.status !== "incompatible")
        .map((m) => m.id),
    );
    const liveIds = new Set((options.liveModels ?? []).filter(Boolean));
    for (const id of Object.keys(base.models)) {
      if (!validDiscoveredIds.has(id) && !liveIds.has(id)) {
        delete base.models[id];
      }
    }
  }
  if (options.discoveredModels) {
    for (const m of options.discoveredModels) {
      if (!m.id || m.status === "incompatible") continue;
      if (options.registry?.[m.id]?.status === "incompatible") continue;
      const existingEntry = base.models[m.id];
      const ctx = existingEntry?.limit.context ?? m.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      base.models[m.id] = {
        name: existingEntry?.name ?? `${m.id} (${m.device || "HTP0"})`,
        limit: {
          context: ctx,
          output: outputLimitFor(ctx),
        },
      };
    }
  }
  if (options.liveModels) {
    for (const mid of options.liveModels) {
      if (!mid || base.models[mid] || isNonPrimarySplitFile(mid)) continue;
      if (options.registry?.[mid]?.status === "incompatible") continue;
      const reg = options.registry?.[mid];
      const ctx =
        reg?.status === "certified" && typeof reg.contextWindow === "number" && reg.contextWindow > 0
          ? reg.contextWindow
          : DEFAULT_CONTEXT_WINDOW;
      const labelDevice = reg?.device || (options.backend === "geniex-native" ? "GenieX" : "HTP0");
      base.models[mid] = {
        name: `${mid} (${labelDevice})`,
        limit: {
          context: ctx,
          output: outputLimitFor(ctx),
        },
      };
    }
  }
  if (options.host || options.port) {
    const host = options.host ?? ROUTER_HOST;
    const port = options.port ?? ROUTER_PORT;
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    base.options.baseURL = `http://${formattedHost}:${port}/v1`;
  }
  if (options.backend) {
    base.options.backend = options.backend;
  }
  if (options.binPath) {
    base.options.binPath = options.binPath;
  }
  if (options.orchestrator) {
    base.options.orchestrator = options.orchestrator;
  }
  if (options.llamaSwapExe) {
    base.options.llamaSwapExe = options.llamaSwapExe;
  }
  if (
    typeof options.timeout === "number" &&
    Number.isFinite(options.timeout) &&
    options.timeout > 0
  ) {
    base.options.timeout = options.timeout;
  } else if (base.options.timeout === undefined) {
    base.options.timeout = DEFAULT_PROVIDER_TIMEOUT_MS;
  }
  return base;
}

export interface KiloCompactionConfig {
  auto?: boolean;
  prune?: boolean;
  keep?: { tokens?: number; [key: string]: unknown };
  buffer?: number | string;
  reserved?: number;
  preserve_recent_tokens?: number;
  tail_turns?: number;
  [key: string]: unknown;
}

/**
 * Parametri di compattazione predefiniti per sessioni locali a contesto 65k:
 * attiva pruning dei vecchi tool output, riduce la coda verbatim a 6.000 token
 * e mantiene un buffer coerente col limite di output da 8.192 token.
 */
export const DEFAULT_COMPACTION_CONFIG: Readonly<{
  auto: boolean;
  prune: boolean;
  keep: { tokens: number };
  buffer: number;
}> = {
  auto: true,
  prune: true,
  keep: { tokens: 6_000 },
  buffer: 8_192,
};

/**
 * Unisce la configurazione di compattazione esistente con i default locali sicuri,
 * preservando qualsiasi override esplicito dell'utente (inclusi alias legacy).
 */
export function resolveCompactionConfig(
  existing?: KiloCompactionConfig,
): KiloCompactionConfig {
  const rec = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
  const hasKeepTokens =
    (typeof rec.keep?.tokens === "number" && Number.isFinite(rec.keep.tokens)) ||
    (typeof rec.preserve_recent_tokens === "number" && Number.isFinite(rec.preserve_recent_tokens));
  const hasBuffer =
    rec.buffer !== undefined ||
    (typeof rec.reserved === "number" && Number.isFinite(rec.reserved));

  const extraEntries = Object.fromEntries(
    Object.entries(rec).filter(
      ([k]) =>
        k !== "auto" &&
        k !== "prune" &&
        k !== "keep" &&
        k !== "preserve_recent_tokens" &&
        k !== "buffer" &&
        k !== "reserved",
    ),
  );

  return {
    auto: typeof rec.auto === "boolean" ? rec.auto : DEFAULT_COMPACTION_CONFIG.auto,
    prune: typeof rec.prune === "boolean" ? rec.prune : DEFAULT_COMPACTION_CONFIG.prune,
    ...(hasKeepTokens
      ? {
          ...(rec.keep !== undefined ? { keep: rec.keep } : {}),
          ...(rec.preserve_recent_tokens !== undefined
            ? { preserve_recent_tokens: rec.preserve_recent_tokens }
            : {}),
        }
      : { keep: { tokens: DEFAULT_COMPACTION_CONFIG.keep.tokens } }),
    ...(hasBuffer
      ? {
          ...(rec.buffer !== undefined ? { buffer: rec.buffer } : {}),
          ...(rec.reserved !== undefined ? { reserved: rec.reserved } : {}),
        }
      : { buffer: DEFAULT_COMPACTION_CONFIG.buffer }),
    ...extraEntries,
  };
}

export function dedupePluginSpecifiers(plugins: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const spec of plugins) {
    const trimmed = spec.trim();
    if (!trimmed) continue;
    const isAbsPath =
      /^[a-zA-Z]:[\\/]/.test(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\\\") ||
      trimmed.startsWith("file:");
    const key = isAbsPath ? normalizePathForCompare(trimmed.replace(/^file:\/\/\/?/i, "")) : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export interface KiloConfig {
  $schema?: string;
  plugin?: string[];
  provider?: Record<string, unknown>;
  model?: string;
  small_model?: string;
  compaction?: KiloCompactionConfig;
  agent?: Record<string, { model?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/**
 * Risolve il percorso della configurazione globale di Kilo:
 * %USERPROFILE%/.config/kilo/kilo.jsonc (o kilo.json se presente).
 */
export function resolveGlobalConfigPath(
  customDir?: string,
  exists: (path: string) => boolean = existsSync,
): string {
  const base = customDir ?? join(homedir(), ".config", "kilo");
  const jsonc = join(base, GLOBAL_CONFIG_NAME);
  const json = join(base, "kilo.json");
  if (exists(json) && !exists(jsonc)) return json;
  return jsonc;
}

export interface SetupConfigOptions {
  workspaceDir?: string;
  configDir?: string;
  iniPath?: string;
  registryPath?: string;
  registry?: ModelsRegistry;
  host?: string;
  port?: number;
  backend?: RuntimeBackendKind;
  binPath?: string;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  skipIni?: boolean;
  liveModels?: string[];
  discoveredModels?: DiscoveredModel[];
  mainModel?: string;
  smallModel?: string;
  pluginSpecifier?: string;
  /** Se true, evita di sovrascrivere un kilo.json portabile ("models": {}, "hexagon/default") durante sync automatici. */
  preservePortableBaseline?: boolean;
  readFile?: ReadFileFn;
  writeFile?: WriteFileFn;
  exists?: (path: string) => boolean | Promise<boolean>;
  mkdir?: MkdirFn;
  now?: NowFn;
}

/** Verifica se un kilo.json esistente usa la configurazione base portabile senza modelli locali materiali. */
export function isPortablePlaceholderConfig(cfg: KiloConfig): boolean {
  const providers = cfg.provider as Record<string, unknown> | undefined;
  const hex = providers?.hexagon as Record<string, unknown> | undefined;
  if (!hex || typeof hex !== "object" || Array.isArray(hex)) return false;
  const models = hex.models;
  if (models !== undefined) {
    if (typeof models !== "object" || models === null || Array.isArray(models)) return false;
    if (Object.keys(models).length > 0) return false;
  }
  const defaultRef = `hexagon/${DEFAULT_MODEL_ID}`;
  if (cfg.model !== undefined && cfg.model !== defaultRef) return false;
  if (cfg.small_model !== undefined && cfg.small_model !== defaultRef) return false;
  if (cfg.agent?.explore?.model !== undefined && cfg.agent.explore.model !== defaultRef) {
    return false;
  }
  if (cfg.agent?.ask?.model !== undefined && cfg.agent.ask.model !== defaultRef) {
    return false;
  }
  return true;
}

export interface SetupResult {
  updated: boolean;
  targetPath: string;
  backupPath?: string;
  modelCount: number;
  mainModel?: string;
  smallModel?: string;
  backend?: RuntimeBackendKind;
  orchestrator?: OrchestratorKind;
}

function formatBackupTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** Verifica se `binPath` coincide con il percorso predefinito (`%USERPROFILE%/llama-cpp/llama-bin-win-cpu-arm64`). */
export function isDefaultBinPath(
  binPath: string,
  defaultBinPath: string = defaultPaths().binPath,
): boolean {
  if (!binPath.trim()) return false;
  return normalizePathForCompare(binPath) === normalizePathForCompare(defaultBinPath);
}

/**
 * Installa o aggiorna il provider Hexagon nella configurazione globale o di workspace.
 * Rifiuta la sovrascrittura se il target esiste ma non e' JSON/JSONC valido;
 * se il target esiste ed e' valido, crea un backup con timestamp prima di scrivere.
 */
export async function installProviderConfig(
  options: SetupConfigOptions = {},
): Promise<SetupResult> {
  const readFile = options.readFile ?? (async (p) => readFileSync(p, "utf-8"));
  const writeFile = options.writeFile ?? (async (p, c) => writeFileSync(p, c, "utf-8"));
  const exists = options.exists ?? (async (p) => existsSync(p));
  const mkdir: MkdirFn =
    options.mkdir ??
    (options.writeFile
      ? async () => {}
      : (p) => {
          mkdirSync(p, { recursive: true });
        });
  const now = options.now ?? (() => Date.now());

  let iniContent = "";
  if (!options.skipIni) {
    let iniPath = options.iniPath;
    if (!iniPath) {
      const wsIni = options.workspaceDir ? join(options.workspaceDir, "hexagon-models.ini") : undefined;
      const localAppData = process.env.LOCALAPPDATA;
      const userIni = localAppData ? join(localAppData, "Hexagon", "hexagon-models.ini") : undefined;
      if (wsIni && (await exists(wsIni))) {
        iniPath = wsIni;
      } else if (userIni && (await exists(userIni))) {
        iniPath = userIni;
      } else if (await exists(BUNDLED_INI_PATH)) {
        iniPath = BUNDLED_INI_PATH;
      } else {
        iniPath = resolveIniPath({ workspaceDir: options.workspaceDir, exists: () => false });
      }
    }
    try {
      iniContent = await readFile(iniPath);
    } catch {
      /* fallback: parsing INI vuoto */
    }
  }
  const ini = parseModelsIni(iniContent);
  let registry = options.registry;
  if (
    !registry &&
    (options.registryPath ||
      (options.readFile && options.exists) ||
      (!options.readFile && !options.exists))
  ) {
    const regPath = options.registryPath ?? defaultRegistryPath();
    if (await exists(regPath)) {
      registry = await loadRegistry(regPath, { readFile });
    }
  }

  let targetPath: string;
  if (options.workspaceDir) {
    targetPath = join(options.workspaceDir, "kilo.json");
  } else {
    const base = options.configDir ?? join(homedir(), ".config", "kilo");
    const jsonc = join(base, GLOBAL_CONFIG_NAME);
    const json = join(base, "kilo.json");
    const hasJson = await exists(json);
    const hasJsonc = await exists(jsonc);
    targetPath = resolveGlobalConfigPath(base, (p) =>
      p === json ? hasJson : hasJsonc,
    );
  }

  let existing: KiloConfig = {};
  let originalRaw: string | undefined;
  let fileExisted = false;

  if (options.exists) {
    if (await options.exists(targetPath)) {
      originalRaw = await readFile(targetPath);
      fileExisted = true;
    }
  } else {
    try {
      originalRaw = await readFile(targetPath);
      fileExisted = true;
    } catch (err) {
      if (!options.readFile && (err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      /* il file non esiste ancora */
    }
  }

  if (fileExisted) {
    let parsed: unknown;
    try {
      parsed = parseJsonc(originalRaw ?? "");
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Configurazione esistente in ${targetPath} non parsabile (${reason}); file lasciato intatto.`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(
        `Configurazione esistente in ${targetPath} non valida (atteso oggetto JSON); file lasciato intatto.`,
      );
    }
    existing = parsed as KiloConfig;
  }

  const existingProviders = (existing.provider as Record<string, unknown>) ?? {};
  const existingHex = existingProviders.hexagon as Record<string, unknown> | undefined;
  const existingHexOpts =
    existingHex && typeof existingHex === "object" && existingHex.options && typeof existingHex.options === "object"
      ? (existingHex.options as Record<string, unknown>)
      : undefined;

  const resolvedBackend =
    options.backend ??
    (typeof existingHexOpts?.backend === "string"
      ? (existingHexOpts.backend as RuntimeBackendKind)
      : undefined);
  const rawResolvedBinPath =
    options.binPath?.trim() ||
    (typeof existingHexOpts?.binPath === "string" ? existingHexOpts.binPath.trim() : "") ||
    undefined;
  const resolvedBinPath =
    rawResolvedBinPath && !isDefaultBinPath(rawResolvedBinPath)
      ? rawResolvedBinPath
      : undefined;
  const resolvedOrchestrator =
    options.orchestrator ??
    (typeof existingHexOpts?.orchestrator === "string" && existingHexOpts.orchestrator.trim()
      ? (existingHexOpts.orchestrator.trim() as OrchestratorKind)
      : undefined);
  const resolvedLlamaSwapExe =
    options.llamaSwapExe?.trim() ||
    (typeof existingHexOpts?.llamaSwapExe === "string" ? existingHexOpts.llamaSwapExe.trim() : "") ||
    undefined;

  const provider = buildHexagonProvider(ini, {
    host: options.host,
    port: options.port,
    liveModels: options.liveModels,
    discoveredModels: options.discoveredModels,
    registry,
    backend: resolvedBackend,
    binPath: resolvedBinPath,
    orchestrator: resolvedOrchestrator,
    llamaSwapExe: resolvedLlamaSwapExe,
    includeTestedDefaults: !(
      resolvedBackend === "geniex-native" && (options.liveModels?.length ?? 0) > 0
    ),
  });
  if (
    !options.host &&
    !options.port &&
    typeof existingHexOpts?.baseURL === "string" &&
    existingHexOpts.baseURL.trim()
  ) {
    provider.options.baseURL = existingHexOpts.baseURL;
  }
  if (typeof existingHexOpts?.apiKey === "string" && existingHexOpts.apiKey) {
    provider.options.apiKey = existingHexOpts.apiKey;
  }
  if (
    typeof existingHexOpts?.timeout === "number" &&
    Number.isFinite(existingHexOpts.timeout) &&
    existingHexOpts.timeout > 0
  ) {
    provider.options.timeout = existingHexOpts.timeout;
  }
  const modelKeys = Object.keys(provider.models);

  // Costruisce il pool dei modelli realmente presenti (cache / INI / router live / registry certified).
  const { candidateMap, hasRealDiscovery } = buildCandidatePool({
    discoveredModels: options.discoveredModels,
    ini,
    extraIds: options.liveModels,
    registry,
  });
  const selectionPool: ModelCandidateInfo[] = hasRealDiscovery
    ? [...candidateMap.values()]
    : modelKeys.map((id) => ({
        id,
        status: registry?.[id]?.status === "certified" ? "certified" : "untested",
        prefillTokPerSec: registry?.[id]?.metrics?.prefillTokPerSec,
        genTokPerSec: registry?.[id]?.metrics?.genTokPerSec,
      }));

  const selected = selectBestModels(selectionPool);
  const mainModel = options.mainModel ?? selected.mainModel;
  const smallModel = options.smallModel ?? selected.smallModel;

  const normalizeOpt = (val: unknown): string | undefined =>
    typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
  const existingBaseUrl =
    normalizeOpt(existingHexOpts?.baseURL) ?? `http://${ROUTER_HOST}:${ROUTER_PORT}/v1`;
  const hasExplicitSetupOverride = Boolean(
    options.mainModel ||
      options.smallModel ||
      ((options.host || options.port) && provider.options.baseURL !== existingBaseUrl) ||
      (options.backend && options.backend !== normalizeOpt(existingHexOpts?.backend)) ||
      (options.binPath && options.binPath !== normalizeOpt(existingHexOpts?.binPath)) ||
      (options.orchestrator &&
        options.orchestrator !== normalizeOpt(existingHexOpts?.orchestrator)) ||
      (options.llamaSwapExe &&
        options.llamaSwapExe !== normalizeOpt(existingHexOpts?.llamaSwapExe)),
  );
  if (
    options.preservePortableBaseline &&
    options.workspaceDir &&
    fileExisted &&
    !hasExplicitSetupOverride &&
    isPortablePlaceholderConfig(existing)
  ) {
    return {
      updated: false,
      targetPath,
      modelCount: modelKeys.length,
      mainModel,
      smallModel,
      ...(resolvedBackend ? { backend: resolvedBackend } : {}),
      ...(resolvedOrchestrator ? { orchestrator: resolvedOrchestrator } : {}),
    };
  }

  const mergedProviders = { ...existingProviders, hexagon: provider };

  const existingPlugins = Array.isArray(existing.plugin) ? existing.plugin : [];
  const hasWorkspacePlugin = options.workspaceDir
    ? Boolean(await exists(join(options.workspaceDir, "plugins", "hexagon-runtime")))
    : false;
  const defaultPlugin = resolvePluginSpecifier({
    ...options,
    exists: () => hasWorkspacePlugin,
  });
  // Sostituisce eventuali specifier astratti non risolvibili ("@hexagon/kilo-plugin") e deduplica path su Windows
  const cleanedPlugins = dedupePluginSpecifiers(
    existingPlugins.map((p) =>
      p === "@hexagon/kilo-plugin" && defaultPlugin !== "@hexagon/kilo-plugin"
        ? defaultPlugin
        : p,
    ),
  );
  const mergedPlugins = dedupePluginSpecifiers([...cleanedPlugins, defaultPlugin]);

  const pruneMissingHexagonRef =
    options.discoveredModels !== undefined ||
    (resolvedBackend === "geniex-native" && options.liveModels !== undefined);

  const assignments = resolveModelAssignments({
    existingModel: existing.model,
    existingSmallModel: existing.small_model,
    existingAgents: existing.agent,
    explicitMainModel: options.mainModel,
    explicitSmallModel: options.smallModel,
    selectedMainModel: mainModel,
    selectedSmallModel: smallModel,
    hasRealDiscovery,
    pruneMissingHexagonRef,
    candidateMap,
  });

  const mergedConfig: KiloConfig = {
    $schema: existing.$schema ?? "https://app.kilo.ai/config.json",
    ...existing,
    plugin: mergedPlugins,
    provider: mergedProviders,
    model: assignments.model,
    small_model: assignments.small_model,
    compaction: resolveCompactionConfig(existing.compaction),
    agent: assignments.agent,
    ...(existing.permission === undefined
      ? {
          permission: {
            read: { "*": "allow" },
            edit: { "*": "ask" },
            write: { "*": "ask" },
            bash: { "*": "ask", "git status *": "allow" },
            task: "ask",
          },
        }
      : {}),
  };

  const content = `${JSON.stringify(mergedConfig, null, 2)}\n`;
  if (fileExisted && originalRaw === content) {
    return {
      updated: false,
      targetPath,
      modelCount: modelKeys.length,
      mainModel,
      smallModel,
      ...(resolvedBackend ? { backend: resolvedBackend } : {}),
      ...(resolvedOrchestrator ? { orchestrator: resolvedOrchestrator } : {}),
    };
  }

  const dir = dirname(targetPath);
  if (!(await exists(dir))) {
    await mkdir(dir);
  }

  let backupPath: string | undefined;
  if (fileExisted && originalRaw !== undefined) {
    const stamp = formatBackupTimestamp(new Date(now()));
    let candidate = `${targetPath}.bak-${stamp}`;
    let suffix = 1;
    while (await exists(candidate)) {
      candidate = `${targetPath}.bak-${stamp}-${suffix++}`;
    }
    backupPath = candidate;
    await writeFile(backupPath, originalRaw);
  }

  await writeFile(targetPath, content);

  return {
    updated: true,
    targetPath,
    backupPath,
    modelCount: modelKeys.length,
    mainModel,
    smallModel,
    ...(resolvedBackend ? { backend: resolvedBackend } : {}),
    ...(resolvedOrchestrator ? { orchestrator: resolvedOrchestrator } : {}),
  };
}

export function resolveModelAssignments(options: {
  existingModel?: string;
  existingSmallModel?: string;
  existingAgents?: Record<string, { model?: string; [key: string]: unknown } | undefined>;
  explicitMainModel?: string;
  explicitSmallModel?: string;
  selectedMainModel: string;
  selectedSmallModel: string;
  hasRealDiscovery: boolean;
  pruneMissingHexagonRef: boolean;
  candidateMap: Map<string, ModelCandidateInfo>;
}): {
  model: string;
  small_model: string;
  agent: NonNullable<KiloConfig["agent"]>;
} {
  const resolveField = (
    existingValue: string | undefined,
    explicitOverride: string | undefined,
    discoveredId: string,
  ): string =>
    resolveConfiguredModelRef({
      existingValue,
      explicitOverride,
      discoveredId,
      hasRealDiscovery: options.hasRealDiscovery,
      pruneMissingHexagonRef: options.pruneMissingHexagonRef,
      candidateMap: options.candidateMap,
    });

  const existingAgents = options.existingAgents ?? {};
  return {
    model: resolveField(options.existingModel, options.explicitMainModel, options.selectedMainModel),
    small_model: resolveField(
      options.existingSmallModel,
      options.explicitSmallModel,
      options.selectedSmallModel,
    ),
    agent: {
      ...existingAgents,
      explore: {
        ...existingAgents.explore,
        model: resolveField(
          existingAgents.explore?.model,
          options.explicitSmallModel,
          options.selectedSmallModel,
        ),
      },
      ask: {
        ...existingAgents.ask,
        model: resolveField(
          existingAgents.ask?.model,
          options.explicitSmallModel,
          options.selectedSmallModel,
        ),
      },
    },
  };
}
