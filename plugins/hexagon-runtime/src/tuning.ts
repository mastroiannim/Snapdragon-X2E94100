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

import os from "node:os";

export const LOAD_MODES = ["mlock", "mmap"] as const;
export type LoadMode = (typeof LOAD_MODES)[number];

export const KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"] as const;
export type KvCacheType = (typeof KV_CACHE_TYPES)[number];

export const QWEN4_MODES = ["efficiency", "balanced", "throughput"] as const;
export type Qwen4Mode = (typeof QWEN4_MODES)[number];

export interface RuntimeTuningConfig {
  /** Modalita' caricamento pesi: "mmap" (default, evita saturazione RAM su modelli grandi/split) oppure "mlock". */
  loadMode?: LoadMode;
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
  /** Strategia qwen4exp (22.5-31 GB): "efficiency" / "b1" (95/5 tok/W + OPBATCH=512, default), "balanced" / "l08" (HTP0 -ngl 8), "throughput" (CPU none -ngl 0). */
  qwen4Mode?: Qwen4Mode;
}

export interface ResolvedRuntimeTuningConfig {
  loadMode: LoadMode;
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
  qwen4Mode: Qwen4Mode;
}

/**
 * Rileva il range predefinito dei 12 Prime core (6-17) su piattaforme ARM64 a 18+ core
 * (Snapdragon X2 Elite Extreme X2E94100: core 0-5 a 3.61 GHz, core 6-17 a 4.45 GHz).
 */
export function detectDefaultPrimeCpuRange(): string | undefined {
  if (process.arch === "arm64" && os.cpus().length >= 18) {
    return "6-17";
  }
  return undefined;
}

/**
 * Default allineati a `launch-hexagon.ps1`:
 * `loadMode: "mmap"` evita pressione/saturazione RAM fisica su modelli grandi/split,
 * mantenendo la possibilita' di attivare `"mlock"` via `RuntimeTuningConfig` o `HEXAGON_LOAD_MODE=mlock`.
 */
export const DEFAULT_RUNTIME_TUNING: Readonly<ResolvedRuntimeTuningConfig> = {
  loadMode: "mmap",
  threads: 12,
  threadsBatch: 12,
  batchSize: 4096,
  ubatchSize: 512,
  htpOpBatch: 512,
  htpVtcmSize: "8M",
  qwen4Mode: "efficiency",
};

function parseQwen4ModeValue(raw: unknown, sourceLabel: string): Qwen4Mode {
  const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (normalized === "b1") return "efficiency";
  if (normalized === "l08") return "balanced";
  if ((QWEN4_MODES as readonly string[]).includes(normalized)) {
    return normalized as Qwen4Mode;
  }
  throw new Error(
    `Valore qwen4Mode non valido '${String(raw)}' (${sourceLabel}): valori ammessi: ${QWEN4_MODES.join(", ")} (alias: b1, l08).`,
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

function pickExplicit<T>(
  explicitVal: unknown,
  envKey: string,
  env: NodeJS.ProcessEnv,
  fieldName: string,
  parser: (raw: unknown, sourceLabel: string) => T,
): T | undefined {
  if (explicitVal !== undefined) {
    return parser(explicitVal, `opzione tuning.${fieldName}`);
  }
  const envVal = nonEmptyEnv(env, envKey);
  return envVal !== undefined ? parser(envVal, envKey) : undefined;
}

function pickWithIni<T>(
  overrideVal: T | undefined,
  iniGlobals: Record<string, string> | undefined,
  iniKey: string,
  parser: (raw: unknown, sourceLabel: string) => T,
  fallback: T,
): T {
  if (overrideVal !== undefined) return overrideVal;
  const rawIni = iniGlobals?.[iniKey]?.trim();
  return rawIni ? parser(rawIni, `INI [*] ${iniKey}`) : fallback;
}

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
  const parseLm = (raw: unknown, src: string) => parseEnumChoice(raw, LOAD_MODES, "loadMode", src);
  const parseKv = (field: string) => (raw: unknown, src: string) =>
    parseEnumChoice(raw, KV_CACHE_TYPES, field, src);
  const parseIntField = (field: string) => (raw: unknown, src: string) =>
    parsePositiveIntValue(raw, field, src);

  const loadMode = pickExplicit(tuning?.loadMode, "HEXAGON_LOAD_MODE", env, "loadMode", parseLm);
  if (loadMode !== undefined) out.loadMode = loadMode;

  const threads = pickExplicit(tuning?.threads, "HEXAGON_THREADS", env, "threads", parseIntField("threads"));
  if (threads !== undefined) out.threads = threads;

  const threadsBatch = pickExplicit(
    tuning?.threadsBatch,
    "HEXAGON_THREADS_BATCH",
    env,
    "threadsBatch",
    parseIntField("threadsBatch"),
  );
  if (threadsBatch !== undefined) out.threadsBatch = threadsBatch;

  const batchSize = pickExplicit(
    tuning?.batchSize,
    "HEXAGON_BATCH_SIZE",
    env,
    "batchSize",
    parseIntField("batchSize"),
  );
  if (batchSize !== undefined) out.batchSize = batchSize;

  const ubatchSize = pickExplicit(
    tuning?.ubatchSize,
    "HEXAGON_UBATCH_SIZE",
    env,
    "ubatchSize",
    parseIntField("ubatchSize"),
  );
  if (ubatchSize !== undefined) out.ubatchSize = ubatchSize;

  const sharedEnvKv = nonEmptyEnv(env, "HEXAGON_KV_CACHE_TYPE");
  const parsedSharedKv =
    sharedEnvKv !== undefined
      ? parseEnumChoice(sharedEnvKv, KV_CACHE_TYPES, "cacheType", "HEXAGON_KV_CACHE_TYPE")
      : undefined;

  const cacheTypeK =
    pickExplicit(
      tuning?.cacheTypeK,
      "HEXAGON_KV_CACHE_TYPE_K",
      env,
      "cacheTypeK",
      parseKv("cacheTypeK"),
    ) ?? parsedSharedKv;
  if (cacheTypeK !== undefined) out.cacheTypeK = cacheTypeK;

  const cacheTypeV =
    pickExplicit(
      tuning?.cacheTypeV,
      "HEXAGON_KV_CACHE_TYPE_V",
      env,
      "cacheTypeV",
      parseKv("cacheTypeV"),
    ) ?? parsedSharedKv;
  if (cacheTypeV !== undefined) out.cacheTypeV = cacheTypeV;

  const htpOpBatch = pickExplicit(
    tuning?.htpOpBatch,
    "HEXAGON_OPBATCH",
    env,
    "htpOpBatch",
    parseIntField("htpOpBatch"),
  );
  if (htpOpBatch !== undefined) out.htpOpBatch = htpOpBatch;

  const htpVtcmSize = pickExplicit(
    tuning?.htpVtcmSize,
    "HEXAGON_VTCM_SIZE",
    env,
    "htpVtcmSize",
    parseVtcmSize,
  );
  if (htpVtcmSize !== undefined) out.htpVtcmSize = htpVtcmSize;

  const cpuRange = pickExplicit(
    tuning?.cpuRange,
    "HEXAGON_CPU_RANGE",
    env,
    "cpuRange",
    parseCpuRangeValue,
  );
  if (cpuRange !== undefined) out.cpuRange = cpuRange;

  const cpuStrict = pickExplicit(
    tuning?.cpuStrict,
    "HEXAGON_CPU_STRICT",
    env,
    "cpuStrict",
    parseCpuStrictValue,
  );
  if (cpuStrict !== undefined) out.cpuStrict = cpuStrict;

  const qwen4Mode = pickExplicit(
    tuning?.qwen4Mode,
    "HEXAGON_QWEN4_MODE",
    env,
    "qwen4Mode",
    parseQwen4ModeValue,
  );
  if (qwen4Mode !== undefined) out.qwen4Mode = qwen4Mode;

  return out;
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
  const parseLm = (raw: unknown, src: string) => parseEnumChoice(raw, LOAD_MODES, "loadMode", src);
  const parseKv = (field: string) => (raw: unknown, src: string) =>
    parseEnumChoice(raw, KV_CACHE_TYPES, field, src);
  const parseIntField = (field: string) => (raw: unknown, src: string) =>
    parsePositiveIntValue(raw, field, src);

  const loadMode = pickWithIni(
    overrides.loadMode,
    iniGlobals,
    "load-mode",
    parseLm,
    DEFAULT_RUNTIME_TUNING.loadMode,
  );
  const threads = pickWithIni(
    overrides.threads,
    iniGlobals,
    "threads",
    parseIntField("threads"),
    DEFAULT_RUNTIME_TUNING.threads,
  );
  const threadsBatch = pickWithIni(
    overrides.threadsBatch,
    iniGlobals,
    "threads-batch",
    parseIntField("threadsBatch"),
    DEFAULT_RUNTIME_TUNING.threadsBatch,
  );
  const batchSize = pickWithIni(
    overrides.batchSize,
    iniGlobals,
    "batch-size",
    parseIntField("batchSize"),
    DEFAULT_RUNTIME_TUNING.batchSize,
  );
  const ubatchSize = pickWithIni(
    overrides.ubatchSize,
    iniGlobals,
    "ubatch-size",
    parseIntField("ubatchSize"),
    DEFAULT_RUNTIME_TUNING.ubatchSize,
  );
  const cacheTypeK = pickWithIni<KvCacheType | undefined>(
    overrides.cacheTypeK,
    iniGlobals,
    "cache-type-k",
    parseKv("cacheTypeK"),
    undefined,
  );
  const cacheTypeV = pickWithIni<KvCacheType | undefined>(
    overrides.cacheTypeV,
    iniGlobals,
    "cache-type-v",
    parseKv("cacheTypeV"),
    undefined,
  );

  const rawCpuRange = pickWithIni<string | undefined>(
    overrides.cpuRange,
    iniGlobals,
    "cpu-range",
    parseCpuRangeValue,
    threads <= 12 && threadsBatch <= 12 ? detectDefaultPrimeCpuRange() : undefined,
  );
  const cpuRange = rawCpuRange === "none" ? undefined : rawCpuRange;
  const cpuStrict = pickWithIni<boolean | undefined>(
    overrides.cpuStrict,
    iniGlobals,
    "cpu-strict",
    parseCpuStrictValue,
    cpuRange !== undefined ? true : undefined,
  );

  return {
    loadMode,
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
    qwen4Mode: overrides.qwen4Mode ?? DEFAULT_RUNTIME_TUNING.qwen4Mode,
  };
}
