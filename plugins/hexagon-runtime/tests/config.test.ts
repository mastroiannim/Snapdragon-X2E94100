import { describe, expect, it } from "vitest";
import {
  buildCandidatePool,
  calculateOutputLimit,
  DEFAULT_MODEL_ID,
  isDefaultBinPath,
  outputLimitFor,
  selectBestModels,
  type ModelCandidateInfo,
} from "../src/config.js";
import { defaultPaths } from "../src/process.js";

describe("outputLimitFor / calculateOutputLimit", () => {
  it("riserva meta' contesto per contesti <= 8192 (min 1024)", () => {
    expect(outputLimitFor(2_048)).toBe(1_024);
    expect(outputLimitFor(8_192)).toBe(4_096);
    expect(calculateOutputLimit(8_192)).toBe(4_096);
  });

  it("limita a 8192 su contesti <= 65536 e a 16384 oltre, sempre <= ctx/4", () => {
    expect(outputLimitFor(32_768)).toBe(8_192);
    expect(outputLimitFor(65_536)).toBe(8_192);
    expect(outputLimitFor(131_072)).toBe(16_384);
    expect(outputLimitFor(262_144)).toBe(16_384);
  });
});

describe("selectBestModels", () => {
  it("ritorna il fallback quando non ci sono candidati validi", () => {
    expect(selectBestModels([])).toEqual({ mainModel: DEFAULT_MODEL_ID, smallModel: DEFAULT_MODEL_ID });
    expect(selectBestModels([], "custom")).toEqual({ mainModel: "custom", smallModel: "custom" });
  });

  it("esclude i modelli incompatible", () => {
    const res = selectBestModels([
      { id: "bad-35b", status: "incompatible", sizeGb: 20 },
      { id: "good-8b", status: "certified", sizeGb: 4.5 },
    ]);
    expect(res.mainModel).toBe("good-8b");
  });

  it("preferisce un main nella banda 4-24GB certificato con decode alto", () => {
    const candidates: ModelCandidateInfo[] = [
      { id: "tiny-0.8b", sizeGb: 0.5, status: "untested" },
      { id: "main-27b", sizeGb: 15, status: "certified", genTokPerSec: 20 },
      { id: "huge-70b", sizeGb: 40, status: "untested" },
    ];
    expect(selectBestModels(candidates).mainModel).toBe("main-27b");
  });

  it("bonus MoE su HTP0 e tag coder/instruct", () => {
    const res = selectBestModels([
      { id: "dense-9b", sizeGb: 5, status: "certified" },
      { id: "moe-coder-35b", sizeGb: 20, status: "certified", isMoE: true, device: "HTP0,GPUOpenCL" },
    ]);
    expect(res.mainModel).toBe("moe-coder-35b");
  });

  it("small diverso dal main, preferisce GPUOpenCL e banda 1-6GB", () => {
    const res = selectBestModels([
      { id: "main-27b", sizeGb: 15, status: "certified", device: "HTP0" },
      { id: "small-2b", sizeGb: 1.2, status: "certified", device: "GPUOpenCL", genTokPerSec: 40 },
      { id: "other-9b", sizeGb: 5, status: "untested", device: "HTP0" },
    ]);
    expect(res.mainModel).toBe("main-27b");
    expect(res.smallModel).toBe("small-2b");
  });

  it("usa la stima da ID quando sizeGb manca e ordina deterministicamente a parita'", () => {
    const res = selectBestModels([
      { id: "beta-8b", status: "untested" },
      { id: "alpha-8b", status: "untested" },
    ]);
    expect(res.mainModel).toBe("alpha-8b");
  });

  it("gestisce decode basso (>0 ma <10) e modelli 2-4GB penalizzati", () => {
    const res = selectBestModels([
      { id: "slow-8b", sizeGb: 4.5, status: "certified", genTokPerSec: 3 },
      { id: "mid-3b", sizeGb: 2.5, status: "untested" },
    ]);
    expect(res.mainModel).toBe("slow-8b");
  });
});

describe("buildCandidatePool", () => {
  it("fonde INI + extraIds e propaga metriche/registry", () => {
    const { candidateMap, hasRealDiscovery } = buildCandidatePool({
      ini: { globals: {}, models: { "ini-9b": { device: "GPUOpenCL" }, "disc-8b": { device: "HTP0" } } } as never,
      extraIds: ["live-2b"],
      registry: {
        "disc-8b": { status: "certified", device: "HTP0", contextWindow: 65536, metrics: { genTokPerSec: 30, prefillTokPerSec: 500 } },
      } as never,
    });
    expect(hasRealDiscovery).toBe(true);
    expect(candidateMap.get("disc-8b")?.status).toBe("certified");
    expect(candidateMap.get("disc-8b")?.genTokPerSec).toBe(30);
    expect(candidateMap.has("ini-9b")).toBe(true);
    expect(candidateMap.has("live-2b")).toBe(true);
  });

  it("esclude incompatible da discovered/registry e partial", () => {
    const { candidateMap } = buildCandidatePool({
      discoveredModels: [
        { id: "ok-8b", status: "untested" } as never,
        { id: "bad-8b", status: "incompatible" } as never,
      ],
      registry: { "reg-bad": { status: "incompatible" } } as never,
      extraIds: ["reg-bad"],
    });
    expect(candidateMap.has("ok-8b")).toBe(true);
    expect(candidateMap.has("bad-8b")).toBe(false);
    expect(candidateMap.has("reg-bad")).toBe(false);
  });

  it("con snapshot discovered filtra le sezioni INI non presenti", () => {
    const { candidateMap } = buildCandidatePool({
      discoveredModels: [{ id: "disc-8b", status: "untested" } as never],
      ini: { globals: {}, models: { "disc-8b": { device: "HTP0" }, "stale-9b": { device: "HTP0" } } } as never,
    });
    expect(candidateMap.has("disc-8b")).toBe(true);
    expect(candidateMap.has("stale-9b")).toBe(false);
  });

  it("testedIds promuove a certified; pool vuoto => hasRealDiscovery false", () => {
    const { candidateMap, hasRealDiscovery } = buildCandidatePool({
      extraIds: ["tested-8b"],
      testedIds: { "tested-8b": 65536 },
    });
    expect(candidateMap.get("tested-8b")?.status).toBe("certified");
    expect(hasRealDiscovery).toBe(true);
    expect(buildCandidatePool({}).hasRealDiscovery).toBe(false);
  });

  it("non duplica ID e ignora ID vuoti", () => {
    const { candidateMap } = buildCandidatePool({
      discoveredModels: [{ id: "dup-8b", device: "HTP0", status: "untested" } as never],
      extraIds: ["dup-8b", ""],
    });
    expect(candidateMap.size).toBe(1);
    expect(candidateMap.get("dup-8b")?.device).toBe("HTP0");
  });
});

describe("isDefaultBinPath", () => {
  it("riconosce il percorso predefinito e rifiuta custom/vuoti", () => {
    const def = defaultPaths().binPath;
    expect(isDefaultBinPath(def)).toBe(true);
    expect(isDefaultBinPath(def, def)).toBe(true);
    expect(isDefaultBinPath("C:/custom/bin", def)).toBe(false);
    expect(isDefaultBinPath("   ", def)).toBe(false);
  });
});
