/**
 * presets.ts — Verifica e riconciliazione agnostica dei profili certificati all'avvio del plugin.
 *
 * Seleziona i modelli idonei esclusivamente per **famiglia/architettura, versione/taglia e quantizzazione**
 * (senza dipendere da ID o nomi file specifici):
 *   - Famiglia/versione: `qwen4` / `qwen4exp` (MoE heavy nella banda `22.5–31.0 GB`)
 *   - Quantizzazione: `Q4_0` (non K-Quant / non sub-byte)
 *
 * Per ogni modello idoneo trovato nell'INI garantisce:
 *   1. Profilo `<id>` Default "Long-Context Coding" (`b13041` / `56354d9`, `HTP0,GPUOpenCL`, `-ts 95,5`, KV `f16`, `-c 65536`, `-lm none`, `-cram 8192`, `-ot`, `--reasoning-budget 0`, `--poll 100`)
 *   2. Profilo `<id>-Quiet` Secondario "Quiet / Thermal-Cap" (`b13041` / `56354d9`, `HTP0` + MTP, KV `f16`, `-c 65536`, `-lm none`, `-cram 8192`, `-ot`, `--poll 100`)
 * e allinea la configurazione globale Kilo (`~/.config/kilo/kilo.jsonc` / `kilo.json`) se mancante o obsoleta.
 */
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { installProviderConfig } from "./config.js";
import type { DiscoveredModel } from "./discovery.js";
import { parseModelsIni } from "./process.js";

type IniModelEntry = ReturnType<typeof parseModelsIni>["models"][string];
import { DEFAULT_CACHE_RAM_MIB, getHardwarePolicy } from "./tuning.js";
import type {
  ExistsFn,
  MkdirFn,
  OrchestratorKind,
  ReadFileFn,
  RuntimeBackendKind,
  WriteFileFn,
} from "./types.js";
import { estimateSizeGbFromId, parseJsonc } from "./utils.js";

const QUIET_SUFFIX = "-Quiet";
const OT_EMBEDDING_CPU = "^(per_layer_token_embd|token_embd)\\.weight$=CPU";

export interface ReconcilePresetsOptions {
  iniPath: string;
  workspaceDir?: string;
  localAppData?: string;
  discoveredModels?: DiscoveredModel[];
  configDir?: string;
  userHome?: string;
  registryPath?: string;
  host?: string;
  port?: number;
  backend?: RuntimeBackendKind;
  binPath?: string;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  exists: ExistsFn;
  readFile: ReadFileFn;
  writeFile: WriteFileFn;
  mkdir?: MkdirFn;
}

export interface ReconcilePresetsResult {
  hasCertifiedPresets: boolean;
  iniUpdated: boolean;
  globalConfigUpdated: boolean;
  matchedModelIds: string[];
}

/**
 * Classifica agnostica basata su famiglia/architettura (`qwen4*`), banda di taglia heavy MoE
 * (`22.5–31.0 GB`) e quantizzazione (`Q4_0`), usando metadati GGUF se disponibili o fallback su INI.
 */
export function isEligibleForDualQwen4Preset(
  entry: IniModelEntry,
  discovered?: DiscoveredModel,
): boolean {
  if (!entry.model || entry.name.endsWith(QUIET_SUFFIX)) return false;

  const { moeGpuMax, heavyMoeMax } = getHardwarePolicy().memoryBandsGb;
  const meta = discovered?.metadata;

  const arch = (meta?.architecture ?? "").toLowerCase();
  const isQwen4Family =
    arch.startsWith("qwen4") ||
    /\bqwen[-_]?4\b/i.test(entry.name) ||
    /\bqwen[-_]?4\b/i.test(entry.model);
  if (!isQwen4Family) return false;

  const quantName = (meta?.quant_name ?? "").trim();
  const fileType = typeof meta?.file_type === "number" ? meta.file_type : undefined;
  const isQ4_0 =
    quantName === "Q4_0" ||
    fileType === 2 ||
    (!quantName && /(?:^|[-_])q4_0(?:$|[-_.])/i.test(`${entry.name} ${entry.model}`));
  if (!isQ4_0) return false;

  if (discovered?.sizeGb && discovered.sizeGb > 0) {
    return discovered.sizeGb > moeGpuMax && discovered.sizeGb <= heavyMoeMax;
  }
  const estSizeGb = estimateSizeGbFromId(entry.name) ?? estimateSizeGbFromId(entry.model) ?? 0;
  return (
    /\b35b\b/i.test(`${entry.name} ${entry.model}`) ||
    (estSizeGb > moeGpuMax && estSizeGb <= heavyMoeMax)
  );
}

function renderPresetSection(
  name: string,
  comment: string,
  kvPairs: Array<[string, string | undefined]>,
): string {
  const lines = [comment, `[${name}]`];
  for (const [k, v] of kvPairs) {
    if (v !== undefined && v !== "") {
      lines.push(`${k} = ${v}`);
    }
  }
  return lines.join("\n");
}

function upsertIniSection(iniText: string, sectionName: string, renderedSection: string): string {
  const lines = iniText.replace(/\r\n/g, "\n").split("\n");
  const headerRe = new RegExp(`^\\s*\\[${sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*$`);
  const startIdx = lines.findIndex((l) => headerRe.test(l));
  if (startIdx < 0) {
    const trimmed = iniText.replace(/\s+$/, "");
    return trimmed ? `${trimmed}\n\n${renderedSection}\n` : `${renderedSection}\n`;
  }
  let commentStart = startIdx;
  while (commentStart > 0 && /^\s*[#;]/.test(lines[commentStart - 1])) {
    commentStart--;
  }
  let endIdx = startIdx + 1;
  while (endIdx < lines.length && !/^\s*\[[^\]]+\]\s*$/.test(lines[endIdx])) {
    endIdx++;
  }
  while (endIdx > startIdx + 1 && /^\s*(?:[#;].*)?$/.test(lines[endIdx - 1])) {
    endIdx--;
  }
  const before = lines.slice(0, commentStart);
  const after = lines.slice(endIdx);
  const out = [...before, ...renderedSection.split("\n"), ...after].join("\n").replace(/\n{3,}/g, "\n\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

function sectionMatches(
  entry: IniModelEntry | undefined,
  expected: {
    device: string;
    ctxSize: number;
    tensorSplit?: string;
    flags: Record<string, string | undefined>;
  },
): boolean {
  if (!entry) return false;
  if (entry.device !== expected.device) return false;
  if ((entry.ctxSize ?? 0) !== expected.ctxSize) return false;
  if ((entry.tensorSplit ?? undefined) !== expected.tensorSplit) return false;
  if (entry.flags["override-kv"] !== undefined) return false;
  for (const [k, v] of Object.entries(expected.flags)) {
    if (entry.flags[k] !== v) return false;
  }
  return true;
}

export interface ReconcileIniTextOptions {
  discoveredModels?: DiscoveredModel[];
  userHome?: string;
  includeServerExe?: boolean;
  exists: ExistsFn;
}

export interface ReconcileIniTextResult {
  hasCertifiedPresets: boolean;
  iniUpdated: boolean;
  iniText: string;
  matchedModelIds: string[];
}

const DEFAULT_QWEN4_SHARED_FLAGS: Record<string, string | undefined> = {
  "cache-type-k": "f16",
  "cache-type-v": "f16",
  "load-mode": "none",
  "cache-ram": String(DEFAULT_CACHE_RAM_MIB),
  "override-tensor": OT_EMBEDDING_CPU,
  "reasoning-budget": "0",
  "cache-prompt": "true",
  poll: "100",
};

/**
 * Verifica se una sezione INI di un modello qwen4 heavy Q4_0 e' gia' riconciliata
 * sul profilo Default "Long-Context Coding" (`HTP0,GPUOpenCL` `-ts 95,5`), cosi'
 * `syncDiscoveredModelsToIni` non la sovrascrive.
 */
export function isReconciledDualQwen4DefaultSection(
  entry: IniModelEntry | undefined,
  discovered?: DiscoveredModel,
): boolean {
  if (!entry || !isEligibleForDualQwen4Preset(entry, discovered)) return false;
  return sectionMatches(entry, {
    device: "HTP0,GPUOpenCL",
    ctxSize: 65536,
    tensorSplit: "95,5",
    flags: DEFAULT_QWEN4_SHARED_FLAGS,
  });
}

/**
 * Riconcilia in memoria il contenuto di `hexagon-models.ini` applicando i due profili
 * certificati (`<id>` HTP0,GPUOpenCL 95,5 Long-Context Coding e `<id>-Quiet` HTP0 + MTP) ai modelli idonei.
 */
export async function reconcileIniTextWithCertifiedPresets(
  iniText: string,
  options: ReconcileIniTextOptions,
): Promise<ReconcileIniTextResult> {
  if (!iniText) {
    return { hasCertifiedPresets: false, iniUpdated: false, iniText, matchedModelIds: [] };
  }

  const parsed = parseModelsIni(iniText);
  const discoveredById = new Map((options.discoveredModels ?? []).map((m) => [m.id, m]));
  const eligibleEntries = Object.values(parsed.models).filter((entry) =>
    isEligibleForDualQwen4Preset(entry, discoveredById.get(entry.name)),
  );

  if (eligibleEntries.length === 0) {
    return { hasCertifiedPresets: false, iniUpdated: false, iniText, matchedModelIds: [] };
  }

  const userHome = options.userHome ?? homedir();
  const includeServerExe = options.includeServerExe ?? true;
  const hybridNpuExe = join(userHome, "llama-cpp", "llama-bin-win-cpu-arm64", "llama-server.exe");
  const presetExe = includeServerExe && (await options.exists(hybridNpuExe)) ? hybridNpuExe : undefined;

  const defaultExpectedFlags: Record<string, string | undefined> = {
    ...DEFAULT_QWEN4_SHARED_FLAGS,
    ...(presetExe ? { "server-exe": presetExe } : {}),
  };
  const quietExpectedFlags: Record<string, string | undefined> = {
    "cache-type-k": "f16",
    "cache-type-v": "f16",
    "load-mode": "none",
    "cache-ram": String(DEFAULT_CACHE_RAM_MIB),
    "override-tensor": OT_EMBEDDING_CPU,
    "spec-type": "draft-mtp",
    "spec-draft-n-max": "2",
    "cache-prompt": "true",
    poll: "100",
    ...(presetExe ? { "server-exe": presetExe } : {}),
  };

  let nextIniText = iniText;
  const matchedModelIds: string[] = [];

  for (const baseEntry of eligibleEntries) {
    const baseId = baseEntry.name;
    const quietId = `${baseId}${QUIET_SUFFIX}`;
    matchedModelIds.push(baseId);

    const quietEntry = parsed.models[quietId];
    const defaultOk = sectionMatches(baseEntry, {
      device: "HTP0,GPUOpenCL",
      ctxSize: 65536,
      tensorSplit: "95,5",
      flags: defaultExpectedFlags,
    });
    const quietOk =
      quietEntry?.model === baseEntry.model &&
      sectionMatches(quietEntry, {
        device: "HTP0",
        ctxSize: 65536,
        tensorSplit: undefined,
        flags: quietExpectedFlags,
      });

    if (!defaultOk) {
      const renderedDefault = renderPresetSection(
        baseId,
        '# Profilo Default "Long-Context Coding" (56354d9 / b13041, HTP0,GPUOpenCL 95,5, f16 KV, reasoning off)',
        [
          ["model", baseEntry.model],
          ["device", "HTP0,GPUOpenCL"],
          ["tensor-split", "95,5"],
          ["ctx-size", "65536"],
          ["cache-type-k", "f16"],
          ["cache-type-v", "f16"],
          ["load-mode", "none"],
          ["cache-ram", String(DEFAULT_CACHE_RAM_MIB)],
          ["override-tensor", OT_EMBEDDING_CPU],
          ["reasoning-budget", "0"],
          ["cache-prompt", "true"],
          ["poll", "100"],
          ["server-exe", presetExe],
          ["mmproj", baseEntry.mmproj],
        ],
      );
      nextIniText = upsertIniSection(nextIniText, baseId, renderedDefault);
    }
    if (!quietOk) {
      const renderedQuiet = renderPresetSection(
        quietId,
        '# Profilo Secondario "Quiet / Thermal-Cap" (b13041 / 56354d9, 100% HTP0 + MTP, -31% W SoC)',
        [
          ["model", baseEntry.model],
          ["device", "HTP0"],
          ["ctx-size", "65536"],
          ["cache-type-k", "f16"],
          ["cache-type-v", "f16"],
          ["load-mode", "none"],
          ["cache-ram", String(DEFAULT_CACHE_RAM_MIB)],
          ["override-tensor", OT_EMBEDDING_CPU],
          ["spec-type", "draft-mtp"],
          ["spec-draft-n-max", "2"],
          ["cache-prompt", "true"],
          ["poll", "100"],
          ["server-exe", presetExe],
          ["mmproj", baseEntry.mmproj],
        ],
      );
      nextIniText = upsertIniSection(nextIniText, quietId, renderedQuiet);
    }
  }

  return {
    hasCertifiedPresets: true,
    iniUpdated: nextIniText !== iniText,
    iniText: nextIniText,
    matchedModelIds,
  };
}

async function syncSiblingIniIfExists(
  targetPath: string,
  primaryIniPath: string,
  nextIniText: string,
  exists: ExistsFn,
  readFile: ReadFileFn,
  writeFile: WriteFileFn,
): Promise<void> {
  if (targetPath.toLowerCase() === primaryIniPath.toLowerCase() || !(await exists(targetPath))) {
    return;
  }
  const existingRaw = await readFile(targetPath).catch(() => "");
  if (existingRaw !== nextIniText) {
    await writeFile(targetPath, nextIniText).catch(() => {});
  }
}

/**
 * Verifica all'avvio del plugin tutti i modelli in `iniPath` che soddisfano i criteri
 * agnostici (famiglia/taglia/quantizzazione) e aggiorna INI + configurazione globale Kilo se necessario.
 */
export async function reconcileCertifiedPresetsOnStartup(
  options: ReconcilePresetsOptions,
): Promise<ReconcilePresetsResult> {
  if (!(await options.exists(options.iniPath))) {
    return { hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] };
  }
  const iniText = await options.readFile(options.iniPath).catch(() => "");
  if (!iniText) {
    return { hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] };
  }

  const userHome = options.userHome ?? homedir();
  const reconciled = await reconcileIniTextWithCertifiedPresets(iniText, {
    discoveredModels: options.discoveredModels,
    userHome,
    exists: options.exists,
  });
  if (!reconciled.hasCertifiedPresets) {
    return { hasCertifiedPresets: false, iniUpdated: false, globalConfigUpdated: false, matchedModelIds: [] };
  }

  const { iniUpdated, iniText: nextIniText, matchedModelIds } = reconciled;
  if (iniUpdated) {
    if (options.mkdir) {
      await options.mkdir(dirname(options.iniPath));
    }
    await options.writeFile(options.iniPath, nextIniText);
  }

  if (options.workspaceDir) {
    await syncSiblingIniIfExists(
      join(options.workspaceDir, "hexagon-models.ini"),
      options.iniPath,
      nextIniText,
      options.exists,
      options.readFile,
      options.writeFile,
    );
  }
  const resolvedLocalAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (resolvedLocalAppData) {
    await syncSiblingIniIfExists(
      join(resolvedLocalAppData, "Hexagon", "hexagon-models.ini"),
      options.iniPath,
      nextIniText,
      options.exists,
      options.readFile,
      options.writeFile,
    );
  }

  let globalConfigUpdated = false;
  const resolvedConfigDir = options.configDir ?? join(userHome, ".config", "kilo");
  const jsoncPath = join(resolvedConfigDir, "kilo.jsonc");
  const jsonPath = join(resolvedConfigDir, "kilo.json");
  const globalCfgPath = (await options.exists(jsoncPath))
    ? jsoncPath
    : (await options.exists(jsonPath))
      ? jsonPath
      : undefined;

  if (globalCfgPath) {
    const rawGlobal = await options.readFile(globalCfgPath).catch(() => "");
    let needsGlobalSync = iniUpdated;
    if (!needsGlobalSync && rawGlobal) {
      try {
        const parsedCfg = parseJsonc(rawGlobal) as {
          provider?: { hexagon?: { models?: Record<string, { name?: unknown }> } };
        };
        const modelsObj = parsedCfg?.provider?.hexagon?.models;
        if (
          !modelsObj ||
          matchedModelIds.some((id) => {
            const baseCfg = modelsObj[id];
            const quietCfg = modelsObj[`${id}${QUIET_SUFFIX}`];
            return (
              !baseCfg ||
              !quietCfg ||
              (typeof baseCfg.name === "string" && !baseCfg.name.includes("HTP0,GPUOpenCL"))
            );
          })
        ) {
          needsGlobalSync = true;
        }
      } catch {
        // Ignora errori di parsing JSONC non fatali
      }
    }
    if (needsGlobalSync) {
      await installProviderConfig({
        configDir: options.configDir,
        iniPath: options.iniPath,
        registryPath: options.registryPath,
        host: options.host,
        port: options.port,
        backend: options.backend,
        binPath: options.binPath,
        orchestrator: options.orchestrator,
        llamaSwapExe: options.llamaSwapExe,
        readFile: options.readFile,
        writeFile: options.writeFile,
        exists: options.exists,
        mkdir: options.mkdir,
      });
      globalConfigUpdated = true;
    }
  }

  return { hasCertifiedPresets: true, iniUpdated, globalConfigUpdated, matchedModelIds };
}
