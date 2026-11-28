/**
 * tuning.ts — Configurazione e validazione parametri runtime per llama-server / Hexagon.
 *
 * Sblocca i valori precedentemente hard-coded (`load-mode = mlock`, `threads = 12`,
 * `batch-size = 4096`, `ubatch-size = 512`, `GGML_HEXAGON_OPBATCH = 512`,
 * `GGML_HEXAGON_VTCM_SIZE = 8M`, KV cache `f16`) consentendo override tramite
 * `RuntimeTuningConfig` o variabili d'ambiente `HEXAGON_*`.
 */

export const LOAD_MODES = ["mlock", "mmap"] as const;
export type LoadMode = (typeof LOAD_MODES)[number];

export const KV_CACHE_TYPES = ["f16", "q8_0", "q4_0"] as const;
export type KvCacheType = (typeof KV_CACHE_TYPES)[number];

export interface RuntimeTuningConfig {
  /** Modalita' caricamento pesi: "mlock" (default retrocompatibile) oppure "mmap" (evita fallimenti/pressione RAM senza SeLockMemoryPrivilege). */
  loadMode?: LoadMode;
  threads?: number;
  threadsBatch?: number;
  batchSize?: number;
  ubatchSize?: number;
  cacheTypeK?: KvCacheType;
  cacheTypeV?: KvCacheType;
  htpOpBatch?: number;
  htpVtcmSize?: string;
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
}

/**
 * Default retrocompatibili allineati a `launch-hexagon.ps1` e ai test storici:
 * `loadMode: "mlock"` preserva il comportamento precedente finche' l'utente non
 * opta per `"mmap"` via `RuntimeTuningConfig` o `HEXAGON_LOAD_MODE=mmap`.
 */
export const DEFAULT_RUNTIME_TUNING: Readonly<ResolvedRuntimeTuningConfig> = {
  loadMode: "mlock",
  threads: 12,
  threadsBatch: 12,
  batchSize: 4096,
  ubatchSize: 512,
  htpOpBatch: 512,
  htpVtcmSize: "8M",
};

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
  };
}
