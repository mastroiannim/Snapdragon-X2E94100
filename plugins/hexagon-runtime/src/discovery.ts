/**
 * discovery.ts — Scansione, ispezione e classificazione euristica dei modelli GGUF locali.
 *
 * Distingue modelli CERTIFIED (profilati) da UNTESTED (sperimentali), filtra gli mmproj
 * multimodali e calcola l'allocazione hardware ottimale (HTP0/GPUOpenCL) per lo Snapdragon X2 Elite.
 */
import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { installProviderConfig, selectBestModels } from "./config.js";
import { isNonPrimarySplitFile, parseGgufMetadata, type GgufMetadata } from "./gguf.js";
import { nodeIsDirectory, nodeListDir, nodeWriteFile } from "./os.js";
import { isReconciledDualQwen4DefaultSection } from "./presets.js";
import { parseModelsIni } from "./process.js";
import {
  defaultRegistryPath,
  loadRegistry,
  type BenchmarkMetrics,
  type ModelsRegistry,
} from "./qualify.js";
import {
  DEFAULT_RUNTIME_TUNING,
  extractExplicitTuningOverrides,
  getHardwarePolicy,
  resolveRuntimeTuningConfig,
  type HeavyMoePolicy,
  type KvCacheType,
  type LoadMode,
  type ResolvedRuntimeTuningConfig,
  type RuntimeTuningConfig,
} from "./tuning.js";
import type {
  ExecFn,
  ExistsFn,
  IsDirFn,
  ListDirFn,
  MkdirFn,
  OrchestratorKind,
  ParseGgufFn,
  ReadFileFn,
  RuntimeBackendKind,
  WriteFileFn,
} from "./types.js";
import {
  ensureParentDir,
  estimateSizeGbFromId,
  normalizeModelRefId,
  normalizePathForCompare,
  readKiloConfigChain,
} from "./utils.js";

export type {
  GgufMetadata,
  HeavyMoePolicy,
  KvCacheType,
  LoadMode,
  ParseGgufFn,
  ResolvedRuntimeTuningConfig,
  RuntimeTuningConfig,
};
export { DEFAULT_RUNTIME_TUNING, resolveRuntimeTuningConfig };

export type ModelStatus = "certified" | "untested" | "incompatible";

export interface OptimalConfig {
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  contextSize: number;
  contextReason: string;
  strategy: string;
  isMoE: boolean;
  activeParamsEst: string;
  sizeGb: number;
  threads: number;
  threadsBatch: number;
  batchSize: number;
  ubatchSize: number;
  overrideKv?: string;
  poll?: number;
}

export interface DiscoveredModel {
  id: string;
  fileName: string;
  filePath: string;
  sizeGb: number;
  status: ModelStatus;
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  contextWindow: number;
  overrideKv?: string;
  poll?: number;
  extraFlags?: Record<string, string>;
  serverExe?: string;
  strategy: string;
  metadata?: GgufMetadata;
  mmprojPath?: string;
  metrics?: BenchmarkMetrics;
  error?: string;
}

export interface ScanDeps {
  listDir: ListDirFn;
  exists: ExistsFn;
  exec?: ExecFn;
  isDirectory?: IsDirFn;
  readFile?: ReadFileFn;
  parseGguf?: ParseGgufFn;
}

export interface InspectOptions {
  parseGguf?: ParseGgufFn;
}

export { isNonPrimarySplitFile };

/** Verifica se il nome file e' un artefatto proiettore multimodale. */
export function isMmprojFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.startsWith("mmproj") || lower.includes("-mmproj");
}

/**
 * Verifica se l'architettura GGUF e' un modello autonomo caricabile.
 * Non filtra a priori architetture LLM: se il runtime corrente non la supporta,
 * sara' llama-server / Kilo a sollevare l'errore in fase di caricamento.
 */
export function isArchitectureSupported(architecture?: string): boolean {
  if (!architecture) return true;
  const lower = architecture.toLowerCase().trim();
  return lower !== "clip";
}

export interface GgufClassification {
  sizeGb: number;
  isMoE: boolean;
  expertCount: number;
  expertUsed: number;
  hasSwa: boolean;
  slidingWindow: number;
  quantName: string;
  fileType: number;
  blockCount: number;
  isKQuant: boolean;
  isIQ4NL: boolean;
  isIQQuant: boolean;
  isMXFP4: boolean;
  isType36PlusOther: boolean;
  isSubByteCompact: boolean;
  archLower: string;
  metaCtxLen: number;
}

/** Classifica quantizzazione, MoE, dimensione e vincoli architetturali di un GGUF. */
export function classifyGgufModel(meta: GgufMetadata): GgufClassification {
  const sizeGb =
    typeof meta.size_gb === "number" && Number.isFinite(meta.size_gb)
      ? meta.size_gb
      : Math.round(((meta.file_size_bytes || 0) / 1_073_741_824) * 100) / 100;
  const expertCount = typeof meta.expert_count === "number" ? meta.expert_count : 0;
  const expertUsed = typeof meta.expert_used_count === "number" ? meta.expert_used_count : 0;
  const isMoE = expertCount > 0 && expertUsed > 0;
  const slidingWindow = typeof meta.sliding_window === "number" ? meta.sliding_window : 0;
  const hasSwa = slidingWindow > 0;
  const quantName = (meta.quant_name ?? "").trim();
  const fileType = typeof meta.file_type === "number" ? meta.file_type : 0;
  const blockCount = typeof meta.block_count === "number" ? meta.block_count : 0;
  const isKQuant = quantName === "K-Quants";
  const isIQ4NL = fileType === 23 || fileType === 25 || /IQ4_NL/i.test(quantName);
  const isIQQuant =
    quantName === "IQ-Quants" ||
    /^IQ\d/i.test(quantName) ||
    (fileType >= 19 && fileType <= 31 && fileType !== 21);
  const isMXFP4 = fileType === 38 || /MXFP4/i.test(quantName);
  const isType36PlusOther =
    !isMXFP4 &&
    (fileType >= 36 || /^(?:TQ[12]_0|Type_(?:3[6-9]|[4-9]\d|\d{3,}))$/i.test(quantName));
  const isSubByteCompact = isIQQuant || isMXFP4 || isType36PlusOther;
  const archLower = meta.architecture.toLowerCase();
  const metaCtxLen =
    typeof meta.context_length === "number" &&
      Number.isFinite(meta.context_length) &&
      meta.context_length > 0
      ? meta.context_length
      : 0;

  return {
    sizeGb,
    isMoE,
    expertCount,
    expertUsed,
    hasSwa,
    slidingWindow,
    quantName,
    fileType,
    blockCount,
    isKQuant,
    isIQ4NL,
    isIQQuant,
    isMXFP4,
    isType36PlusOther,
    isSubByteCompact,
    archLower,
    metaCtxLen,
  };
}

/** Identify non-split MoE models in the heavy-MoE memory band eligible for policy presets. */
export function isHeavyMoeTarget(meta?: GgufMetadata): boolean {
  if (!meta || typeof meta.architecture !== "string") return false;
  const cls = classifyGgufModel(meta);
  const splitCount = typeof meta.split_count === "number" ? meta.split_count : 0;
  const splitNo = typeof meta.split_no === "number" ? meta.split_no : 0;
  const isSplitMultiShard = splitCount > 1 || splitNo > 0;
  const { moeGpuMax, heavyMoeMax } = getHardwarePolicy().memoryBandsGb;
  return (
    cls.isMoE &&
    (!cls.isIQQuant || cls.isIQ4NL) &&
    !isSplitMultiShard &&
    cls.sizeGb > moeGpuMax &&
    cls.sizeGb <= heavyMoeMax
  );
}

/**
 * Calcola l'allocazione hardware ottimale basata sui metadati GGUF
 * e sui vincoli hardware dello Snapdragon X2 Elite (allineato 1:1 a Get-HexagonOptimalConfig).
 */
export function calculateOptimalConfig(
  meta: GgufMetadata,
  tuning?: RuntimeTuningConfig,
): OptimalConfig {
  const resolvedTuning = resolveRuntimeTuningConfig(tuning);
  if (!meta || typeof meta.architecture !== "string") {
    return {
      device: "HTP0",
      contextSize: 65_536,
      contextReason: "Fallback: metadati non validi o mancanti",
      strategy: "Fallback: metadati non validi o mancanti",
      isMoE: false,
      activeParamsEst: "100% dense",
      sizeGb: 0,
      threads: resolvedTuning.threads,
      threadsBatch: resolvedTuning.threadsBatch,
      batchSize: resolvedTuning.batchSize,
      ubatchSize: resolvedTuning.ubatchSize,
    };
  }
  const {
    sizeGb,
    isMoE,
    expertCount,
    expertUsed,
    hasSwa,
    slidingWindow,
    quantName,
    fileType,
    blockCount,
    isKQuant,
    isIQ4NL,
    isIQQuant,
    isMXFP4,
    isType36PlusOther,
    isSubByteCompact,
    archLower,
    metaCtxLen,
  } = classifyGgufModel(meta);

  const splitCount = typeof meta.split_count === "number" ? meta.split_count : 0;
  const splitNo = typeof meta.split_no === "number" ? meta.split_no : 0;
  const isSplitMultiShard = splitCount > 1 || splitNo > 0;

  let device = "HTP0";
  let tensorSplit: string | undefined;
  let nGpuLayers: number | undefined;
  let poll: number | undefined;
  let strategy = "";
  let contextSize = 65_536;
  let contextReason = "";
  const quantLabel = quantName || `Type_${fileType}`;

  const policy = getHardwarePolicy();
  const { denseCompactMax, openclGuardMax, moeGpuMax } = policy.memoryBandsGb;

  // Regola 1: Selezione Dispositivo e Split Vettoriale
  if (isIQQuant && !isIQ4NL) {
    // ggml-opencl.dll implementa kernel nativi IQ1..IQ4; libggml-htp-v81.so supporta solo IQ4_NL
    device = "GPUOpenCL";
    strategy =
      `IQ-Quants (${quantLabel}): 100% GPUOpenCL — kernel IQ nativi su Adreno senza fallback CPU HTP0`;
  } else if (isMoE) {
    if (policy.quirks.noHybridSplitArchs.includes(archLower)) {
      // L'ibrido HTP0+GPUOpenCL va in access violation (0xC0000005) su queste architetture MoE;
      // GPUOpenCL puro carica senza crash e batte HTP0 su prefill, decode e loadTimeMs.
      device = "GPUOpenCL";
      strategy =
        `MoE ${archLower}: 100% GPUOpenCL (nessun crash su GPU pura; load piu' rapido; l'ibrido HTP0+GPUOpenCL causa 0xC0000005)`;
    } else if (isHeavyMoeTarget(meta)) {
      const moeProfile = policy.heavyMoeProfiles[resolvedTuning.heavyMoePolicy];
      device = moeProfile.devices;
      if (resolvedTuning.heavyMoePolicy === "throughput") {
        nGpuLayers = policy.heavyMoeProfiles.throughput.nGpuLayers;
        strategy =
          `MoE heavy throughput (${quantLabel} ${sizeGb}GB): CPU pura (none, -ngl ${nGpuLayers}, repack attivo; massimo tg128 e load ~10s, consumo CPU maggiore)`;
      } else if (resolvedTuning.heavyMoePolicy === "balanced") {
        nGpuLayers = policy.heavyMoeProfiles.balanced.nGpuLayers;
        poll = policy.heavyMoeProfiles.balanced.poll;
        strategy =
          `MoE heavy balanced (${quantLabel} ${sizeGb}GB): ibrido contiguo HTP0 -ngl ${nGpuLayers} (alternativa prestazionale short-session; picchi/temp CPU piu' alti)`;
      } else {
        tensorSplit = policy.heavyMoeProfiles.efficiency.tensorSplit;
        poll = policy.heavyMoeProfiles.efficiency.poll;
        strategy =
          `MoE heavy efficiency (${quantLabel} ${sizeGb}GB): HTP0 + coda output su GPUOpenCL (${tensorSplit}, OPBATCH=512, riferimento sostenuto tok/W fino a 64k)`;
      }
    } else if ((isKQuant || isType36PlusOther) && sizeGb > openclGuardMax) {
      // K-Quants e Type_36+ non-MXFP4 > 13.5 GB possono superare il limite OpenCL 2 GiB su output.weight BF16/FP16
      device = "HTP0";
      strategy = isType36PlusOther
        ? `MoE ${quantLabel} (>${openclGuardMax}GB): 100% NPU HTP0 (guardia buffer OpenCL 2GB per output.weight BF16/FP16 e kernel sub-byte)`
        : `MoE K-Quants (>${openclGuardMax}GB): 100% NPU HTP0 (guardia buffer OpenCL 2GB su output.weight BF16/FP16)`;
    } else if (sizeGb <= openclGuardMax) {
      device = "GPUOpenCL";
      strategy =
        `MoE <=${openclGuardMax}GB (${quantLabel}): 100% GPUOpenCL (evita split ibridi 80/20, carico ~2x piu' rapido e nessuno spill CPU HTP0)`;
    } else if (sizeGb <= moeGpuMax) {
      device = "GPUOpenCL";
      strategy =
        `MoE ${quantLabel} (${openclGuardMax}-${moeGpuMax}GB): 100% GPUOpenCL (evita spill CPU per-tensore su HTP0 e rientra nel budget Adreno OpenCL)`;
    } else {
      // Oltre ~22.5 GiB (budget OpenCL ~23.3 GiB) GPUOpenCL genera commit privato elevato e cala in decode
      device = "HTP0";
      strategy =
        `MoE ${quantLabel} (>${moeGpuMax}GB): 100% NPU HTP0 (evita saturazione commit OpenCL >${moeGpuMax}GB e massimizza efficienza/decode)`;
    }
  } else {
    // Modelli Densi (Full Self-Attention)
    if (sizeGb <= denseCompactMax) {
      device = "HTP0";
      strategy = isSubByteCompact
        ? `Dense Compatto ${quantLabel} (<=${denseCompactMax}GB): 100% NPU HTP0`
        : `Dense Compatto (<=${denseCompactMax}GB): 100% NPU HTP0 (prefill >2.3x vs GPU, circa meta' potenza rail)`;
    } else if (sizeGb <= openclGuardMax) {
      device = "HTP0";
      strategy = isType36PlusOther
        ? `Dense Medio ${quantLabel} (${denseCompactMax}-${openclGuardMax}GB): 100% NPU HTP0 (prefill >2.2x e meta' consumo rail rispetto a GPU/ibridi; ctx prudente 32k)`
        : `Dense Medio ${quantLabel} (${denseCompactMax}-${openclGuardMax}GB): 100% NPU HTP0 (prefill >2.2x e ~50% potenza rail rispetto a GPU/ibridi)`;
    } else if (isKQuant || isType36PlusOther) {
      // K-Quants e Type_36+ non-MXFP4 mantengono output.weight in BF16/FP16 (>2 GiB OpenCL buffer limit)
      device = "HTP0";
      strategy = isType36PlusOther
        ? `Dense Enorme ${quantLabel} (>${openclGuardMax}GB): 100% NPU HTP0 (evita overflow buffer OpenCL 2GB)`
        : `Dense Enorme K-Quants (>${openclGuardMax}GB): 100% NPU HTP0 (evita overflow buffer OpenCL 2GB per output.weight BF16)`;
    } else {
      device = "HTP0";
      strategy =
        `Dense Enorme ${quantLabel} (>${openclGuardMax}GB): 100% NPU HTP0 (+67.3% pp512 vs 50/50 a d=0; confermare a contesto lungo -d 16384; qualify mantiene 50,50 / GPUOpenCL come fallback FastRPC)`;
    }
  }

  // Regola 2: Limite Buffer FastRPC (1 GiB), OpenCL (2 GiB) e Dimensione Contesto (-c)
  if (hasSwa) {
    if (isType36PlusOther) {
      contextSize = metaCtxLen > 0 ? Math.min(65_536, metaCtxLen) : 65_536;
      contextReason = `Sliding Window (${slidingWindow}) su ${quantName || `Type_${fileType}`}: 64k conservativo`;
    } else {
      contextSize = metaCtxLen > 0 ? Math.min(131_072, metaCtxLen) : 131_072;
      contextReason = `Sliding Window attivo (window: ${slidingWindow}): 131k token sicuro e leggerissimo in RAM`;
    }
  } else if (isMoE) {
    if (isType36PlusOther && sizeGb > 13.5) {
      contextSize = 32_768;
      contextReason = `MoE >13.5GB ${quantName || `Type_${fileType}`}: limitato a 32k per pressione buffer/repack`;
    } else {
      contextSize = 65_536;
      contextReason = "MoE: 64k token ottimale (KV Cache nativa f16 senza collo di bottiglia)";
    }
  } else if (isSubByteCompact && sizeGb > 13.5) {
    contextSize = 32_768;
    contextReason =
      `Dense >13.5GB ${quantName || `Type_${fileType}`}: limitato a 32k per buffer KV/output sotto 1-2 GiB`;
  } else if (isType36PlusOther && sizeGb >= 4.5) {
    contextSize = 32_768;
    contextReason =
      `Dense >=4.5GB ${quantName || `Type_${fileType}`}: limitato a 32k per alta densita' layer/FastRPC`;
  } else if (isSubByteCompact && (sizeGb >= 4.5 || blockCount >= 40)) {
    contextSize = 65_536;
    contextReason =
      `Dense sub-byte >=4.5GB (${quantName || `Type_${fileType}`}): limitato a 64k per KV cache/FastRPC`;
  } else if (sizeGb >= 7.0) {
    contextSize = 65_536;
    contextReason =
      "Dense >=7GB: limitato a 64k per rispettare il limite FastRPC NPU < 1 GiB (Error 0x200)";
  } else {
    contextSize = metaCtxLen > 0 ? Math.min(65_536, metaCtxLen) : 65_536;
    contextReason = "Contesto standard per coding agent (64k)";
  }

  // Non superare mai il context_length dichiarato nel GGUF (anche con MoE o dense >= 7GB).
  if (metaCtxLen > 0) {
    contextSize = Math.min(contextSize, metaCtxLen);
  }

  const tokPre = (meta.tokenizer_pre ?? "").trim().toLowerCase();
  const overrideKv = tokPre ? policy.quirks.preTokenizerOverrides[tokPre] : undefined;

  return {
    device,
    tensorSplit,
    ...(nGpuLayers !== undefined ? { nGpuLayers } : {}),
    contextSize,
    contextReason,
    strategy,
    isMoE,
    activeParamsEst: isMoE ? `${expertUsed} / ${expertCount} exp` : "100% dense",
    sizeGb,
    threads: resolvedTuning.threads,
    threadsBatch: resolvedTuning.threadsBatch,
    batchSize: resolvedTuning.batchSize,
    ubatchSize: resolvedTuning.ubatchSize,
    ...(overrideKv ? { overrideKv } : {}),
    ...(poll !== undefined ? { poll } : {}),
  };
}

/** Estrae i metadati GGUF tramite parser binario nativo TS. */
export async function inspectGguf(
  filePath: string,
  options: InspectOptions = {},
): Promise<GgufMetadata> {
  const parser = options.parseGguf ?? parseGgufMetadata;
  return parser(filePath);
}

function buildFallbackOptimalConfig(
  isCertified: boolean,
  contextReason: string,
  strategy: string,
  resolvedTuning: ResolvedRuntimeTuningConfig,
): OptimalConfig {
  return {
    device: "HTP0",
    contextSize: isCertified ? 65_536 : 32_768,
    contextReason,
    strategy,
    isMoE: false,
    activeParamsEst: "100% dense",
    sizeGb: 0,
    threads: resolvedTuning.threads,
    threadsBatch: resolvedTuning.threadsBatch,
    batchSize: resolvedTuning.batchSize,
    ubatchSize: resolvedTuning.ubatchSize,
  };
}

export interface ScanOptions {
  modelsDir: string;
  deps: ScanDeps;
  certifiedIds?: Set<string>;
  incompatibleIds?: Set<string>;
  registry?: ModelsRegistry;
  registryPath?: string;
  inspectScript?: string;
  skipInspection?: boolean;
  tuning?: RuntimeTuningConfig;
}

interface CollectedGguf {
  fileName: string;
  filePath: string;
  dirPath: string;
}

async function collectGgufFiles(modelsDir: string, deps: ScanDeps): Promise<CollectedGguf[]> {
  const isDir = deps.isDirectory ?? (deps.listDir === nodeListDir ? nodeIsDirectory : undefined);
  const collected: CollectedGguf[] = [];
  const queue: string[] = [modelsDir];

  while (queue.length > 0) {
    const currentDir = queue.shift()!;
    let entries: string[];
    if (currentDir === modelsDir) {
      entries = await deps.listDir(currentDir);
    } else {
      try {
        entries = await deps.listDir(currentDir);
      } catch {
        continue;
      }
    }
    const sorted = [...entries].sort((a, b) => a.localeCompare(b));
    const subdirs: string[] = [];

    for (const entry of sorted) {
      if (entry.toLowerCase().endsWith(".gguf")) {
        collected.push({
          fileName: entry,
          filePath: join(currentDir, entry),
          dirPath: currentDir,
        });
      } else if (isDir && !entry.startsWith(".")) {
        const subPath = join(currentDir, entry);
        if (await isDir(subPath)) {
          subdirs.push(subPath);
        }
      }
    }
    queue.push(...subdirs);
  }

  return collected;
}

function findMmprojForModel(
  id: string,
  dirPaths: string[],
  modelsDir: string,
  mmprojByName: Map<string, string>,
  mmprojByDir: Map<string, string[]>,
): string | undefined {
  const idLower = id.toLowerCase();
  const baseName = idLower.replace(/[-_]?(?:q\d[a-z0-9_]*|f16|bf16|f32)$/i, "");
  const strippedQuant = idLower.replace(
    /[-_](?:ud[-_])?(?:iq\d+[a-z0-9_]*|q\d+[a-z0-9_]*|bf16|f16|f32)(?=[-_]|$)/gi,
    "",
  );

  const stems = strippedQuant && strippedQuant !== baseName ? [baseName, strippedQuant] : [baseName];
  const candidates = [
    `mmproj-${idLower}-f16.gguf`,
    `mmproj-${idLower}-bf16.gguf`,
    `mmproj-${idLower}.gguf`,
    `${idLower}-mmproj.gguf`,
    ...stems.flatMap((stem) => [
      `mmproj-${stem}-f16.gguf`,
      `mmproj-${stem}-bf16.gguf`,
      `mmproj-${stem}.gguf`,
      `${stem}-mmproj.gguf`,
    ]),
  ];
  for (const cand of candidates) {
    const match = mmprojByName.get(cand);
    if (match) return match;
  }

  for (const stem of stems) {
    if (!stem) continue;
    for (const [mmKey, mmVal] of mmprojByName.entries()) {
      if (mmKey.startsWith(`mmproj-${stem}`) || mmKey.includes(stem)) {
        return mmVal;
      }
    }
  }

  for (const dirPath of dirPaths) {
    if (dirPath === modelsDir) continue;
    const inDir = mmprojByDir.get(dirPath);
    if (inDir && inDir.length > 0) {
      return inDir[0];
    }
  }
  return undefined;
}

/**
 * Scansiona la directory modelli, separa i file mmproj, rileva i modelli
 * e calcola lo stato di certificazione e l'allocazione hardware.
 */
export async function scanModels(options: ScanOptions): Promise<DiscoveredModel[]> {
  const { modelsDir, deps } = options;
  if (!(await deps.exists(modelsDir))) {
    return [];
  }

  const ggufEntries = await collectGgufFiles(modelsDir, deps);

  // Separa proiettori multimodali dai modelli LLM, deduplicando per ID (root prioritario).
  const mmprojByName = new Map<string, string>();
  const mmprojByDir = new Map<string, string[]>();
  const modelMap = new Map<string, { fileName: string; filePath: string; dirPaths: string[] }>();

  for (const entry of ggufEntries) {
    if (isMmprojFile(entry.fileName)) {
      const lower = entry.fileName.toLowerCase();
      if (!mmprojByName.has(lower)) {
        mmprojByName.set(lower, entry.filePath);
      }
      const list = mmprojByDir.get(entry.dirPath) ?? [];
      list.push(entry.filePath);
      mmprojByDir.set(entry.dirPath, list);
    } else if (isNonPrimarySplitFile(entry.fileName)) {
      continue;
    } else {
      const id = entry.fileName.replace(/\.gguf$/i, "");
      const existing = modelMap.get(id);
      if (existing) {
        existing.dirPaths.push(entry.dirPath);
      } else {
        modelMap.set(id, {
          fileName: entry.fileName,
          filePath: entry.filePath,
          dirPaths: [entry.dirPath],
        });
      }
    }
  }

  let registry: ModelsRegistry = options.registry ?? {};
  if (!options.registry && (options.registryPath || deps.readFile)) {
    registry = await loadRegistry(options.registryPath ?? defaultRegistryPath(), {
      readFile: deps.readFile,
    });
  }

  const incompatibleSet = options.incompatibleIds ?? new Set<string>();
  const registryCertifiedIds = Object.entries(registry)
    .filter(([, prof]) => prof?.status === "certified")
    .map(([id]) => id);
  const certifiedSet = options.certifiedIds ?? new Set(registryCertifiedIds);
  const entries = [...modelMap.entries()];
  const models: DiscoveredModel[] = new Array(entries.length);

  const explicitTuning = extractExplicitTuningOverrides(options.tuning);
  const resolvedTuning = resolveRuntimeTuningConfig(options.tuning);
  const inspectOne = async ([id, info]: [
    string,
    { fileName: string; filePath: string; dirPaths: string[] },
  ]): Promise<DiscoveredModel> => {
    const registryEntry = registry[id];
    const isRegistryIncompatible =
      registryEntry?.status === "incompatible" || incompatibleSet.has(id);
    const isRegistryCertified =
      !isRegistryIncompatible && registryEntry?.status === "certified";
    const isCertified =
      !isRegistryIncompatible && (isRegistryCertified || certifiedSet.has(id));
    const mmprojPath = findMmprojForModel(id, info.dirPaths, modelsDir, mmprojByName, mmprojByDir);

    let meta: GgufMetadata | undefined;
    let config: OptimalConfig;

    if (!options.skipInspection) {
      try {
        meta = await inspectGguf(info.filePath, { parseGguf: deps.parseGguf });
        config = calculateOptimalConfig(meta, options.tuning);
      } catch {
        config = buildFallbackOptimalConfig(
          isCertified,
          "Fallback: ispezione non riuscita",
          "Fallback: ispezione non riuscita, parametri conservativi",
          resolvedTuning,
        );
      }
    } else {
      config = buildFallbackOptimalConfig(
        isCertified,
        "Discovery veloce (ispezione saltata)",
        "Discovery veloce (ispezione saltata)",
        resolvedTuning,
      );
    }

    const isSecondarySplit = typeof meta?.split_no === "number" && meta.split_no > 0;
    const isSupported = !isSecondarySplit && isArchitectureSupported(meta?.architecture);
    const status: ModelStatus =
      !isSupported || isRegistryIncompatible
        ? "incompatible"
        : isCertified
          ? "certified"
          : "untested";
    const strategy = isSecondarySplit
      ? `Incompatibile: shard split secondario (split.no=${meta?.split_no}); caricare dal primo shard`
      : !isSupported
        ? `Incompatibile: architettura '${meta?.architecture ?? "sconosciuta"}' non supportata dal runtime llama.cpp installato`
        : isRegistryIncompatible
          ? `Incompatibile: ${registryEntry?.error ?? "marcato INCOMPATIBLE in models-registry.json"}`
          : config.strategy;

    const forceHeavyMoePolicy = explicitTuning.heavyMoePolicy !== undefined && isHeavyMoeTarget(meta);
    const useRegistryBinding = isRegistryCertified && Boolean(registryEntry?.device) && !forceHeavyMoePolicy;

    const device = useRegistryBinding ? registryEntry!.device : config.device;
    const tensorSplit = useRegistryBinding ? registryEntry!.tensorSplit : config.tensorSplit;
    const sameRegistryBinding =
      useRegistryBinding &&
      registryEntry!.device === config.device &&
      (registryEntry!.tensorSplit ?? undefined) === (config.tensorSplit ?? undefined);
    const nGpuLayers = useRegistryBinding
      ? registryEntry!.nGpuLayers !== undefined
        ? registryEntry!.nGpuLayers
        : sameRegistryBinding
          ? config.nGpuLayers
          : undefined
      : config.nGpuLayers;
    const poll = useRegistryBinding
      ? registryEntry!.poll !== undefined
        ? registryEntry!.poll
        : sameRegistryBinding
          ? config.poll
          : undefined
      : config.poll;

    const rawCtx = isRegistryCertified && registryEntry.contextWindow > 0
      ? registryEntry.contextWindow
      : config.contextSize;
    const contextWindow =
      meta && meta.context_length > 0 ? Math.min(rawCtx, meta.context_length) : rawCtx;

    return {
      id,
      fileName: info.fileName,
      filePath: info.filePath,
      sizeGb: meta ? meta.size_gb : 0,
      status,
      device,
      tensorSplit,
      ...(nGpuLayers !== undefined ? { nGpuLayers } : {}),
      contextWindow,
      ...(config.overrideKv ? { overrideKv: config.overrideKv } : {}),
      ...(poll !== undefined ? { poll } : {}),
      strategy,
      metadata: meta,
      mmprojPath,
      ...(isRegistryCertified && registryEntry.metrics ? { metrics: registryEntry.metrics } : {}),
      ...(isRegistryIncompatible && registryEntry?.error ? { error: registryEntry.error } : {}),
    };
  };

  // Concorrenza limitata per velocizzare l'ispezione multi-modello preservando l'ordine
  const concurrency = 4;
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (nextIdx < entries.length) {
      const idx = nextIdx++;
      models[idx] = await inspectOne(entries[idx]);
    }
  });
  await Promise.all(workers);

  return models;
}

export function formatIniHeader(
  timestamp = new Date().toISOString(),
  tuning?: RuntimeTuningConfig,
): string {
  const resolved = resolveRuntimeTuningConfig(tuning);
  return [
    "version = 1",
    "",
    "# ============================================",
    "# Generato automaticamente da @hexagon/kilo-plugin (TypeScript)",
    `# Data: ${timestamp}`,
    "# Piattaforma: Snapdragon X2 Elite Extreme",
    "# ============================================",
    "",
    "# Default globali applicati a tutti i modelli",
    "[*]",
    "flash-attn = on",
    "n-gpu-layers = 999",
    "parallel = 1",
    `load-mode = ${resolved.loadMode}`,
    `cache-ram = ${resolved.cacheRam}`,
    "fit = off",
    `threads = ${resolved.threads}`,
    `threads-batch = ${resolved.threadsBatch}`,
    `batch-size = ${resolved.batchSize}`,
    `ubatch-size = ${resolved.ubatchSize}`,
    ...(resolved.cpuRange ? [
      `cpu-range = ${resolved.cpuRange}`,
      `cpu-range-batch = ${resolved.cpuRange}`,
      ...(resolved.cpuStrict !== undefined ? [
        `cpu-strict = ${resolved.cpuStrict ? "1" : "0"}`,
        `cpu-strict-batch = ${resolved.cpuStrict ? "1" : "0"}`,
      ] : []),
    ] : []),
    ...(resolved.cacheTypeK ? [`cache-type-k = ${resolved.cacheTypeK}`] : []),
    ...(resolved.cacheTypeV ? [`cache-type-v = ${resolved.cacheTypeV}`] : []),
    "context-shift = true",
  ].join("\n");
}

export function formatModelIniSection(model: DiscoveredModel): string[] {
  const displayName = model.metadata?.model_name || model.id;
  const arch = model.metadata?.architecture ?? "gguf";
  const quant = model.metadata?.quant_name ?? "Q4";
  return [
    `# --- ${displayName} (${model.sizeGb.toFixed(2)} GB, ${arch}, ${quant}) ---`,
    `# Strategia: ${model.strategy}`,
    `[${model.id}]`,
    `model = ${model.filePath}`,
    `device = ${model.device}`,
    ...(model.tensorSplit ? [`tensor-split = ${model.tensorSplit}`] : []),
    ...(model.nGpuLayers !== undefined ? [`n-gpu-layers = ${model.nGpuLayers}`] : []),
    `ctx-size = ${model.contextWindow}`,
    ...(model.overrideKv ? [`override-kv = ${model.overrideKv}`] : []),
    ...(model.poll !== undefined ? [`poll = ${model.poll}`] : []),
    ...(model.mmprojPath ? [`mmproj = ${model.mmprojPath}`] : []),
    "",
  ];
}

/**
 * Reindirizza lo `small_model` compatto attivo (`<= 6.0 GB`, diverso dal modello
 * principale) su `GPUOpenCL` puro per lasciare `HTP0` completamente libero ed
 * evitare contesa FastRPC/VTCM durante l'uso concorrente col modello pesante.
 */
export function applySmallModelGpuRouting(
  models: DiscoveredModel[],
  smallModel?: string,
  options?: { mainModel?: string },
): DiscoveredModel[] {
  const smallId = normalizeModelRefId(smallModel);
  if (!smallId || smallId === "default") return models;
  const mainId = normalizeModelRefId(options?.mainModel);
  if (mainId && smallId === mainId) return models;

  const compactMaxGb = getHardwarePolicy().memoryBandsGb.denseCompactMax;
  let changed = false;
  const next = models.map((model) => {
    if (model.id !== smallId || model.status === "incompatible") {
      return model;
    }
    const effectiveGb = model.sizeGb > 0 ? model.sizeGb : estimateSizeGbFromId(model.id);
    if (
      effectiveGb > compactMaxGb ||
      model.device === "GPUOpenCL" ||
      model.device === "none"
    ) {
      return model;
    }
    changed = true;
    const {
      tensorSplit: _ts,
      nGpuLayers: _ngl,
      poll: _poll,
      ...rest
    } = model;
    return {
      ...rest,
      device: "GPUOpenCL",
      strategy: `Small model (${effectiveGb.toFixed(2)}GB): GPUOpenCL dedicato per evitare contesa HTP0 col modello principale`,
    };
  });
  return changed ? next : models;
}

async function resolveEffectiveSmallModelForRouting(
  models: DiscoveredModel[],
  options: {
    smallModel?: string;
    workspaceDir?: string;
    configDir?: string;
    exists?: ExistsFn;
    readFile?: ReadFileFn;
  },
): Promise<{ smallModel?: string; mainModel?: string }> {
  const valid = models.filter((m) => m.status !== "incompatible");
  const candidates = valid.map((m) => ({
    id: m.id,
    sizeGb: m.sizeGb,
    device: m.device,
    isMoE: m.metadata?.is_moe,
    status: m.status,
    genTokPerSec: m.metrics?.genTokPerSec,
  }));
  const autoSelected = valid.length > 1 ? selectBestModels(candidates) : undefined;
  const explicitSmall = normalizeModelRefId(options.smallModel);
  if (explicitSmall && explicitSmall !== "default") {
    return {
      smallModel: explicitSmall,
      mainModel: autoSelected?.mainModel ?? valid[0]?.id,
    };
  }
  if ((options.workspaceDir || options.configDir) && options.exists && options.readFile) {
    const chain = await readKiloConfigChain({
      workspaceDir: options.workspaceDir,
      configDir: options.configDir,
      exists: options.exists,
      readFile: options.readFile,
    });
    for (const entry of chain) {
      const configuredSmall =
        typeof entry.data.small_model === "string"
          ? normalizeModelRefId(entry.data.small_model)
          : undefined;
      if (configuredSmall && configuredSmall !== "default") {
        const configuredMain =
          typeof entry.data.model === "string"
            ? normalizeModelRefId(entry.data.model)
            : undefined;
        return {
          smallModel: configuredSmall,
          mainModel:
            configuredMain && configuredMain !== "default"
              ? configuredMain
              : autoSelected?.mainModel ?? valid[0]?.id,
        };
      }
    }
    if (autoSelected) {
      return autoSelected;
    }
  }
  return {};
}

export function renderModelsIni(
  models: DiscoveredModel[],
  timestamp?: string,
  tuning?: RuntimeTuningConfig,
  smallModel?: string,
  mainModel?: string,
): string {
  const routed = applySmallModelGpuRouting(models, smallModel, { mainModel });
  const sections = routed.flatMap((model) => formatModelIniSection(model));
  return `${formatIniHeader(timestamp, tuning)}\n\n${sections.join("\n")}`;
}

export interface GenerateIniOptions {
  modelsDir: string;
  deps: ScanDeps;
  inspectScript?: string;
  skipInspection?: boolean;
  timestamp?: string;
  registryPath?: string;
  registry?: ModelsRegistry;
  tuning?: RuntimeTuningConfig;
  smallModel?: string;
  workspaceDir?: string;
  configDir?: string;
}

export interface GenerateIniResult {
  iniContent: string;
  models: DiscoveredModel[];
  modelCount: number;
}

/**
 * Genera l'intero contenuto di hexagon-models.ini in TypeScript puro,
 * applicando le euristiche hardware 1:1 (device, split, clamp contesto, mmproj).
 */
export async function generateModelsIni(
  options: GenerateIniOptions,
): Promise<GenerateIniResult> {
  const discovered = await scanModels({
    modelsDir: options.modelsDir,
    deps: options.deps,
    inspectScript: options.inspectScript,
    skipInspection: options.skipInspection,
    registryPath: options.registryPath,
    registry: options.registry,
    tuning: options.tuning,
  });
  const validModels = discovered.filter((m) => m.status !== "incompatible");
  if (validModels.length === 0) {
    throw new Error(
      `Nessun modello GGUF valido trovato in ${options.modelsDir}: ` +
      "copiare o scaricare un modello .gguf (es. via geniex pull oppure indicando --models-dir) prima di generare hexagon-models.ini.",
    );
  }
  const routing = await resolveEffectiveSmallModelForRouting(validModels, {
    smallModel: options.smallModel,
    workspaceDir: options.workspaceDir,
    configDir: options.configDir,
    exists: options.deps.exists,
    readFile: options.deps.readFile,
  });
  const routedModels = applySmallModelGpuRouting(validModels, routing.smallModel, {
    mainModel: routing.mainModel,
  });
  return {
    iniContent: renderModelsIni(routedModels, options.timestamp, options.tuning),
    models: routedModels,
    modelCount: routedModels.length,
  };
}

export interface SyncModelsDeps {
  listDir: ListDirFn;
  exists: ExistsFn;
  readFile: ReadFileFn;
  writeFile: WriteFileFn;
  exec?: ExecFn;
  mkdir?: MkdirFn;
  isDirectory?: IsDirFn;
  parseGguf?: ParseGgufFn;
}

export interface SyncModelsOptions {
  modelsDir: string;
  iniPath: string;
  workspaceDir?: string;
  localAppData?: string;
  configDir?: string;
  registryPath?: string;
  registry?: ModelsRegistry;
  host?: string;
  port?: number;
  backend?: RuntimeBackendKind;
  binPath?: string;
  orchestrator?: OrchestratorKind;
  llamaSwapExe?: string;
  deps: SyncModelsDeps;
  inspectScript?: string;
  skipInspection?: boolean;
  tuning?: RuntimeTuningConfig;
  smallModel?: string;
}

export interface SyncModelsResult {
  addedModels: string[];
  updatedModels?: string[];
  removedModels: string[];
  totalModels: number;
  iniUpdated: boolean;
}

interface IniSectionBlock {
  id: string;
  leadingComments: string[];
  headerLine: string;
  bodyLines: string[];
}

function splitIniBlocks(iniText: string): {
  preamble: string[];
  blocks: IniSectionBlock[];
} {
  const lines = iniText ? iniText.split(/\r?\n/) : [];
  const headerIndices: Array<{ index: number; id: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*\[([^\]]+)\]\s*$/.exec(lines[i]);
    if (match) {
      headerIndices.push({ index: i, id: match[1].trim() });
    }
  }
  if (headerIndices.length === 0) {
    return { preamble: lines, blocks: [] };
  }

  const commentStarts = headerIndices.map(({ index }, idx) => {
    const minIndex = idx === 0 ? 0 : headerIndices[idx - 1].index + 1;
    let start = index;
    while (start > minIndex && /^\s*[#;]/.test(lines[start - 1])) {
      start--;
    }
    return start;
  });

  const preamble = lines.slice(0, commentStarts[0]);
  const blocks: IniSectionBlock[] = headerIndices.map(({ index, id }, idx) => {
    const nextStart =
      idx + 1 < headerIndices.length ? commentStarts[idx + 1] : lines.length;
    return {
      id,
      leadingComments: lines.slice(commentStarts[idx], index),
      headerLine: lines[index],
      bodyLines: lines.slice(index + 1, nextStart),
    };
  });

  return { preamble, blocks };
}

function hasModelMetadataChanged(
  cfg: {
    model?: string;
    device?: string;
    tensorSplit?: string;
    nGpuLayers?: number;
    ctxSize?: number;
    mmproj?: string;
    flags?: Record<string, string>;
  },
  discovered: DiscoveredModel,
): boolean {
  if (normalizePathForCompare(cfg.model) !== normalizePathForCompare(discovered.filePath)) return true;
  if ((cfg.device ?? "") !== discovered.device) return true;
  if ((cfg.tensorSplit ?? "") !== (discovered.tensorSplit ?? "")) return true;
  if (cfg.nGpuLayers !== discovered.nGpuLayers) return true;
  if ((cfg.ctxSize ?? 0) !== discovered.contextWindow) return true;
  if (normalizePathForCompare(cfg.mmproj) !== normalizePathForCompare(discovered.mmprojPath)) return true;
  const rawIniPoll = cfg.flags?.poll?.trim();
  const parsedIniPoll = rawIniPoll ? Number.parseInt(rawIniPoll, 10) : undefined;
  const iniPoll = parsedIniPoll !== undefined && Number.isFinite(parsedIniPoll) ? parsedIniPoll : undefined;
  if (iniPoll !== discovered.poll) return true;
  if ((cfg.flags?.["override-kv"] ?? undefined) !== (discovered.overrideKv ?? undefined)) return true;
  return false;
}

function buildIniTuningEntries(overrides: RuntimeTuningConfig): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  if (overrides.loadMode !== undefined) entries.push(["load-mode", overrides.loadMode]);
  if (overrides.cacheRam !== undefined) entries.push(["cache-ram", String(overrides.cacheRam)]);
  if (overrides.threads !== undefined) entries.push(["threads", String(overrides.threads)]);
  if (overrides.threadsBatch !== undefined) {
    entries.push(["threads-batch", String(overrides.threadsBatch)]);
  }
  if (overrides.batchSize !== undefined) entries.push(["batch-size", String(overrides.batchSize)]);
  if (overrides.ubatchSize !== undefined) entries.push(["ubatch-size", String(overrides.ubatchSize)]);
  if (overrides.cpuRange !== undefined && overrides.cpuRange !== "none") {
    entries.push(["cpu-range", overrides.cpuRange]);
    entries.push(["cpu-range-batch", overrides.cpuRange]);
  }
  if (overrides.cpuStrict !== undefined) {
    const strictVal = overrides.cpuStrict ? "1" : "0";
    entries.push(["cpu-strict", strictVal]);
    entries.push(["cpu-strict-batch", strictVal]);
  }
  if (overrides.cacheTypeK !== undefined) entries.push(["cache-type-k", overrides.cacheTypeK]);
  if (overrides.cacheTypeV !== undefined) entries.push(["cache-type-v", overrides.cacheTypeV]);
  return entries;
}

function applyTuningToGlobalsBlock(
  bodyLines: string[],
  entries: Array<[string, string]>,
): { bodyLines: string[]; changed: boolean } {
  if (entries.length === 0) return { bodyLines, changed: false };

  const next = [...bodyLines];
  let changed = false;

  for (const [key, val] of entries) {
    const keyRegex = new RegExp(`^\\s*${key}\\s*=\\s*(.*)$`, "i");
    const existingIdx = next.findIndex((line) => keyRegex.test(line));
    if (existingIdx >= 0) {
      const currentVal = keyRegex.exec(next[existingIdx])![1].trim();
      if (currentVal !== val) {
        next[existingIdx] = `${key} = ${val}`;
        changed = true;
      }
    } else {
      let insertIdx = next.length;
      while (insertIdx > 0 && next[insertIdx - 1].trim() === "") {
        insertIdx--;
      }
      next.splice(insertIdx, 0, `${key} = ${val}`);
      changed = true;
    }
  }

  return { bodyLines: next, changed };
}

/**
 * Sincronizza i modelli scoperti sul disco (.cache/geniex/models) con il file INI
 * e la configurazione Kilo (kilo.json/kilo.jsonc) calcolando l'allocazione hardware euristica
 * ottimale senza avviare benchmark pesanti. Aggiunge nuovi modelli, aggiorna quelli esistenti
 * se cambiano metadati rilevanti e rimuove voci i cui file non esistono piu' su disco o
 * marcate INCOMPATIBLE in models-registry.json.
 */
export async function syncDiscoveredModelsToIni(
  options: SyncModelsOptions,
): Promise<SyncModelsResult> {
  const { modelsDir, iniPath, deps } = options;
  if (!(await deps.exists(modelsDir))) {
    return { addedModels: [], removedModels: [], totalModels: 0, iniUpdated: false };
  }

  const tuningOverrides = extractExplicitTuningOverrides(options.tuning);
  const iniTuningEntries = buildIniTuningEntries(tuningOverrides);

  const registry: ModelsRegistry =
    options.registry ??
    (await loadRegistry(options.registryPath ?? defaultRegistryPath(), {
      readFile: deps.readFile,
    }));

  const discovered = await scanModels({
    modelsDir,
    deps: {
      listDir: deps.listDir,
      exists: deps.exists,
      exec: deps.exec,
      isDirectory: deps.isDirectory,
      readFile: deps.readFile,
      parseGguf: deps.parseGguf,
    },
    registry,
    inspectScript: options.inspectScript,
    skipInspection: options.skipInspection,
    tuning: options.tuning,
  });
  const routing = await resolveEffectiveSmallModelForRouting(discovered, {
    smallModel: options.smallModel,
    workspaceDir: options.workspaceDir,
    configDir: options.configDir,
    exists: deps.exists,
    readFile: deps.readFile,
  });
  const routedDiscovered = applySmallModelGpuRouting(discovered, routing.smallModel, {
    mainModel: routing.mainModel,
  });
  const discoveredById = new Map(routedDiscovered.map((m) => [m.id, m]));

  let iniText = "";
  if (await deps.exists(iniPath)) {
    iniText = await deps.readFile(iniPath).catch(() => "");
  }

  const parsed = parseModelsIni(iniText);
  const { preamble, blocks } = splitIniBlocks(iniText);
  const removedModels: string[] = [];
  const updatedModels: string[] = [];
  const keptBlocks: IniSectionBlock[] = [];
  let globalsUpdated = false;
  let sawGlobalsBlock = false;

  for (const block of blocks) {
    if (block.id === "*") {
      sawGlobalsBlock = true;
      const applied = applyTuningToGlobalsBlock(block.bodyLines, iniTuningEntries);
      if (applied.changed) {
        globalsUpdated = true;
      }
      keptBlocks.push({
        ...block,
        bodyLines: applied.bodyLines,
      });
      continue;
    }
    const cfg = parsed.models[block.id];
    const discoveredModel = discoveredById.get(block.id);
    const isIncompatible =
      discoveredModel?.status === "incompatible" ||
      registry[block.id]?.status === "incompatible";

    if (!cfg?.model || !(await deps.exists(cfg.model)) || isIncompatible) {
      removedModels.push(block.id);
      continue;
    }

    const isReconciledPreset =
      discoveredModel !== undefined &&
      normalizePathForCompare(cfg.model) === normalizePathForCompare(discoveredModel.filePath) &&
      isReconciledDualQwen4DefaultSection(cfg, discoveredModel);

    if (discoveredModel && !isReconciledPreset && hasModelMetadataChanged(cfg, discoveredModel)) {
      updatedModels.push(block.id);
      const sectionLines = formatModelIniSection(discoveredModel);
      const headerIdx = sectionLines.findIndex((line) => /^\s*\[/.test(line));
      keptBlocks.push({
        id: block.id,
        leadingComments: sectionLines.slice(0, headerIdx),
        headerLine: sectionLines[headerIdx],
        bodyLines: sectionLines.slice(headerIdx + 1),
      });
      continue;
    }

    keptBlocks.push(block);
  }

  if (!sawGlobalsBlock && blocks.length > 0 && iniTuningEntries.length > 0) {
    keptBlocks.unshift({
      id: "*",
      leadingComments: [],
      headerLine: "[*]",
      bodyLines: [...iniTuningEntries.map(([k, v]) => `${k} = ${v}`), ""],
    });
    globalsUpdated = true;
  }

  const remainingKeys = new Set(
    keptBlocks.filter((b) => b.id !== "*").map((b) => b.id),
  );
  const remainingFiles = new Set(
    [...remainingKeys]
      .map((id) => discoveredById.get(id)?.fileName ?? parsed.models[id]?.model)
      .filter((v): v is string => Boolean(v))
      .map((v) => basename(v).toLowerCase()),
  );

  const missing = routedDiscovered.filter(
    (m) =>
      m.status !== "incompatible" &&
      !remainingKeys.has(m.id) &&
      !remainingFiles.has(m.fileName.toLowerCase()),
  );

  if (
    missing.length === 0 &&
    removedModels.length === 0 &&
    updatedModels.length === 0 &&
    !globalsUpdated
  ) {
    return {
      addedModels: [],
      removedModels: [],
      totalModels: remainingKeys.size,
      iniUpdated: false,
    };
  }

  const renderedBlocks = keptBlocks.flatMap((b) => [
    ...b.leadingComments,
    b.headerLine,
    ...b.bodyLines,
  ]);
  const hasExistingContent =
    preamble.some((line) => line.trim().length > 0) || renderedBlocks.length > 0;
  const baseLines = hasExistingContent
    ? [...preamble, ...renderedBlocks]
    : [...formatIniHeader(undefined, options.tuning).split("\n"), ""];
  const baseContent = baseLines.join("\n").trimEnd();

  const newSections: string[] = [];
  const added: string[] = [];

  for (const m of missing) {
    added.push(m.id);
    newSections.push(...formatModelIniSection(m));
  }

  const updatedIniText =
    newSections.length > 0
      ? baseContent + "\n\n" + newSections.join("\n")
      : baseContent + "\n";

  const ensureIniParent = async (targetPath: string): Promise<void> => {
    const dir = dirname(targetPath);
    if (await deps.exists(dir)) return;
    await ensureParentDir(targetPath, async (d) => {
      if (deps.mkdir) {
        await deps.mkdir(d);
      } else if (deps.writeFile === nodeWriteFile) {
        mkdirSync(d, { recursive: true });
      }
    });
  };

  await ensureIniParent(iniPath);
  await deps.writeFile(iniPath, updatedIniText);

  // Sincronizza anche %LOCALAPPDATA%/Hexagon/hexagon-models.ini se disponibile
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
  if (localAppData) {
    const userIni = join(localAppData, "Hexagon", "hexagon-models.ini");
    if (userIni.toLowerCase() !== iniPath.toLowerCase()) {
      await ensureIniParent(userIni).catch(() => { });
      await deps.writeFile(userIni, updatedIniText).catch(() => { });
    }
  }

  // Sincronizza il workspace se presente un INI locale differente
  if (options.workspaceDir) {
    const wsIni = join(options.workspaceDir, "hexagon-models.ini");
    if (wsIni.toLowerCase() !== iniPath.toLowerCase() && (await deps.exists(wsIni))) {
      await deps.writeFile(wsIni, updatedIniText).catch(() => { });
    }
  }

  // Aggiorna configurazione Kilo provider
  try {
    await installProviderConfig({
      workspaceDir: options.workspaceDir,
      configDir: options.configDir,
      iniPath,
      registryPath: options.registryPath,
      registry,
      discoveredModels: routedDiscovered,
      preservePortableBaseline: Boolean(options.workspaceDir),
      host: options.host,
      port: options.port,
      backend: options.backend,
      binPath: options.binPath,
      orchestrator: options.orchestrator,
      llamaSwapExe: options.llamaSwapExe,
      readFile: deps.readFile,
      writeFile: deps.writeFile,
      exists: deps.exists,
      mkdir: deps.mkdir,
    });
  } catch {
    /* fallback se la directory .config/kilo non e' accessibile */
  }

  return {
    addedModels: added,
    ...(updatedModels.length > 0 ? { updatedModels } : {}),
    removedModels,
    totalModels: remainingKeys.size + added.length,
    iniUpdated: true,
  };
}

/**
 * True when an INI sync modified existing models or global tuning without
 * adding/removing model IDs, requiring a hard server restart.
 */
export function needsHardRestart(syncRes: {
  iniUpdated: boolean;
  addedModels: readonly unknown[];
  removedModels: readonly unknown[];
  updatedModels?: readonly unknown[];
}): boolean {
  return Boolean(
    syncRes.updatedModels?.length ||
      (syncRes.iniUpdated &&
        syncRes.addedModels.length === 0 &&
        syncRes.removedModels.length === 0),
  );
}
