import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildHexagonProvider,
  calculateOutputLimit,
  DEFAULT_MODEL_ID,
  installProviderConfig,
  isDefaultBinPath,
  resolveGlobalConfigPath,
  resolvePluginSpecifier,
  RESOLVED_PLUGIN_DIR,
  stripJsonComments,
} from "../src/config.js";
import { defaultPaths } from "../src/process.js";

function createMemoryFs(initial: Record<string, string> = {}) {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  for (const [k, v] of Object.entries(initial)) {
    files.set(k, v);
    dirs.add(dirname(k));
  }
  const mkdirCalls: string[] = [];
  const readFile = vi.fn(async (path: string) => {
    const content = files.get(path);
    if (content !== undefined) return content;
    const err = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  });
  const writeFile = vi.fn(async (path: string, content: string) => {
    files.set(path, content);
    dirs.add(dirname(path));
  });
  const exists = vi.fn(async (path: string) => files.has(path) || dirs.has(path));
  const mkdir = vi.fn(async (path: string) => {
    mkdirCalls.push(path);
    dirs.add(path);
  });
  return { files, dirs, mkdirCalls, readFile, writeFile, exists, mkdir };
}

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("config.ts — Calcolo limiti e parsing", () => {
  it("calculateOutputLimit: formula per contesti lunghi e corti", () => {
    expect(calculateOutputLimit(65_536)).toBe(16_384);
    expect(calculateOutputLimit(131_072)).toBe(16_384);
    expect(calculateOutputLimit(16_384)).toBe(4_096);
    expect(calculateOutputLimit(4_096)).toBe(2_048);
    expect(calculateOutputLimit(1_024)).toBe(1_024);
  });

  it("stripJsonComments: rimuove commenti a riga singola e multiriga", () => {
    const raw = `{\n  // commento riga\n  "key": "val" /* commento inline */\n}`;
    const cleaned = stripJsonComments(raw);
    expect(cleaned).not.toContain("// commento riga");
    expect(cleaned).not.toContain("/* commento inline */");
    expect(JSON.parse(cleaned)).toEqual({ key: "val" });
  });

  it("stripJsonComments: preserva URL con // e /* */ dentro stringhe e gestisce escape", () => {
    const raw = [
      "{",
      '  "$schema": "https://app.kilo.ai/config.json", // schema URL',
      '  "baseURL": "http://127.0.0.1:18803/v1",',
      '  "blockInside": "/* non e un commento */",',
      '  "escapedQuote": "a\\\\\\"//ancora-stringa",',
      '  "escapedBackslash": "fine\\\\" // commento dopo backslash escapato',
      "}",
      "// commento finale senza newline",
    ].join("\r\n");
    const cleaned = stripJsonComments(raw);
    const parsed = JSON.parse(cleaned);
    expect(parsed.$schema).toBe("https://app.kilo.ai/config.json");
    expect(parsed.baseURL).toBe("http://127.0.0.1:18803/v1");
    expect(parsed.blockInside).toBe("/* non e un commento */");
    expect(parsed.escapedQuote).toBe('a\\"//ancora-stringa');
    expect(parsed.escapedBackslash).toBe("fine\\");
    expect(cleaned).toContain("\r\n");
  });

  it("stripJsonComments: gestisce slash isolati e commenti /* non chiusi a EOF", () => {
    expect(stripJsonComments('{"a": 1}/')).toBe('{"a": 1}/');
    expect(stripJsonComments('{"a": 1}/* non chiuso')).toBe('{"a": 1}');
  });

  it("resolveGlobalConfigPath: default sotto .config/kilo e fallback kilo.json", () => {
    const custom = resolveGlobalConfigPath("C:/custom/kilo", () => false);
    expect(custom).toBe(join("C:/custom/kilo", "kilo.jsonc"));

    const existingJson = resolveGlobalConfigPath(
      "C:/custom/kilo",
      (p) => p.endsWith("kilo.json"),
    );
    expect(existingJson).toBe(join("C:/custom/kilo", "kilo.json"));

    const def = resolveGlobalConfigPath(undefined, () => false);
    expect(def).toContain(join(".config", "kilo", "kilo.jsonc"));
  });

  it("resolvePluginSpecifier: supporta override, workspace locale e fallback", () => {
    expect(resolvePluginSpecifier({ pluginSpecifier: "custom-spec" })).toBe("custom-spec");
    expect(
      resolvePluginSpecifier({
        workspaceDir: "/ws",
        exists: (p) => p.endsWith("hexagon-runtime"),
      }),
    ).toBe("./plugins/hexagon-runtime");
    expect(resolvePluginSpecifier({ workspaceDir: "/ws", exists: () => false })).toBe(
      RESOLVED_PLUGIN_DIR,
    );
  });
});

describe("buildHexagonProvider", () => {
  it("costruisce la configurazione provider con host e porta personalizzati", () => {
    const provider = buildHexagonProvider(undefined, { host: "127.0.0.2", port: 19999 });
    expect(provider.name).toBe("Hexagon Local Runtime");
    expect(provider.npm).toBe("@ai-sdk/openai-compatible");
    expect(provider.options.baseURL).toBe("http://127.0.0.2:19999/v1");
    expect(provider.models).toEqual({});

    const hostOnly = buildHexagonProvider(undefined, { host: "127.0.0.3" });
    expect(hostOnly.options.baseURL).toBe("http://127.0.0.3:18803/v1");

    const portOnly = buildHexagonProvider(undefined, { port: 20000 });
    expect(portOnly.options.baseURL).toBe("http://127.0.0.1:20000/v1");

    const withLive = buildHexagonProvider(undefined, {
      liveModels: ["Model-Dense-9B-Q4_0", "live-extra-model", "incompat-live", ""],
      registry: {
        "incompat-live": {
          modelId: "incompat-live",
          status: "incompatible",
          device: "HTP0",
          contextWindow: 16_384,
          timestamp: "2026-11-25T00:00:00Z",
        },
      },
    });
    expect(withLive.models["live-extra-model"]).toEqual({
      name: "live-extra-model (HTP0)",
      limit: { context: 65_536, output: 16_384 },
    });
    expect(withLive.models["incompat-live"]).toBeUndefined();
  });
});

describe("installProviderConfig", () => {
  it("scrive nuova configurazione globale se il file non esiste (senza backup)", async () => {
    const fs = createMemoryFs();

    const res = await installProviderConfig({
      configDir: "/virtual-config/kilo",
      iniPath: "/virtual-config/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    expect(res.backupPath).toBeUndefined();
    expect(res.modelCount).toBe(0);
    expect(fs.mkdirCalls).toContain(join("/virtual-config/kilo"));
    const written = fs.files.get(res.targetPath);
    expect(written).toBeDefined();
    const parsed = JSON.parse(written!);
    expect(parsed.provider.hexagon).toBeDefined();
    expect(parsed.model).toBe(`hexagon/${DEFAULT_MODEL_ID}`);
    expect(parsed.small_model).toBe(`hexagon/${DEFAULT_MODEL_ID}`);
  });

  it("fa il merge di JSONC con URL e crea backup timestamped preservando il contenuto originale", async () => {
    const target = join("/virtual-config/kilo", "kilo.jsonc");
    const originalRaw = `{
  // configurazione utente con URL
  "$schema": "https://app.kilo.ai/config.json",
  "provider": {
    "anthropic": { "name": "Anthropic", "npm": "@ai-sdk/anthropic" }
  },
  "model": "anthropic/claude-3-opus"
}`;
    const fs = createMemoryFs({ [target]: originalRaw });
    const fixedNow = new Date(2026, 10, 25, 16, 5, 9).getTime();

    const res = await installProviderConfig({
      configDir: "/virtual-config/kilo",
      iniPath: "/virtual-config/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
      now: () => fixedNow,
    });

    expect(res.updated).toBe(true);
    expect(res.backupPath).toBe(`${target}.bak-20261125-160509`);
    expect(fs.files.get(res.backupPath!)).toBe(originalRaw);

    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.$schema).toBe("https://app.kilo.ai/config.json");
    expect(parsed.provider.anthropic).toBeDefined();
    expect(parsed.provider.hexagon).toBeDefined();
    expect(parsed.model).toBe("anthropic/claude-3-opus");
  });

  it("disambigua il nome backup in caso di collisione nello stesso secondo", async () => {
    const target = join("/virtual-config/kilo", "kilo.jsonc");
    const fixedNow = new Date(2026, 10, 25, 16, 5, 9).getTime();
    const firstBackup = `${target}.bak-20261125-160509`;
    const fs = createMemoryFs({
      [target]: JSON.stringify({ model: "anthropic/claude" }),
      [firstBackup]: "vecchio-backup",
    });

    const res = await installProviderConfig({
      configDir: "/virtual-config/kilo",
      iniPath: "/virtual-config/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
      now: () => fixedNow,
    });

    expect(res.backupPath).toBe(`${target}.bak-20261125-160509-1`);
    expect(fs.files.get(firstBackup)).toBe("vecchio-backup");
    expect(fs.files.get(res.backupPath!)).toBe(JSON.stringify({ model: "anthropic/claude" }));
  });

  it("non duplica il plugin se già presente in kilo.json", async () => {
    const target = join("/virtual-config/kilo", "kilo.json");
    const fs = createMemoryFs({
      [target]: JSON.stringify({
        plugin: [RESOLVED_PLUGIN_DIR],
      }),
    });

    const res = await installProviderConfig({
      configDir: "/virtual-config/kilo",
      iniPath: "/virtual-config/missing.ini",
      mainModel: "solo-modello",
      smallModel: "solo-modello",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    expect(res.targetPath).toBe(target);
    expect(res.backupPath).toMatch(/kilo\.json\.bak-\d{8}-\d{6}$/);
    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.plugin).toEqual([RESOLVED_PLUGIN_DIR]);
    expect(parsed.model).toBe("hexagon/solo-modello");
    expect(parsed.small_model).toBe("hexagon/solo-modello");
  });

  it("migra @hexagon/kilo-plugin non risolvibile al percorso effettivo", async () => {
    const target = join("/virtual-config/kilo", "kilo.json");
    const fs = createMemoryFs({
      [target]: JSON.stringify({
        plugin: ["@hexagon/kilo-plugin", "altro-plugin"],
      }),
    });

    const res = await installProviderConfig({
      configDir: "/virtual-config/kilo",
      iniPath: "/virtual-config/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.plugin).toEqual([RESOLVED_PLUGIN_DIR, "altro-plugin"]);
  });

  it("usa percorso relativo se plugins/hexagon-runtime esiste nel workspace", async () => {
    const fs = createMemoryFs();
    const ws = "/virtual-ws";
    fs.dirs.add(join(ws, "plugins", "hexagon-runtime"));

    const res = await installProviderConfig({
      workspaceDir: ws,
      iniPath: "/virtual-ws/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.plugin).toContain("./plugins/hexagon-runtime");
  });

  it("scrive kilo.json locale se workspaceDir e' specificato", async () => {
    const fs = createMemoryFs();

    const res = await installProviderConfig({
      workspaceDir: "/virtual-project",
      iniPath: "/virtual-project/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.targetPath).toBe(join("/virtual-project", "kilo.json"));
    expect(res.updated).toBe(true);
  });

  it("supporta host e porta personalizzati, e modelli custom", async () => {
    const fs = createMemoryFs();

    const res = await installProviderConfig({
      workspaceDir: "/virtual-custom",
      iniPath: "/virtual-custom/missing.ini",
      host: "192.168.1.50",
      port: 18888,
      mainModel: "Model-Custom-24B-Q4_K_M",
      smallModel: "Model-Small-2B-Q4_K_M",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.provider.hexagon.options.baseURL).toBe("http://192.168.1.50:18888/v1");
    expect(parsed.model).toBe("hexagon/Model-Custom-24B-Q4_K_M");
    expect(parsed.small_model).toBe("hexagon/Model-Small-2B-Q4_K_M");

    const hostOnly = await installProviderConfig({
      workspaceDir: "/virtual-host-only",
      iniPath: "/virtual-host-only/missing.ini",
      host: "127.0.0.9",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(JSON.parse(fs.files.get(hostOnly.targetPath)!).provider.hexagon.options.baseURL).toBe(
      "http://127.0.0.9:18803/v1",
    );

    const portOnly = await installProviderConfig({
      workspaceDir: "/virtual-port-only",
      iniPath: "/virtual-port-only/missing.ini",
      port: 19991,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(JSON.parse(fs.files.get(portOnly.targetPath)!).provider.hexagon.options.baseURL).toBe(
      "http://127.0.0.1:19991/v1",
    );
  });

  it("rifiuta la sovrascrittura su JSON non parsabile lasciando intatto il file", async () => {
    const target = join("/virtual-corrupt/kilo", "kilo.jsonc");
    const corrupt = "{ json corrotto non parsabile";
    const fs = createMemoryFs({ [target]: corrupt });

    await expect(
      installProviderConfig({
        configDir: "/virtual-corrupt/kilo",
        iniPath: "/virtual-corrupt/missing.ini",
        readFile: fs.readFile,
        writeFile: fs.writeFile,
        exists: fs.exists,
        mkdir: fs.mkdir,
      }),
    ).rejects.toThrow(/non parsabile.*file lasciato intatto/);

    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.files.get(target)).toBe(corrupt);
    expect(fs.files.size).toBe(1);
  });

  it("rifiuta JSON valido ma non oggetto (array/primitivo) lasciando intatto il file", async () => {
    const target = join("/virtual-nonobj/kilo", "kilo.jsonc");
    const fs = createMemoryFs({ [target]: '["non-un-oggetto"]' });

    await expect(
      installProviderConfig({
        configDir: "/virtual-nonobj/kilo",
        iniPath: "/virtual-nonobj/missing.ini",
        readFile: fs.readFile,
        writeFile: fs.writeFile,
        exists: fs.exists,
        mkdir: fs.mkdir,
      }),
    ).rejects.toThrow(/atteso oggetto JSON.*file lasciato intatto/);

    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.files.get(target)).toBe('["non-un-oggetto"]');
  });

  it("supporta BOM UTF-8 nel target esistente", async () => {
    const target = join("/virtual-bom/kilo", "kilo.jsonc");
    const fs = createMemoryFs({
      [target]: `\uFEFF{"model": "hexagon/custom"}`,
    });

    const res = await installProviderConfig({
      configDir: "/virtual-bom/kilo",
      iniPath: "/virtual-bom/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(true);
    expect(JSON.parse(fs.files.get(target)!).model).toBe("hexagon/custom");
  });

  it("e' idempotente se il contenuto di kilo.json e' gia' identico (nessun backup o scrittura)", async () => {
    const fs = createMemoryFs();
    const first = await installProviderConfig({
      workspaceDir: "/virtual-idem",
      iniPath: "/virtual-idem/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(first.updated).toBe(true);
    fs.writeFile.mockClear();

    const second = await installProviderConfig({
      workspaceDir: "/virtual-idem",
      iniPath: "/virtual-idem/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(second.updated).toBe(false);
    expect(second.backupPath).toBeUndefined();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  it("funziona su filesystem reale isolato con mkdtempSync (creazione dir, backup e rifiuto)", async () => {
    const tempRoot = makeTempDir("hexagon-config-");
    const nestedDir = join(tempRoot, "nested", "kilo");
    const iniPath = join(tempRoot, "hexagon-models.ini");
    writeFileSync(
      iniPath,
      "[Model-Dense-9B-Q4_0]\nmodel = m.gguf\ndevice = HTP0\nctx-size = 65536\n",
      "utf-8",
    );

    // 1. Prima creazione in directory non ancora esistente (testa mkdirSync reale)
    const first = await installProviderConfig({
      configDir: nestedDir,
      iniPath,
    });
    expect(first.updated).toBe(true);
    expect(first.backupPath).toBeUndefined();
    expect(existsSync(first.targetPath)).toBe(true);

    // 2. Aggiornamento successivo crea backup timestamped
    const rawWithComment = `{\n  // commento\n  "$schema": "https://app.kilo.ai/config.json",\n  "model": "hexagon/custom"\n}\n`;
    writeFileSync(first.targetPath, rawWithComment, "utf-8");

    const second = await installProviderConfig({
      configDir: nestedDir,
      iniPath,
      now: () => new Date(2026, 10, 25, 12, 0, 0).getTime(),
    });
    expect(second.backupPath).toBe(`${first.targetPath}.bak-20261125-120000`);
    expect(readFileSync(second.backupPath!, "utf-8")).toBe(rawWithComment);
    expect(JSON.parse(readFileSync(second.targetPath, "utf-8")).model).toBe("hexagon/custom");

    // 3. File corrotto sul disco reale: rifiuto senza toccare il file
    const corruptDir = join(tempRoot, "corrupt");
    mkdirSync(corruptDir, { recursive: true });
    const corruptTarget = join(corruptDir, "kilo.json");
    writeFileSync(corruptTarget, "{ broken", "utf-8");

    await expect(
      installProviderConfig({ configDir: corruptDir, iniPath }),
    ).rejects.toThrow(/non parsabile/);
    expect(readFileSync(corruptTarget, "utf-8")).toBe("{ broken");
  });

  it("installProviderConfig propaga CERTIFIED e esclude INCOMPATIBLE da models-registry.json", async () => {
    const regPath = "/virtual-reg/models-registry.json";
    const iniPath = "/virtual-reg/hexagon-models.ini";
    const fs = createMemoryFs({
      [iniPath]:
        "[Model-Dense-9B-Q4_0]\nmodel = m1.gguf\ndevice = HTP0\nctx-size = 65536\n[bad-model]\nmodel = bad.gguf\ndevice = HTP0\nctx-size = 32768\n",
      [regPath]: JSON.stringify({
        "bad-model": {
          modelId: "bad-model",
          status: "incompatible",
          device: "HTP0",
          contextWindow: 16384,
          error: "Crash 0x200",
          timestamp: "2026-11-25T00:00:00Z",
        },
        "cert-new": {
          modelId: "cert-new",
          status: "certified",
          device: "HTP0,GPUOpenCL",
          contextWindow: 131072,
          timestamp: "2026-11-25T00:00:00Z",
        },
      }),
    });

    const res = await installProviderConfig({
      configDir: "/virtual-reg/kilo",
      iniPath,
      registryPath: regPath,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    const parsed = JSON.parse(fs.files.get(res.targetPath)!);
    expect(parsed.provider.hexagon.models["bad-model"]).toBeUndefined();
    expect(parsed.provider.hexagon.models["cert-new"]).toEqual({
      name: "cert-new (HTP0,GPUOpenCL)",
      limit: { context: 131072, output: 16384 },
    });
  });

  it("selectBestModels e installProviderConfig auto-scoprono dalla cache senza default statici", async () => {
    const { selectBestModels } = await import("../src/config.js");

    expect(selectBestModels([])).toEqual({
      mainModel: "default",
      smallModel: "default",
    });

    const ranked = selectBestModels([
      { id: "Model-Tiny-0.8B-Q4_0", sizeGb: 0.56, device: "HTP0", status: "certified", genTokPerSec: 90 },
      { id: "Model-Compact-4B-Q4_K_M", sizeGb: 2.5, device: "HTP0", status: "untested" },
      { id: "Model-Dense-27B-Q4_0", sizeGb: 15.8, device: "HTP0,GPUOpenCL", status: "certified", genTokPerSec: 22 },
    ]);
    expect(ranked.mainModel).toBe("Model-Dense-27B-Q4_0");
    expect(ranked.smallModel).toBe("Model-Tiny-0.8B-Q4_0");

    const rankedWith2B = selectBestModels([
      { id: "Model-Tiny-0.8B-Q4_0", sizeGb: 0.56, device: "HTP0", status: "untested" },
      { id: "Model-Compact-4B-Q4_K_M", sizeGb: 2.5, device: "HTP0", status: "certified", genTokPerSec: 35 },
      { id: "Model-Dense-27B-Q4_0", sizeGb: 15.8, device: "HTP0,GPUOpenCL", status: "certified", genTokPerSec: 22 },
    ]);
    expect(rankedWith2B.smallModel).toBe("Model-Compact-4B-Q4_K_M");

    const target = join("/virtual-autodisc", "kilo.json");
    const fs = createMemoryFs({
      [target]: JSON.stringify({
        model: "hexagon/default",
        small_model: "hexagon/default",
        agent: { explore: { model: "hexagon/default" } },
      }),
    });

    const res = await installProviderConfig({
      workspaceDir: "/virtual-autodisc",
      iniPath: "/virtual-autodisc/missing.ini",
      discoveredModels: [
        {
          id: "sample-dense-8b-Q4_0",
          fileName: "sample-dense-8b-Q4_0.gguf",
          filePath: "/cache/sample-dense-8b-Q4_0.gguf",
          sizeGb: 5.0,
          status: "untested",
          device: "HTP0",
          contextWindow: 65_536,
          strategy: "Dense",
        },
        {
          id: "Model-Tiny-0.8B-Q4_0",
          fileName: "Model-Tiny-0.8B-Q4_0.gguf",
          filePath: "/cache/Model-Tiny-0.8B-Q4_0.gguf",
          sizeGb: 0.6,
          status: "certified",
          device: "HTP0",
          contextWindow: 65_536,
          strategy: "Dense compatto",
        },
      ],
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.mainModel).toBe("sample-dense-8b-Q4_0");
    expect(res.smallModel).toBe("Model-Tiny-0.8B-Q4_0");
    const parsed = JSON.parse(fs.files.get(target)!);
    expect(parsed.model).toBe("hexagon/sample-dense-8b-Q4_0");
    expect(parsed.small_model).toBe("hexagon/Model-Tiny-0.8B-Q4_0");
    expect(parsed.agent.explore.model).toBe("hexagon/Model-Tiny-0.8B-Q4_0");
    expect(parsed.agent.ask.model).toBe("hexagon/Model-Tiny-0.8B-Q4_0");

    // Copre edge case ranking selectBestModels (MoE HTP0, >24GB, 2-4GB, tag 0b/assente, tie-break, liveModels)
    const complexRanked = selectBestModels([
      { id: "model-no-size", status: "untested" },
      { id: "model-0b", sizeGb: undefined, status: "untested" },
      { id: "moe-20b-htp", sizeGb: 12.0, device: "HTP0", isMoE: true, status: "untested", genTokPerSec: 8 },
      { id: "giant-60b", sizeGb: 34.0, device: "HTP0,GPUOpenCL", status: "untested" },
      { id: "tiny-alpha", sizeGb: 2.5, status: "untested" },
      { id: "tiny-beta", sizeGb: 2.6, status: "untested" },
      { id: "bad-incompat", sizeGb: 9.0, status: "incompatible" },
    ]);
    expect(complexRanked.mainModel).toBe("moe-20b-htp");
    expect(complexRanked.smallModel).toBe("tiny-alpha");

    // Tie-breaking deterministico con uguale score e size vicina + liveModels
    const tieRanked = selectBestModels([
      { id: "zeta-model", sizeGb: 8.0, device: "GPUOpenCL", status: "untested" },
      { id: "alpha-model", sizeGb: 8.1, device: "GPUOpenCL", status: "untested" },
    ]);
    expect(tieRanked.mainModel).toBe("alpha-model");

    const fsLive = createMemoryFs();
    const liveRes = await installProviderConfig({
      workspaceDir: "/virtual-live",
      iniPath: "/virtual-live/missing.ini",
      liveModels: ["CustomLive-14B-Q4_0", "incompat-model"],
      registry: {
        "incompat-model": {
          modelId: "incompat-model",
          status: "incompatible",
          device: "HTP0",
          contextWindow: 32_768,
          timestamp: "2026-11-25T00:00:00Z",
        },
      },
      discoveredModels: [
        {
          id: "skip-bad",
          fileName: "skip-bad.gguf",
          filePath: "/cache/skip-bad.gguf",
          sizeGb: 5,
          status: "incompatible",
          device: "HTP0",
          contextWindow: 32_768,
          strategy: "bad",
        },
        {
          id: "CustomLive-14B-Q4_0",
          fileName: "CustomLive-14B-Q4_0.gguf",
          filePath: "/cache/CustomLive-14B-Q4_0.gguf",
          sizeGb: 8.5,
          status: "untested",
          device: "",
          contextWindow: undefined as unknown as number,
          strategy: "hybrid",
        },
      ],
      readFile: fsLive.readFile,
      writeFile: fsLive.writeFile,
      exists: fsLive.exists,
      mkdir: fsLive.mkdir,
    });
    expect(liveRes.mainModel).toBe("CustomLive-14B-Q4_0");
  });

  it("installProviderConfig supporta trailing commas in kilo.jsonc", async () => {
    const fs = createMemoryFs({
      "/virtual-tc/.config/kilo/kilo.jsonc": `{
        // commento
        "model": "hexagon/Model-Dense-9B-Q4_0",
        "small_model": "hexagon/Model-Small-2B-Q4_K_M",
      }`,
      "/virtual-tc/hexagon-models.ini": "[Model-Dense-9B-Q4_0]\nmodel = m.gguf\ndevice = HTP0\nctx-size = 65536\n",
    });
    const res = await installProviderConfig({
      configDir: "/virtual-tc/.config/kilo",
      iniPath: "/virtual-tc/hexagon-models.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(res.updated).toBe(true);
  });

  it("isDefaultBinPath e installProviderConfig omettono o rimuovono il binPath predefinito basato su USERPROFILE", async () => {
    const defBin = defaultPaths().binPath;
    expect(isDefaultBinPath("")).toBe(false);
    expect(isDefaultBinPath(defBin)).toBe(true);
    expect(isDefaultBinPath(`${defBin.replace(/\\/g, "/")}/`)).toBe(true);
    expect(isDefaultBinPath("C:/custom-llama/bin", "C:/Users/demo/llama-cpp/llama-bin-win-cpu-arm64")).toBe(false);

    const wsDir = "/virtual-def-bin";
    const target = join(wsDir, "kilo.json");
    const fs = createMemoryFs({
      [target]: JSON.stringify({
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "http://127.0.0.1:18803/v1",
              apiKey: "local",
              binPath: defBin,
            },
          },
        },
      }),
    });

    await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-def-bin/missing.ini",
      binPath: defBin,
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    const parsed = JSON.parse(fs.files.get(target)!);
    expect(parsed.provider.hexagon.options.binPath).toBeUndefined();

    // Se esiste un binPath non-default esplicito (es. /opt/llama-custom), viene preservato
    await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-def-bin/missing.ini",
      binPath: "C:/custom-llama/bin",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    const parsedCustom = JSON.parse(fs.files.get(target)!);
    expect(parsedCustom.provider.hexagon.options.binPath).toBe("C:/custom-llama/bin");
  });

  it("buildHexagonProvider e installProviderConfig salvano e preservano orchestrator e llamaSwapExe", async () => {
    const prov = buildHexagonProvider(undefined, {
      orchestrator: "llama-swap",
      llamaSwapExe: "C:/tools/llama-swap.exe",
    });
    expect(prov.options.orchestrator).toBe("llama-swap");
    expect(prov.options.llamaSwapExe).toBe("C:/tools/llama-swap.exe");

    const wsDir = "/virtual-orch";
    const target = join(wsDir, "kilo.json");
    const fs = createMemoryFs();

    const first = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-orch/missing.ini",
      orchestrator: "llama-swap",
      llamaSwapExe: "C:/tools/llama-swap.exe",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(first.orchestrator).toBe("llama-swap");
    const written1 = JSON.parse(fs.files.get(target)!);
    expect(written1.provider.hexagon.options.orchestrator).toBe("llama-swap");
    expect(written1.provider.hexagon.options.llamaSwapExe).toBe("C:/tools/llama-swap.exe");

    // Riallineamento senza flag: preserva orchestrator e llamaSwapExe gia' presenti
    const second = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-orch/missing.ini",
      mainModel: "Model-Dense-9B-Q4_0",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(second.orchestrator).toBe("llama-swap");
    const written2 = JSON.parse(fs.files.get(target)!);
    expect(written2.provider.hexagon.options.orchestrator).toBe("llama-swap");
    expect(written2.provider.hexagon.options.llamaSwapExe).toBe("C:/tools/llama-swap.exe");

    // Override esplicito verso llama-server aggiorna l'opzione mantenendo llamaSwapExe se non sovrascritto
    const third = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-orch/missing.ini",
      orchestrator: "llama-server",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    expect(third.orchestrator).toBe("llama-server");
    const written3 = JSON.parse(fs.files.get(target)!);
    expect(written3.provider.hexagon.options.orchestrator).toBe("llama-server");
    expect(written3.provider.hexagon.options.llamaSwapExe).toBe("C:/tools/llama-swap.exe");
  });

  it("installProviderConfig rimuove modelli stantii da INI/registry e aggiorna model rimosso quando discoveredModels e' presente", async () => {
    const wsDir = "/virtual-prune";
    const target = join(wsDir, "kilo.json");
    const iniPath = "/virtual-prune/hexagon-models.ini";
    const regPath = "/virtual-prune/models-registry.json";
    const fs = createMemoryFs({
      [target]: JSON.stringify({
        model: "hexagon/Model-Retired-24B-Q4_K_M",
        small_model: "hexagon/Model-Retired-24B-Q4_K_M",
        agent: {
          explore: { model: "hexagon/Model-Retired-24B-Q4_K_M" },
          ask: { model: "anthropic/keep-external" },
        },
        provider: {
          hexagon: {
            models: {
              "Model-Retired-24B-Q4_K_M": { name: "Model-Retired-24B-Q4_K_M (HTP0)", limit: { context: 131_072, output: 16_384 } },
            },
          },
        },
      }),
      [iniPath]:
        "[Model-Retired-24B-Q4_K_M]\nmodel = retired.gguf\ndevice = HTP0\nctx-size = 131072\n[Active-8B-Q4_0]\nmodel = active.gguf\ndevice = HTP0\nctx-size = 65536\n",
      [regPath]: JSON.stringify({
        "Model-Retired-24B-Q4_K_M": {
          modelId: "Model-Retired-24B-Q4_K_M",
          status: "certified",
          device: "HTP0",
          contextWindow: 131_072,
          timestamp: "2026-12-05T00:00:00Z",
        },
      }),
    });

    const res = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath,
      registryPath: regPath,
      discoveredModels: [
        {
          id: "Active-8B-Q4_0",
          fileName: "Active-8B-Q4_0.gguf",
          filePath: "/cache/Active-8B-Q4_0.gguf",
          sizeGb: 5.0,
          status: "untested",
          device: "HTP0",
          contextWindow: 65_536,
          strategy: "Dense",
        },
      ],
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    const parsed = JSON.parse(fs.files.get(target)!);
    expect(res.modelCount).toBe(1);
    expect(parsed.provider.hexagon.models["Model-Retired-24B-Q4_K_M"]).toBeUndefined();
    expect(parsed.provider.hexagon.models["Active-8B-Q4_0"]).toBeDefined();
    expect(parsed.model).toBe("hexagon/Active-8B-Q4_0");
    expect(parsed.small_model).toBe("hexagon/Active-8B-Q4_0");
    expect(parsed.agent.explore.model).toBe("hexagon/Active-8B-Q4_0");
    expect(parsed.agent.ask.model).toBe("anthropic/keep-external");
  });

  it("preservePortableBaseline evita la scrittura di modelli locali su kilo.json portabile durante sync automatici", async () => {
    const wsDir = "/virtual-portable-keep";
    const target = join(wsDir, "kilo.json");
    const portableRaw = JSON.stringify(
      {
        $schema: "https://app.kilo.ai/config.json",
        plugin: ["./plugins/hexagon-runtime"],
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "http://127.0.0.1:18803/v1", apiKey: "local" },
            models: {},
          },
        },
        model: "hexagon/default",
        small_model: "hexagon/default",
        agent: {
          explore: { model: "hexagon/default" },
          ask: { model: "hexagon/default" },
        },
      },
      null,
      2,
    );
    const fs = createMemoryFs({ [target]: portableRaw });

    const res = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-portable-keep/missing.ini",
      preservePortableBaseline: true,
      discoveredModels: [
        {
          id: "LocalOnly-9B-Q4_0",
          fileName: "LocalOnly-9B-Q4_0.gguf",
          filePath: "/cache/LocalOnly-9B-Q4_0.gguf",
          sizeGb: 5.1,
          status: "certified",
          device: "HTP0",
          contextWindow: 65_536,
          strategy: "Dense",
        },
      ],
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });

    expect(res.updated).toBe(false);
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(fs.files.get(target)).toBe(portableRaw);

    // Anche quando runBootstrapCycle propaga host/port/orchestrator invariati rispetto alla baseline
    const portableWithOrch = JSON.stringify(
      {
        $schema: "https://app.kilo.ai/config.json",
        plugin: ["./plugins/hexagon-runtime"],
        provider: {
          hexagon: {
            name: "Hexagon Local Runtime",
            npm: "@ai-sdk/openai-compatible",
            options: {
              baseURL: "http://127.0.0.1:18803/v1",
              apiKey: "local",
              orchestrator: "llama-server",
            },
            models: {},
          },
        },
        model: "hexagon/default",
        small_model: "hexagon/default",
        agent: {
          explore: { model: "hexagon/default" },
          ask: { model: "hexagon/default" },
        },
      },
      null,
      2,
    );
    const fsUnchanged = createMemoryFs({ [target]: portableWithOrch });
    const resUnchanged = await installProviderConfig({
      workspaceDir: wsDir,
      iniPath: "/virtual-portable-keep/missing.ini",
      preservePortableBaseline: true,
      host: "127.0.0.1",
      port: 18803,
      orchestrator: "llama-server",
      discoveredModels: [
        {
          id: "Model-Local-Only-9B-Q4_0",
          fileName: "Model-Local-Only-9B-Q4_0.gguf",
          filePath: "/cache/Model-Local-Only-9B-Q4_0.gguf",
          sizeGb: 5.1,
          status: "certified",
          device: "HTP0",
          contextWindow: 65_536,
          strategy: "Dense",
        },
      ],
      readFile: fsUnchanged.readFile,
      writeFile: fsUnchanged.writeFile,
      exists: fsUnchanged.exists,
      mkdir: fsUnchanged.mkdir,
    });
    expect(resUnchanged.updated).toBe(false);
    expect(fsUnchanged.writeFile).not.toHaveBeenCalled();
    expect(fsUnchanged.files.get(target)).toBe(portableWithOrch);
  });

  it("scoreSmallCandidate preferisce GPUOpenCL su HTP0 e installProviderConfig propaga timeout 600000 preservando override", async () => {
    const { selectBestModels } = await import("../src/config.js");
    const ranked = selectBestModels([
      { id: "Main-35B-Q4_0", sizeGb: 20.0, device: "HTP0,GPUOpenCL", status: "certified", genTokPerSec: 22 },
      { id: "Small-2B-HTP", sizeGb: 1.5, device: "HTP0", status: "untested" },
      { id: "Small-2B-GPU", sizeGb: 1.5, device: "GPUOpenCL", status: "untested" },
    ]);
    expect(ranked.smallModel).toBe("Small-2B-GPU");

    const fs = createMemoryFs();
    const res = await installProviderConfig({
      configDir: "/virtual-timeout/kilo",
      iniPath: "/virtual-timeout/missing.ini",
      readFile: fs.readFile,
      writeFile: fs.writeFile,
      exists: fs.exists,
      mkdir: fs.mkdir,
    });
    const written = JSON.parse(fs.files.get(res.targetPath)!);
    expect(written.provider.hexagon.options.timeout).toBe(600_000);

    // Un timeout esplicito positivo dell'utente viene preservato ai sync successivi
    written.provider.hexagon.options.timeout = 900_000;
    const fsCustom = createMemoryFs({ [res.targetPath]: JSON.stringify(written) });
    await installProviderConfig({
      configDir: "/virtual-timeout/kilo",
      iniPath: "/virtual-timeout/missing.ini",
      readFile: fsCustom.readFile,
      writeFile: fsCustom.writeFile,
      exists: fsCustom.exists,
      mkdir: fsCustom.mkdir,
    });
    const preserved = JSON.parse(fsCustom.files.get(res.targetPath)!);
    expect(preserved.provider.hexagon.options.timeout).toBe(900_000);
  });
});
