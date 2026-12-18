import { describe, expect, it, vi } from "vitest";
import { startModelWatcher } from "../src/watcher.js";

const ALIGNED_INI = [
  "[Qwen4-35B-A3B-Q4_0]",
  "model = C:\\models\\Qwen4-35B-A3B-Q4_0.gguf",
  "device = HTP0,GPUOpenCL",
  "tensor-split = 95,5",
  "ctx-size = 65536",
  "cache-type-k = f16",
  "cache-type-v = f16",
  "load-mode = none",
  "cache-ram = 0",
  "override-tensor = ^(per_layer_token_embd|token_embd)\\.weight$=CPU",
  "reasoning-budget = 0",
  "cache-prompt = true",
  "poll = 100",
  "",
].join("\n");

function watcherDeps(overrides: Record<string, unknown> = {}) {
  return {
    modelsDir: "/models",
    workspaceDir: "/ws",
    iniPath: "/ws/hexagon-models.ini",
    registryPath: "/reg.json",
    runtimeDir: "/bin",
    serverExe: "/bin/llama-server.exe",
    orchestrator: "llama-swap" as const,
    llamaSwapConfigPath: "/ws/llama-swap.yaml",
    smallModel: "Qwen4-35B-A3B-Q4_0",
    listDir: async () => [] as string[],
    exists: async (p: string) => p.replace(/\\/g, "/").endsWith("hexagon-models.ini"),
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    readFile: async () => ALIGNED_INI,
    writeFile: vi.fn(async () => {}),
    mkdir: async () => {},
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
    spawn: () => ({ pid: 1 }),
    sleep: async () => {},
    intervalMs: 100_000,
    ...overrides,
  };
}

describe("startModelWatcher — rami llama-swap", () => {
  it("preset certificato + swap assente: syncLlamaSwapConfigFromIni", async () => {
    const writeFile = vi.fn(async () => {});
    const watcher = startModelWatcher(watcherDeps({ writeFile }) as never);
    await watcher.checkNow();
    watcher.stop();
    const yamlWrite = writeFile.mock.calls.find((c) => String(c[0]).endsWith("llama-swap.yaml"));
    expect(yamlWrite).toBeDefined();
    expect(String(yamlWrite![1])).toContain("Qwen4-35B-A3B-Q4_0:");
  });

  it("reconcile fallito (mkdir negato): catch presetSync, watcher prosegue", async () => {
    const obsoleteIni = ALIGNED_INI.replace("device = HTP0,GPUOpenCL", "device = HTP0").replace("cache-ram = 0", "cache-ram = 8192");
    const watcher = startModelWatcher(
      watcherDeps({
        readFile: async () => obsoleteIni,
        mkdir: async () => {
          throw new Error("mkdir denied");
        },
      }) as never,
    );
    await expect(watcher.checkNow()).resolves.toBeDefined();
    watcher.stop();
  });
});
