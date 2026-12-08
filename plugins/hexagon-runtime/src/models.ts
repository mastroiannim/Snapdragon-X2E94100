/**
 * models.ts — Risoluzione dinamica del catalogo modelli e context window.
 *
 * Agnostico rispetto ai modelli presenti in locale: usa esclusivamente
 * `models-registry.json` (modelli qualificati empiricamente), le sezioni di
 * `hexagon-models.ini` e i modelli scoperti sul disco o esposti su `/v1/models`,
 * con fallback prudente a 65.536 token.
 */
import { ROUTER_PORT, type ModelsIni } from "./process.js";
import type { ModelsRegistry } from "./qualify.js";
import type { OrchestratorKind, RuntimeBackendKind } from "./types.js";

export const LOCAL_PROVIDER_ID = "hexagon";

/** Mappa vuota mantenuta per compatibilita' API: nessuna lista statica di modelli locali e' pre-registrata. */
export const TESTED_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {};

export const DEFAULT_CONTEXT_WINDOW = 65_536;
export const DEFAULT_PROVIDER_TIMEOUT_MS = 600_000;

export function isLocalModel(providerID: string): boolean {
  return providerID === LOCAL_PROVIDER_ID;
}

export function contextWindowFor(
  modelId: string,
  ini?: ModelsIni,
  registry?: ModelsRegistry,
): number {
  const reg = registry?.[modelId];
  if (reg?.status === "certified" && typeof reg.contextWindow === "number" && reg.contextWindow > 0) {
    return reg.contextWindow;
  }
  const tested = TESTED_CONTEXT_WINDOWS[modelId];
  if (tested !== undefined) return tested;
  const fromIni = ini?.models?.[modelId]?.ctxSize;
  return typeof fromIni === "number" && Number.isFinite(fromIni)
    ? fromIni
    : DEFAULT_CONTEXT_WINDOW;
}

export interface ModelDescriptor {
  id: string;
  contextWindow: number;
  device?: string;
  tested: boolean;
  status: "certified" | "untested" | "incompatible";
}

function toModelDescriptor(
  id: string,
  contextWindow: number,
  device: string | undefined,
  regStatus?: string,
): ModelDescriptor {
  if (regStatus === "incompatible") {
    return { id, contextWindow, device, tested: false, status: "incompatible" };
  }
  if (regStatus === "certified") {
    return { id, contextWindow, device, tested: true, status: "certified" };
  }
  return { id, contextWindow, device, tested: false, status: "untested" };
}

/**
 * Catalogo dinamico: sezioni INI + registro models-registry.json, senza duplicati.
 * Propaga lo stato CERTIFIED/INCOMPATIBLE empirico dal registro locale.
 */
export function listKnownModels(
  ini?: ModelsIni,
  registry?: ModelsRegistry,
): ModelDescriptor[] {
  const descriptors = new Map<string, ModelDescriptor>();
  const modelsMap = ini?.models ?? {};
  const regMap = registry ?? {};

  for (const [id, config] of Object.entries(modelsMap)) {
    const reg = regMap[id];
    descriptors.set(
      id,
      toModelDescriptor(
        id,
        contextWindowFor(id, ini, registry),
        reg?.device || config.device,
        reg?.status,
      ),
    );
  }

  for (const [id, prof] of Object.entries(regMap)) {
    if (descriptors.has(id) || !prof) continue;
    if (prof.status !== "incompatible" && prof.status !== "certified") continue;
    const ctx =
      typeof prof.contextWindow === "number" && prof.contextWindow > 0
        ? prof.contextWindow
        : DEFAULT_CONTEXT_WINDOW;
    descriptors.set(id, toModelDescriptor(id, ctx, prof.device, prof.status));
  }

  return [...descriptors.values()];
}

/**
 * Limite di output proporzionato alla context window, cosi' la configurazione
 * dinamica del plugin e' coerente con il generatore statico.
 */
export function outputLimitFor(contextWindow: number): number {
  return contextWindow > 8_192
    ? Math.min(16_384, Math.floor(contextWindow / 4))
    : Math.max(1_024, Math.floor(contextWindow / 2));
}

export interface HexagonProviderConfig {
  name: string;
  npm: string;
  options: {
    baseURL: string;
    apiKey: string;
    timeout?: number;
    backend?: RuntimeBackendKind;
    binPath?: string;
    orchestrator?: OrchestratorKind;
    llamaSwapExe?: string;
    [key: string]: unknown;
  };
  models: Record<string, { name: string; limit: { context: number; output: number } }>;
}

/**
 * Configurazione dinamica del provider hexagon: sezioni INI + models-registry.json
 * (esclude modelli INCOMPATIBLE, promuove CERTIFIED), senza modelli statici pre-iniettati.
 * Usata dall'hook `config` per arricchire la configurazione Kilo a runtime.
 */
export function buildHexagonProvider(
  ini?: ModelsIni,
  registry?: ModelsRegistry,
): HexagonProviderConfig {
  const models: HexagonProviderConfig["models"] = {};
  for (const descriptor of listKnownModels(ini, registry)) {
    if (descriptor.status === "incompatible") continue;
    const device = descriptor.device ?? "HTP0";
    models[descriptor.id] = {
      name: `${descriptor.id} (${device})`,
      limit: {
        context: descriptor.contextWindow,
        output: outputLimitFor(descriptor.contextWindow),
      },
    };
  }
  return {
    name: "Hexagon Local Runtime",
    npm: "@ai-sdk/openai-compatible",
    options: {
      baseURL: `http://127.0.0.1:${ROUTER_PORT}/v1`,
      apiKey: "local",
      timeout: DEFAULT_PROVIDER_TIMEOUT_MS,
    },
    models,
  };
}
