import { describe, expect, it, vi } from "vitest";
import { collectStatus } from "../src/health.js";
import { reloadServerIfStale, unloadConflictingRouterModels } from "../src/process.js";
import { fakeResponse } from "./helpers.js";

describe("collectStatus — rami difensivi", () => {
  it("geniex-native: /health 503 ma /v1/models valido => ready via models", async () => {
    const status = await collectStatus({
      backend: "geniex-native",
      host: "127.0.0.1",
      port: 19700,
      now: () => 5,
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(503, { status: "loading" })
          : fakeResponse(200, { object: "list", data: [{ id: "gx-1" }] }),
    });
    expect(status.router.active).toBe(true);
    expect(status.router.ready).toBe(true);
    expect(status.loadedModels).toEqual(["gx-1"]);
  });

  it("geniex-native: /health ok ma /v1/models throws => probeError dal catch models", async () => {
    const status = await collectStatus({
      backend: "geniex-native",
      now: () => 5,
      fetch: async (url) => {
        if (url.endsWith("/health")) return fakeResponse(200, { status: "ok" });
        throw new Error("models crashed");
      },
    });
    expect(status.router.active).toBe(true);
    expect(status.router.ready).toBe(true);
  });

  it("geniex-native: entrambi throw => probeError dal catch health, active false", async () => {
    const status = await collectStatus({
      backend: "geniex-native",
      now: () => 5,
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(status.router.active).toBe(false);
    expect(status.error).toBe("ECONNREFUSED");
  });

  it("backend llama-server: /health ok, /v1/models throws => stato router resta valido", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      fetch: async (url) => {
        if (url.endsWith("/health")) return fakeResponse(200, { status: "ok" });
        throw new Error("no models route");
      },
      readFile: async () => "",
      exists: async () => false,
      listDir: async () => [],
    });
    expect(status.router.active).toBe(true);
    expect(status.router.ready).toBe(true);
    expect(status.loadedModels).toEqual([]);
  });

  it("readTelemetryFromLogs senza readFile => offload vuoto", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(200, { status: "ok" })
          : fakeResponse(200, { object: "list", data: [] }),
    });
    expect(status.router.ready).toBe(true);
    expect(status.loadedModels).toEqual([]);
  });

  it("logPath illeggibile: catch interno, stato router valido", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      logPath: "/logs/llama-server.log",
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(200, { status: "ok" })
          : fakeResponse(200, { object: "list", data: [] }),
      exists: async () => true,
      readFile: async () => {
        throw new Error("log locked");
      },
      listDir: async () => [],
    });
    expect(status.router.ready).toBe(true);
  });

  it("normal: /health throws con log telemetry => offload/warmUp/throughput nel catch", async () => {
    const log = [
      "ggml-hex: Hexagon Arch version v81, DMA64 enabled",
      "load_tensors: offloaded 26/26 layers to GPU",
      "load_tensors:       HTP0 model buffer size =   412.50 MiB",
      "llama_perf_context_print:        load time =  1425.75 ms",
      "llama_perf_context_print: prompt eval time =   400.00 ms /   512 tokens (    0.78 ms per token,  1280.40 tokens per second)",
      "llama_perf_context_print:        eval time =  2560.00 ms /   128 runs   (   20.00 ms per token,    50.00 tokens per second)",
    ].join("\n");
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      logPath: "/logs/llama-server.log",
      fetch: async () => {
        throw new Error("health down");
      },
      exists: async () => true,
      readFile: async () => log,
      listDir: async () => [],
    });
    expect(status.router.active).toBe(false);
    expect(status.error).toBe("health down");
    expect(status.offload?.length).toBeGreaterThan(0);
    expect(status.warmUp).toBeDefined();
    expect(status.throughput).toBeDefined();
  });

  it("normal: /v1/models con id validi e vuoti => loadedModels filtrati", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(200, { status: "ok" })
          : fakeResponse(200, { object: "list", data: [{ id: "a" }, { id: "" }] }),
      readFile: async () => "",
      exists: async () => false,
      listDir: async () => [],
    });
    expect(status.loadedModels).toEqual(["a"]);
  });

  it("normal: /v1/models con entry senza id => fallback stringa vuota", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(200, { status: "ok" })
          : fakeResponse(200, { object: "list", data: [{}, { id: "b" }] }),
      readFile: async () => "",
      exists: async () => false,
      listDir: async () => [],
    });
    expect(status.loadedModels).toEqual(["b"]);
  });

  it("normal: /health throws non-Error senza telemetry => catch con String(error)", async () => {
    const status = await collectStatus({
      backend: "llamacpp-native",
      now: () => 5,
      fetch: async () => {
        throw "string failure";
      },
      readFile: async () => "",
      exists: async () => false,
      listDir: async () => [],
    });
    expect(status.router.active).toBe(false);
    expect(status.error).toBe("string failure");
    expect(status.offload).toBeUndefined();
  });
});

describe("unloadConflictingRouterModels — best-effort", () => {
  it("unload fallito: catch best-effort, non blocca", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/models")) {
        return fakeResponse(200, {
          data: [
            { id: "Model-35B", status: { value: "loaded" } },
            { id: "Model-24B", status: { value: "loaded" } },
          ],
        });
      }
      throw new Error("unload endpoint down");
    });
    const unloaded = await unloadConflictingRouterModels({
      fetch,
      targetModelId: "Model-35B",
      ini: {
        globals: {},
        models: {
          "Model-35B": { name: "Model-35B", model: "m.gguf", device: "HTP0", flags: {} },
          "Model-24B": { name: "Model-24B", model: "m.gguf", device: "HTP0", flags: {} },
        },
      },
    });
    expect(unloaded).toEqual([]);
    expect(fetch).toHaveBeenCalled();
  });
});

describe("reloadServerIfStale — senza readFile", () => {
  it("router identificato ma readFile assente => nessun modello configurato", async () => {
    const res = await reloadServerIfStale({
      fetch: async (url) =>
        url.endsWith("/health")
          ? fakeResponse(200, { status: "ok" })
          : fakeResponse(200, { object: "list", data: [{ id: "x" }] }),
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      exists: async () => false,
      runtimeDir: "/bin",
      serverExe: "/bin/llama-server.exe",
      iniPath: "/missing.ini",
      modelsDir: "/models",
      host: "127.0.0.1",
      port: 18803,
    });
    expect(res.reloaded).toBe(false);
    expect(res.reason).toContain("Nessun modello configurato");
  });
});
