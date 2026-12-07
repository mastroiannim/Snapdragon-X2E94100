import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildLaunchPlan, parseFlags } from "../src/cli.js";

describe("cli.ts — parseFlags", () => {
  it("mostra i valori ammessi quando --backend o --orchestrator mancano di valore", () => {
    expect(() => parseFlags(["--global", "--backend"])).toThrow(
      "Opzione --backend richiede un valore. Valori ammessi: geniex-graft, llamacpp-native, geniex-native.",
    );
    expect(() => parseFlags(["--global", "--backend", "--port", "18803"])).toThrow(
      "Opzione --backend richiede un valore. Valori ammessi: geniex-graft, llamacpp-native, geniex-native.",
    );
    expect(() => parseFlags(["--global", "--orchestrator"])).toThrow(
      "Opzione --orchestrator richiede un valore. Valori ammessi: llama-server, llama-swap.",
    );
  });

  it("mantiene il messaggio standard per flag senza insieme fisso di valori", () => {
    expect(() => parseFlags(["--bin-path"])).toThrow("Opzione --bin-path richiede un valore.");
  });

  it("accetta valori validi e rifiuta valori non supportati", () => {
    expect(
      parseFlags(["--global", "--backend", "llamacpp-native", "--orchestrator", "llama-swap"]),
    ).toMatchObject({
      isGlobal: true,
      backend: "llamacpp-native",
      orchestrator: "llama-swap",
    });
    expect(() => parseFlags(["--backend", "invalid"])).toThrow(/valori supportati/);
  });

  it("supporta i flag di plan (--mode, --list-only, --model, --models-max, --heavy-moe-policy, --cpu-range, --cpu-strict)", () => {
    const flags = parseFlags([
      "--mode",
      "Router",
      "--list-only",
      "--model",
      "sample.gguf",
      "--models-max",
      "3",
      "--heavy-moe-policy",
      "l08",
      "--cpu-range",
      "6-17",
      "--cpu-strict",
      "1",
      "--json",
    ]);
    expect(flags).toMatchObject({
      mode: "Router",
      listOnly: true,
      model: "sample.gguf",
      modelsMax: 3,
      heavyMoePolicy: "balanced",
      cpuRange: "6-17",
      cpuStrict: true,
      json: true,
    });
    expect(() => parseFlags(["--mode", "other"])).toThrow(/--mode/);
    expect(() => parseFlags(["--heavy-moe-policy", "fast"])).toThrow(/--heavy-moe-policy/);
    expect(() => parseFlags(["--cpu-strict", "2"])).toThrow(/--cpu-strict/);
  });

  it("buildLaunchPlan genera piani ListOnly, Router e Direct", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hex-cli-plan-"));
    try {
      const modelsDir = join(dir, "models");
      const binDir = join(dir, "bin");
      await mkdir(modelsDir, { recursive: true });
      // Minimal valid GGUF v3 header (architecture = llama, context_length = 8192)
      const buf = Buffer.alloc(256);
      buf.write("GGUF", 0, "ascii");
      buf.writeUInt32LE(3, 4);
      buf.writeBigUInt64LE(0n, 8);
      buf.writeBigUInt64LE(2n, 16);
      let off = 24;
      const writeStr = (s: string) => {
        const b = Buffer.from(s, "utf8");
        buf.writeBigUInt64LE(BigInt(b.length), off);
        off += 8;
        b.copy(buf, off);
        off += b.length;
      };
      writeStr("general.architecture");
      buf.writeUInt32LE(8, off);
      off += 4;
      writeStr("llama");
      writeStr("llama.context_length");
      buf.writeUInt32LE(4, off);
      off += 4;
      buf.writeUInt32LE(8192, off);
      off += 4;
      await writeFile(join(modelsDir, "sample.gguf"), buf.subarray(0, off));

      const listPlan = await buildLaunchPlan(
        parseFlags(["--models-dir", modelsDir, "--list-only", "--json"]),
        dir,
      );
      expect((listPlan.models as Array<{ alias: string }>)[0].alias).toBe("sample");

      const routerPlan = await buildLaunchPlan(
        parseFlags(["--models-dir", modelsDir, "--bin-path", binDir, "--mode", "Router", "--json"]),
        dir,
      );
      expect(routerPlan.mode).toBe("Router");
      expect(String(routerPlan.ini_content)).toContain("[sample]");
      expect(routerPlan.cli_args).toContain("--models-preset");

      const directPlan = await buildLaunchPlan(
        parseFlags(["--models-dir", modelsDir, "--bin-path", binDir, "--model", "sample.gguf", "--json"]),
        dir,
      );
      expect(directPlan.mode).toBe("Direct");
      expect(directPlan.alias).toBe("sample");
      expect(directPlan.cli_args).toContain("--alias");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
