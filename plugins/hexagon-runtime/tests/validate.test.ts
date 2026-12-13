import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isLocalFilesystemPath,
  isLoopbackUrl,
  parseAgentFrontmatter,
  validateAgentConfig,
  validateKiloAgents,
  validateKiloConfig,
  validatePermissionConfig,
} from "../src/validate.js";

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function validConfigObject() {
  return {
    $schema: "https://app.kilo.ai/config.json",
    plugin: ["./plugins/hexagon-runtime"],
    provider: {
      hexagon: {
        name: "Hexagon Local Runtime",
        npm: "@ai-sdk/openai-compatible",
        options: {
          baseURL: "http://127.0.0.1:18803/v1",
          apiKey: "local",
        },
        models: {
          "Model-Dense-9B-Q4_0": {
            name: "Model-Dense-9B-Q4_0 (HTP0)",
            limit: { context: 65536, output: 16384 },
          },
        },
      },
    },
    model: "hexagon/Model-Dense-9B-Q4_0",
    small_model: "hexagon/Model-Small-2B-Q4_K_M",
    permission: {
      read: { "*": "allow" },
      edit: { "*": "ask" },
      write: { "*": "ask" },
      bash: { "*": "ask", "git status *": "allow" },
      task: "ask",
    },
  };
}

describe("isLoopbackUrl", () => {
  it("accetta solo HTTP su 127.0.0.1, localhost o ::1", () => {
    expect(isLoopbackUrl("http://127.0.0.1:18803/v1")).toBe(true);
    expect(isLoopbackUrl("http://localhost:18803/v1")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:18803/v1")).toBe(true);
    expect(isLoopbackUrl("https://api.openai.com/v1")).toBe(false);
    expect(isLoopbackUrl("http://localhost.evil.com/v1")).toBe(false);
    expect(isLoopbackUrl("https://127.0.0.1:18803/v1")).toBe(false);
    expect(isLoopbackUrl("not-a-url")).toBe(false);
  });
});

describe("validatePermissionConfig", () => {
  it("rifiuta permessi permissivi o malformati", () => {
    expect(validatePermissionConfig("allow", "kilo.json")).toContain(
      "Permesso globale impostato su allow (deve essere ask per sicurezza).",
    );
    expect(validatePermissionConfig("permit", "kilo.json")[0]).toContain("azione permission non valida");
    expect(validatePermissionConfig(123, "kilo.json")[0]).toContain("deve essere stringa o oggetto");
    expect(validatePermissionConfig({ __originalKeys: ["edit"] }, "kilo.json")).toEqual([]);
    expect(validatePermissionConfig({ __originalKeys: [123] }, "kilo.json")[0]).toContain("__originalKeys");
    expect(validatePermissionConfig({ bash: "allow" }, "kilo.json")[0]).toContain("Permesso bash");
    expect(validatePermissionConfig({ read: "nope" }, "kilo.json")[0]).toContain("permission.read");
    expect(validatePermissionConfig({ edit: {} }, "kilo.json")[0]).toContain("non puo' essere vuoto");
    expect(validatePermissionConfig({ edit: { "*": "allow" } }, "kilo.json")[0]).toContain("Permesso edit");
    expect(validatePermissionConfig({ edit: { "": "nope" } }, "kilo.json")).toHaveLength(2);
    expect(validatePermissionConfig({ edit: 42 }, "kilo.json")[0]).toContain("permission.edit");
  });
});

describe("validateAgentConfig e parseAgentFrontmatter", () => {
  it("valida frontmatter YAML annidato e segnala errori sintattici", () => {
    const validMd = [
      "---",
      'name: "code"',
      "description: 'Agent: coding'",
      "mode: primary # inline comment",
      "model: hexagon/Model-Dense-9B-Q4_0",
      "steps: 10",
      "tools:",
      "  hexagon_status: true",
      "  hexagon_bench: false",
      "permission:",
      '  "read": allow',
      "  edit:",
      '    "*.md": allow',
      '    "*": ask',
      "---",
      "Prompt body",
    ].join("\n");
    const parsed = parseAgentFrontmatter(validMd, "code.md");
    expect(parsed.issues).toEqual([]);
    expect(parsed.frontmatter).toMatchObject({
      name: "code",
      description: "Agent: coding",
      mode: "primary",
      steps: 10,
      tools: { hexagon_status: true, hexagon_bench: false },
    });
    expect(validateAgentConfig(parsed.frontmatter, "code.md", true)).toEqual([]);

    expect(parseAgentFrontmatter("no frontmatter", "a.md").issues[0]).toContain("iniziale");
    expect(parseAgentFrontmatter("---\nname: a\n", "a.md").issues[0]).toContain("chiusura");
    expect(parseAgentFrontmatter("---\n\tname: a\n---", "a.md").issues[0]).toContain("tabulazione");
    expect(parseAgentFrontmatter("---\ninvalidline\n---", "a.md").issues[0]).toContain("non valida");
    expect(parseAgentFrontmatter("---\n: val\n---", "a.md").issues[0]).toContain("chiave YAML vuota");
    expect(parseAgentFrontmatter("---\nname: a\nname: b\n---", "a.md").issues[0]).toContain("duplicata");

    const edgeMd = [
      "\uFEFF---",
      "# comment line",
      'name: "quoted\\"esc"',
      "ratio: 1.5",
      "optional: ~",
      "disabled: false",
      "nested: # comment after empty value",
      "  sub: value",
      "---",
    ].join("\n");
    const edgeParsed = parseAgentFrontmatter(edgeMd, "edge.md");
    expect(edgeParsed.issues).toEqual([]);
    expect(edgeParsed.frontmatter).toMatchObject({
      name: 'quoted\\"esc',
      ratio: 1.5,
      optional: null,
      disabled: false,
      nested: { sub: "value" },
    });
  });

  it("valida vincoli AgentConfig", () => {
    expect(validateAgentConfig("bad", "x")[0]).toContain("deve essere un oggetto");
    const issues = validateAgentConfig(
      {
        permissions: { read: "allow" },
        mode: "invalid",
        model: "openai/gpt-4",
        tools: { a: "yes" },
        steps: 0,
      },
      "broken.md",
      true,
    );
    expect(issues.some((i) => i.includes("permissions"))).toBe(true);
    expect(issues.some((i) => i.includes("campo obbligatorio 'name'"))).toBe(true);
    expect(issues.some((i) => i.includes("mode 'invalid'"))).toBe(true);
    expect(issues.some((i) => i.includes("provider locale hexagon"))).toBe(true);
    expect(issues.some((i) => i.includes("'tools'"))).toBe(true);
    expect(issues.some((i) => i.includes("'steps'"))).toBe(true);
  });
});

describe("validateKiloConfig e validateKiloAgents", () => {
  it("valida la configurazione reale del repository (kilo.json + .kilo/agents) in modalita' portabile", async () => {
    const repoRoot = dirname(dirname(dirname(import.meta.dirname)));
    const repoKiloJson = join(repoRoot, "kilo.json");
    if (existsSync(repoKiloJson)) {
      const res = await validateKiloConfig(repoKiloJson, { portable: true });
      expect(res.issues).toEqual([]);
      expect(res.valid).toBe(true);
    }
  });

  it("rileva violazioni di schema e sicurezza offline", async () => {
    const root = makeTempDir("hexagon-validate-");
    const cfgPath = join(root, "kilo.json");

    expect((await validateKiloConfig(cfgPath)).valid).toBe(false);

    writeFileSync(cfgPath, "{ broken", "utf-8");
    expect((await validateKiloConfig(cfgPath)).issues[0]).toContain("parsing JSON");

    writeFileSync(cfgPath, "[]", "utf-8");
    expect((await validateKiloConfig(cfgPath)).issues[0]).toContain("oggetto JSON root");

    const bad = {
      ...validConfigObject(),
      $schema: "http://insecure.example/schema.json",
      plugin: "not-a-list",
      permissions: { edit: "ask" },
      model: "anthropic/claude-3-5-sonnet",
      small_model: "openai/gpt-4o-mini",
      agent: {
        bad: { mode: "unknown" },
      },
    };
    (bad.provider.hexagon as Record<string, unknown>).npm = "@ai-sdk/openai";
    (bad.provider.hexagon.options as Record<string, unknown>).baseURL = "https://api.openai.com/v1";
    (bad.provider.hexagon.models["Model-Dense-9B-Q4_0"].limit as Record<string, unknown>).context = -1;
    writeFileSync(cfgPath, JSON.stringify(bad), "utf-8");

    const res = await validateKiloConfig(cfgPath);
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.includes("permissions"))).toBe(true);
    expect(res.issues.some((i) => i.includes("$schema"))).toBe(true);
    expect(res.issues.some((i) => i.includes("'plugin'"))).toBe(true);
    expect(res.issues.some((i) => i.includes("loopback"))).toBe(true);
    expect(res.issues.some((i) => i.includes("non locale/OpenAI-compatible"))).toBe(true);
    expect(res.issues.some((i) => i.includes("context"))).toBe(true);
    expect(res.issues.some((i) => i.includes("model non punta"))).toBe(true);
    expect(res.issues.some((i) => i.includes("small_model non punta"))).toBe(true);
    expect(res.issues.some((i) => i.includes("kilo.json:agent.bad"))).toBe(true);
  });

  it("valida .kilo/agents/*.md su filesystem reale e segnala directory mancanti o vuote", async () => {
    const root = makeTempDir("hexagon-agents-");
    const agentsDir = join(root, ".kilo", "agents");
    expect((await validateKiloAgents(agentsDir)).valid).toBe(false);

    mkdirSync(agentsDir, { recursive: true });
    expect((await validateKiloAgents(agentsDir)).issues[0]).toContain("Nessun file agente");

    writeFileSync(
      join(agentsDir, "broken.md"),
      "---\nname: broken\ndescription: Broken\nmode: primary\npermissions:\n  read: allow\n---\nBody\n",
      "utf-8",
    );
    writeFileSync(join(root, "kilo.json"), JSON.stringify(validConfigObject()), "utf-8");

    const res = await validateKiloConfig(join(root, "kilo.json"));
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.includes("permissions"))).toBe(true);
  });

  it("gestisce errori provider/models/agent/listDir/readFile nei dettagli", async () => {
    const res1 = await validateKiloConfig("/virtual/kilo.json", {
      exists: async () => true,
      readFile: async () =>
        JSON.stringify({
          provider: {
            bad: "not-obj",
            noOpts: { npm: "@ai-sdk/openai-compatible", models: "bad" },
            badModels: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: "http://127.0.0.1:18803/v1" },
              models: { m: "not-obj" },
            },
          },
          agent: "not-obj",
        }),
      isDirectory: async () => false,
    });
    expect(res1.valid).toBe(false);
    expect(res1.issues.some((i) => i.includes("Provider bad deve essere"))).toBe(true);
    expect(res1.issues.some((i) => i.includes("richiede oggetto 'options'"))).toBe(true);
    expect(res1.issues.some((i) => i.includes("noOpts.models"))).toBe(true);
    expect(res1.issues.some((i) => i.includes("badModels.models.m"))).toBe(true);
    expect(res1.issues.some((i) => i.includes("Campo 'agent'"))).toBe(true);

    const res2 = await validateKiloConfig("/virtual/empty-prov.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify({ provider: {} }),
      isDirectory: async () => false,
    });
    expect(res2.issues.some((i) => i.includes("Nessun provider configurato"))).toBe(true);

    const agentListErr = await validateKiloAgents("/virtual/agents", {
      isDirectory: async () => true,
      listDir: async () => {
        throw new Error("EACCES");
      },
    });
    expect(agentListErr.issues[0]).toContain("Impossibile leggere");

    const agentReadErr = await validateKiloAgents("/virtual/agents", {
      isDirectory: async () => true,
      listDir: async () => ["a.md"],
      readFile: async () => {
        throw new Error("read denied");
      },
    });
    expect(agentReadErr.issues[0]).toContain("impossibile leggere il file");
  });

  it("validateKiloConfig richiede permission in modalita' strict e lo consente se strict=false", async () => {
    const cfgNoPerm = validConfigObject() as Record<string, unknown>;
    delete cfgNoPerm.permission;
    const resStrict = await validateKiloConfig("/virtual/no-perm.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(cfgNoPerm),
      isDirectory: async () => false,
    });
    expect(resStrict.valid).toBe(false);
    expect(resStrict.issues.some((i) => i.includes("permission"))).toBe(true);

    const resNonStrict = await validateKiloConfig("/virtual/no-perm.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(cfgNoPerm),
      isDirectory: async () => false,
      strict: false,
    });
    expect(resNonStrict.valid).toBe(true);
  });

  it("isLocalFilesystemPath e validateKiloConfig(portable=true) bloccano percorsi locali in kilo.json", async () => {
    expect(isLocalFilesystemPath("")).toBe(false);
    expect(isLocalFilesystemPath("   ")).toBe(false);
    expect(isLocalFilesystemPath("./plugins/hexagon-runtime")).toBe(false);
    expect(isLocalFilesystemPath("@hexagon/kilo-plugin")).toBe(false);
    expect(isLocalFilesystemPath("C:\\Users\\demo\\llama-bin")).toBe(true);
    expect(isLocalFilesystemPath("\\\\server\\share\\llama")).toBe(true);
    expect(isLocalFilesystemPath("/Users/demo/llama")).toBe(true);
    expect(isLocalFilesystemPath("~/llama")).toBe(true);

    const leaky = {
      ...validConfigObject(),
      plugin: ["C:/Users/demo/repo/plugins/hexagon-runtime"],
    };
    (leaky.provider.hexagon.options as Record<string, unknown>).binPath =
      "C:\\Users\\demo\\llama-cpp\\llama-bin-win-cpu-arm64";
    (leaky.provider.hexagon.options as Record<string, unknown>).llamaSwapExe =
      "/home/demo/bin/llama-swap";

    const resPortable = await validateKiloConfig("/virtual/leaky.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(leaky),
      isDirectory: async () => false,
      portable: true,
    });
    expect(resPortable.valid).toBe(false);
    expect(resPortable.issues.some((i) => i.includes("Campo 'plugin'"))).toBe(true);
    expect(resPortable.issues.some((i) => i.includes("options.binPath"))).toBe(true);
    expect(resPortable.issues.some((i) => i.includes("options.llamaSwapExe"))).toBe(true);
    expect(resPortable.issues.some((i) => i.includes("HEXAGON_LLAMA_SWAP_EXE"))).toBe(true);

    // Senza portable=true i percorsi binPath/llamaSwapExe assoluti restano ammessi per workspace privati locali
    const resLocal = await validateKiloConfig("/virtual/leaky.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(leaky),
      isDirectory: async () => false,
    });
    expect(resLocal.valid).toBe(true);
  });

  it("validateKiloConfig valida provider.hexagon.options.orchestrator e llamaSwapExe non vuoto", async () => {
    const validSwap = validConfigObject();
    (validSwap.provider.hexagon.options as Record<string, unknown>).orchestrator = "llama-swap";
    const okRes = await validateKiloConfig("/virtual/swap-ok.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(validSwap),
      isDirectory: async () => false,
      portable: true,
    });
    expect(okRes.valid).toBe(true);
    expect(okRes.issues).toEqual([]);

    const badOpts = validConfigObject();
    (badOpts.provider.hexagon.options as Record<string, unknown>).orchestrator = "kubernetes";
    (badOpts.provider.hexagon.options as Record<string, unknown>).llamaSwapExe = "   ";
    const badRes = await validateKiloConfig("/virtual/swap-bad.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(badOpts),
      isDirectory: async () => false,
    });
    expect(badRes.valid).toBe(false);
    expect(badRes.issues.some((i) => i.includes("options.orchestrator"))).toBe(true);
    expect(badRes.issues.some((i) => i.includes("options.llamaSwapExe deve essere un percorso non vuoto"))).toBe(true);
  });

  it("validateKiloConfig accetta options.timeout positivo (600000) in --portable e rifiuta timeout non validi", async () => {
    const validTimeout = validConfigObject();
    (validTimeout.provider.hexagon.options as Record<string, unknown>).timeout = 600_000;
    const okRes = await validateKiloConfig("/virtual/timeout-ok.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(validTimeout),
      isDirectory: async () => false,
      portable: true,
    });
    expect(okRes.valid).toBe(true);
    expect(okRes.issues).toEqual([]);

    for (const invalidTimeout of [0, -100, "600000", Number.NaN]) {
      const badTimeout = validConfigObject();
      (badTimeout.provider.hexagon.options as Record<string, unknown>).timeout = invalidTimeout;
      const badRes = await validateKiloConfig("/virtual/timeout-bad.json", {
        exists: async () => true,
        readFile: async () => JSON.stringify(badTimeout),
        isDirectory: async () => false,
      });
      expect(badRes.valid).toBe(false);
      expect(badRes.issues.some((i) => i.includes("options.timeout"))).toBe(true);
    }
  });

  it("validateKiloConfig valida la sezione compaction (keep.tokens, buffer, reserved) valida e invalida", async () => {
    const validComp = {
      ...validConfigObject(),
      compaction: {
        auto: true,
        prune: true,
        keep: { tokens: 6000 },
        buffer: 8192,
      },
    };
    const okRes = await validateKiloConfig("/virtual/comp-ok.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(validComp),
      isDirectory: async () => false,
      portable: true,
    });
    expect(okRes.valid).toBe(true);
    expect(okRes.issues).toEqual([]);

    const pctComp = {
      ...validConfigObject(),
      compaction: {
        auto: true,
        prune: false,
        buffer: "10%",
        reserved: 4096,
      },
    };
    const pctRes = await validateKiloConfig("/virtual/comp-pct.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify(pctComp),
      isDirectory: async () => false,
    });
    expect(pctRes.valid).toBe(true);

    const notObjRes = await validateKiloConfig("/virtual/comp-str.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify({ ...validConfigObject(), compaction: "yes" }),
      isDirectory: async () => false,
    });
    expect(notObjRes.valid).toBe(false);
    expect(notObjRes.issues.some((i) => i.includes("Campo 'compaction'"))).toBe(true);

    const badKeepRes = await validateKiloConfig("/virtual/comp-bad-keep.json", {
      exists: async () => true,
      readFile: async () => JSON.stringify({ ...validConfigObject(), compaction: { keep: "all" } }),
      isDirectory: async () => false,
    });
    expect(badKeepRes.valid).toBe(false);
    expect(badKeepRes.issues.some((i) => i.includes("compaction.keep"))).toBe(true);

    const badFieldsRes = await validateKiloConfig("/virtual/comp-bad.json", {
      exists: async () => true,
      readFile: async () =>
        JSON.stringify({
          ...validConfigObject(),
          compaction: {
            auto: "true",
            prune: 1,
            keep: { tokens: -5 },
            buffer: "invalid%",
            reserved: -1,
          },
        }),
      isDirectory: async () => false,
    });
    expect(badFieldsRes.valid).toBe(false);
    expect(badFieldsRes.issues.some((i) => i.includes("compaction.auto"))).toBe(true);
    expect(badFieldsRes.issues.some((i) => i.includes("compaction.prune"))).toBe(true);
    expect(badFieldsRes.issues.some((i) => i.includes("compaction.keep.tokens"))).toBe(true);
    expect(badFieldsRes.issues.some((i) => i.includes("compaction.buffer"))).toBe(true);
    expect(badFieldsRes.issues.some((i) => i.includes("compaction.reserved"))).toBe(true);
  });
});
