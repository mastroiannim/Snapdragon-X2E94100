/**
 * plugin.ts — Entrypoint dedicato del plugin Kilo Code (@hexagon/kilo-plugin).
 *
 * Esporta esclusivamente la funzione Plugin predefinita in modo che il loader
 * di Kilo/OpenCode non invochi piu' volte gli helper esportati da index.ts
 * (createHexagonHooks, bootstrapRuntime, resolveReasoningEffort, plugin.server).
 */
export { default } from "./index.js";
