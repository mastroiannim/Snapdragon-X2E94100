import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isBenchmarkActive,
  parseBenchReport,
  parseOptionalNumber,
  resetBenchmarkActiveForTests,
  resolveBenchScript,
  runBenchmark,
} from "../src/benchmark.js";
import { BUNDLED_BENCH_SCRIPT } from "../src/process.js";
import { okExec, recordingExec } from "./helpers.js";

const SAMPLE_LOG = [
  "ggml-hex: Hexagon Arch version v81, DMA64 enabled",
  "load_tensors: offloaded 26/26 layers to GPU",
  "load_tensors:       HTP0 model buffer size =   412.50 MiB",
  "llama_perf_context_print:        load time =  1425.75 ms",
].join("\n");

const REPORT_ROW = "| `Model-8B` | **HTP0** | `pp512` | **123,45** ± 2,0 | 10 | 20 | 30 | 40 | 50 | 60 | 70 |";

afterEach(() => {
  resetBenchmarkActiveForTests();
});

describe("parseOptionalNumber", () => {
  it("normalizza celle numeriche, virgola it-IT, bold e valori non misurati", () => {
    expect(parseOptionalNumber(undefined)).toBeNull();
    expect(parseOptionalNumber("")).toBeNull();
    expect(parseOptionalNumber("N/D")).toBeNull();
    expect(parseOptionalNumber("  **12,5** ")).toBe(12.5);
    expect(parseOptionalNumber("12.5")).toBe(12.5);
    expect(parseOptionalNumber("abc")).toBeNull();
    expect(parseOptionalNumber("Infinity")).toBeNull();
  });
});

describe("parseBenchReport", () => {
  it("parsa righe complete con colonne PMIC e stddev", () => {
    const rows = parseBenchReport(REPORT_ROW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      model: "Model-8B",
      profile: "HTP0",
      test: "pp512",
      tokPerSec: 123.45,
      stdDev: 2,
      npuW: 10,
      gpuW: 20,
      cpuW: 30,
      memW: 40,
      infraW: 50,
      socW: 60,
      sysW: 70,
    });
  });

  it("report legacy senza colonne PMIC: valori null, mai zero", () => {
    const rows = parseBenchReport("| `Model-8B` | **HTP0** | `pp512` | **123.45** |");
    expect(rows[0].stdDev).toBeNull();
    expect(rows[0].npuW).toBeNull();
    expect(rows[0].sysW).toBeNull();
    expect(rows[0].tokPerSec).toBe(123.45);
  });

  it("ignora righe non corrispondenti e intestazioni", () => {
    expect(parseBenchReport("# Titolo\n| --- | --- |\nriga qualsiasi")).toEqual([]);
  });
});

describe("resolveBenchScript", () => {
  it("preferisce lo script nel workspace se presente, altrimenti bundled", () => {
    const ws = resolveBenchScript({ workspaceDir: "/ws", exists: (p) => p.endsWith("benchmark-hexagon.ps1") });
    expect(ws.replace(/\\/g, "/")).toBe("/ws/benchmark-hexagon.ps1");
    expect(resolveBenchScript({ workspaceDir: "/ws", exists: () => false })).toBe(BUNDLED_BENCH_SCRIPT);
    expect(resolveBenchScript()).toBe(BUNDLED_BENCH_SCRIPT);
  });
});

describe("isBenchmarkActive", () => {
  it("default false e reset esplicito", () => {
    expect(isBenchmarkActive()).toBe(false);
    resetBenchmarkActiveForTests();
    expect(isBenchmarkActive()).toBe(false);
  });
});

describe("runBenchmark", () => {
  it("costruisce gli argomenti CLI con tutte le opzioni e legge il report", async () => {
    const { fn: exec, calls } = recordingExec(() => okExec("", ""));
    const readFile = vi.fn(async (p: string) => (p.endsWith(".telemetry.json") ? "" : REPORT_ROW));
    const res = await runBenchmark({
      exec,
      readFile,
      workspaceDir: "/ws",
      binPath: "/bin",
      modelsDir: "/models",
      model: "Model-8B",
      device: "HTP0",
      tensorSplit: "95,5",
      gpuLayers: 8,
      overrideKv: "tokenizer.ggml.pre=str:qwen35",
      loadMode: "none",
      poll: 100,
      cpuRange: "6-17",
      cpuStrict: "1",
      depth: 16384,
      repetitions: 3,
      reportPath: "/tmp/report.md",
      benchScript: "/ws/benchmark-hexagon.ps1",
    });
    expect(calls).toHaveLength(1);
    const args = calls[0].args;
    expect(args).toContain("-File");
    expect(args).toContain("/ws/benchmark-hexagon.ps1");
    expect(args).toContain("-Models");
    expect(args).toContain("Model-8B.gguf");
    expect(args).toContain("-GpuLayers");
    expect(args).toContain("8");
    expect(args).toContain("-Depth");
    expect(args).toContain("16384");
    expect(args).toContain("-Repetitions");
    expect(args).toContain("3");
    expect(res.model).toBe("Model-8B");
    expect(res.results).toHaveLength(1);
    expect(res.reportPath).toBe("/tmp/report.md");
    expect(res.telemetryPath).toBeUndefined();
  });

  it("modello con suffisso .gguf preservato e reportPath generato se assente", async () => {
    const { fn: exec, calls } = recordingExec(() => okExec("", ""));
    const res = await runBenchmark({
      exec,
      readFile: async () => "",
      workspaceDir: "/ws",
      model: "Model-8B.gguf",
    });
    expect(calls[0].args).toContain("Model-8B.gguf");
    expect(res.reportPath).toContain("hexagon-bench-");
    expect(res.model).toBe("Model-8B.gguf");
  });

  it("blocca i benchmark paralleli", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slowExec = async () => {
      await gate;
      return okExec("", "");
    };
    const first = runBenchmark({ exec: slowExec, readFile: async () => "", workspaceDir: "/ws" });
    expect(isBenchmarkActive()).toBe(true);
    await expect(
      runBenchmark({ exec: async () => okExec("", ""), readFile: async () => "", workspaceDir: "/ws" }),
    ).rejects.toThrow(/già in esecuzione/);
    release();
    await first;
    expect(isBenchmarkActive()).toBe(false);
  });

  it("exit code != 0: errore con stderr, stdout o output vuoto", async () => {
    const mk = (stdout: string, stderr: string) =>
      runBenchmark({
        exec: async () => ({ code: 7, stdout, stderr }),
        readFile: async () => "",
        workspaceDir: "/ws",
      });
    await expect(mk("", "boom stderr")).rejects.toThrow(/boom stderr/);
    await expect(mk("boom stdout", "")).rejects.toThrow(/boom stdout/);
    await expect(mk("", "")).rejects.toThrow(/output vuoto/);
    expect(isBenchmarkActive()).toBe(false);
  });

  it("sidecar telemetry: offload, warmUp e loadTime propagati a righe e report", async () => {
    const sidecar = JSON.stringify({
      results: [
        {
          model: "Model-8B",
          profile: "HTP0",
          test: "pp512",
          offload: { layersOffloaded: 26, layersTotal: 26, layersByDevice: { HTP0: 26 }, modelBuffersMiB: {}, kvBuffersMiB: {}, computeBuffersMiB: {}, cpuSpillMiB: null },
          warmUpMs: 100,
          loadTimeMs: 200,
        },
      ],
    });
    const readFile = vi.fn(async (p: string) => (p.endsWith(".telemetry.json") ? `\uFEFF${sidecar}` : REPORT_ROW));
    const res = await runBenchmark({
      exec: async () => okExec("", ""),
      readFile,
      workspaceDir: "/ws",
      reportPath: "/tmp/r.md",
    });
    expect(res.telemetryPath).toBe("/tmp/r.md.telemetry.json");
    expect(res.offload?.layersOffloaded).toBe(26);
    expect(res.offload?.cpuSpillMiB).toBeUndefined();
    expect(res.warmUpMs).toBe(100);
    expect(res.loadTimeMs).toBe(200);
    expect(res.results[0].offload?.layersTotal).toBe(26);
    expect(res.results[0].warmUpMs).toBe(100);
    expect(res.results[0].loadTimeMs).toBe(200);
  });

  it("sidecar con stderrFile: offload e warm-up derivati dai log llama", async () => {
    const sidecar = JSON.stringify({
      results: [{ model: "Model-8B", profile: "HTP0", test: "pp512", stderrFile: "/logs/bench.txt", benchWallMs: 5000, evalTotalMs: 3000 }],
    });
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith(".telemetry.json")) return sidecar;
      if (p === "/logs/bench.txt") return SAMPLE_LOG;
      return REPORT_ROW;
    });
    const res = await runBenchmark({
      exec: async () => okExec("", ""),
      readFile,
      workspaceDir: "/ws",
      reportPath: "/tmp/r.md",
    });
    expect(res.offload?.layersOffloaded).toBe(26);
    expect(res.loadTimeMs).toBe(1425.75);
    expect(res.warmUpMs).toBe(1425.75);
  });

  it("sidecar assente: offload e warm-up dallo stdout di llama-bench", async () => {
    const readFile = vi.fn(async (p: string) => {
      if (p.endsWith(".telemetry.json")) throw new Error("ENOENT");
      return REPORT_ROW;
    });
    const res = await runBenchmark({
      exec: async () => okExec(SAMPLE_LOG, ""),
      readFile,
      workspaceDir: "/ws",
      reportPath: "/tmp/r.md",
    });
    expect(res.telemetryPath).toBeUndefined();
    expect(res.offload?.layersOffloaded).toBe(26);
    expect(res.loadTimeMs).toBe(1425.75);
    expect(res.warmUpMs).toBe(1425.75);
  });

  it("sidecar con results non array o vuoto ignorato senza crash", async () => {
    const readFile = vi.fn(async (p: string) => (p.endsWith(".telemetry.json") ? JSON.stringify({ results: {} }) : REPORT_ROW));
    const res = await runBenchmark({
      exec: async () => okExec("", ""),
      readFile,
      workspaceDir: "/ws",
      reportPath: "/tmp/r.md",
    });
    expect(res.results).toHaveLength(1);
    expect(res.offload).toBeUndefined();
  });

  it("riga senza match nel sidecar: fallback al primo offload/warm/load disponibile", async () => {
    const sidecar = JSON.stringify({
      results: [{ model: "Altro", test: "tg128", offload: { layersOffloaded: 10, layersTotal: 10, layersByDevice: {}, modelBuffersMiB: {}, kvBuffersMiB: {}, computeBuffersMiB: {} }, warmUpMs: 50, loadTimeMs: 60 }],
    });
    const readFile = vi.fn(async (p: string) => (p.endsWith(".telemetry.json") ? sidecar : REPORT_ROW));
    const res = await runBenchmark({
      exec: async () => okExec("", ""),
      readFile,
      workspaceDir: "/ws",
      reportPath: "/tmp/r.md",
    });
    expect(res.results[0].offload).toBeUndefined();
    expect(res.offload?.layersOffloaded).toBe(10);
    expect(res.warmUpMs).toBe(50);
    expect(res.loadTimeMs).toBe(60);
  });
});
