import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseGgufMetadata } from "../src/gguf.js";

const GGUF_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
} as const;

const encoder = new TextEncoder();

class GgufBuilder {
  private chunks: Uint8Array[] = [];

  pushBytes(bytes: Uint8Array): this {
    this.chunks.push(bytes);
    return this;
  }

  pushAscii(text: string): this {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return this.pushBytes(out);
  }

  pushUint8(v: number): this {
    const b = new Uint8Array(1);
    b[0] = v & 0xff;
    return this.pushBytes(b);
  }

  pushInt8(v: number): this {
    const b = new Uint8Array(1);
    new DataView(b.buffer).setInt8(0, v);
    return this.pushBytes(b);
  }

  pushUint16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    return this.pushBytes(b);
  }

  pushInt16(v: number): this {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setInt16(0, v, true);
    return this.pushBytes(b);
  }

  pushUint32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    return this.pushBytes(b);
  }

  pushInt32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v, true);
    return this.pushBytes(b);
  }

  pushFloat32(v: number): this {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    return this.pushBytes(b);
  }

  pushUint64(v: bigint | number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    return this.pushBytes(b);
  }

  pushInt64(v: bigint | number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigInt64(0, BigInt(v), true);
    return this.pushBytes(b);
  }

  pushFloat64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, true);
    return this.pushBytes(b);
  }

  pushString(value: string): this {
    const bytes = encoder.encode(value);
    this.pushUint64(bytes.length);
    return this.pushBytes(bytes);
  }

  header(kvCount: bigint | number, version = 3, tensorCount: bigint | number = 0): this {
    return this.pushAscii("GGUF").pushUint32(version).pushUint64(tensorCount).pushUint64(kvCount);
  }

  kvString(key: string, value: string): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.STRING).pushString(value);
  }

  kvUint32(key: string, value: number): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.UINT32).pushUint32(value);
  }

  kvInt32(key: string, value: number): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.INT32).pushInt32(value);
  }

  kvUint64(key: string, value: bigint | number): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.UINT64).pushUint64(value);
  }

  kvInt64(key: string, value: bigint | number): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.INT64).pushInt64(value);
  }

  kvArrayHeader(key: string, elemType: number, len: bigint | number): this {
    return this.pushString(key).pushUint32(GGUF_TYPE.ARRAY).pushUint32(elemType).pushUint64(len);
  }

  build(): Uint8Array {
    return Buffer.concat(this.chunks);
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), "hexagon-gguf-ts-"));
let seq = 0;

function writeFixture(name: string, bytes: Uint8Array): string {
  const filePath = join(tempRoot, `${++seq}-${name}.gguf`);
  writeFileSync(filePath, bytes);
  return filePath;
}

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("gguf.ts — parseGgufMetadata", () => {
  it("legge GGUF v2 dense con tutti i tipi scalari 0..12, fallback head_count_kv e array scalari/stringhe", async () => {
    const b = new GgufBuilder()
      .header(17, 2, 1)
      .kvString("general.architecture", "llama")
      .kvString("general.name", "Llama 3 Dense")
      .kvUint32("general.file_type", 2)
      .kvString("tokenizer.chat_template", "{% for m in messages %}{{ m.content }}{% endfor %}")
      .pushString("test.u8").pushUint32(GGUF_TYPE.UINT8).pushUint8(42)
      .pushString("test.i8").pushUint32(GGUF_TYPE.INT8).pushInt8(-5)
      .pushString("test.u16").pushUint32(GGUF_TYPE.UINT16).pushUint16(1024)
      .pushString("test.i16").pushUint32(GGUF_TYPE.INT16).pushInt16(-1024)
      .pushString("test.f32").pushUint32(GGUF_TYPE.FLOAT32).pushFloat32(1.5)
      .pushString("test.bool").pushUint32(GGUF_TYPE.BOOL).pushUint8(1)
      .pushString("test.f64").pushUint32(GGUF_TYPE.FLOAT64).pushFloat64(3.14159)
      .kvArrayHeader("test.str_arr", GGUF_TYPE.STRING, 2)
      .pushString("")
      .pushString("tok")
      .kvArrayHeader("test.f32_arr", GGUF_TYPE.FLOAT32, 2)
      .pushFloat32(0.1)
      .pushFloat32(0.2)
      .kvUint32("llama.context_length", 32768)
      .kvUint64("llama.embedding_length", 4096n)
      .kvInt32("llama.block_count", 32)
      .kvInt64("llama.attention.head_count", 32n);

    const filePath = writeFixture("v2-dense", b.build());
    const meta = await parseGgufMetadata(filePath);

    expect(meta.architecture).toBe("llama");
    expect(meta.model_name).toBe("Llama 3 Dense");
    expect(meta.file_type).toBe(2);
    expect(meta.quant_name).toBe("Q4_0");
    expect(meta.context_length).toBe(32768);
    expect(meta.embedding_length).toBe(4096);
    expect(meta.block_count).toBe(32);
    expect(meta.head_count).toBe(32);
    expect(meta.head_count_kv).toBe(32); // fallback a head_count
    expect(meta.expert_count).toBe(0);
    expect(meta.expert_used_count).toBe(0);
    expect(meta.sliding_window).toBe(0);
    expect(meta.is_moe).toBe(false);
    expect(meta.file_size_bytes).toBeGreaterThan(0);
    expect(meta.size_gb).toBe(Math.round((meta.file_size_bytes / 1_073_741_824) * 100) / 100);
  });

  it("legge GGUF v3 MoE + sliding_window + array annidati 2/3 livelli + clip.vision.* ignorati", async () => {
    const b = new GgufBuilder()
      .header(18, 3, 0)
      .kvString("general.architecture", "qwen35")
      .kvString("general.name", "Sample Vision MoE")
      .kvInt32("general.file_type", 15)
      // Array annidato vuoto
      .kvArrayHeader("test.nested_empty", GGUF_TYPE.ARRAY, 0)
      // Array annidato 2 livelli di stringhe [["alpha","beta"],["gamma"]]
      .kvArrayHeader("test.nested_strings", GGUF_TYPE.ARRAY, 2)
      .pushUint32(GGUF_TYPE.STRING).pushUint64(2).pushString("alpha").pushString("beta")
      .pushUint32(GGUF_TYPE.STRING).pushUint64(1).pushString("gamma")
      // Array annidato 3 livelli di int32
      .kvArrayHeader("test.nested_int32", GGUF_TYPE.ARRAY, 1)
      .pushUint32(GGUF_TYPE.ARRAY).pushUint64(1)
      .pushUint32(GGUF_TYPE.INT32).pushUint64(2).pushInt32(10).pushInt32(-20)
      // Campi qwen35
      .kvInt32("qwen35.context_length", 131072)
      .kvInt32("qwen35.embedding_length", 5120)
      .kvInt32("qwen35.block_count", 40)
      .kvInt32("qwen35.attention.head_count", 40)
      .kvInt64("qwen35.attention.head_count_kv", 8n)
      .kvInt32("qwen35.expert_count", 64)
      .kvInt64("qwen35.expert_used_count", 4n)
      .kvInt32("qwen35.attention.sliding_window", 512)
      // Chiavi clip.vision.* NON devono sovrascrivere qwen35.*
      .kvInt32("clip.vision.context_length", 512)
      .kvInt32("clip.vision.embedding_length", 1152)
      .kvInt32("clip.vision.block_count", 27)
      .kvInt32("clip.vision.attention.head_count", 16);

    const filePath = writeFixture("v3-moe-swa-nested", b.build());
    const meta = await parseGgufMetadata(filePath);

    expect(meta).toMatchObject({
      architecture: "qwen35",
      model_name: "Sample Vision MoE",
      file_type: 15,
      quant_name: "K-Quants",
      context_length: 131072,
      embedding_length: 5120,
      block_count: 40,
      head_count: 40,
      head_count_kv: 8,
      expert_count: 64,
      expert_used_count: 4,
      sliding_window: 512,
      is_moe: true,
    });
  });

  it("risolve clip.vision.* su architettura clip e fallback senza general.architecture", async () => {
    const clipBytes = new GgufBuilder()
      .header(5, 3)
      .kvString("general.architecture", "clip")
      .kvInt32("general.file_type", 1)
      .kvInt32("clip.vision.embedding_length", 1152)
      .kvInt32("clip.vision.block_count", 27)
      .kvInt32("clip.vision.attention.head_count", 16)
      .build();

    const clipMeta = await parseGgufMetadata(writeFixture("clip-standalone", clipBytes));
    expect(clipMeta).toMatchObject({
      architecture: "clip",
      file_type: 1,
      quant_name: "F16",
      embedding_length: 1152,
      block_count: 27,
      head_count: 16,
      head_count_kv: 16,
    });

    // Architettura vuota: ignora clip.* e prende il primo suffisso valido
    const noArchBytes = new GgufBuilder()
      .header(3, 3)
      .kvUint32("clip.vision.context_length", 512)
      .kvUint32("custom.context_length", 16384)
      .kvUint32("custom.block_count", 24)
      .build();

    const noArchMeta = await parseGgufMetadata(writeFixture("no-arch", noArchBytes));
    expect(noArchMeta.architecture).toBe("");
    expect(noArchMeta.context_length).toBe(16384);
    expect(noArchMeta.block_count).toBe(24);
    expect(noArchMeta.embedding_length).toBe(0);

    // Split shard metadata (split.no / split.count come UINT16)
    const splitShardBytes = new GgufBuilder()
      .header(2, 3)
      .pushString("split.no").pushUint32(GGUF_TYPE.UINT16).pushUint16(1)
      .pushString("split.count").pushUint32(GGUF_TYPE.UINT16).pushUint16(2)
      .build();
    const splitMeta = await parseGgufMetadata(writeFixture("split-shard-2", splitShardBytes));
    expect(splitMeta.split_no).toBe(1);
    expect(splitMeta.split_count).toBe(2);

    const qwen4TokBytes = new GgufBuilder()
      .header(1, 3)
      .kvString("tokenizer.ggml.pre", "qwen4")
      .build();
    const qwen4TokMeta = await parseGgufMetadata(writeFixture("qwen4-pre-tokenizer", qwen4TokBytes));
    expect(qwen4TokMeta.tokenizer_pre).toBe("qwen4");
  });

  it("gestisce general.architecture tardiva e ignora int32/int64 negativi", async () => {
    const bytes = new GgufBuilder()
      .header(4, 3)
      .kvInt32("llama.context_length", 16384)
      .kvInt32("llama.expert_count", -1)
      .kvInt64("llama.expert_used_count", -5n)
      .kvString("general.architecture", "llama")
      .build();

    const meta = await parseGgufMetadata(writeFixture("late-arch-neg", bytes));
    expect(meta.architecture).toBe("llama");
    expect(meta.context_length).toBe(16384);
    expect(meta.expert_count).toBe(0);
    expect(meta.expert_used_count).toBe(0);
    expect(meta.is_moe).toBe(false);
  });

  it("mappa tutti i principali file_type (Q4_0, K-Quants, IQ-Quants, IQ4_NL=23, BF16, TQ1_0, TQ2_0, MXFP4, Type_N)", async () => {
    const cases: Array<[number, string]> = [
      [0, "F32"],
      [1, "F16"],
      [2, "Q4_0"],
      [3, "Q4_1"],
      [7, "Q8_0"],
      [8, "Q5_0"],
      [9, "Q5_1"],
      [10, "K-Quants"],
      [15, "K-Quants"],
      [21, "K-Quants"],
      [19, "IQ-Quants"],
      [20, "IQ-Quants"],
      [23, "IQ-Quants"], // IQ4_NL
      [31, "IQ-Quants"],
      [32, "BF16"],
      [36, "TQ1_0"],
      [37, "TQ2_0"],
      [38, "MXFP4"],
      [4, "Type_4"],
      [39, "Type_39"],
    ];

    for (const [ftype, expectedQuant] of cases) {
      const bytes = new GgufBuilder()
        .header(3, 3)
        .kvString("general.architecture", "qwen35")
        .kvUint32("qwen35.context_length", 8192)
        .kvUint32("general.file_type", ftype)
        .build();
      const meta = await parseGgufMetadata(writeFixture(`ftype-${ftype}`, bytes));
      expect(meta.file_type).toBe(ftype);
      expect(meta.quant_name).toBe(expectedQuant);
    }

    // file_type uint64 oltre uint32.MaxValue ignorato come in PS1
    const overflowFtype = new GgufBuilder()
      .header(2, 3)
      .kvString("general.architecture", "llama")
      .kvUint64("general.file_type", 0x1_0000_0000n)
      .build();
    const overflowMeta = await parseGgufMetadata(writeFixture("ftype-u64-overflow", overflowFtype));
    expect(overflowMeta.file_type).toBe(0);
    expect(overflowMeta.quant_name).toBe("F32");
  });

  it("streaming oltre i 64 KiB: attraversa boundary chunk, salta stringhe/array grandi e legge file estesi senza caricamento totale", async () => {
    const bigTemplate = "x".repeat(75_000);
    const bigName = "Model-" + "A".repeat(70_000);

    const b = new GgufBuilder()
      .header(6, 3)
      .kvString("general.architecture", "qwen35")
      // Stringa non tracciata > 64 KiB -> saltata con seek
      .kvString("tokenizer.chat_template", bigTemplate)
      // Array grande > 64 KiB -> saltato con seek
      .kvArrayHeader("tokenizer.scores", GGUF_TYPE.FLOAT32, 20_000);
    b.pushBytes(new Uint8Array(20_000 * 4));
    b.kvString("general.name", bigName)
      .kvUint32("qwen35.context_length", 65536)
      .kvUint32("general.file_type", 38);

    const filePath = writeFixture("large-header-seek", b.build());
    // Estende il file a 20 MiB simulando i tensori finali: non deve essere letto fino in fondo
    const targetBytes = 20 * 1024 * 1024;
    truncateSync(filePath, targetBytes);

    const meta = await parseGgufMetadata(filePath);
    expect(meta.architecture).toBe("qwen35");
    expect(meta.model_name).toBe(bigName);
    expect(meta.context_length).toBe(65536);
    expect(meta.quant_name).toBe("MXFP4");
    expect(meta.file_size_bytes).toBe(targetBytes);
    expect(meta.size_gb).toBe(0.02);
  });

  it("accetta header minimo da 24 byte con kvCount = 0 e nesting array esatto al limite 64", async () => {
    const min24 = new GgufBuilder().header(0, 3, 0).build();
    const minMeta = await parseGgufMetadata(writeFixture("min-24", min24));
    expect(minMeta.architecture).toBe("");
    expect(minMeta.file_size_bytes).toBe(24);
    expect(minMeta.quant_name).toBe("F32");

    // Profondita' esatta 64 (depth 0..64 -> foglia vuota a depth 64) consentita
    const depth64 = new GgufBuilder().header(1, 3).kvArrayHeader("ok.deep", GGUF_TYPE.ARRAY, 1);
    for (let d = 1; d < 64; d++) {
      depth64.pushUint32(GGUF_TYPE.ARRAY).pushUint64(1);
    }
    depth64.pushUint32(GGUF_TYPE.ARRAY).pushUint64(0);
    const deepMeta = await parseGgufMetadata(writeFixture("depth-64-ok", depth64.build()));
    expect(deepMeta.file_size_bytes).toBeGreaterThan(24);
  });

  it("rifiuta file malformati o malevoli con errori descrittivi", async () => {
    // 1. File inesistente
    await expect(parseGgufMetadata(join(tempRoot, "missing.gguf"))).rejects.toThrow();

    // 2. File < 4 byte
    await expect(parseGgufMetadata(writeFixture("tiny", new Uint8Array([0x47, 0x47])))).rejects.toThrow(
      /magic/i,
    );

    // 3. Magic errato
    const badMagic = new GgufBuilder().pushAscii("NOTG").pushUint32(3).pushUint64(0).pushUint64(0).build();
    await expect(parseGgufMetadata(writeFixture("bad-magic", badMagic))).rejects.toThrow(/magic/i);

    // 4. Header troncato (< 24 byte)
    await expect(
      parseGgufMetadata(writeFixture("trunc-hdr", new Uint8Array(Buffer.from("GGUF1234")))),
    ).rejects.toThrow(/truncated/i);

    // 5. Version 1 non supportata
    const v1 = new GgufBuilder().header(0, 1, 0).build();
    await expect(parseGgufMetadata(writeFixture("v1", v1))).rejects.toThrow(/version 1/i);

    // 6. kvCount esorbitante (> remaining / 12)
    const hugeKv = new GgufBuilder().header(1_000_000n, 3).build();
    await expect(parseGgufMetadata(writeFixture("huge-kv", hugeKv))).rejects.toThrow(/entry count/i);

    // 7. Key length > 500 byte (anche con file abbastanza grande da contenerla)
    const longKey = new GgufBuilder()
      .header(1, 3)
      .pushUint64(600)
      .pushBytes(new Uint8Array(620))
      .build();
    await expect(parseGgufMetadata(writeFixture("bad-key-len", longKey))).rejects.toThrow(/key length/i);

    // 8. Stringa > 16 MiB (su chiave tracked general.name, su stringa non tracked e dentro string array)
    const hugeStrTracked = new GgufBuilder()
      .header(1, 3)
      .pushString("general.name")
      .pushUint32(GGUF_TYPE.STRING)
      .pushUint64(16n * 1024n * 1024n + 1n)
      .build();
    await expect(parseGgufMetadata(writeFixture("huge-str-tracked", hugeStrTracked))).rejects.toThrow(
      /string length/i,
    );

    const hugeStrSkip = new GgufBuilder()
      .header(1, 3)
      .pushString("other.key")
      .pushUint32(GGUF_TYPE.STRING)
      .pushUint64(16n * 1024n * 1024n + 1n)
      .build();
    await expect(parseGgufMetadata(writeFixture("huge-str-skip", hugeStrSkip))).rejects.toThrow(
      /string length/i,
    );

    const hugeStrInArr = new GgufBuilder()
      .header(1, 3)
      .kvArrayHeader("arr.str", GGUF_TYPE.STRING, 1)
      .pushUint64(16n * 1024n * 1024n + 1n)
      .pushBytes(new Uint8Array(16))
      .build();
    await expect(parseGgufMetadata(writeFixture("huge-str-arr", hugeStrInArr))).rejects.toThrow(
      /string length/i,
    );

    // 9. Profondita' array > 64 (65 livelli annidati)
    const tooDeep = new GgufBuilder().header(1, 3).kvArrayHeader("bad.deep", GGUF_TYPE.ARRAY, 1);
    for (let d = 1; d <= 65; d++) {
      tooDeep.pushUint32(GGUF_TYPE.ARRAY).pushUint64(1);
    }
    tooDeep.pushUint32(GGUF_TYPE.UINT32).pushUint64(0);
    await expect(parseGgufMetadata(writeFixture("depth-65", tooDeep.build()))).rejects.toThrow(
      /nesting depth/i,
    );

    // 10. Overflow / OOB array scalare, array stringhe e array annidati
    const oobScalarArr = new GgufBuilder()
      .header(1, 3)
      .kvArrayHeader("bad.scalar", GGUF_TYPE.UINT32, 0x4000_0000_0000_0001n)
      .build();
    await expect(parseGgufMetadata(writeFixture("oob-scalar", oobScalarArr))).rejects.toThrow(
      /array length/i,
    );

    const oobStrArr = new GgufBuilder()
      .header(1, 3)
      .kvArrayHeader("bad.strarr", GGUF_TYPE.STRING, 100)
      .build();
    await expect(parseGgufMetadata(writeFixture("oob-str-arr", oobStrArr))).rejects.toThrow(
      /string array length/i,
    );

    const oobNestedArr = new GgufBuilder()
      .header(1, 3)
      .kvArrayHeader("bad.nested", GGUF_TYPE.ARRAY, 1000)
      .build();
    await expect(parseGgufMetadata(writeFixture("oob-nested", oobNestedArr))).rejects.toThrow(
      /nested array length/i,
    );

    // 11. Tipo valore sconosciuto & tipo elemento array sconosciuto
    const badValType = new GgufBuilder()
      .header(1, 3)
      .pushString("bad.type")
      .pushUint32(99)
      .pushBytes(new Uint8Array(16))
      .build();
    await expect(parseGgufMetadata(writeFixture("bad-val-type", badValType))).rejects.toThrow(
      /Unsupported GGUF metadata value type 99/,
    );

    const badElemType = new GgufBuilder()
      .header(1, 3)
      .kvArrayHeader("bad.elem", 99, 0)
      .build();
    await expect(parseGgufMetadata(writeFixture("bad-elem-type", badElemType))).rejects.toThrow(
      /Unsupported GGUF metadata array element type 99/,
    );

    // 12. Troncamenti mid-KV (su scalare letto, su skip scalare, su string)
    const truncMidKv = new GgufBuilder()
      .header(2, 3)
      .kvString("general.architecture", "qwen35")
      .pushString("qwen35.context_length")
      .pushUint32(GGUF_TYPE.UINT32)
      .build();
    await expect(parseGgufMetadata(writeFixture("trunc-mid-kv", truncMidKv))).rejects.toThrow(
      /truncated/i,
    );

    const truncSkipScalar = new GgufBuilder()
      .header(1, 3)
      .pushString("a")
      .pushUint32(GGUF_TYPE.FLOAT64)
      .pushUint32(0) // solo 4 byte invece di 8 -> extends past EOF
      .build();
    await expect(parseGgufMetadata(writeFixture("trunc-skip-scalar", truncSkipScalar))).rejects.toThrow(
      /past end of file/i,
    );
  });
});
