/**
 * qualify.ts — Qualification Gate hardware e persistenza del registro modelli.
 *
 * Esegue il benchmark empirico (llama-bench / benchmark-hexagon.ps1) per validare
 * l'offload reale su NPU/GPU e promuovere i modelli da UNTESTED a CERTIFIED.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import {
  calculateOptimalConfig,
  classifyGgufModel,
  isHeavyMoeTarget,
  type DiscoveredModel,
} from "./discovery.js";
import { BUNDLED_BENCH_SCRIPT } from "./process.js";
import { runBenchmark, type BenchReport } from "./benchmark.js";
import type { RealOffloadTelemetry } from "./telemetry.js";
import { getHardwarePolicy } from "./tuning.js";
import type { ExecFn, ExistsFn, MkdirFn, ReadFileFn, WriteFileFn } from "./types.js";

export type QualifyObjective = "balanced" | "decode" | "prefill";

export interface CandidateProfile {
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  poll?: number;
  reason: string;
}

export interface CandidateTrialResult {
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  poll?: number;
  reason?: string;
  status: "passed" | "failed";
  metrics?: BenchmarkMetrics;
  error?: string;
}

export interface BenchmarkMetrics {
  prefillTokPerSec: number;
  genTokPerSec: number;
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  layersOffloaded?: number;
  layersTotal?: number;
  offloadPercent?: number;
  cpuFallback?: boolean;
  cpuSpillMiB?: number;
  warmUpMs?: number;
  htpWarmUpMs?: number;
  loadTimeMs?: number;
  offload?: RealOffloadTelemetry;
  npuWatts?: number;
  gpuWatts?: number;
  socWatts?: number;
}

export interface QualificationProfile {
  modelId: string;
  status: "certified" | "incompatible";
  device: string;
  tensorSplit?: string;
  nGpuLayers?: number;
  poll?: number;
  contextWindow: number;
  metrics?: BenchmarkMetrics;
  candidates?: CandidateTrialResult[];
  objective?: QualifyObjective;
  error?: string;
  timestamp: string;
}

export type ModelsRegistry = Record<string, QualificationProfile>;

export function defaultRegistryPath(localAppData = process.env.LOCALAPPDATA): string {
  const base = localAppData || join(homedir(), "AppData", "Local");
  return join(base, "Hexagon", "models-registry.json");
}

export interface RegistryIoDeps {
  readFile?: ReadFileFn;
  writeFile?: WriteFileFn;
  exists?: ExistsFn;
  mkdir?: MkdirFn;
}

export async function loadRegistry(
  registryPath = defaultRegistryPath(),
  deps: RegistryIoDeps = {},
): Promise<ModelsRegistry> {
  const read = deps.readFile ?? (async (p) => readFileSync(p, "utf-8"));
  try {
    const raw = await read(registryPath);
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as ModelsRegistry;
  } catch {
    return {};
  }
}

export async function saveRegistry(
  registry: ModelsRegistry,
  registryPath = defaultRegistryPath(),
  deps: RegistryIoDeps = {},
): Promise<void> {
  const write = deps.writeFile ?? (async (p, c) => writeFileSync(p, c, "utf-8"));
  const exists = deps.exists ?? (async (p) => existsSync(p));
  const mkdir: MkdirFn =
    deps.mkdir ??
    (deps.writeFile
      ? async () => {}
      : (p) => {
          mkdirSync(p, { recursive: true });
        });
  const dir = dirname(registryPath);
  if (!(await exists(dir))) {
    await mkdir(dir);
  }
  const content = JSON.stringify(registry, null, 2);
  await write(registryPath, content);
}

export interface QualifyOptions {
  model: DiscoveredModel;
  workspaceDir: string;
  modelsDir?: string;
  binPath?: string;
  exec: ExecFn;
  readFile: ReadFileFn;
  writeFile?: WriteFileFn;
  exists?: ExistsFn;
  mkdir?: MkdirFn;
  registryPath?: string;
  benchScript?: string;
  autoTune?: boolean;
  objective?: QualifyObjective;
}

function normalizeDeviceList(value: string): string {
  return value
    .trim()
    .split(/[,/]/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join("/");
}

function parseNumericSplit(value: string): number[] | null {
  const clean = value.trim();
  if (!/^\d+(?:\.\d+)?(?:\s*[,/]\s*\d+(?:\.\d+)?)+$/.test(clean)) {
    return null;
  }
  return clean.split(/[,/]/).map((part) => Number.parseFloat(part.trim()));
}

/**
 * Verifica che la colonna profilo del report markdown corrisponda esattamente
 * al device, all'eventuale tensor-split e all'eventuale `-ngl` configurati sul modello.
 */
export function matchesConfiguredProfile(
  profileLabel: string,
  device: string,
  tensorSplit?: string,
  nGpuLayers?: number,
): boolean {
  const trimmed = profileLabel.trim();
  const parenMatch = /^([^(]+?)(?:\s*\(([^)]+)\))?$/.exec(trimmed);
  if (!parenMatch) return false;

  const rowDevice = normalizeDeviceList(parenMatch[1]);
  const expectedDevice = normalizeDeviceList(device);
  if (!rowDevice || !expectedDevice || rowDevice !== expectedDevice) {
    return false;
  }

  const qualifier = parenMatch[2]?.trim() ?? "";
  const nglMatch = /^-ngl\s+(\d+)$/i.exec(qualifier);
  const rowNgl = nglMatch ? Number.parseInt(nglMatch[1], 10) : undefined;
  if (nGpuLayers !== undefined) {
    if (rowNgl !== nGpuLayers) return false;
  } else if (rowNgl !== undefined) {
    return false;
  }

  const rowSplit = qualifier && !nglMatch ? parseNumericSplit(qualifier) : null;
  const expectedSplit = tensorSplit ? parseNumericSplit(tensorSplit) : null;

  if (expectedSplit !== null) {
    if (rowSplit === null || rowSplit.length !== expectedSplit.length) {
      return false;
    }
    return expectedSplit.every((val, idx) => Math.abs(val - rowSplit[idx]) < 1e-4);
  }

  return rowSplit === null;
}

function candidateKey(device: string, tensorSplit?: string, nGpuLayers?: number): string {
  const devNorm = normalizeDeviceList(device);
  const splitVals = tensorSplit ? parseNumericSplit(tensorSplit) : null;
  const splitNorm = splitVals ? splitVals.map((v) => String(v)).join(",") : "";
  const nglNorm = nGpuLayers !== undefined ? String(nGpuLayers) : "";
  return `${devNorm}|${splitNorm}|${nglNorm}`;
}

function pushUniqueCandidate(list: CandidateProfile[], candidate: CandidateProfile): void {
  if (list.length >= 3) return;
  const key = candidateKey(candidate.device, candidate.tensorSplit, candidate.nGpuLayers);
  if (list.some((existing) => candidateKey(existing.device, existing.tensorSplit, existing.nGpuLayers) === key)) {
    return;
  }
  list.push(candidate);
}

/**
 * Genera da 1 a 3 profili candidati sicuri per l'auto-tuner empirico.
 * Rispetta sempre le invarianti di sicurezza hardware:
 * - `arch === "lfm2moe"` -> `[GPUOpenCL, HTP0]` (mai split ibrido `HTP0,GPUOpenCL` per crash `0xC0000005`);
 * - `IQ-Quants` diversi da `IQ4_NL` -> solo `GPUOpenCL`;
 * - Dense `K-Quants` (e `Type_36+` non-MXFP4) > 13.5 GB -> solo `HTP0` (evita overflow buffer OpenCL 2 GB);
 * - Dense <= 13.5 GB -> `[HTP0, GPUOpenCL]`; Dense > 13.5 GB non-KQuant -> `[HTP0, GPUOpenCL, HTP0,GPUOpenCL (50,50)]`;
 * - Altri MoE -> `[GPUOpenCL, HTP0]` (o `[HTP0, GPUOpenCL]` per guardia OpenCL 2 GB su K-Quants/Type_36+ > 13.5 GB).
 */
export function buildCandidateProfiles(model: DiscoveredModel): CandidateProfile[] {
  const meta = model.metadata;
  const policy = getHardwarePolicy();
  const { openclGuardMax } = policy.memoryBandsGb;

  if (meta && typeof meta.architecture === "string" && meta.architecture.trim().length > 0) {
    const cls = classifyGgufModel(meta);
    const heuristic = calculateOptimalConfig(meta);
    const effectiveSizeGb = cls.sizeGb > 0 ? cls.sizeGb : model.sizeGb;

    if (policy.quirks.noHybridSplitArchs.includes(cls.archLower)) {
      return [
        {
          device: "GPUOpenCL",
          reason:
            `MoE ${cls.archLower}: GPUOpenCL primario (nessun crash su GPU pura; l'ibrido HTP0,GPUOpenCL causa 0xC0000005)`,
        },
        {
          device: "HTP0",
          reason:
            `Alternativa eco 100% NPU HTP0 per ${cls.archLower} (split ibridi vietati per crash 0xC0000005)`,
        },
      ];
    }

    if (cls.isIQQuant && !cls.isIQ4NL) {
      return [
        {
          device: "GPUOpenCL",
          reason:
            "Invariante IQ-Quants (diverso da IQ4_NL): solo GPUOpenCL (kernel IQ nativi su Adreno)",
        },
      ];
    }

    if (!cls.isMoE && (cls.isKQuant || cls.isType36PlusOther) && effectiveSizeGb > openclGuardMax) {
      return [
        {
          device: "HTP0",
          reason:
            `Invariante Dense K-Quants/Type_36+ > ${openclGuardMax} GB: solo HTP0 (evita overflow buffer OpenCL 2 GB)`,
        },
      ];
    }

    const candidates: CandidateProfile[] = [];
    pushUniqueCandidate(candidates, {
      device: heuristic.device,
      ...(heuristic.tensorSplit ? { tensorSplit: heuristic.tensorSplit } : {}),
      ...(heuristic.nGpuLayers !== undefined ? { nGpuLayers: heuristic.nGpuLayers } : {}),
      ...(heuristic.poll !== undefined ? { poll: heuristic.poll } : {}),
      reason: `Profilo euristico: ${heuristic.strategy}`,
    });

    if (cls.isMoE) {
      if (isHeavyMoeTarget(meta)) {
        const eff = policy.heavyMoeProfiles.efficiency;
        const bal = policy.heavyMoeProfiles.balanced;
        pushUniqueCandidate(candidates, {
          device: eff.devices,
          tensorSplit: eff.tensorSplit,
          poll: eff.poll,
          reason:
            `Heavy MoE efficiency (${eff.devices} ${eff.tensorSplit} --poll ${eff.poll}, OPBATCH=512): massimo tok/W sostenuto fino a 64k`,
        });
        pushUniqueCandidate(candidates, {
          device: bal.devices,
          nGpuLayers: bal.nGpuLayers,
          poll: bal.poll,
          reason:
            `Heavy MoE balanced (${bal.devices} -ngl ${bal.nGpuLayers} --poll ${bal.poll}): tg128 e load piu' rapidi per sessioni brevi`,
        });
        pushUniqueCandidate(candidates, {
          device: "HTP0",
          reason: "Alternativa 100% NPU HTP0 baseline per heavy MoE",
        });
        return candidates;
      }
      pushUniqueCandidate(candidates, {
        device: "GPUOpenCL",
        reason:
          "Alternativa 100% GPUOpenCL per MoE (throughput/load superiori e nessuno spill CPU su HTP0)",
      });
      pushUniqueCandidate(candidates, {
        device: "HTP0",
        reason: "Alternativa 100% NPU HTP0 eco/baseline per confronto empirico",
      });
      return candidates;
    }

    if (effectiveSizeGb <= openclGuardMax) {
      pushUniqueCandidate(candidates, {
        device: "GPUOpenCL",
        reason: "Alternativa 100% GPUOpenCL per confronto empirico (evita split ibridi superflui)",
      });
    } else {
      pushUniqueCandidate(candidates, {
        device: "GPUOpenCL",
        reason: "Alternativa 100% GPUOpenCL per fallback in caso di pressione FastRPC",
      });
      pushUniqueCandidate(candidates, {
        device: "HTP0,GPUOpenCL",
        tensorSplit: "50,50",
        reason: `Paracadute ibrido 50/50 per Dense > ${openclGuardMax} GB in caso di OOM/FastRPC su HTP0`,
      });
    }

    return candidates;
  }

  // Fallback quando GgufMetadata non e' disponibile su DiscoveredModel (solo campi strutturali)
  const strategyLower = model.strategy.toLowerCase();
  if (policy.quirks.noHybridSplitArchs.some((arch) => strategyLower.includes(arch))) {
    return [
      {
        device: "GPUOpenCL",
        reason: "Invariante conservativa no-hybrid-split (metadati assenti): GPUOpenCL primario, mai split ibrido",
      },
      {
        device: "HTP0",
        reason: "Alternativa eco 100% NPU HTP0 (split ibridi vietati)",
      },
    ];
  }
  if (model.device === "GPUOpenCL" && !model.tensorSplit && !/\bmoe\b/i.test(model.strategy)) {
    return [
      {
        device: "GPUOpenCL",
        reason: "Invariante conservativa GPUOpenCL (metadati assenti): solo GPUOpenCL",
      },
    ];
  }
  if (model.sizeGb > openclGuardMax && model.device === "HTP0") {
    return [
      {
        device: "HTP0",
        reason: "Invariante conservativa HTP0 > 13.5 GB (metadati assenti): solo HTP0",
      },
    ];
  }

  const fallbackCandidates: CandidateProfile[] = [];
  pushUniqueCandidate(fallbackCandidates, {
    device: model.device || "HTP0",
    ...(model.tensorSplit ? { tensorSplit: model.tensorSplit } : {}),
    ...(model.poll !== undefined ? { poll: model.poll } : {}),
    reason: "Profilo euristico iniziale",
  });
  pushUniqueCandidate(fallbackCandidates, {
    device: "HTP0",
    reason: "Alternativa 100% NPU HTP0",
  });
  pushUniqueCandidate(fallbackCandidates, {
    device: "GPUOpenCL",
    reason: "Alternativa 100% GPUOpenCL",
  });
  if (model.sizeGb > 13.5) {
    pushUniqueCandidate(fallbackCandidates, {
      device: "HTP0,GPUOpenCL",
      tensorSplit: "50,50",
      reason: "Paracadute ibrido 50/50 per modelli > 13.5 GB",
    });
  }
  return fallbackCandidates;
}

interface PassedCandidate {
  candidate: CandidateProfile;
  metrics: BenchmarkMetrics;
  index: number;
}

function hasCpuFallback(metrics: BenchmarkMetrics): boolean {
  if (metrics.cpuFallback === true || metrics.offload?.cpuFallback === true) return true;
  if (typeof metrics.cpuSpillMiB === "number" && metrics.cpuSpillMiB > 0) return true;
  if (
    typeof metrics.offload?.cpuSpillMiB === "number" &&
    metrics.offload.cpuSpillMiB > 0
  ) {
    return true;
  }
  if (
    typeof metrics.offload?.offloadPercent === "number" &&
    metrics.offload.offloadPercent < 100
  ) {
    return true;
  }
  return false;
}

/**
 * Seleziona il candidato vincitore secondo l'obiettivo (`balanced`, `decode`, `prefill`),
 * penalizzando `cpuFallback === true` (o offload parziale) quando esiste un candidato
 * con offload pieno su acceleratori.
 */
export function selectWinningCandidate(
  passed: PassedCandidate[],
  objective: QualifyObjective = "balanced",
): PassedCandidate {
  if (passed.length === 0) {
    throw new Error("Nessun candidato valido da selezionare.");
  }
  const fullOffload = passed.filter((entry) => !hasCpuFallback(entry.metrics));
  const pool = fullOffload.length > 0 ? fullOffload : passed;
  if (pool.length === 1) {
    return pool[0];
  }

  const maxPrefill = Math.max(...pool.map((p) => p.metrics.prefillTokPerSec), 0);
  const maxDecode = Math.max(...pool.map((p) => p.metrics.genTokPerSec), 0);

  const scoreFor = (entry: PassedCandidate): number => {
    const pp = entry.metrics.prefillTokPerSec;
    const tg = entry.metrics.genTokPerSec;
    if (objective === "decode") return tg;
    if (objective === "prefill") return pp;
    const normPp = maxPrefill > 0 ? pp / maxPrefill : 0;
    const normTg = maxDecode > 0 ? tg / maxDecode : 0;
    if (maxPrefill > 0 && maxDecode > 0) {
      return 0.5 * normTg + 0.5 * normPp;
    }
    return maxDecode > 0 ? normTg : normPp;
  };

  return [...pool].sort((a, b) => {
    const offloadA = a.metrics.offload?.offloadPercent ?? 100;
    const offloadB = b.metrics.offload?.offloadPercent ?? 100;
    if (fullOffload.length === 0 && offloadB !== offloadA) {
      return offloadB - offloadA;
    }
    const diff = scoreFor(b) - scoreFor(a);
    if (Math.abs(diff) > 1e-9) return diff;
    if (b.metrics.genTokPerSec !== a.metrics.genTokPerSec) {
      return b.metrics.genTokPerSec - a.metrics.genTokPerSec;
    }
    if (b.metrics.prefillTokPerSec !== a.metrics.prefillTokPerSec) {
      return b.metrics.prefillTokPerSec - a.metrics.prefillTokPerSec;
    }
    return a.index - b.index;
  })[0];
}

async function runCandidateQualification(
  options: QualifyOptions,
  modelArg: string,
  candidate: CandidateProfile,
  overrideKv?: string,
): Promise<BenchmarkMetrics> {
  const { model, workspaceDir, exec, readFile } = options;
  const poll =
    candidate.poll ??
    (candidate.device === model.device &&
    candidate.tensorSplit === model.tensorSplit &&
    candidate.nGpuLayers === model.nGpuLayers
      ? model.poll
      : undefined);
  const report: BenchReport = await runBenchmark({
    exec,
    readFile,
    workspaceDir,
    binPath: options.binPath,
    modelsDir: options.modelsDir,
    model: modelArg,
    device: candidate.device,
    tensorSplit: candidate.tensorSplit,
    ...(candidate.nGpuLayers !== undefined ? { gpuLayers: candidate.nGpuLayers } : {}),
    ...(overrideKv ? { overrideKv } : {}),
    ...(poll !== undefined ? { poll } : {}),
    benchScript: options.benchScript ?? BUNDLED_BENCH_SCRIPT,
    repetitions: 1,
  });

  const allRows = report.results;
  const modelMatches = allRows.filter(
    (r) =>
      r.model === model.fileName ||
      r.model === model.id ||
      r.model === `${model.id}.gguf` ||
      r.model === modelArg ||
      basename(r.model) === model.fileName,
  );
  const candidateRows = modelMatches.length > 0 ? modelMatches : allRows;
  const matchingRows = candidateRows.filter((r) =>
    matchesConfiguredProfile(r.profile, candidate.device, candidate.tensorSplit, candidate.nGpuLayers),
  );

  const ppRow = matchingRows.find((r) => /^pp/i.test(r.test));
  const tgRow = matchingRows.find((r) => /^tg/i.test(r.test));

  if (matchingRows.length === 0 || (!ppRow && !tgRow)) {
    const splitLabel = candidate.tensorSplit
      ? ` (${candidate.tensorSplit})`
      : candidate.nGpuLayers !== undefined
        ? ` (-ngl ${candidate.nGpuLayers})`
        : "";
    throw new Error(
      `Nessuna metrica benchmark trovata per il profilo configurato ${candidate.device}${splitLabel}`,
    );
  }

  const offload = tgRow?.offload ?? ppRow?.offload ?? report.offload;
  const rawWarmUpMs = tgRow?.warmUpMs ?? ppRow?.warmUpMs ?? report.warmUpMs;
  const rawLoadTimeMs = tgRow?.loadTimeMs ?? ppRow?.loadTimeMs ?? report.loadTimeMs;
  const cpuFallback =
    tgRow?.offload?.cpuFallback === true ||
    ppRow?.offload?.cpuFallback === true ||
    offload?.cpuFallback === true
      ? true
      : offload?.cpuFallback;
  const cpuSpillMiB =
    tgRow?.offload?.cpuSpillMiB ?? ppRow?.offload?.cpuSpillMiB ?? offload?.cpuSpillMiB;

  return {
    prefillTokPerSec: ppRow ? ppRow.tokPerSec : 0,
    genTokPerSec: tgRow ? tgRow.tokPerSec : 0,
    device: candidate.device,
    ...(candidate.tensorSplit ? { tensorSplit: candidate.tensorSplit } : {}),
    ...(candidate.nGpuLayers !== undefined ? { nGpuLayers: candidate.nGpuLayers } : {}),
    ...(offload?.layersOffloaded !== undefined ? { layersOffloaded: offload.layersOffloaded } : {}),
    ...(offload?.layersTotal !== undefined ? { layersTotal: offload.layersTotal } : {}),
    ...(offload?.offloadPercent !== undefined ? { offloadPercent: offload.offloadPercent } : {}),
    ...(typeof cpuFallback === "boolean" ? { cpuFallback } : {}),
    ...(typeof cpuSpillMiB === "number" && Number.isFinite(cpuSpillMiB) ? { cpuSpillMiB } : {}),
    ...(typeof rawWarmUpMs === "number" ? { warmUpMs: rawWarmUpMs, htpWarmUpMs: rawWarmUpMs } : {}),
    ...(typeof rawLoadTimeMs === "number" ? { loadTimeMs: rawLoadTimeMs } : {}),
    ...(offload ? { offload } : {}),
    npuWatts: ppRow?.npuW ?? tgRow?.npuW ?? undefined,
    gpuWatts: ppRow?.gpuW ?? tgRow?.gpuW ?? undefined,
    socWatts: ppRow?.socW ?? tgRow?.socW ?? undefined,
  };
}

/**
 * Esegue il Qualification Gate hardware per un modello:
 * - Se `autoTune` e' false/omesso, testa esclusivamente il profilo configurato (-Device / -TensorSplit).
 * - Se `autoTune` e' true, esegue rigorosamente in sequenza i profili candidati sicuri
 *   generati da `buildCandidateProfiles`, seleziona il vincitore secondo `objective`
 *   e persiste sia il vincitore sia i risultati per-candidato in `models-registry.json`.
 */
export async function qualifyModel(options: QualifyOptions): Promise<QualificationProfile> {
  const { model } = options;
  const timestamp = new Date().toISOString();
  const objective: QualifyObjective = options.objective ?? "balanced";
  const autoTune = options.autoTune === true;

  let modelArg = model.fileName || model.id;
  if (options.modelsDir && model.filePath) {
    const rel = relative(options.modelsDir, model.filePath);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
      modelArg = rel;
    }
  }

  const candidates: CandidateProfile[] = autoTune
    ? buildCandidateProfiles(model)
    : [
        {
          device: model.device,
          ...(model.tensorSplit ? { tensorSplit: model.tensorSplit } : {}),
          ...(model.nGpuLayers !== undefined ? { nGpuLayers: model.nGpuLayers } : {}),
          ...(model.poll !== undefined ? { poll: model.poll } : {}),
          reason: "Profilo configurato",
        },
      ];

  const trials: CandidateTrialResult[] = [];
  const passed: PassedCandidate[] = [];

  const overrideKv =
    model.overrideKv ??
    (model.metadata ? calculateOptimalConfig(model.metadata).overrideKv : undefined);

  for (let idx = 0; idx < candidates.length; idx++) {
    const candidate = candidates[idx];
    try {
      const metrics = await runCandidateQualification(options, modelArg, candidate, overrideKv);
      trials.push({
        device: candidate.device,
        ...(candidate.tensorSplit ? { tensorSplit: candidate.tensorSplit } : {}),
        ...(candidate.nGpuLayers !== undefined ? { nGpuLayers: candidate.nGpuLayers } : {}),
        ...(candidate.poll !== undefined ? { poll: candidate.poll } : {}),
        reason: candidate.reason,
        status: "passed",
        metrics,
      });
      passed.push({ candidate, metrics, index: idx });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      trials.push({
        device: candidate.device,
        ...(candidate.tensorSplit ? { tensorSplit: candidate.tensorSplit } : {}),
        ...(candidate.nGpuLayers !== undefined ? { nGpuLayers: candidate.nGpuLayers } : {}),
        ...(candidate.poll !== undefined ? { poll: candidate.poll } : {}),
        reason: candidate.reason,
        status: "failed",
        error: errMsg,
      });
    }
  }

  let profile: QualificationProfile;
  if (passed.length > 0) {
    const winner = selectWinningCandidate(passed, objective);
    profile = {
      modelId: model.id,
      status: "certified",
      device: winner.candidate.device,
      ...(winner.candidate.tensorSplit ? { tensorSplit: winner.candidate.tensorSplit } : {}),
      ...(winner.candidate.nGpuLayers !== undefined ? { nGpuLayers: winner.candidate.nGpuLayers } : {}),
      ...(winner.candidate.poll !== undefined ? { poll: winner.candidate.poll } : {}),
      contextWindow: model.contextWindow,
      metrics: winner.metrics,
      ...(autoTune ? { candidates: trials, objective } : {}),
      timestamp,
    };
  } else {
    const fallbackCandidate = candidates[0] ?? {
      device: model.device,
      ...(model.tensorSplit ? { tensorSplit: model.tensorSplit } : {}),
    };
    const aggregatedError =
      trials.length === 1
        ? (trials[0].error ?? "Errore benchmark sconosciuto")
        : trials
            .map((t) => {
              const qual = t.tensorSplit
                ? ` (${t.tensorSplit})`
                : t.nGpuLayers !== undefined
                  ? ` (-ngl ${t.nGpuLayers})`
                  : "";
              return `${t.device}${qual}: ${t.error ?? "fallito"}`;
            })
            .join("; ");
    profile = {
      modelId: model.id,
      status: "incompatible",
      device: fallbackCandidate.device,
      ...(fallbackCandidate.tensorSplit ? { tensorSplit: fallbackCandidate.tensorSplit } : {}),
      ...(fallbackCandidate.nGpuLayers !== undefined ? { nGpuLayers: fallbackCandidate.nGpuLayers } : {}),
      ...(fallbackCandidate.poll !== undefined ? { poll: fallbackCandidate.poll } : {}),
      contextWindow: model.contextWindow,
      ...(autoTune ? { candidates: trials, objective } : {}),
      error: aggregatedError,
      timestamp,
    };
  }

  const regPath = options.registryPath ?? defaultRegistryPath();
  const registry = await loadRegistry(regPath, { readFile: options.readFile });
  registry[model.id] = profile;
  await saveRegistry(registry, regPath, {
    writeFile: options.writeFile,
    exists: options.exists,
    mkdir: options.mkdir,
  });

  return profile;
}
