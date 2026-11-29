import { describe, expect, it } from "vitest";
import { parseFlags } from "../src/cli.js";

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
});
