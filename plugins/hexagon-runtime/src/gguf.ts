/**
 * gguf.ts — Parser binario GGUF nativo in streaming per Node.js.
 *
 * Legge esclusivamente l'header e i metadati KV tramite FileHandle.read con buffer
 * da 64 KiB e seek su stringhe/array non necessari, senza mai caricare l'intero
 * file .gguf in memoria. Replica 1:1 semantica, bounds e mapping di inspect-gguf.ps1.
 */
import { open, type FileHandle } from "node:fs/promises";

export function isNonPrimarySplitFile(fileName: string): boolean {
  const match = /-(\d+)-of-(\d+)(?:\.gguf)?$/i.exec(fileName);
  if (!match) return false;
  const shardIndex = Number.parseInt(match[1], 10);
  return Number.isFinite(shardIndex) && shardIndex > 1;
}

export interface GgufMetadata {
  architecture: string;
  model_name: string;
  context_length: number;
  embedding_length: number;
  block_count: number;
  head_count: number;
  head_count_kv: number;
  expert_count: number;
  expert_used_count: number;
  sliding_window: number;
  file_type: number;
  tokenizer_pre?: string;
  split_no?: number;
  split_count?: number;
  file_size_bytes: number;
  size_gb: number;
  quant_name: string;
  is_moe: boolean;
}

const CHUNK_SIZE = 65_536;
const HEADER_MIN_BYTES = 24n;
const MAX_KEY_LENGTH = 500n;
const MAX_STRING_LENGTH = 16n * 1024n * 1024n;
const MAX_ARRAY_NESTING_DEPTH = 64;

const ARCHITECTURE_FIELDS = [
  "context_length",
  "embedding_length",
  "block_count",
  "attention.head_count",
  "attention.head_count_kv",
  "expert_count",
  "expert_used_count",
  "attention.sliding_window",
] as const;

const FIXED_SCALAR_SIZES: Record<number, bigint> = {
  0: 1n, // uint8
  1: 1n, // int8
  2: 2n, // uint16
  3: 2n, // int16
  4: 4n, // uint32
  5: 4n, // int32
  6: 4n, // float32
  7: 1n, // bool
  10: 8n, // uint64
  11: 8n, // int64
  12: 8n, // float64
};

const QUANT_NAME_BY_FILE_TYPE: Record<number, string> = {
  0: "F32",
  1: "F16",
  2: "Q4_0",
  3: "Q4_1",
  7: "Q8_0",
  8: "Q5_0",
  9: "Q5_1",
  // general.file_type usa llama_ftype, NON ggml_type.
  10: "K-Quants",
  11: "K-Quants",
  12: "K-Quants",
  13: "K-Quants",
  14: "K-Quants",
  15: "K-Quants",
  16: "K-Quants",
  17: "K-Quants",
  18: "K-Quants",
  19: "IQ-Quants",
  20: "IQ-Quants",
  21: "K-Quants",
  22: "IQ-Quants",
  23: "IQ-Quants",
  24: "IQ-Quants",
  25: "IQ-Quants",
  26: "IQ-Quants",
  27: "IQ-Quants",
  28: "IQ-Quants",
  29: "IQ-Quants",
  30: "IQ-Quants",
  31: "IQ-Quants",
  32: "BF16",
  36: "TQ1_0",
  37: "TQ2_0",
  38: "MXFP4",
};

/** Lettore sequenziale buffered a 64 KiB con seek su FileHandle. */
class BufferedGgufReader {
  private readonly buf = new Uint8Array(CHUNK_SIZE);
  private readonly view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  private readonly decoder = new TextDecoder("utf-8");
  private bufFileStart = 0n;
  private bufPos = 0;
  private bufLen = 0;

  constructor(
    private readonly fh: FileHandle,
    readonly fileSize: bigint,
  ) {}

  get position(): bigint {
    return this.bufFileStart + BigInt(this.bufPos);
  }

  remainingBytes(): bigint {
    const pos = this.position;
    return this.fileSize > pos ? this.fileSize - pos : 0n;
  }

  private async ensureBytes(needed: number, truncatedMsg: string): Promise<void> {
    const available = this.bufLen - this.bufPos;
    if (available >= needed) return;

    if (BigInt(needed) > this.remainingBytes()) {
      throw new Error(truncatedMsg);
    }

    if (available > 0) {
      this.buf.copyWithin(0, this.bufPos, this.bufLen);
    }
    this.bufFileStart += BigInt(this.bufPos);
    this.bufPos = 0;
    this.bufLen = available;

    while (this.bufLen < needed) {
      const readOffset = Number(this.bufFileStart) + this.bufLen;
      const { bytesRead } = await this.fh.read(
        this.buf,
        this.bufLen,
        CHUNK_SIZE - this.bufLen,
        readOffset,
      );
      if (bytesRead === 0) {
        throw new Error(truncatedMsg);
      }
      this.bufLen += bytesRead;
    }
  }

  async skip(count: bigint): Promise<void> {
    if (count === 0n) return;
    if (count > this.remainingBytes()) {
      throw new Error("GGUF metadata extends past end of file");
    }
    const available = BigInt(this.bufLen - this.bufPos);
    if (count <= available) {
      this.bufPos += Number(count);
      return;
    }
    // Salta direttamente senza leggere i byte intermedi su buffer grandi.
    this.bufFileStart = this.position + count;
    this.bufPos = 0;
    this.bufLen = 0;
  }

  async readMagic(): Promise<string> {
    if (this.fileSize < 4n) {
      throw new Error("GGUF magic header invalid");
    }
    await this.ensureBytes(4, "GGUF magic header invalid");
    const magic = String.fromCharCode(
      this.buf[this.bufPos],
      this.buf[this.bufPos + 1],
      this.buf[this.bufPos + 2],
      this.buf[this.bufPos + 3],
    );
    this.bufPos += 4;
    return magic;
  }

  async readUint16(): Promise<number> {
    await this.ensureBytes(2, "GGUF file truncated or incomplete");
    const val = this.view.getUint16(this.bufPos, true);
    this.bufPos += 2;
    return val;
  }

  async readInt16(): Promise<number> {
    await this.ensureBytes(2, "GGUF file truncated or incomplete");
    const val = this.view.getInt16(this.bufPos, true);
    this.bufPos += 2;
    return val;
  }

  async readUint32(): Promise<number> {
    await this.ensureBytes(4, "GGUF file truncated or incomplete");
    const val = this.view.getUint32(this.bufPos, true);
    this.bufPos += 4;
    return val;
  }

  async readInt32(): Promise<number> {
    await this.ensureBytes(4, "GGUF file truncated or incomplete");
    const val = this.view.getInt32(this.bufPos, true);
    this.bufPos += 4;
    return val;
  }

  async readUint64(): Promise<bigint> {
    await this.ensureBytes(8, "GGUF file truncated or incomplete");
    const val = this.view.getBigUint64(this.bufPos, true);
    this.bufPos += 8;
    return val;
  }

  async readInt64(): Promise<bigint> {
    await this.ensureBytes(8, "GGUF file truncated or incomplete");
    const val = this.view.getBigInt64(this.bufPos, true);
    this.bufPos += 8;
    return val;
  }

  async readString(len: bigint, maxLen: bigint, lengthError: string): Promise<string> {
    if (len > maxLen || len > this.remainingBytes()) {
      throw new Error(lengthError);
    }
    const n = Number(len);
    if (n === 0) return "";
    if (n <= CHUNK_SIZE) {
      await this.ensureBytes(n, "GGUF file truncated while reading string/bytes");
      const text = this.decoder.decode(this.buf.subarray(this.bufPos, this.bufPos + n));
      this.bufPos += n;
      return text;
    }

    const out = new Uint8Array(n);
    let filled = 0;
    const available = this.bufLen - this.bufPos;
    if (available > 0) {
      out.set(this.buf.subarray(this.bufPos, this.bufPos + available), 0);
      this.bufPos += available;
      filled += available;
    }
    let nextPos = Number(this.bufFileStart) + this.bufPos;
    while (filled < n) {
      const { bytesRead } = await this.fh.read(out, filled, n - filled, nextPos);
      if (bytesRead === 0) {
        throw new Error("GGUF file truncated while reading string/bytes");
      }
      filled += bytesRead;
      nextPos += bytesRead;
    }
    this.bufFileStart = BigInt(nextPos);
    this.bufPos = 0;
    this.bufLen = 0;
    return this.decoder.decode(out);
  }
}

async function skipString(reader: BufferedGgufReader): Promise<void> {
  const sl = await reader.readUint64();
  if (sl > MAX_STRING_LENGTH || sl > reader.remainingBytes()) {
    throw new Error("GGUF metadata string length invalid");
  }
  await reader.skip(sl);
}

async function skipArray(reader: BufferedGgufReader, depth: number): Promise<void> {
  if (depth > MAX_ARRAY_NESTING_DEPTH) {
    throw new Error("GGUF array nesting depth exceeded");
  }
  const elemType = await reader.readUint32();
  const arrLen = await reader.readUint64();
  const remaining = reader.remainingBytes();
  const fixedSize = FIXED_SCALAR_SIZES[elemType];

  if (fixedSize !== undefined) {
    if (arrLen > remaining / fixedSize) {
      throw new Error("GGUF array length exceeds remaining file size");
    }
    await reader.skip(arrLen * fixedSize);
    return;
  }
  if (elemType === 8) {
    if (arrLen > remaining / 8n) {
      throw new Error("GGUF string array length exceeds remaining file size");
    }
    for (let a = 0n; a < arrLen; a++) {
      await skipString(reader);
    }
    return;
  }
  if (elemType === 9) {
    if (arrLen > remaining / 12n) {
      throw new Error("GGUF nested array length exceeds remaining file size");
    }
    for (let a = 0n; a < arrLen; a++) {
      await skipArray(reader, depth + 1);
    }
    return;
  }
  throw new Error(`Unsupported GGUF metadata array element type ${elemType}`);
}

function isTrackedNumericKey(key: string): boolean {
  if (key === "general.file_type" || key === "split.no" || key === "split.count") return true;
  return ARCHITECTURE_FIELDS.some((field) => key.endsWith(`.${field}`));
}

function resolveField(
  numericKvs: Map<string, bigint>,
  arch: string,
  field: string,
): bigint {
  if (arch.length > 0) {
    const direct = numericKvs.get(`${arch}.${field}`);
    if (direct !== undefined) return direct;
    if (arch.toLowerCase() === "clip") {
      const clipVision = numericKvs.get(`clip.vision.${field}`);
      if (clipVision !== undefined) return clipVision;
    }
    return 0n;
  }
  const suffix = `.${field}`;
  for (const [key, value] of numericKvs) {
    if (key.endsWith(suffix) && !key.toLowerCase().startsWith("clip.")) {
      return value;
    }
  }
  return 0n;
}

/**
 * Estrae i metadati dall'header GGUF in streaming chunked (senza leggere i tensori).
 */
export async function parseGgufMetadata(filePath: string): Promise<GgufMetadata> {
  const fh = await open(filePath, "r");
  let fileSize = 0n;
  let architecture = "";
  let modelName = "";
  let tokenizerPre = "";
  const numericKvs = new Map<string, bigint>();

  try {
    const st = await fh.stat();
    fileSize = BigInt(st.size);
    const reader = new BufferedGgufReader(fh, fileSize);

    const magic = await reader.readMagic();
    if (magic !== "GGUF") {
      throw new Error(`Invalid GGUF magic header '${magic}' (expected 'GGUF')`);
    }
    if (fileSize < HEADER_MIN_BYTES) {
      throw new Error("GGUF header truncated");
    }

    const version = await reader.readUint32();
    if (version < 2) {
      throw new Error(`Unsupported GGUF version ${version} (minimum supported: 2)`);
    }

    await reader.readUint64(); // tensorCount
    const kvCount = await reader.readUint64();
    if (kvCount > reader.remainingBytes() / 12n) {
      throw new Error("GGUF metadata entry count exceeds file size");
    }

    for (let i = 0n; i < kvCount; i++) {
      const kLen = await reader.readUint64();
      const key = await reader.readString(kLen, MAX_KEY_LENGTH, "GGUF metadata key length invalid");
      const valType = await reader.readUint32();

      switch (valType) {
        case 8: {
          const sLen = await reader.readUint64();
          if (key === "general.architecture") {
            architecture = await reader.readString(
              sLen,
              MAX_STRING_LENGTH,
              "GGUF metadata string length invalid",
            );
          } else if (key === "general.name") {
            modelName = await reader.readString(
              sLen,
              MAX_STRING_LENGTH,
              "GGUF metadata string length invalid",
            );
          } else if (key === "tokenizer.ggml.pre") {
            tokenizerPre = await reader.readString(
              sLen,
              MAX_STRING_LENGTH,
              "GGUF metadata string length invalid",
            );
          } else {
            if (sLen > MAX_STRING_LENGTH || sLen > reader.remainingBytes()) {
              throw new Error("GGUF metadata string length invalid");
            }
            await reader.skip(sLen);
          }
          break;
        }
        case 2: {
          const v = BigInt(await reader.readUint16());
          if (isTrackedNumericKey(key)) numericKvs.set(key, v);
          break;
        }
        case 3: {
          const v = await reader.readInt16();
          if (v >= 0 && isTrackedNumericKey(key)) numericKvs.set(key, BigInt(v));
          break;
        }
        case 4: {
          const v = BigInt(await reader.readUint32());
          if (isTrackedNumericKey(key)) numericKvs.set(key, v);
          break;
        }
        case 5: {
          const v = await reader.readInt32();
          if (v >= 0 && isTrackedNumericKey(key)) numericKvs.set(key, BigInt(v));
          break;
        }
        case 10: {
          const v = await reader.readUint64();
          if (isTrackedNumericKey(key)) numericKvs.set(key, v);
          break;
        }
        case 11: {
          const v = await reader.readInt64();
          if (v >= 0n && isTrackedNumericKey(key)) numericKvs.set(key, v);
          break;
        }
        case 9: {
          await skipArray(reader, 0);
          break;
        }
        default: {
          const scalarSize = FIXED_SCALAR_SIZES[valType];
          if (scalarSize === undefined) {
            throw new Error(`Unsupported GGUF metadata value type ${valType}`);
          }
          await reader.skip(scalarSize);
          break;
        }
      }
    }
  } finally {
    await fh.close();
  }

  const fileTypeVal = numericKvs.get("general.file_type");
  const fileType =
    fileTypeVal !== undefined && fileTypeVal <= 0xffff_ffffn ? Number(fileTypeVal) : 0;

  const contextLength = Number(resolveField(numericKvs, architecture, "context_length"));
  const embeddingLength = Number(resolveField(numericKvs, architecture, "embedding_length"));
  const blockCount = Number(resolveField(numericKvs, architecture, "block_count"));
  const headCountBig = resolveField(numericKvs, architecture, "attention.head_count");
  let headCountKvBig = resolveField(numericKvs, architecture, "attention.head_count_kv");
  if (headCountKvBig === 0n && headCountBig > 0n) {
    headCountKvBig = headCountBig;
  }
  const headCount = Number(headCountBig);
  const headCountKv = Number(headCountKvBig);
  const expertCount = Number(resolveField(numericKvs, architecture, "expert_count"));
  const expertUsedCount = Number(resolveField(numericKvs, architecture, "expert_used_count"));
  const slidingWindow = Number(resolveField(numericKvs, architecture, "attention.sliding_window"));

  const fileSizeBytes = Number(fileSize);
  const sizeGb = Math.round((fileSizeBytes / 1_073_741_824) * 100) / 100;
  const quantName = QUANT_NAME_BY_FILE_TYPE[fileType] ?? `Type_${fileType}`;
  const isMoe = expertCount > 0 && expertUsedCount > 0;
  const splitNoVal = numericKvs.get("split.no");
  const splitCountVal = numericKvs.get("split.count");

  return {
    architecture,
    model_name: modelName,
    context_length: contextLength,
    embedding_length: embeddingLength,
    block_count: blockCount,
    head_count: headCount,
    head_count_kv: headCountKv,
    expert_count: expertCount,
    expert_used_count: expertUsedCount,
    sliding_window: slidingWindow,
    file_type: fileType,
    ...(tokenizerPre ? { tokenizer_pre: tokenizerPre } : {}),
    ...(splitNoVal !== undefined ? { split_no: Number(splitNoVal) } : {}),
    ...(splitCountVal !== undefined ? { split_count: Number(splitCountVal) } : {}),
    file_size_bytes: fileSizeBytes,
    size_gb: sizeGb,
    quant_name: quantName,
    is_moe: isMoe,
  };
}
