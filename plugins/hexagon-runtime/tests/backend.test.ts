import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Hooks } from "@kilocode/plugin";
import {
  assertLoopbackHost,
  createRuntimeBackend,
  DEFAULT_BACKEND_KIND,
  formatHttpHost,
  GeniexGraftBackend,
  GeniexNativeBackend,
  LlamaCppNativeBackend,
  parseBackendKind,
  parseLlamaDevicesOutput,
  pickScopedBackendOverrides,
  probeGeniexEndpoint,
  resolveBackendConfig,
  RUNTIME_BACKEND_KINDS,
} from "../src/backend.js";
import { runBootstrapCycle } from "../src/bootstrap.js";
import { buildHexagonProvider, installProviderConfig } from "../src/config.js";
import { collectStatus } from "../src/health.js";
import { bootstrapRuntime, createHexagonHooks } from "../src/index.js";
import { defaultPaths } from "../src/process.js";
import { createHexagonTools } from "../src/tools.js";
import type { SpawnFn } from "../src/types.js";
import { validateKiloConfig } from "../src/validate.js";
import {
  ALL_RUNTIME_FILES,
  fakeResponse,
  GENIEX_VERSION_OUTPUT,
  LLAMA_VERSION_OUTPUT,
  okExec,
  recordingExec,
  recordingFetch,
  recordingSpawn,
  routerResponse,
} from "./helpers.js";

type EventInput = Parameters<NonNullable<Hooks["event"]>>[0]["event"];
type ConfigInput = Parameters<NonNullable<Hooks["config"]>>[0];

const savedEnvBackend = process.env.HEXAGON_BACKEND;
const savedEnvBinPath = process.env.HEXAGON_BIN_PATH;

afterEach(() => {
  if (savedEnvBackend === undefined) delete process.env.HEXAGON_BACKEND;
  else process.env.HEXAGON_BACKEND = savedEnvBackend;
  if (savedEnvBinPath === undefined) delete process.env.HEXAGON_BIN_PATH;
  else process.env.HEXAGON_BIN_PATH = savedEnvBinPath;
});

function memoryFiles(initial: Record<string, string> = {}) {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(initial)) {
    map.set(k.replace(/\\/g, "/"), v);
  }
  const norm = (p: string) => p.replace(/\\/g, "/");
  return {
    map,
    exists: vi.fn(async (p: string) => map.has(norm(p))),
    readFile: vi.fn(async (p: string) => {
      const val = map.get(norm(p));
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return val;
    }),
    writeFile: vi.fn(async (p: string, content: string) => {
      map.set(norm(p), content);
    }),
  };
}

describe("backend.ts — parsing, loopback e precedenza configurazione", () => {
  it("parseBackendKind riconosce i 3 backend e rifiuta valori sconosciuti", () => {
    expect(RUNTIME_BACKEND_KINDS).toEqual([
      "geniex-graft",
      "llamacpp-native",
      "geniex-native",
    ]);
    expect(DEFAULT_BACKEND_KIND).toBe("geniex-graft");
    expect(parseBackendKind("GENIEX-GRAFT")).toBe("geniex-graft");
    expect(parseBackendKind(" llamacpp-native ")).toBe("llamacpp-native");
    expect(parseBackendKind("geniex-native")).toBe("geniex-native");
    expect(() => parseBackendKind("cloud-remote", "--backend")).toThrow(
      /Backend runtime non valido 'cloud-remote' \(--backend\)/,
    );
    expect(() => parseBackendKind("invalid")).toThrow(/valori supportati/);
  });

  it("formatHttpHost e assertLoopbackHost accettano solo loopback HTTP", () => {
    expect(formatHttpHost("127.0.0.1")).toBe("127.0.0.1");
    expect(formatHttpHost("::1")).toBe("[::1]");
    expect(formatHttpHost("[::1]")).toBe("[::1]");
    expect(() => assertLoopbackHost("127.0.0.1", 18803)).not.toThrow();
    expect(() => assertLoopbackHost("localhost", 19000)).not.toThrow();
    expect(() => assertLoopbackHost("::1", 18803)).not.toThrow();
    expect(() => assertLoopbackHost("0.0.0.0", 18803, "geniex-native")).toThrow(
      /Endpoint non loopback rifiutato/,
    );
    expect(() => assertLoopbackHost("192.168.1.25", 18803, "geniex-native")).toThrow(
      /Endpoint non loopback rifiutato/,
    );
  });

  it("resolveBackendConfig rispetta la precedenza: opzione > HEXAGON_BACKEND > workspace > globale > default", async () => {
    const wsDir = "/virtual/ws";
    const cfgDir = "/virtual/global";
    const files = memoryFiles({
      [join(wsDir, "kilo.json")]: JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://localhost:19111/v1",
              backend: "llamacpp-native",
              binPath: "C:/ws-llama",
              orchestrator: "llama-swap",
              llamaSwapExe: "C:/ws-tools/llama-swap.exe",
            },
          },
        },
      }),
      [join(cfgDir, "kilo.jsonc")]: JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://127.0.0.1:19222/v1",
              backend: "geniex-native",
              binPath: "C:/global-llama",
              orchestrator: "llama-swap",
              llamaSwapExe: "C:/global-tools/llama-swap.exe",
            },
          },
        },
      }),
    });

    // 1. Default senza workspace/globale/env
    const emptyFiles = memoryFiles();
    const defRes = await resolveBackendConfig({
      workspaceDir: "/virtual/empty",
      configDir: "/virtual/empty-cfg",
      env: {},
      deps: { exists: emptyFiles.exists, readFile: emptyFiles.readFile },
    });
    expect(defRes.kind).toBe("geniex-graft");
    expect(defRes.source).toBe("default");
    expect(defRes.host).toBe("127.0.0.1");
    expect(defRes.port).toBe(18803);
    expect(defRes.orchestrator).toBe("llama-server");
    expect(defRes.llamaSwapExe).toBeUndefined();
    expect(defRes.orchestratorSource).toBeUndefined();
    expect(defRes.llamaSwapExeSource).toBeUndefined();

    // 2. Globale quando workspace assente
    const globalRes = await resolveBackendConfig({
      workspaceDir: "/virtual/no-ws",
      configDir: cfgDir,
      env: {},
      deps: { exists: files.exists, readFile: files.readFile },
    });
    expect(globalRes.kind).toBe("geniex-native");
    expect(globalRes.source).toBe("global");
    expect(globalRes.binPath).toBe("C:/global-llama");
    expect(globalRes.port).toBe(19222);
    expect(globalRes.orchestrator).toBe("llama-swap");
    expect(globalRes.orchestratorSource).toBe("global");
    expect(globalRes.llamaSwapExe).toBe("C:/global-tools/llama-swap.exe");
    expect(globalRes.llamaSwapExeSource).toBe("global");

    // 3. Workspace batte globale
    const wsRes = await resolveBackendConfig({
      workspaceDir: wsDir,
      configDir: cfgDir,
      env: { HEXAGON_BACKEND: "   " },
      deps: { exists: files.exists, readFile: files.readFile },
    });
    expect(wsRes.kind).toBe("llamacpp-native");
    expect(wsRes.source).toBe("workspace");
    expect(wsRes.binPath).toBe("C:/ws-llama");
    expect(wsRes.host).toBe("localhost");
    expect(wsRes.port).toBe(19111);
    expect(wsRes.orchestrator).toBe("llama-swap");
    expect(wsRes.orchestratorSource).toBe("workspace");
    expect(wsRes.llamaSwapExe).toBe("C:/ws-tools/llama-swap.exe");
    expect(wsRes.llamaSwapExeSource).toBe("workspace");

    // 4. HEXAGON_* battono workspace/globale
    const envRes = await resolveBackendConfig({
      workspaceDir: wsDir,
      configDir: cfgDir,
      env: {
        HEXAGON_BACKEND: "geniex-native",
        HEXAGON_BIN_PATH: "D:/env-llama",
        HEXAGON_ORCHESTRATOR: "llama-server",
        HEXAGON_LLAMA_SWAP_EXE: "D:/env-tools/llama-swap.exe",
      },
      deps: { exists: files.exists, readFile: files.readFile },
    });
    expect(envRes.kind).toBe("geniex-native");
    expect(envRes.source).toBe("env");
    expect(envRes.binPath).toBe("D:/env-llama");
    expect(envRes.orchestrator).toBe("llama-server");
    expect(envRes.orchestratorSource).toBe("env");
    expect(envRes.llamaSwapExe).toBe("D:/env-tools/llama-swap.exe");
    expect(envRes.llamaSwapExeSource).toBe("env");

    // 5. Opzione esplicita batte HEXAGON_*
    const optRes = await resolveBackendConfig({
      backend: "geniex-graft",
      binPath: "E:/cli-llama",
      host: "127.0.0.9",
      port: 19999,
      orchestrator: "llama-swap",
      llamaSwapExe: "E:/cli-tools/llama-swap.exe",
      workspaceDir: wsDir,
      configDir: cfgDir,
      env: {
        HEXAGON_BACKEND: "geniex-native",
        HEXAGON_BIN_PATH: "D:/env-llama",
        HEXAGON_ORCHESTRATOR: "llama-server",
        HEXAGON_LLAMA_SWAP_EXE: "D:/env-tools/llama-swap.exe",
      },
      deps: { exists: files.exists, readFile: files.readFile },
    });
    expect(optRes.kind).toBe("geniex-graft");
    expect(optRes.source).toBe("option");
    expect(optRes.binPath).toBe("E:/cli-llama");
    expect(optRes.host).toBe("127.0.0.9");
    expect(optRes.port).toBe(19999);
    expect(optRes.orchestrator).toBe("llama-swap");
    expect(optRes.orchestratorSource).toBe("option");
    expect(optRes.llamaSwapExe).toBe("E:/cli-tools/llama-swap.exe");
    expect(optRes.llamaSwapExeSource).toBe("option");
  });

  it("resolveBackendConfig ignora file kilo.json corrotti, non-oggetto o privi di provider.hexagon.options", async () => {
    const files = memoryFiles({
      "/ws-corrupt/kilo.json": "{ broken json",
      "/ws-array/kilo.json": "[]",
      "/ws-noprov/kilo.json": JSON.stringify({ model: "hexagon/x" }),
      "/ws-nohex/kilo.json": JSON.stringify({ provider: { other: {} } }),
      "/ws-noopts/kilo.json": JSON.stringify({ provider: { hexagon: { options: "bad" } } }),
      "/ws-badurl/kilo.json": JSON.stringify({
        provider: { hexagon: { options: { baseURL: "not-a-url" } } },
      }),
    });
    for (const ws of ["/ws-corrupt", "/ws-array", "/ws-noprov", "/ws-nohex", "/ws-noopts", "/ws-badurl"]) {
      const res = await resolveBackendConfig({
        workspaceDir: ws,
        configDir: "/missing-global",
        env: {},
        deps: { exists: files.exists, readFile: files.readFile },
      });
      expect(res.kind).toBe("geniex-graft");
    }
  });
});

describe("GeniexGraftBackend", () => {
  it("incapsula checkRuntime, inspectRuntime, syncRuntime, ensureReady e restart", async () => {
    let serverUp = true;
    let spawned = false;
    const paths = defaultPaths("/virtual/repo");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    const routerProc = [
      {
        ProcessId: 4001,
        ParentProcessId: 1,
        ExecutablePath: paths.serverExe,
        CommandLine: `"${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
      },
    ];

    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(JSON.stringify(routerProc));
      }
      if (call.command === "ps") {
        return okExec(
          `4001 1 "${paths.serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
        );
      }
      if (call.command === "taskkill" || call.command === "kill") {
        serverUp = false;
        return okExec("");
      }
      if (call.command === "powershell" && call.args.includes("-Apply")) {
        return okExec('{"Message":"allineato","Files":["ggml-hexagon.dll"]}');
      }
      if (call.command === "powershell" && call.args.includes("-CheckOnly")) {
        return okExec('{"Aligned":true,"CommitAligned":true,"MissingFiles":[],"StaleFiles":[]}');
      }
      if (call.command === "powershell") {
        return okExec("Valid\n");
      }
      if (call.command.endsWith("geniex.exe")) {
        return okExec(GENIEX_VERSION_OUTPUT);
      }
      return okExec(LLAMA_VERSION_OUTPUT);
    });

    const { fn: fetch } = recordingFetch((call) => {
      if (!serverUp && !spawned) throw new Error("ECONNREFUSED");
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, { object: "list", data: [{ id: "Model-Dense-9B-Q4_0" }] });
      }
      return routerResponse(call.url);
    });

    const { fn: spawnBase } = recordingSpawn(4002);
    const spawn: SpawnFn = (cmd, args, opts) => {
      spawned = true;
      serverUp = true;
      return spawnBase(cmd, args, opts);
    };

    const backend = createRuntimeBackend({
      kind: "geniex-graft",
      workspaceDir: "/virtual/repo",
      deps: {
        exec,
        fetch,
        spawn,
        exists: async () => true,
        readFile: async () => "[Model-Dense-9B-Q4_0]\nmodel = m.gguf\ndevice = HTP0\n",
        listDir: async () => ALL_RUNTIME_FILES,
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(backend).toBeInstanceOf(GeniexGraftBackend);
    expect(backend.kind).toBe("geniex-graft");
    expect(backend.supportsLocalIniCatalog).toBe(true);
    expect(backend.supportsBenchmarkQualification).toBe(true);

    const chk = await backend.checkRuntime();
    expect(chk.backend).toBe("geniex-graft");
    expect(chk.commitAligned).toBe(true);

    const details = await backend.inspectRuntime!();
    expect(details.backend).toBe("geniex-graft");
    expect("geniexInstalled" in details && details.geniexInstalled).toBe(true);

    const syncRes = await backend.syncRuntime({ force: true });
    expect(syncRes.updated).toBe(true);
    expect(execCalls.some((c) => c.command === "powershell" && c.args.includes("-Apply"))).toBe(true);

    const ready = await backend.ensureReady({ modelsDir, iniPath });
    expect(ready.health?.ready).toBe(true);

    const restarted = await backend.restart({ modelsDir, iniPath });
    expect(restarted.restarted).toBe(true);
    expect(restarted.stopped).toBe(true);
    expect(restarted.health.ready).toBe(true);
    expect(restarted.loadedModels).toEqual(["Model-Dense-9B-Q4_0"]);

    // Senza spawn configurato: restart segnala errore esplicito
    const noSpawnBackend = createRuntimeBackend({
      kind: "geniex-graft",
      workspaceDir: "/virtual/repo",
      deps: {
        exec,
        fetch,
        exists: async () => true,
        readFile: async () => "",
      },
    });
    await expect(noSpawnBackend.restart({ modelsDir, iniPath })).rejects.toThrow(/spawn non configurato/);
  });
});

describe("LlamaCppNativeBackend", () => {
  it("funziona senza geniex.exe ne' sync-geniex.ps1, verificando binari, --version e --list-devices", async () => {
    const binPath = "D:/custom-llama/bin";
    const serverExe = `${binPath}/llama-server.exe`;
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    let serverDown = true;
    const routerProc = [
      {
        ProcessId: 6101,
        ParentProcessId: 1,
        ExecutablePath: serverExe,
        CommandLine: `"${serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
      },
    ];
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "powershell" && call.args.some((a) => a.includes("Win32_Process"))) {
        return okExec(serverDown ? "[]" : JSON.stringify(routerProc));
      }
      if (call.command === "ps") {
        return okExec(
          serverDown
            ? ""
            : `6101 1 "${serverExe}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
        );
      }
      if (call.command === "taskkill" || call.command === "kill") {
        serverDown = true;
        return okExec("");
      }
      if (call.args.includes("--version")) {
        return okExec("version: 12100 (abcdef123)\n");
      }
      if (call.args.includes("--list-devices")) {
        return okExec("Available devices:\n  HTP0: Qualcomm Hexagon NPU\n  GPUOpenCL: Adreno GPU\n");
      }
      return okExec("");
    });

    const { fn: fetch } = recordingFetch((call) => {
      if (serverDown) throw new Error("ECONNREFUSED");
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(6101);
    const spawn: SpawnFn = (cmd, args, opts) => {
      serverDown = false;
      return spawnBase(cmd, args, opts);
    };

    const backend = createRuntimeBackend({
      kind: "llamacpp-native",
      workspaceDir: "/virtual/repo",
      binPath,
      deps: {
        exec,
        fetch,
        spawn,
        // Simula assenza totale di geniex.exe e di DLL GenieX (.cat/.so)
        exists: async (p) => {
          const norm = p.replace(/\\/g, "/");
          return norm === `${binPath}/llama-server.exe` || norm === `${binPath}/llama-bench.exe`;
        },
        readFile: async () => "[m1]\nmodel = m1.gguf\ndevice = HTP0\n",
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(backend).toBeInstanceOf(LlamaCppNativeBackend);
    expect(backend.kind).toBe("llamacpp-native");
    expect(backend.supportsLocalIniCatalog).toBe(true);
    expect(backend.supportsBenchmarkQualification).toBe(true);

    const check = await backend.checkRuntime();
    expect(check.backend).toBe("llamacpp-native");
    expect(check.geniexHash).toBeNull();
    expect(check.llamaCommit).toBe("abcdef123");
    expect(check.llamaVersion).toBe("12100 (abcdef123)");
    expect(check.llamaServerInstalled).toBe(true);
    expect(check.llamaBenchInstalled).toBe(true);
    expect(check.devices).toEqual([
      "HTP0: Qualcomm Hexagon NPU",
      "GPUOpenCL: Adreno GPU",
    ]);
    expect(check.missingFiles).toEqual([]);
    expect(check.needsSync).toBe(false);
    // Mai invocati geniex.exe, where.exe o sync-geniex.ps1
    expect(execCalls.some((c) => c.command.includes("geniex") || c.command === "powershell")).toBe(
      false,
    );
    expect(execCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe(binPath);

    const syncRes = await backend.syncRuntime({ force: true });
    expect(syncRes.updated).toBe(false);
    expect(syncRes.files).toEqual([]);
    expect(syncRes.message).toContain("nessun innesto GenieX richiesto");

    const details = await backend.inspectRuntime!();
    expect(details.geniexInstalled).toBe(false);
    expect(details.geniexVersion).toContain("Non richiesto");
    expect(details.allFilesAligned).toBe(true);

    const ready = await backend.ensureReady({
      modelsDir,
      iniPath,
    });
    expect(ready.server.started).toBe(true);
    expect(ready.server.pid).toBe(6101);
    expect(ready.health?.ready).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command.replace(/\\/g, "/")).toBe(`${binPath}/llama-server.exe`);
    expect(spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe(binPath);

    const restarted = await backend.restart({
      modelsDir,
      iniPath,
    });
    expect(restarted.restarted).toBe(true);
    expect(restarted.stopped).toBe(true);
    expect(restarted.health.ready).toBe(true);
  });

  it("segnala binari mancanti o errori --version/--list-devices e rifiuta spawn se llama-server.exe manca", async () => {
    expect(parseLlamaDevicesOutput("Available devices:\n\n  HTP0  \n")).toEqual(["HTP0"]);

    // 1. Binari mancanti
    const missingBackend = createRuntimeBackend({
      kind: "llamacpp-native",
      workspaceDir: "/virtual/repo",
      binPath: "D:/missing-bin",
      deps: {
        exec: recordingExec(() => okExec()).fn,
        fetch: recordingFetch(() => {
          throw new Error("ECONNREFUSED");
        }).fn,
        spawn: recordingSpawn(1).fn,
        exists: async () => false,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    const missChk = await missingBackend.checkRuntime();
    expect(missChk.missingFiles).toEqual(["llama-server.exe", "llama-bench.exe"]);
    expect(missChk.needsSync).toBe(true);
    expect(missChk.scriptError).toContain("llama-server.exe non trovato");

    const missSync = await missingBackend.syncRuntime();
    expect(missSync.updated).toBe(false);
    expect(missSync.message).toContain("binari mancanti");

    await expect(
      missingBackend.ensureReady({
        modelsDir: "/m",
        iniPath: "/i.ini",
      }),
    ).rejects.toThrow(/llama-server\.exe non trovato/);

    const safeMissReady = await missingBackend.ensureReady({
      modelsDir: "/m",
      iniPath: "/i.ini",
      ignoreServerErrors: true,
    });
    expect(safeMissReady.server.started).toBe(false);
    expect(safeMissReady.server.reason).toContain("llama-server.exe non trovato");

    // 2. --version e --list-devices falliti + restart senza spawn
    const brokenExecBackend = createRuntimeBackend({
      kind: "llamacpp-native",
      workspaceDir: "/virtual/repo",
      binPath: "D:/broken-bin",
      deps: {
        exec: async (_cmd, args) =>
          args.includes("--version")
            ? { code: 2, stdout: "", stderr: "dll missing" }
            : { code: 3, stdout: "no devices", stderr: "" },
        fetch: recordingFetch(() => {
          throw new Error("down");
        }).fn,
        exists: async () => true,
        readFile: async () => "",
      },
    });
    const errChk = await brokenExecBackend.checkRuntime();
    expect(errChk.needsSync).toBe(true);
    expect(errChk.scriptError).toContain("--version fallito");
    expect(errChk.scriptError).toContain("--list-devices fallito");
    await expect(
      brokenExecBackend.restart({ modelsDir: "/m", iniPath: "/i.ini" }),
    ).rejects.toThrow(/spawn non configurato/);
  });

  it("su platform linux risolve llama-server senza .exe anche in ensureReady() e restart()", async () => {
    const binPath = "/opt/llama/bin";
    const linuxServer = join(binPath, "llama-server");
    const linuxBench = join(binPath, "llama-bench");
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const modelsDir = "/virtual/models";
    let serverDown = true;

    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command === "ps") {
        return okExec(
          serverDown
            ? ""
            : `7201 1 "${linuxServer}" --host 127.0.0.1 --port 18803 --models-dir ${modelsDir} --models-preset ${iniPath}`,
        );
      }
      if (call.command === "kill") {
        serverDown = true;
        return okExec("");
      }
      if (call.args.includes("--version")) return okExec("version: 12100 (linux123)\n");
      if (call.args.includes("--list-devices")) return okExec("CPU\n");
      return okExec("");
    });

    const { fn: fetch } = recordingFetch((call) => {
      if (serverDown) throw new Error("ECONNREFUSED");
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, { object: "list", data: [{ id: "m1" }] });
      }
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(7202);
    const spawn: SpawnFn = (cmd, args, opts) => {
      serverDown = false;
      return spawnBase(cmd, args, opts);
    };

    const backend = createRuntimeBackend({
      kind: "llamacpp-native",
      workspaceDir: "/virtual/repo",
      binPath,
      platform: "linux",
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => p === linuxServer || p === linuxBench,
        readFile: async () => "[m1]\nmodel = /virtual/models/m1.gguf\ndevice = HTP0\n",
        sleep: async () => {},
        now: () => 0,
      },
    });

    const ready = await backend.ensureReady({ modelsDir, iniPath });
    expect(ready.server.started).toBe(true);
    expect(ready.health?.ready).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command).toBe(linuxServer);

    const restarted = await backend.restart({ modelsDir, iniPath });
    expect(restarted.stopped).toBe(true);
    expect(restarted.restarted).toBe(true);
    expect(restarted.health.ready).toBe(true);
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1].command).toBe(linuxServer);
    expect(execCalls.some((c) => c.command === "kill" && c.args.includes("7201"))).toBe(true);
  });
});

describe("GeniexNativeBackend", () => {
  it("verifica geniex.exe e endpoint OpenAI-compatible (/health o /v1/models) senza spawn ne' taskkill", async () => {
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.command.endsWith("geniex.exe")) {
        return okExec(GENIEX_VERSION_OUTPUT);
      }
      return okExec("");
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(999);
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url === "http://localhost:19090/v1/models") {
        return fakeResponse(200, {
          object: "list",
          data: [{ id: "geniex-model-8b" }, { id: "geniex-mini-2b" }],
        });
      }
      if (call.url === "http://localhost:19090/health") {
        // Simula server OpenAI-compatible senza route /health (404): /v1/models basta
        return fakeResponse(404, { error: "not found" });
      }
      throw new Error(`Unexpected URL: ${call.url}`);
    });

    const backend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      host: "localhost",
      port: 19090,
      deps: {
        exec,
        fetch,
        spawn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 100,
      },
    });

    expect(backend).toBeInstanceOf(GeniexNativeBackend);
    expect(backend.kind).toBe("geniex-native");
    expect(backend.supportsLocalIniCatalog).toBe(false);
    expect(backend.supportsBenchmarkQualification).toBe(false);

    const chk = await backend.checkRuntime();
    expect(chk.backend).toBe("geniex-native");
    expect(chk.geniexInstalled).toBe(true);
    expect(chk.geniexHash).toBe("19cce6919");
    expect(chk.endpointIdentified).toBe(true);
    expect(chk.endpointReady).toBe(true);
    expect(chk.exposedModels).toEqual(["geniex-model-8b", "geniex-mini-2b"]);
    expect(chk.needsSync).toBe(false);
    expect(chk.scriptError).toBeUndefined();

    const syncRes = await backend.syncRuntime({ force: true });
    expect(syncRes.updated).toBe(false);
    expect(syncRes.message).toContain("2 modelli esposti");

    const ready = await backend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(ready.server.started).toBe(false);
    expect(ready.health?.ready).toBe(true);
    expect(ready.reload.reloaded).toBe(false);

    const restartRes = await backend.restart({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(restartRes.restarted).toBe(false);
    expect(restartRes.stopped).toBe(false);
    expect(restartRes.started).toBe(false);
    expect(restartRes.health.ready).toBe(true);
    expect(restartRes.loadedModels).toEqual(["geniex-model-8b", "geniex-mini-2b"]);

    const details = await backend.inspectRuntime!();
    expect(details.llamaServerInstalled).toBe(false);
    expect(details.allFilesAligned).toBe(true);

    // Zero spawn, zero powershell, zero taskkill/kill
    expect(spawnCalls).toHaveLength(0);
    expect(
      execCalls.some(
        (c) =>
          c.command === "powershell" ||
          c.command === "taskkill" ||
          c.command === "kill",
      ),
    ).toBe(false);
  });

  it("gestisce warm-up 503 -> 200 e timeout warm-up senza kill/spawn", async () => {
    let callsCount = 0;
    const { fn: fetch } = recordingFetch((call) => {
      callsCount += 1;
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(503, { error: "loading" });
      }
      return callsCount >= 5
        ? fakeResponse(200, { status: "ok" })
        : fakeResponse(503, { status: "loading" });
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(1);
    const { fn: exec, calls: execCalls } = recordingExec(() => okExec(GENIEX_VERSION_OUTPUT));

    const backend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec,
        fetch,
        spawn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 50,
      },
    });

    const ready = await backend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(ready.health?.ready).toBe(true);
    expect(ready.health?.attempts).toBeGreaterThan(1);
    expect(spawnCalls).toHaveLength(0);
    expect(execCalls.some((c) => c.command === "taskkill" || c.command === "kill")).toBe(false);

    // Timeout warm-up perpetuo
    const stuckBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec,
        fetch: recordingFetch(() => fakeResponse(503, { status: "loading" })).fn,
        spawn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    await expect(stuckBackend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" })).rejects.toThrow(
      /non pronto dopo 30 tentativi.*nessun kill o spawn/,
    );
  });

  it("porta occupata da processo estraneo o server down: diagnostica chiara e ZERO taskkill/spawn", async () => {
    const { fn: exec, calls: execCalls } = recordingExec(() => ({
      code: 1,
      stdout: "",
      stderr: "geniex error",
    }));
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(1);

    // 1. Server down (ECONNREFUSED)
    const downBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec,
        fetch: () => {
          throw new Error("ECONNREFUSED");
        },
        spawn,
        exists: async () => false,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });

    const downChk = await downBackend.checkRuntime();
    expect(downChk.serverRunning).toBe(false);
    expect(downChk.missingFiles).toEqual(["geniex.exe"]);
    expect(downChk.scriptError).toContain("non raggiungibile");
    expect(downChk.scriptError).toContain("geniex.exe non trovato");

    await expect(downBackend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" })).rejects.toThrow(
      /non raggiungibile.*server down.*nessun spawn/,
    );
    const downSafe = await downBackend.ensureReady({
      modelsDir: "/m",
      iniPath: "/i.ini",
      ignoreServerErrors: true,
    });
    expect(downSafe.server.started).toBe(false);
    expect(downSafe.server.reason).toContain("server down");

    const downRestart = await downBackend.restart({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(downRestart.stopped).toBe(false);
    expect(downRestart.restarted).toBe(false);
    expect(downRestart.health.ready).toBe(false);
    expect(downRestart.reason).toContain("server down");

    // 2. Porta occupata da processo estraneo
    const foreignBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      port: 18888,
      deps: {
        exec: recordingExec(() => ({ code: 2, stdout: "", stderr: "broken" })).fn,
        fetch: recordingFetch(() => fakeResponse(200, { hello: "foreign-app" })).fn,
        spawn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });

    const foreignChk = await foreignBackend.checkRuntime();
    expect(foreignChk.serverRunning).toBe(true);
    expect(foreignChk.endpointIdentified).toBe(false);
    expect(foreignChk.scriptError).toContain("Porta 18888");
    expect(foreignChk.scriptError).toContain("occupata da un processo non riconosciuto");

    await expect(
      foreignBackend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" }),
    ).rejects.toThrow(/occupata.*nessun kill o spawn/);

    const foreignSafe = await foreignBackend.ensureReady({
      modelsDir: "/m",
      iniPath: "/i.ini",
      ignoreServerErrors: true,
    });
    expect(foreignSafe.server.started).toBe(false);
    expect(foreignSafe.server.reason).toContain("occupata");

    const foreignRestart = await foreignBackend.restart({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(foreignRestart.stopped).toBe(false);
    expect(foreignRestart.restarted).toBe(false);
    expect(foreignRestart.reason).toContain("occupata");

    // 3. Rifiuta host non loopback
    expect(() =>
      createRuntimeBackend({
        kind: "geniex-native",
        workspaceDir: "/virtual/repo",
        host: "10.0.0.5",
        deps: {
          exec,
          fetch: async () => fakeResponse(200),
          exists: async () => true,
          readFile: async () => "",
        },
      }),
    ).toThrow(/Endpoint non loopback rifiutato/);

    expect(spawnCalls).toHaveLength(0);
    expect(execCalls.some((c) => c.command === "taskkill" || c.command === "kill")).toBe(false);
  });

  it("probeGeniexEndpoint riconosce /health con ok:true e gestisce mid-warmup disconnection", async () => {
    const okProbe = await probeGeniexEndpoint({
      fetch: recordingFetch((c) =>
        c.url.endsWith("/health") ? fakeResponse(200, { ok: true }) : fakeResponse(404),
      ).fn,
    });
    expect(okProbe.ready).toBe(true);

    let step = 0;
    const flakeyBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec: recordingExec(() => okExec(GENIEX_VERSION_OUTPUT)).fn,
        fetch: recordingFetch(() => {
          step += 1;
          if (step <= 2) return fakeResponse(503, { status: "loading" });
          throw new Error("connection reset");
        }).fn,
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    await expect(flakeyBackend.ensureReady({ modelsDir: "/m", iniPath: "/i.ini" })).rejects.toThrow(
      /non raggiungibile/,
    );
  });
});

describe("Integrazione pluggabile: bootstrap, health, tools, hooks, config e validate", () => {
  it("bootstrapRuntime e runBootstrapCycle con llamacpp-native (senza geniex.exe)", async () => {
    const binPath = "D:/standalone-llama";
    const files = memoryFiles({
      "/virtual/repo/hexagon-models.ini": "[m1]\nmodel = /virtual/models/m1.gguf\ndevice = HTP0\n",
      "/virtual/models/m1.gguf": "GGUF",
    });
    const { fn: exec, calls: execCalls } = recordingExec((call) => {
      if (call.args.includes("--version")) return okExec("version: 12000 (1122334)\n");
      if (call.args.includes("--list-devices")) return okExec("HTP0\n");
      return okExec("");
    });
    let serverDown = true;
    const { fn: fetch } = recordingFetch((call) => {
      if (serverDown) throw new Error("ECONNREFUSED");
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, { object: "list", data: [{ id: "m1" }] });
      }
      return routerResponse(call.url);
    });
    const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(8181);
    const spawn: SpawnFn = (cmd, args, opts) => {
      serverDown = false;
      return spawnBase(cmd, args, opts);
    };

    const res = await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      backend: "llamacpp-native",
      binPath,
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => {
          const norm = p.replace(/\\/g, "/");
          if (norm.endsWith("geniex.exe")) return false;
          if (norm.startsWith(binPath)) return true;
          return files.exists(p);
        },
        readFile: files.readFile,
        writeFile: files.writeFile,
        listDir: async (d) => (d.includes("models") ? ["m1.gguf"] : []),
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(res.backend).toBe("llamacpp-native");
    expect(res.sync.updated).toBe(false);
    expect(res.server.started).toBe(true);
    expect(res.health.ready).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].command.replace(/\\/g, "/")).toBe(`${binPath}/llama-server.exe`);
    expect(execCalls.some((c) => c.command === "powershell")).toBe(false);
  });

  it("runBootstrapCycle con geniex-native sincronizza modelli esposti in Kilo senza INI ne' spawn", async () => {
    const files = memoryFiles();
    const { fn: exec } = recordingExec(() => okExec(GENIEX_VERSION_OUTPUT));
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url === "http://127.0.0.1:19500/v1/models") {
        return fakeResponse(200, {
          object: "list",
          data: [{ id: "GenieX-Model-8B" }, { id: "GenieX-Mini-2B" }],
        });
      }
      if (call.url === "http://127.0.0.1:19500/health") {
        return fakeResponse(200, { status: "ok" });
      }
      throw new Error("unexpected url");
    });
    const { fn: spawn, calls: spawnCalls } = recordingSpawn(1);

    const cycle = await runBootstrapCycle({
      backend: "geniex-native",
      host: "127.0.0.1",
      port: 19500,
      workspaceDir: "/virtual/repo",
      runtimeDir: "/virtual/bin",
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: "/virtual/bin/llama-server.exe",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      configDir: "/virtual/cfg",
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        spawn,
        exists: async (p) => {
          const norm = p.replace(/\\/g, "/");
          if (norm.endsWith("geniex.exe")) return true;
          return files.exists(p);
        },
        readFile: files.readFile,
        writeFile: files.writeFile,
        sleep: async () => {},
        now: () => 0,
      },
    });

    expect(cycle.backend).toBe("geniex-native");
    expect(cycle.ini.generated).toBe(false);
    expect(cycle.catalog.iniUpdated).toBe(false);
    expect(cycle.catalog.addedModels).toEqual(["GenieX-Model-8B", "GenieX-Mini-2B"]);
    expect(cycle.server.started).toBe(false);
    expect(cycle.health?.ready).toBe(true);
    expect(spawnCalls).toHaveLength(0);

    const writtenKilo = files.map.get("/virtual/repo/kilo.json");
    expect(writtenKilo).toBeDefined();
    const parsedKilo = JSON.parse(writtenKilo!);
    expect(parsedKilo.provider.hexagon.options.backend).toBe("geniex-native");
    expect(parsedKilo.provider.hexagon.options.baseURL).toBe("http://127.0.0.1:19500/v1");
    expect(parsedKilo.provider.hexagon.models["GenieX-Model-8B"]).toBeDefined();
    expect(parsedKilo.provider.hexagon.models["Model-Dense-9B-Q4_0"]).toBeUndefined();
    expect(parsedKilo.model).toBe("hexagon/GenieX-Model-8B");
  });

  it("createHexagonTools espone backend in hexagon_status e gestisce sync/restart/bench/qualify/setup", async () => {
    const files = memoryFiles({
      "/virtual/repo/kilo.json": JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://127.0.0.1:19400/v1",
              apiKey: "local",
              backend: "geniex-native",
            },
          },
        },
      }),
    });
    const { fn: exec } = recordingExec(() => okExec(GENIEX_VERSION_OUTPUT));
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, { object: "list", data: [{ id: "GenieX-Model-A" }] });
      }
      return fakeResponse(200, { status: "ok" });
    });

    const tools = createHexagonTools({
      fetch,
      exec,
      readFile: files.readFile,
      writeFile: files.writeFile,
      exists: async (p) => (p.endsWith("geniex.exe") ? true : files.exists(p)),
      mkdir: async () => {},
      workspaceDir: "/virtual/repo",
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
    });

    const status = JSON.parse(await tools.hexagon_status.execute({}, undefined as never));
    expect(status.backend).toBe("geniex-native");
    expect(status.router.port).toBe(19400);
    expect(status.router.ready).toBe(true);
    expect(status.loadedModels).toEqual(["GenieX-Model-A"]);
    expect(status.runtime.endpointReady).toBe(true);

    const syncOut = JSON.parse(await tools.hexagon_sync.execute({}, undefined as never));
    expect(syncOut.backend).toBe("geniex-native");
    expect(syncOut.updated).toBe(false);
    expect(syncOut.catalog.addedModels).toEqual(["GenieX-Model-A"]);

    const restartOut = JSON.parse(await tools.hexagon_restart.execute({}, undefined as never));
    expect(restartOut.backend).toBe("geniex-native");
    expect(restartOut.stopped).toBe(false);
    expect(restartOut.restarted).toBe(false);

    const benchOut = JSON.parse(await tools.hexagon_bench.execute({}, undefined as never));
    expect(benchOut.error).toContain("non supportato dal backend 'geniex-native'");

    const qualOut = JSON.parse(
      await tools.hexagon_qualify.execute({ model: "GenieX-Model-A" }, undefined as never),
    );
    expect(qualOut.error).toContain("non supportato dal backend 'geniex-native'");

    const setupOut = JSON.parse(
      await tools.hexagon_setup.execute({ workspace: true }, undefined as never),
    );
    expect(setupOut.backend).toBe("geniex-native");
  });

  it("collectStatus con backend geniex-native gestisce /health down o 404 con /v1/models attivo", async () => {
    const statusModelsOnly = await collectStatus({
      backend: "geniex-native",
      host: "127.0.0.1",
      port: 19600,
      now: () => 10,
      fetch: async (url) => {
        if (url.endsWith("/health")) throw new Error("no health route");
        return fakeResponse(200, { object: "list", data: [{ id: "gx-1" }] });
      },
    });
    expect(statusModelsOnly.backend).toBe("geniex-native");
    expect(statusModelsOnly.router.active).toBe(true);
    expect(statusModelsOnly.router.ready).toBe(true);
    expect(statusModelsOnly.loadedModels).toEqual(["gx-1"]);

    const statusAllDown = await collectStatus({
      backend: "geniex-native",
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(statusAllDown.router.active).toBe(false);
    expect(statusAllDown.error).toBe("ECONNREFUSED");
  });

  it("createHexagonHooks: config e event hook usano geniex-native e llamacpp-native", async () => {
    const { fn: exec } = recordingExec(() => okExec(GENIEX_VERSION_OUTPUT));
    const { fn: fetch } = recordingFetch((call) => {
      if (call.url.endsWith("/v1/models")) {
        return fakeResponse(200, { object: "list", data: [{ id: "GenieX-Live-1" }] });
      }
      return fakeResponse(200, { status: "ok" });
    });

    const watcherFactory = vi.fn(() => ({ stop: vi.fn(), checkNow: vi.fn(async () => []) }));
    const watchdogFactory = vi.fn(() => ({ stop: vi.fn(), running: true }));

    const hooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      backend: "geniex-native",
      host: "localhost",
      port: 19777,
      startWatchdogFn: watchdogFactory,
      startModelWatcherFn: watcherFactory,
      deps: {
        exec,
        fetch,
        exists: async (p) => p.endsWith("geniex.exe"),
        readFile: async () => "",
        writeFile: async () => {},
        sleep: async () => {},
        now: () => 0,
      },
    });

    const cfgInput = {} as ConfigInput;
    await hooks.config!(cfgInput);
    expect(cfgInput.provider?.hexagon?.options?.baseURL).toBe("http://localhost:19777/v1");
    expect(cfgInput.provider?.hexagon?.models?.["GenieX-Live-1"]).toBeDefined();
    expect(cfgInput.model).toBe("hexagon/GenieX-Live-1");

    await hooks.event!({ event: { type: "session.created" } as EventInput });
    await new Promise((r) => setTimeout(r, 15));
    // Su geniex-native restano disattivati sia il watchdog di recovery sia il model watcher locale
    expect(watchdogFactory).not.toHaveBeenCalled();
    expect(watcherFactory).not.toHaveBeenCalled();
    await hooks.event!({ event: { type: "server.instance.disposed" } as EventInput });

    // Su llamacpp-native il watchdog viene avviato e sonda /health
    const llamaWatchdog = vi.fn(() => ({ stop: vi.fn(), running: true }));
    const llamaHooks = createHexagonHooks({
      workspaceDir: "/virtual/repo",
      backend: "llamacpp-native",
      binPath: "D:/llama-bin",
      bootstrap: async () => undefined,
      disableModelWatcher: true,
      startWatchdogFn: llamaWatchdog,
      deps: {
        exec,
        fetch,
        exists: async () => true,
        readFile: async () => "",
        writeFile: async () => {},
        sleep: async () => {},
        now: () => 0,
      },
    });
    await llamaHooks.event!({ event: { type: "session.created" } as EventInput });
    await vi.waitFor(() => expect(llamaWatchdog).toHaveBeenCalledTimes(1));
    expect(await llamaWatchdog.mock.calls[0][0].probe()).toBe("ready");
    await llamaHooks.event!({ event: { type: "server.instance.disposed" } as EventInput });
  });

  it("buildHexagonProvider, installProviderConfig e validateKiloConfig mantengono loopback su tutti i backend", async () => {
    const prov = buildHexagonProvider(undefined, {
      host: "::1",
      port: 19888,
      backend: "llamacpp-native",
      binPath: "C:/llama-bin",
      includeTestedDefaults: false,
      liveModels: ["Custom-GGUF"],
    });
    expect(prov.options.baseURL).toBe("http://[::1]:19888/v1");
    expect(prov.options.backend).toBe("llamacpp-native");
    expect(prov.options.binPath).toBe("C:/llama-bin");
    expect(Object.keys(prov.models)).toEqual(["Custom-GGUF"]);

    // Preserva baseURL/backend/binPath esistenti quando si riallinea senza override
    const fs = memoryFiles({
      "/ws/kilo.json": JSON.stringify({
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "http://127.0.0.1:19888/v1",
              apiKey: "custom-key",
              backend: "llamacpp-native",
              binPath: "C:/llama-bin",
            },
          },
        },
      }),
    });
    const setupRes = await installProviderConfig({
      workspaceDir: "/ws",
      skipIni: true,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: async () => {},
    });
    expect(setupRes.backend).toBe("llamacpp-native");
    const updatedCfg = JSON.parse(fs.map.get("/ws/kilo.json")!);
    expect(updatedCfg.provider.hexagon.options.baseURL).toBe("http://127.0.0.1:19888/v1");
    expect(updatedCfg.provider.hexagon.options.backend).toBe("llamacpp-native");
    expect(updatedCfg.provider.hexagon.options.binPath).toBe("C:/llama-bin");

    // Validazione loopback su tutti i backend + reject backend/binPath invalidi
    for (const backend of RUNTIME_BACKEND_KINDS) {
      const ok = await validateKiloConfig("/v/kilo.json", {
        exists: async () => true,
        isDirectory: async () => false,
        readFile: async () =>
          JSON.stringify({
            provider: {
              hexagon: {
                npm: "@ai-sdk/openai-compatible",
                options: {
                  baseURL: "http://127.0.0.1:18803/v1",
                  backend,
                  ...(backend === "llamacpp-native" ? { binPath: "C:/llama" } : {}),
                },
              },
            },
            model: "hexagon/m1",
            small_model: "hexagon/m1",
            permission: { edit: "ask" },
          }),
      });
      expect(ok.valid).toBe(true);

      const badLoopback = await validateKiloConfig("/v/kilo.json", {
        exists: async () => true,
        isDirectory: async () => false,
        readFile: async () =>
          JSON.stringify({
            provider: {
              hexagon: {
                npm: "@ai-sdk/openai-compatible",
                options: {
                  baseURL: "http://192.168.1.10:18803/v1",
                  backend,
                },
              },
            },
            model: "hexagon/m1",
            small_model: "hexagon/m1",
            permission: { edit: "ask" },
          }),
      });
      expect(badLoopback.valid).toBe(false);
      expect(badLoopback.issues.some((i) => i.includes("loopback"))).toBe(true);
    }

    const badMeta = await validateKiloConfig("/v/kilo.json", {
      exists: async () => true,
      isDirectory: async () => false,
      readFile: async () =>
        JSON.stringify({
          provider: {
            hexagon: {
              npm: "@ai-sdk/openai-compatible",
              options: {
                baseURL: "http://127.0.0.1:18803/v1",
                backend: "unknown-backend",
                binPath: "   ",
              },
            },
          },
          model: "hexagon/m1",
          small_model: "hexagon/m1",
          permission: { edit: "ask" },
        }),
    });
    expect(badMeta.valid).toBe(false);
    expect(badMeta.issues.some((i) => i.includes("options.backend"))).toBe(true);
    expect(badMeta.issues.some((i) => i.includes("options.binPath"))).toBe(true);
  });

  it("copre edge case resolveBackendConfig, fallback Unix llamacpp-native, geniex-native warm-up/sync e bootstrap object", async () => {
    // 1. resolveBackendConfig con nodeExists/nodeReadFile di default su path inesistente e URL senza porta
    const wsDefault = await resolveBackendConfig({
      workspaceDir: "/virtual/nonexistent-ws-edge",
      configDir: "/virtual/nonexistent-cfg-edge",
      env: {},
    });
    expect(wsDefault.kind).toBe("geniex-graft");

    const noPortCfg = memoryFiles({
      "/ws-noport/kilo.json": JSON.stringify({
        provider: {
          hexagon: {
            options: { baseURL: "http://localhost/v1" },
          },
        },
      }),
    });
    const noPortRes = await resolveBackendConfig({
      workspaceDir: "/ws-noport",
      configDir: "/missing",
      env: {},
      deps: { exists: noPortCfg.exists, readFile: noPortCfg.readFile },
    });
    expect(noPortRes.host).toBe("localhost");
    expect(noPortRes.port).toBe(18803);

    // 2. LlamaCppNativeBackend fallback Unix senza .exe + errori con stdout vuoto
    const unixLlama = createRuntimeBackend({
      kind: "llamacpp-native",
      workspaceDir: "/virtual/repo",
      binPath: "/opt/llama/bin",
      platform: "linux",
      deps: {
        exec: async (_cmd, args) =>
          args.includes("--version")
            ? { code: 1, stdout: "", stderr: "" }
            : { code: 1, stdout: "", stderr: "" },
        fetch: async () => fakeResponse(200),
        exists: async (p) => {
          const norm = p.replace(/\\/g, "/");
          return norm.endsWith("/llama-server") || norm.endsWith("/llama-bench");
        },
        readFile: async () => "",
      },
    });
    const unixChk = await unixLlama.checkRuntime();
    expect(unixChk.llamaServerInstalled).toBe(true);
    expect(unixChk.llamaBenchInstalled).toBe(true);
    expect(unixChk.scriptError).toContain("output vuoto");

    // 3. GeniexNativeBackend: syncRuntime con errore endpoint, checkRuntime/restart in warm-up 503, /v1/models 404 + /health throws
    const warmingBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec: async () => okExec(GENIEX_VERSION_OUTPUT),
        fetch: async (url) => {
          if (url.endsWith("/v1/models")) return fakeResponse(503);
          return fakeResponse(503, { status: "loading" });
        },
        exists: async () => true,
        readFile: async () => "",
      },
    });
    const warmSync = await warmingBackend.syncRuntime();
    expect(warmSync.updated).toBe(false);
    expect(warmSync.message).toContain("warm-up in corso");
    const warmRestart = await warmingBackend.restart({ modelsDir: "/m", iniPath: "/i.ini" });
    expect(warmRestart.reason).toContain("warm-up in corso");

    const halfFailProbe = await probeGeniexEndpoint({
      fetch: async (url) => {
        if (url.endsWith("/v1/models")) return fakeResponse(404);
        throw new Error("health crashed");
      },
    });
    expect(halfFailProbe.listening).toBe(true);
    expect(halfFailProbe.ready).toBe(false);

    // 4. runBootstrapCycle con istanza RuntimeBackend esplicita + geniex-native empty models + tools con backend object
    const explicitBackend = createRuntimeBackend({
      kind: "geniex-native",
      workspaceDir: "/virtual/repo",
      deps: {
        exec: async () => okExec(GENIEX_VERSION_OUTPUT),
        fetch: async (url) =>
          url.endsWith("/v1/models")
            ? fakeResponse(200, { object: "list", data: [] })
            : fakeResponse(200, { status: "ok" }),
        exists: async () => true,
        readFile: async () => "",
        sleep: async () => {},
        now: () => 0,
      },
    });
    const emptyCatalogCycle = await runBootstrapCycle({
      backend: explicitBackend,
      workspaceDir: "/virtual/repo",
      runtimeDir: "/virtual/bin",
      geniexDir: "/virtual/genie",
      geniexExe: "/virtual/genie/geniex.exe",
      serverExe: "/virtual/bin/llama-server.exe",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      deps: {
        exec: async () => okExec(GENIEX_VERSION_OUTPUT),
        fetch: async (url) =>
          url.endsWith("/v1/models")
            ? fakeResponse(200, { object: "list", data: [] })
            : fakeResponse(200, { status: "ok" }),
        exists: async () => false,
        readFile: async () => "",
        writeFile: async () => {},
        sleep: async () => {},
        now: () => 0,
      },
    });
    expect(emptyCatalogCycle.backend).toBe("geniex-native");
    expect(emptyCatalogCycle.catalog.totalModels).toBe(0);

    // ignoreCatalogErrors: false su geniex-native propaga errori syncRemoteCatalog
    await expect(
      runBootstrapCycle({
        backend: explicitBackend,
        workspaceDir: "/virtual/repo",
        runtimeDir: "/virtual/bin",
        geniexDir: "/virtual/genie",
        geniexExe: "/virtual/genie/geniex.exe",
        serverExe: "/virtual/bin/llama-server.exe",
        modelsDir: "/virtual/models",
        iniPath: "/virtual/repo/hexagon-models.ini",
        ignoreCatalogErrors: false,
        deps: {
          exec: async () => okExec(GENIEX_VERSION_OUTPUT),
          fetch: async (url) =>
            url.endsWith("/v1/models")
              ? fakeResponse(200, { object: "list", data: [{ id: "m-err" }] })
              : fakeResponse(200, { status: "ok" }),
          exists: async () => false,
          readFile: async () => "",
          writeFile: async () => {
            throw new Error("write denied");
          },
          sleep: async () => {},
          now: () => 0,
        },
      }),
    ).rejects.toThrow(/write denied/);

    // tools con oggetto RuntimeBackend diretto (copre ramo deps.backend === "object")
    const objTools = createHexagonTools({
      backend: explicitBackend,
      fetch: async () => fakeResponse(200, { status: "ok", object: "list", data: [] }),
      exec: async () => okExec(GENIEX_VERSION_OUTPUT),
      readFile: async () => "",
      exists: async () => true,
      workspaceDir: "/virtual/repo",
    });
    const objStatus = JSON.parse(await objTools.hexagon_status.execute({}, undefined as never));
    expect(objStatus.backend).toBe("geniex-native");

    // 5. buildHexagonProvider con registry incompatible su geniex-native e certified con device/context
    const customProv = buildHexagonProvider(undefined, {
      backend: "geniex-native",
      includeTestedDefaults: false,
      liveModels: ["cert-gx", "bad-gx", ""],
      registry: {
        "cert-gx": {
          modelId: "cert-gx",
          status: "certified",
          device: "HTP0",
          contextWindow: 131_072,
          timestamp: "2026-11-28T00:00:00Z",
        },
        "bad-gx": {
          modelId: "bad-gx",
          status: "incompatible",
          device: "HTP0",
          contextWindow: 32_768,
          timestamp: "2026-11-28T00:00:00Z",
        },
      },
    });
    expect(customProv.models["cert-gx"]).toEqual({
      name: "cert-gx (HTP0)",
      limit: { context: 131_072, output: 16_384 },
    });
    expect(customProv.models["bad-gx"]).toBeUndefined();
  });

  it("pickScopedBackendOverrides e bootstrapRuntime impediscono il leak di binPath/backend/orchestrator/llamaSwapExe globali o default in kilo.json", async () => {
    expect(
      pickScopedBackendOverrides(
        {
          configuredBackend: "llamacpp-native",
          configuredBinPath: "C:/global-llama",
          configuredOrchestrator: "llama-swap",
          configuredLlamaSwapExe: "C:/global-tools/llama-swap.exe",
          backendSource: "global",
          binPathSource: "global",
          orchestratorSource: "global",
          llamaSwapExeSource: "env",
        },
        "workspace",
      ),
    ).toEqual({
      backend: undefined,
      binPath: undefined,
      orchestrator: undefined,
      llamaSwapExe: undefined,
    });

    expect(
      pickScopedBackendOverrides(
        {
          configuredBackend: "llamacpp-native",
          configuredBinPath: "C:/ws-llama",
          configuredOrchestrator: "llama-swap",
          configuredLlamaSwapExe: "C:/ws-tools/llama-swap.exe",
          backendSource: "workspace",
          binPathSource: "workspace",
          orchestratorSource: "workspace",
          llamaSwapExeSource: "workspace",
        },
        "global",
      ),
    ).toEqual({
      backend: undefined,
      binPath: undefined,
      orchestrator: undefined,
      llamaSwapExe: undefined,
    });

    expect(
      pickScopedBackendOverrides(
        {
          configuredBackend: "geniex-native",
          configuredBinPath: "C:/opt-llama",
          configuredOrchestrator: "llama-swap",
          configuredLlamaSwapExe: "C:/opt-tools/llama-swap.exe",
          backendSource: "option",
          binPathSource: "option",
          orchestratorSource: "option",
          llamaSwapExeSource: "option",
        },
        "workspace",
      ),
    ).toEqual({
      backend: "geniex-native",
      binPath: "C:/opt-llama",
      orchestrator: "llama-swap",
      llamaSwapExe: "C:/opt-tools/llama-swap.exe",
    });

    // bootstrapRuntime con config globale e nuovi modelli non deve copiare binPath/backend/orchestrator/llamaSwapExe nel kilo.json del workspace
    const files = memoryFiles({
      "/virtual/repo/kilo.json": JSON.stringify({
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:18803/v1", apiKey: "local" },
            models: {},
          },
        },
        model: "hexagon/Model-Dense-9B-Q4_0",
        small_model: "hexagon/Model-Small-2B-Q4_K_M",
      }),
      "/virtual/cfg/kilo.jsonc": JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://127.0.0.1:18803/v1",
              backend: "geniex-graft",
              binPath: "C:/Users/leak-user/llama-cpp/llama-bin-win-cpu-arm64",
              orchestrator: "llama-swap",
              llamaSwapExe: "C:/Users/leak-user/tools/llama-swap.exe",
            },
          },
        },
      }),
      "/virtual/repo/hexagon-models.ini":
        "[Model-Dense-9B-Q4_0]\nmodel = /virtual/models/Model-Dense-9B-Q4_0.gguf\ndevice = HTP0\nctx-size = 65536\n",
      "/virtual/models/Model-Dense-9B-Q4_0.gguf": "GGUF",
      "/virtual/models/NewModel-2B.gguf": "GGUF",
    });

    const { fn: exec } = recordingExec((call) =>
      call.command.endsWith("geniex.exe") ? okExec(GENIEX_VERSION_OUTPUT) : okExec(LLAMA_VERSION_OUTPUT),
    );
    const { fn: fetch } = recordingFetch((call) => routerResponse(call.url));

    await bootstrapRuntime({
      workspaceDir: "/virtual/repo",
      modelsDir: "/virtual/models",
      iniPath: "/virtual/repo/hexagon-models.ini",
      configDir: "/virtual/cfg",
      registryPath: "/virtual/reg.json",
      env: {},
      mkdir: async () => {},
      deps: {
        exec,
        fetch,
        exists: async (p) => {
          const norm = p.replace(/\\/g, "/");
          if (norm.endsWith("geniex.exe") || norm.includes("llama-bin-win-cpu-arm64")) return true;
          return files.exists(p);
        },
        readFile: files.readFile,
        writeFile: files.writeFile,
        listDir: async (d) =>
          d.includes("models") ? ["Model-Dense-9B-Q4_0.gguf", "NewModel-2B.gguf"] : ALL_RUNTIME_FILES,
        sleep: async () => {},
        now: () => 0,
      },
    });

    const updatedWs = JSON.parse(files.map.get("/virtual/repo/kilo.json")!);
    expect(updatedWs.provider.hexagon.options.binPath).toBeUndefined();
    expect(updatedWs.provider.hexagon.options.backend).toBeUndefined();
    expect(updatedWs.provider.hexagon.options.orchestrator).toBeUndefined();
    expect(updatedWs.provider.hexagon.options.llamaSwapExe).toBeUndefined();

    // hexagon_setup isolato per scope: workspace non eredita valori globali e globale non eredita valori workspace
    const scopedFiles = memoryFiles({
      "/virtual/ws-iso/kilo.json": JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://127.0.0.1:18803/v1",
              backend: "llamacpp-native",
              binPath: "C:/ws-only-bin",
              orchestrator: "llama-swap",
              llamaSwapExe: "C:/ws-only/llama-swap.exe",
            },
          },
        },
      }),
      "/virtual/cfg-iso/kilo.jsonc": JSON.stringify({
        provider: {
          hexagon: {
            options: {
              baseURL: "http://127.0.0.1:18803/v1",
            },
          },
        },
      }),
    });
    const toolsIso = createHexagonTools({
      fetch,
      exec,
      readFile: scopedFiles.readFile,
      writeFile: scopedFiles.writeFile,
      exists: scopedFiles.exists,
      mkdir: async () => {},
      workspaceDir: "/virtual/ws-iso",
      configDir: "/virtual/cfg-iso",
      iniPath: "/virtual/missing.ini",
      registryPath: "/virtual/missing-reg.json",
    });
    await toolsIso.hexagon_setup.execute({ workspace: false }, undefined as never);
    const updatedGlobalIso = JSON.parse(scopedFiles.map.get("/virtual/cfg-iso/kilo.jsonc")!);
    expect(updatedGlobalIso.provider.hexagon.options.binPath).toBeUndefined();
    expect(updatedGlobalIso.provider.hexagon.options.backend).toBeUndefined();
    expect(updatedGlobalIso.provider.hexagon.options.orchestrator).toBeUndefined();
    expect(updatedGlobalIso.provider.hexagon.options.llamaSwapExe).toBeUndefined();
  });

  it("runBootstrapCycle rispetta HEXAGON_BIN_PATH e binPath da kilo.json senza options.binPath esplicito e aggiorna serverExe", async () => {
    const modelsDir = "/virtual/models";
    const iniPath = "/virtual/repo/hexagon-models.ini";
    const defaultRuntime = "/default/runtime";
    const envBinPath = "D:/env-llama-bin";
    const wsBinPath = "E:/ws-llama-bin";

    const runWith = async (opts: {
      kiloBinPath?: string;
      env?: NodeJS.ProcessEnv;
      serverExe: string;
    }) => {
      const files = memoryFiles({
        [iniPath]: "[m1]\nmodel = /virtual/models/m1.gguf\ndevice = HTP0\n",
        ...(opts.kiloBinPath
          ? {
              "/virtual/repo/kilo.json": JSON.stringify({
                provider: {
                  hexagon: {
                    options: {
                      baseURL: "http://127.0.0.1:18803/v1",
                      backend: "llamacpp-native",
                      binPath: opts.kiloBinPath,
                    },
                  },
                },
              }),
            }
          : {}),
      });
      let serverDown = true;
      const { fn: spawnBase, calls: spawnCalls } = recordingSpawn(8801);
      const spawn: SpawnFn = (cmd, args, spawnOpts) => {
        serverDown = false;
        return spawnBase(cmd, args, spawnOpts);
      };
      const { fn: exec } = recordingExec((call) => {
        if (call.args.includes("--version")) return okExec("version: 12100 (abc123)\n");
        if (call.args.includes("--list-devices")) return okExec("HTP0\n");
        return okExec("");
      });
      const { fn: fetch } = recordingFetch((call) => {
        if (serverDown) throw new Error("ECONNREFUSED");
        return routerResponse(call.url);
      });

      const cycle = await runBootstrapCycle({
        backend: "llamacpp-native",
        workspaceDir: "/virtual/repo",
        runtimeDir: defaultRuntime,
        geniexDir: "/virtual/genie",
        geniexExe: "/virtual/genie/geniex.exe",
        serverExe: opts.serverExe,
        modelsDir,
        iniPath,
        configDir: "/virtual/missing-cfg",
        env: opts.env ?? {},
        deps: {
          exec,
          fetch,
          spawn,
          exists: async (p) => {
            const norm = p.replace(/\\/g, "/");
            if (norm.startsWith(envBinPath) || norm.startsWith(wsBinPath) || norm.startsWith(defaultRuntime)) {
              return true;
            }
            return files.exists(p);
          },
          readFile: files.readFile,
          writeFile: files.writeFile,
          sleep: async () => {},
          now: () => 0,
        },
      });
      return { cycle, spawnCalls };
    };

    // 1. HEXAGON_BIN_PATH senza options.binPath -> ricalcola serverExe preservando basename
    const envRun = await runWith({
      env: { HEXAGON_BIN_PATH: envBinPath },
      serverExe: `${defaultRuntime}/llama-server.exe`,
    });
    expect(envRun.cycle.server.started).toBe(true);
    expect(envRun.spawnCalls).toHaveLength(1);
    expect(envRun.spawnCalls[0].command.replace(/\\/g, "/")).toBe(`${envBinPath}/llama-server.exe`);
    expect(envRun.spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe(envBinPath);

    // 2. binPath da kilo.json senza options.binPath -> preserva basename custom di serverExe
    const wsRun = await runWith({
      kiloBinPath: wsBinPath,
      serverExe: `${defaultRuntime}/custom-llama-server`,
    });
    expect(wsRun.cycle.server.started).toBe(true);
    expect(wsRun.spawnCalls).toHaveLength(1);
    expect(wsRun.spawnCalls[0].command.replace(/\\/g, "/")).toBe(`${wsBinPath}/custom-llama-server`);
    expect(wsRun.spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe(wsBinPath);

    // 3. Nessun binPath configurato -> preserva runtimeDir e serverExe custom dei test
    const fallbackRun = await runWith({
      serverExe: `${defaultRuntime}/custom-llama-server`,
    });
    expect(fallbackRun.spawnCalls[0].command.replace(/\\/g, "/")).toBe(`${defaultRuntime}/custom-llama-server`);
    expect(fallbackRun.spawnCalls[0].options?.env?.ADSP_LIBRARY_PATH).toBe(defaultRuntime);
  });
});
