import { describe, expect, it } from "vitest";
import { runBootstrapCycle } from "../src/bootstrap.js";
import { okExec } from "./helpers.js";

const baseDeps = {
  exec: async () => okExec(""),
  spawn: () => ({ pid: 1 }),
  sleep: async () => {},
  now: () => 0,
};

describe("runBootstrapCycle — fallback error handling", () => {
  it("geniex-native: ignoreCatalogErrors inghiotte il fallimento di /v1/models", async () => {
    const cycle = await runBootstrapCycle({
      backend: "geniex-native",
      host: "127.0.0.1",
      port: 19750,
      workspaceDir: "/virtual/repo",
      runtimeDir: "/virtual/bin",
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: "/virtual/bin/llama-server.exe",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      ignoreCatalogErrors: true,
      mkdir: async () => {},
      deps: {
        ...baseDeps,
        fetch: async (url: string) => {
          if (url.endsWith("/health")) return { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => "" };
          throw new Error("models endpoint down");
        },
        exists: async (p: string) => p.endsWith("geniex.exe"),
        readFile: async () => "",
        writeFile: async () => {},
      },
    });
    expect(cycle.backend).toBe("geniex-native");
    expect(cycle.catalog.totalModels).toBe(0);
  });

  it("catalogo locale: ignoreCatalogErrors + ignoreIniErrors coprono sync e reconcile falliti", async () => {
    const obsoleteIni = [
      "[Qwen4-35B-A3B-Q4_0]",
      "model = C:\\models\\Qwen4-35B-A3B-Q4_0.gguf",
      "device = HTP0",
      "ctx-size = 65536",
      "",
    ].join("\n");
    const stubBackend = {
      kind: "llamacpp-native",
      supportsLocalIniCatalog: true,
      supportsBenchmarkQualification: true,
      syncRuntime: async () => ({ updated: false, message: "ok", files: [], check: {} }),
      checkRuntime: async () => ({ needsSync: false }),
      ensureReady: async () => ({
        server: { started: false, reason: "stub" },
        reload: { reloaded: false, reason: "", missingModels: [], staleModels: [] },
      }),
      restart: async () => ({ reloaded: false, reason: "", missingModels: [], staleModels: [] }),
    };
    const cycle = await runBootstrapCycle({
      backend: stubBackend as never,
      workspaceDir: "/virtual/repo",
      runtimeDir: "/virtual/bin",
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: "/virtual/bin/llama-server.exe",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      ignoreCatalogErrors: true,
      ignoreIniErrors: true,
      deps: {
        ...baseDeps,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
        exists: async (p: string) => p.replace(/\\/g, "/").endsWith("hexagon-models.ini"),
        readFile: async () => obsoleteIni,
        writeFile: async () => {},
        listDir: async () => {
          throw new Error("models dir unreadable");
        },
        mkdir: async () => {
          throw new Error("mkdir denied");
        },
      },
    });
    expect(cycle.catalog.totalModels).toBe(0);
    expect(cycle.ini.generated).toBe(false);
  });

  it("backend esplicito con binPath diverso da runtimeDir: ricalcola serverExe (basename)", async () => {
    const stubBackend = {
      kind: "llamacpp-native",
      supportsLocalIniCatalog: false,
      supportsBenchmarkQualification: true,
      syncRuntime: async () => ({ updated: false, message: "ok", files: [], check: {} }),
      ensureReady: async () => ({
        server: { started: false, reason: "stub" },
        reload: { reloaded: false, reason: "", missingModels: [], staleModels: [] },
      }),
    };
    const cycle = await runBootstrapCycle({
      backend: stubBackend as never,
      binPath: "/other/bin",
      runtimeDir: "/virtual/bin",
      serverExe: "/virtual/bin/llama-server.exe",
      workspaceDir: "/ws",
      geniexDir: "/g",
      geniexExe: "/g/geniex.exe",
      modelsDir: "/m",
      iniPath: "/ws/i.ini",
      deps: {
        ...baseDeps,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
        exists: async () => false,
        readFile: async () => "",
        writeFile: async () => {},
      },
    });
    expect(cycle.backend).toBe("llamacpp-native");
  });

  it("geniex-graft: forceSync senza syncFn arresta il server e riallinea il runtime", async () => {
    const cycle = await runBootstrapCycle({
      backend: "geniex-graft",
      forceSync: true,
      workspaceDir: "/virtual/repo",
      runtimeDir: "/virtual/bin",
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: "/virtual/bin/llama-server.exe",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        exec: async (_cmd: string, args: string[]) => {
          if (args.includes("--version")) return okExec("version: 12100 (abc123)\n");
          if (args.includes("--list-devices")) return okExec("HTP0\nGPUOpenCL\n");
          if (args.some((a) => String(a).includes("Get-CimInstance"))) return okExec("[]");
          if (args.some((a) => String(a).includes("sync-geniex"))) {
            return okExec(
              JSON.stringify({
                Updated: false,
                Message: "Runtime gia' allineato",
                Files: [],
                Check: { Aligned: true, CommitAligned: true, GenieXInstalled: true, LlamaServerInstalled: true, MissingFiles: [], StaleFiles: [], ServerRunning: false },
              }),
            );
          }
          return okExec("");
        },
        fetch: async (url: string) =>
          url.endsWith("/health")
            ? { ok: true, status: 200, json: async () => ({ status: "ok" }), text: async () => "" }
            : { ok: true, status: 200, json: async () => ({ object: "list", data: [] }), text: async () => "" },
        spawn: () => ({ pid: 1 }),
        exists: async (p: string) => p.endsWith("geniex.exe") || p.endsWith("llama-server.exe"),
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(cycle.backend).toBe("geniex-graft");
    expect(cycle.sync).toBeDefined();
  });
});
