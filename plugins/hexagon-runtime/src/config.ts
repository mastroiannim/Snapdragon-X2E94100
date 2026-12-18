/**
 * config.ts — Selezione dinamica dei modelli main/small e candidate pool.
 *
 * Logica agnostica di scoring dei modelli realmente presenti in locale
 * (cache GGUF, INI, router live, registry certified). Nessun elenco statico.
 */
import type { DiscoveredModel } from "./discovery.js";
import { outputLimitFor } from "./models.js";
import { defaultPaths, type ModelsIni } from "./process.js";
import type { ModelsRegistry } from "./qualify.js";
import { estimateSizeGbFromId, normalizePathForCompare } from "./utils.js";

export { outputLimitFor as calculateOutputLimit, outputLimitFor };

export const DEFAULT_MODEL_ID = "default";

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

export interface BuildCandidatePoolOptions {
  discoveredModels?: DiscoveredModel[];
  ini?: ModelsIni;
  extraIds?: string[];
  registry?: ModelsRegistry;
  testedIds?: Readonly<Record<string, number>>;
}

/**
 * Raccoglie i candidati reali (cache GGUF, INI, router live/registry),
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

/** Verifica se `binPath` coincide con il percorso predefinito (`%USERPROFILE%/llama-cpp/llama-bin-win-cpu-arm64`). */
export function isDefaultBinPath(
  binPath: string,
  defaultBinPath: string = defaultPaths().binPath,
): boolean {
  if (!binPath.trim()) return false;
  return normalizePathForCompare(binPath) === normalizePathForCompare(defaultBinPath);
}
