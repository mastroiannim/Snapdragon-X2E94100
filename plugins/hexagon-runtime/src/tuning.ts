/**
 * tuning.ts — Configurazione e validazione parametri runtime per llama-server / Hexagon.
 *
 * Sblocca i valori precedentemente hard-coded (`load-mode = mlock`, `threads = 12`,
 * `batch-size = 4096`, `ubatch-size = 512`, `GGML_HEXAGON_OPBATCH = 512`,
 * `GGML_HEXAGON_VTCM_SIZE = 8M`, KV cache `f16`) consentendo override tramite
 * `RuntimeTuningConfig` o variabili d'ambiente `HEXAGON_*`.
 * Preset `qwen4exp`: `efficiency` (`B1`: `HTP0,GPUOpenCL -ts 95,5 --poll 100`, `OPBATCH=512`,
 * pinning Prime `6-17`) come default sostenuto fino a `64k`, `balanced` (`L08`: `HTP0 -ngl 8`)
 * come alternativa prestazionale short-session, `throughput` (`none -ngl 0`) per decode CPU puro.
 */

import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface HardwarePolicy {
  memoryBandsGb: {
    denseCompactMax: number;
    openclGuardMax: number;
    moeGpuMax: number;
    heavyMoeMax: number;
  };
  primeCpuRange: {
    minCores: number;
    arch: string;
    range: string;
  };
  quirks: {
    noHybridSplitArchs: string[];
    preTokenizerOverrides: Record<string, string>;
  };
  heavyMoeProfiles: {
    efficiency: { devices: string; tensorSplit: string; poll: number };
    balanced: { devices: string; nGpuLayers: number; poll: number };
    throughput: { devices: string; nGpuLayers: number };
  };
}

const POLICY_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "assets",
  "hardware-policy.json",
);

let cachedPolicy: HardwarePolicy | undefined;

/** Load and cache the declarative hardware policy from `assets/hardware-policy.json`. */
export function getHardwarePolicy(): HardwarePolicy {
  if (!cachedPolicy) {
    cachedPolicy = JSON.parse(readFileSync(POLICY_PATH, "utf8")) as HardwarePolicy;
  }
  return cachedPolicy;
}

export const LOAD_MODES = ["none", "mlock", "mmap"] as const;
export type LoadMode = (typeof LOAD_MODES)[number];

export const KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"] as const;
export type KvCacheType = (typeof KV_CACHE_TYPES)[number];

export const HEAVY_MOE_POLICIES = ["efficiency", "balanced", "throughput"] as const;
export type HeavyMoePolicy = (typeof HEAVY_MOE_POLICIES)[number];

export const DEFAULT_CACHE_RAM_MIB = 8192;

export interface RuntimeTuningConfig {
  /** Modalita' caricamento pesi: "none" (default, evita mmap/mlock redundante), "mmap" o "mlock". */
  loadMode?: LoadMode;
  /** Limite RAM (MiB) per cache stato/KV in llama-server (`-cram`): 8192 default, 0 disabilita, -1 illimitato. */
  cacheRam?: number;
  threads?: number;
  threadsBatch?: number;
  batchSize?: number;
  ubatchSize?: number;
  cacheTypeK?: KvCacheType;
  cacheTypeV?: KvCacheType;
  htpOpBatch?: number;
  htpVtcmSize?: string;
  /** Range core CPU per affinita' (es. "6-17" sui Prime core Oryon, oppure "none" per disabilitare). */
  cpuRange?: string;
  /** Pinning stretto CPU (--cpu-strict 1/0). */
  cpuStrict?: boolean;
  /** Heavy MoE policy (22.5-31 GB): "efficiency" (95/5 + OPBATCH=512, default), "balanced" (HTP0 -ngl 8), "throughput" (CPU none -ngl 0). */
  heavyMoePolicy?: HeavyMoePolicy;
}

export interface ResolvedRuntimeTuningConfig {
  loadMode: LoadMode;
  cacheRam: number;
  threads: number;
  threadsBatch: number;
  batchSize: number;
  ubatchSize: number;
  cacheTypeK?: KvCacheType;
  cacheTypeV?: KvCacheType;
  htpOpBatch: number;
  htpVtcmSize: string;
  cpuRange?: string;
  cpuStrict?: boolean;
  heavyMoePolicy: HeavyMoePolicy;
}

/**
 * Rileva il range predefinito dei 12 Prime core (6-17) su piattaforme ARM64 a 18+ core
 * (Snapdragon X2 Elite Extreme X2E94100: core 0-5 a 3.61 GHz, core 6-17 a 4.45 GHz).
 */
export function detectDefaultPrimeCpuRange(): string | undefined {
  const { arch, minCores, range } = getHardwarePolicy().primeCpuRange;
  if (process.arch === arch && os.cpus().length >= minCores) {
    return range;
  }
  return undefined;
}

/**
 * Default allineati a `launch-hexagon.ps1` e al profilo certificato `Qwen4` long-context:
 * `loadMode: "none"` evita il sovraccarico/paging di mmap/mlock su modelli pesanti, e `cacheRam: 8192`
 * limita la cache prompt RAM in modo sicuro su sistemi da 48 GB mantenendo il prefisso lungo in cache.
 */
export const DEFAULT_RUNTIME_TUNING: Readonly<ResolvedRuntimeTuningConfig> = {
  loadMode: "none",
  cacheRam: DEFAULT_CACHE_RAM_MIB,
  threads: 12,
  threadsBatch: 12,
  batchSize: 4096,
  ubatchSize: 512,
  htpOpBatch: 512,
  htpVtcmSize: "8M",
  heavyMoePolicy: "efficiency",
};

function parseHeavyMoePolicyValue(raw: unknown, sourceLabel: string): HeavyMoePolicy {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "b1") return "efficiency";
  if (normalized === "l08") return "balanced";
  if ((HEAVY_MOE_POLICIES as readonly string[]).includes(normalized)) {
    return normalized as HeavyMoePolicy;
  }
  throw new Error(
    `Valore heavyMoePolicy non valido '${String(raw)}' (${sourceLabel}): valori ammessi: ${HEAVY_MOE_POLICIES.join(", ")}.`,
  );
}

function parseEnumChoice<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fieldName: string,
  sourceLabel: string,
): T {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if ((allowed as readonly string[]).includes(normalized)) {
    return normalized as T;
  }
  throw new Error(
    `Valore ${fieldName} non valido '${String(raw)}' (${sourceLabel}): valori ammessi: ${allowed.join(", ")}.`,
  );
}

function parsePositiveIntValue(raw: unknown, fieldName: string, sourceLabel: string): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (parsed > 0) return parsed;
  }
  throw new Error(
    `Valore ${fieldName} non valido '${String(raw)}' (${sourceLabel}): atteso intero positivo.`,
  );
}

function parseCacheRamValue(raw: unknown, sourceLabel: string): number {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= -1) {
    return raw;
  }
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number.parseInt(raw.trim(), 10);
    if (parsed >= -1) return parsed;
  }
  throw new Error(
    `Valore cacheRam non valido '${String(raw)}' (${sourceLabel}): atteso intero >= -1 (0 disabilita, -1 illimitato).`,
  );
}

function parseVtcmSize(raw: unknown, sourceLabel: string): string {
  const normalized = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (/^[1-9]\d*[KMG]?$/.test(normalized)) {
    return normalized;
  }
  throw new Error(
    `Valore htpVtcmSize non valido '${String(raw)}' (${sourceLabel}): attesa dimensione positiva tipo '8M', '16M' o '8192K'.`,
  );
}

function parseCpuRangeValue(raw: unknown, sourceLabel: string): string {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "none" || normalized === "off") {
    return "none";
  }
  const m = /^(\d+)(?:-(\d+))?$/.exec(normalized);
  if (m) {
    const lo = Number.parseInt(m[1], 10);
    const hi = m[2] !== undefined ? Number.parseInt(m[2], 10) : lo;
    if (lo <= hi) {
      return m[2] !== undefined ? `${lo}-${hi}` : `${lo}`;
    }
  }
  throw new Error(
    `Valore cpuRange non valido '${String(raw)}' (${sourceLabel}): atteso 'lo-hi' (es. '6-17'), indice singolo o 'none'.`,
  );
}

function parseCpuStrictValue(raw: unknown, sourceLabel: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (raw === 1) return true;
  if (raw === 0) return false;
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "1" || normalized === "true" || normalized === "on") return true;
  if (normalized === "0" || normalized === "false" || normalized === "off") return false;
  throw new Error(
    `Valore cpuStrict non valido '${String(raw)}' (${sourceLabel}): atteso booleano o '0'/'1'.`,
  );
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const parseLoadMode = (raw: unknown, src: string): LoadMode =>
  parseEnumChoice(raw, LOAD_MODES, "loadMode", src);
const parseKvField = (field: string) => (raw: unknown, src: string): KvCacheType =>
  parseEnumChoice(raw, KV_CACHE_TYPES, field, src);
const parseIntField = (field: string) => (raw: unknown, src: string): number =>
  parsePositiveIntValue(raw, field, src);

interface TuningFieldSpec<K extends keyof RuntimeTuningConfig = keyof RuntimeTuningConfig> {
  key: K;
  envKey: string;
  iniKey?: string;
  parse: (raw: unknown, sourceLabel: string) => NonNullable<RuntimeTuningConfig[K]>;
}

const TUNING_FIELD_SPECS: readonly TuningFieldSpec[] = [
  { key: "loadMode", envKey: "HEXAGON_LOAD_MODE", iniKey: "load-mode", parse: parseLoadMode },
  { key: "cacheRam", envKey: "HEXAGON_CACHE_RAM", iniKey: "cache-ram", parse: parseCacheRamValue },
  { key: "threads", envKey: "HEXAGON_THREADS", iniKey: "threads", parse: parseIntField("threads") },
  { key: "threadsBatch", envKey: "HEXAGON_THREADS_BATCH", iniKey: "threads-batch", parse: parseIntField("threadsBatch") },
  { key: "batchSize", envKey: "HEXAGON_BATCH_SIZE", iniKey: "batch-size", parse: parseIntField("batchSize") },
  { key: "ubatchSize", envKey: "HEXAGON_UBATCH_SIZE", iniKey: "ubatch-size", parse: parseIntField("ubatchSize") },
  { key: "cacheTypeK", envKey: "HEXAGON_KV_CACHE_TYPE_K", iniKey: "cache-type-k", parse: parseKvField("cacheTypeK") },
  { key: "cacheTypeV", envKey: "HEXAGON_KV_CACHE_TYPE_V", iniKey: "cache-type-v", parse: parseKvField("cacheTypeV") },
  { key: "htpOpBatch", envKey: "HEXAGON_OPBATCH", parse: parseIntField("htpOpBatch") },
  { key: "htpVtcmSize", envKey: "HEXAGON_VTCM_SIZE", parse: parseVtcmSize },
  { key: "cpuRange", envKey: "HEXAGON_CPU_RANGE", iniKey: "cpu-range", parse: parseCpuRangeValue },
  { key: "cpuStrict", envKey: "HEXAGON_CPU_STRICT", iniKey: "cpu-strict", parse: parseCpuStrictValue },
  { key: "heavyMoePolicy", envKey: "HEXAGON_HEAVY_MOE_POLICY", parse: parseHeavyMoePolicyValue },
];

/**
 * Estrae e valida esclusivamente gli override espliciti provenienti da `tuning`
 * (opzione programmatica) e dalle variabili d'ambiente `HEXAGON_*`.
 * Precedenza: `tuning` > `env`.
 */
export function extractExplicitTuningOverrides(
  tuning?: RuntimeTuningConfig,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeTuningConfig {
  const out: RuntimeTuningConfig = {};
  const outRec = out as Record<string, unknown>;
  for (const spec of TUNING_FIELD_SPECS) {
    const explicitVal = tuning?.[spec.key];
    if (explicitVal !== undefined) {
      outRec[spec.key] = spec.parse(explicitVal, `opzione tuning.${spec.key}`);
      continue;
    }
    const envVal = nonEmptyEnv(env, spec.envKey);
    if (envVal !== undefined) {
      outRec[spec.key] = spec.parse(envVal, spec.envKey);
    }
  }

  const sharedEnvKv = nonEmptyEnv(env, "HEXAGON_KV_CACHE_TYPE");
  if (sharedEnvKv !== undefined) {
    const parsedSharedKv = parseEnumChoice(sharedEnvKv, KV_CACHE_TYPES, "cacheType", "HEXAGON_KV_CACHE_TYPE");
    if (out.cacheTypeK === undefined) out.cacheTypeK = parsedSharedKv;
    if (out.cacheTypeV === undefined) out.cacheTypeV = parsedSharedKv;
  }

  if (out.heavyMoePolicy === undefined) {
    const legacyPolicy = nonEmptyEnv(env, "HEXAGON_QWEN4_MODE");
    if (legacyPolicy !== undefined) {
      out.heavyMoePolicy = parseHeavyMoePolicyValue(legacyPolicy, "HEXAGON_QWEN4_MODE");
    }
  }

  return out;
}

const TUNING_SPEC_BY_KEY = new Map<keyof RuntimeTuningConfig, TuningFieldSpec>(
  TUNING_FIELD_SPECS.map((s) => [s.key, s]),
);

function resolveWithIni<K extends keyof RuntimeTuningConfig>(
  overrides: RuntimeTuningConfig,
  iniGlobals: Record<string, string> | undefined,
  key: K,
): RuntimeTuningConfig[K] | undefined {
  if (overrides[key] !== undefined) return overrides[key];
  const spec = TUNING_SPEC_BY_KEY.get(key)!;
  const rawIni = iniGlobals?.[spec.iniKey!]?.trim();
  return rawIni ? (spec.parse(rawIni, `INI [*] ${spec.iniKey}`) as RuntimeTuningConfig[K]) : undefined;
}

/**
 * Risolve e valida i parametri di tuning runtime completi con precedenza:
 * opzione `tuning` > variabili d'ambiente `HEXAGON_*` > globali INI `[*]` > default.
 */
export function resolveRuntimeTuningConfig(
  tuning?: RuntimeTuningConfig,
  env: NodeJS.ProcessEnv = process.env,
  iniGlobals?: Record<string, string>,
): ResolvedRuntimeTuningConfig {
  const overrides = extractExplicitTuningOverrides(tuning, env);
  const loadMode = resolveWithIni(overrides, iniGlobals, "loadMode") ?? DEFAULT_RUNTIME_TUNING.loadMode;
  const cacheRam = resolveWithIni(overrides, iniGlobals, "cacheRam") ?? DEFAULT_RUNTIME_TUNING.cacheRam;
  const threads = resolveWithIni(overrides, iniGlobals, "threads") ?? DEFAULT_RUNTIME_TUNING.threads;
  const threadsBatch = resolveWithIni(overrides, iniGlobals, "threadsBatch") ?? DEFAULT_RUNTIME_TUNING.threadsBatch;
  const batchSize = resolveWithIni(overrides, iniGlobals, "batchSize") ?? DEFAULT_RUNTIME_TUNING.batchSize;
  const ubatchSize = resolveWithIni(overrides, iniGlobals, "ubatchSize") ?? DEFAULT_RUNTIME_TUNING.ubatchSize;
  const cacheTypeK = resolveWithIni(overrides, iniGlobals, "cacheTypeK");
  const cacheTypeV = resolveWithIni(overrides, iniGlobals, "cacheTypeV");

  const rawCpuRange =
    resolveWithIni(overrides, iniGlobals, "cpuRange") ??
    (threads <= 12 && threadsBatch <= 12 ? detectDefaultPrimeCpuRange() : undefined);
  const cpuRange = rawCpuRange === "none" ? undefined : rawCpuRange;
  const cpuStrict =
    resolveWithIni(overrides, iniGlobals, "cpuStrict") ??
    (cpuRange !== undefined ? true : undefined);

  return {
    loadMode,
    cacheRam,
    threads,
    threadsBatch,
    batchSize,
    ubatchSize,
    ...(cacheTypeK !== undefined ? { cacheTypeK } : {}),
    ...(cacheTypeV !== undefined ? { cacheTypeV } : {}),
    htpOpBatch: overrides.htpOpBatch ?? DEFAULT_RUNTIME_TUNING.htpOpBatch,
    htpVtcmSize: overrides.htpVtcmSize ?? DEFAULT_RUNTIME_TUNING.htpVtcmSize,
    ...(cpuRange !== undefined ? { cpuRange } : {}),
    ...(cpuRange !== undefined && cpuStrict !== undefined ? { cpuStrict } : {}),
    heavyMoePolicy: overrides.heavyMoePolicy ?? DEFAULT_RUNTIME_TUNING.heavyMoePolicy,
  };
}
