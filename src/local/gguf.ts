/**
 * GGUF header reader, pure TypeScript. It reads the header and the tensor table only, never the
 * weights, so an 8 GiB model costs a few megabytes of reads.
 */
import fs from "node:fs";

/** The least a parser needs from a file; a test can hand in a Buffer. */
export interface ByteSource {
  size: number;
  readSync(offset: number, length: number): Buffer;
}

export interface TensorInfo {
  name: string;
  shape: number[];
  type: number;
  offset: number;
  elements: number;
}

export interface GgufInfo {
  valid: boolean;
  /** Why this is not a usable model, when it is not. */
  reason?: string;
  version?: number;
  architecture?: string | null;
  name?: string | null;
  fileType?: string | null;
  sizeLabel?: string | null;
  contextLength?: number | null;
  blockCount?: number | null;
  embeddingLength?: number | null;
  parameterCount?: number | null;
  parameterCountSource: "tensors" | "metadata" | "unknown";
  quantization?: string | null;
  quantizationSource: "tensors" | "file-type" | "filename" | "unknown";
  tensorCount: number;
  /** Bytes of magic, metadata and the tensor table. */
  headerBytes?: number | null;
  /** null when a tensor type is not one this reader knows. */
  truncated?: boolean | null;
  /** Where the weights end in a complete file. */
  dataEnd?: number | null;
  vocabularyOnly: boolean;
}

export class GgufError extends Error {}

/** The bytes `GGUF` as a little-endian word, which is how llama.cpp writes and checks it. */
const MAGIC = 0x46554747;
const HEADER_CAP = 256 * 1024 * 1024;
const CHUNK = 1024 * 1024;

/** ggml tensor types: block size and bytes per block, as llama.cpp defines them. */
export const GGML_TYPES: Record<number, { name: string; block: number; bytes: number }> = {
  0: { name: "F32", block: 1, bytes: 4 },
  1: { name: "F16", block: 1, bytes: 2 },
  2: { name: "Q4_0", block: 32, bytes: 18 },
  3: { name: "Q4_1", block: 32, bytes: 20 },
  6: { name: "Q5_0", block: 32, bytes: 22 },
  7: { name: "Q5_1", block: 32, bytes: 24 },
  8: { name: "Q8_0", block: 32, bytes: 34 },
  9: { name: "Q8_1", block: 32, bytes: 36 },
  10: { name: "Q2_K", block: 256, bytes: 84 },
  11: { name: "Q3_K", block: 256, bytes: 110 },
  12: { name: "Q4_K", block: 256, bytes: 144 },
  13: { name: "Q5_K", block: 256, bytes: 176 },
  14: { name: "Q6_K", block: 256, bytes: 210 },
  15: { name: "Q8_K", block: 256, bytes: 292 },
  16: { name: "IQ2_XXS", block: 256, bytes: 66 },
  17: { name: "IQ2_XS", block: 256, bytes: 74 },
  18: { name: "IQ3_XXS", block: 256, bytes: 98 },
  19: { name: "IQ1_S", block: 256, bytes: 50 },
  20: { name: "IQ4_NL", block: 32, bytes: 18 },
  21: { name: "IQ3_S", block: 256, bytes: 110 },
  22: { name: "IQ2_S", block: 256, bytes: 82 },
  23: { name: "IQ4_XS", block: 256, bytes: 136 },
  24: { name: "I8", block: 1, bytes: 1 },
  25: { name: "I16", block: 1, bytes: 2 },
  26: { name: "I32", block: 1, bytes: 4 },
  27: { name: "I64", block: 1, bytes: 8 },
  28: { name: "F64", block: 1, bytes: 8 },
  29: { name: "IQ1_M", block: 256, bytes: 56 },
  30: { name: "BF16", block: 1, bytes: 2 },
  34: { name: "TQ1_0", block: 256, bytes: 55 },
  35: { name: "TQ2_0", block: 256, bytes: 83 },
};

/** `general.file_type` as llama.cpp writes it. */
export const FILE_TYPES: Record<number, string> = {
  0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 4: "Q4_1", 5: "Q5_0", 6: "Q5_1", 7: "Q2_K", 8: "Q3_K_S", 9: "Q3_K_M", 10: "Q3_K_L",
  11: "Q4_K_S", 12: "Q4_K_M", 13: "Q5_K_S", 14: "Q5_K_M", 15: "Q6_K", 16: "IQ2_XXS", 17: "IQ2_XS", 18: "IQ2_S", 19: "IQ3_XXS",
  20: "IQ1_S", 21: "IQ4_NL", 22: "IQ3_S", 23: "IQ2_M", 24: "IQ4_XS", 25: "IQ1_M", 26: "BF16", 27: "TQ1_0", 28: "TQ2_0", 29: "MXFP4",
};

const enum ValueType {
  Uint8 = 0, Int8 = 1, Uint16 = 2, Int16 = 3, Uint32 = 4, Int32 = 5, Float32 = 6, Bool = 7, String = 8, Array = 9,
  Uint64 = 10, Int64 = 11, Float64 = 12,
}

type Scalar = number | boolean | string | null;

/**
 * Reads the header through a window that grows on demand, so a tokenizer table of a few
 * megabytes is traversed without holding the file and without re-reading.
 */
class Reader {
  private buffer: Buffer;
  private fileStart = 0;
  private pos = 0;
  private exhausted = false;

  constructor(private readonly source: ByteSource, private readonly cap: number) {
    this.buffer = source.size > 0 ? source.readSync(0, Math.min(source.size, CHUNK)) : Buffer.alloc(0);
    if (this.buffer.length === 0) this.exhausted = true;
  }

  get offset(): number {
    return this.fileStart + this.pos;
  }

  private need(count: number): void {
    for (;;) {
      if (this.pos + count <= this.buffer.length) return;
      if (this.exhausted) throw new GgufError("the file ends inside the header");
      if (this.buffer.length - this.pos >= this.cap) throw new GgufError("the header is larger than this reader allows");
      const fileEnd = this.fileStart + this.buffer.length;
      if (fileEnd >= this.source.size) {
        this.exhausted = true;
        continue;
      }
      // Drop what has already been read before growing, so memory tracks the header, not the file.
      if (this.pos > 0) {
        this.buffer = this.buffer.subarray(this.pos);
        this.fileStart += this.pos;
        this.pos = 0;
      }
      const from = this.fileStart + this.buffer.length;
      const want = Math.min(this.source.size - from, Math.max(CHUNK, this.buffer.length));
      const more = this.source.readSync(from, want);
      if (!more.length) {
        this.exhausted = true;
        continue;
      }
      this.buffer = Buffer.concat([this.buffer, more]);
    }
  }

  bytes(count: number): Buffer {
    this.need(count);
    const out = Buffer.from(this.buffer.subarray(this.pos, this.pos + count));
    this.pos += count;
    return out;
  }

  u8(): number { this.need(1); const v = this.buffer[this.pos]; this.pos += 1; return v; }
  i8(): number { this.need(1); const v = this.buffer.readInt8(this.pos); this.pos += 1; return v; }
  u16(): number { this.need(2); const v = this.buffer.readUInt16LE(this.pos); this.pos += 2; return v; }
  i16(): number { this.need(2); const v = this.buffer.readInt16LE(this.pos); this.pos += 2; return v; }
  u32(): number { this.need(4); const v = this.buffer.readUInt32LE(this.pos); this.pos += 4; return v; }
  i32(): number { this.need(4); const v = this.buffer.readInt32LE(this.pos); this.pos += 4; return v; }
  f32(): number { this.need(4); const v = this.buffer.readFloatLE(this.pos); this.pos += 4; return v; }
  f64(): number { this.need(8); const v = this.buffer.readDoubleLE(this.pos); this.pos += 8; return v; }
  u64(): bigint { this.need(8); const v = this.buffer.readBigUInt64LE(this.pos); this.pos += 8; return v; }
  i64(): bigint { this.need(8); const v = this.buffer.readBigInt64LE(this.pos); this.pos += 8; return v; }
  string(): string {
    const raw = this.u64();
    if (raw > BigInt(Math.min(this.cap, Number.MAX_SAFE_INTEGER))) throw new GgufError("a string length exceeds the file");
    return this.bytes(Number(raw)).toString("utf8");
  }

  /** A count that is plausible; anything else is a corrupt header. */
  count(cap: number): number {
    const raw = this.u64();
    if (raw > BigInt(cap)) throw new GgufError("a count field is not plausible");
    return Number(raw);
  }
}

function readValue(reader: Reader, type: number): Scalar {
  switch (type) {
    case ValueType.Uint8: return reader.u8();
    case ValueType.Int8: return reader.i8();
    case ValueType.Uint16: return reader.u16();
    case ValueType.Int16: return reader.i16();
    case ValueType.Uint32: return reader.u32();
    case ValueType.Int32: return reader.i32();
    case ValueType.Float32: return reader.f32();
    case ValueType.Bool: return reader.u8() !== 0;
    case ValueType.String: return reader.string();
    case ValueType.Uint64: return Number(reader.u64());
    case ValueType.Int64: return Number(reader.i64());
    case ValueType.Float64: return reader.f64();
    case ValueType.Array: {
      const elementType = reader.u32();
      const items = reader.count(500_000_000);
      for (let i = 0; i < items; i++) readValue(reader, elementType);
      return null;
    }
    default:
      throw new GgufError(`unknown metadata value type ${type}`);
  }
}

const alignUp = (value: number, alignment: number): number => Math.ceil(value / alignment) * alignment;

const MAX_TENSORS = 100_000;
const MAX_KEYS = 10_000;

function numeric(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

/** `general.parameter_count` is written in billions by some converters and as a count by others. */
function parameterCountFromMetadata(value: unknown): number | null {
  const n = numeric(value);
  if (n === null) return null;
  return n < 10_000 ? Math.round(n * 1e9) : n;
}

/** Bytes a tensor occupies, or null for a type this reader does not know. */
export function tensorBytes(tensor: { elements: number; type: number }): number | null {
  const traits = GGML_TYPES[tensor.type];
  if (!traits) return null;
  return Math.ceil(tensor.elements / traits.block) * traits.bytes;
}

/** Parse the header of a GGUF model. A bad file is reported, never thrown. */
export function ggufInfo(source: ByteSource): GgufInfo {
  const info = {
    valid: false,
    parameterCountSource: "unknown",
    quantizationSource: "unknown",
    tensorCount: 0,
    headerBytes: null,
    truncated: null,
    dataEnd: null,
    vocabularyOnly: false,
  } as GgufInfo;
  const fail = (reason: string): GgufInfo => ({ ...info, valid: false, reason });
  if (source.size < 24) return fail("the file is too small to hold a GGUF header");
  const reader = new Reader(source, HEADER_CAP);
  const metadata = new Map<string, Scalar>();
  const tensors: TensorInfo[] = [];
  try {
    if (reader.u32() !== MAGIC) return fail("not a GGUF file: the magic number is missing");
    const version = reader.u32();
    if (version < 2 || version > 3) return fail(`GGUF version ${version} is not supported by this reader`);
    info.version = version;
    const tensorCount = reader.count(MAX_TENSORS);
    const keyCount = reader.count(MAX_KEYS);
    for (let i = 0; i < keyCount; i++) {
      const key = reader.string();
      const type = reader.u32();
      const value = readValue(reader, type);
      if (value !== null) metadata.set(key, value);
    }
    for (let i = 0; i < tensorCount; i++) {
      const name = reader.string();
      // The dimension count is 32 bits; the dimensions, the type's position and the offset are not.
      const dimensions = reader.u32();
      if (dimensions > 8) throw new GgufError("a tensor has more dimensions than any model does");
      const shape: number[] = [];
      for (let d = 0; d < dimensions; d++) shape.push(reader.count(Number.MAX_SAFE_INTEGER));
      const type = reader.u32();
      const offset = reader.count(Number.MAX_SAFE_INTEGER);
      tensors.push({ name, shape, type, offset, elements: shape.reduce((a, b) => a * b, 1) });
    }
  } catch (err) {
    return fail(err instanceof GgufError ? err.message : "the header could not be read");
  }

  info.tensorCount = tensors.length;
  info.headerBytes = reader.offset;
  const text = (key: string): string | null => {
    const value = metadata.get(key);
    return typeof value === "string" && value ? value : null;
  };
  const number = (key: string): number | null => numeric(metadata.get(key));
  const architecture = text("general.architecture");
  const generalType = text("general.type");
  const basename = text("general.basename") || "";
  const looksLikeVocabulary = /^(ggml-vocab|ggml-tokenizer|tokenizer[-_.]?vocab)/i.test(basename);
  info.architecture = architecture;
  info.name = text("general.name");
  info.sizeLabel = text("general.size_label");
  info.vocabularyOnly = generalType === "vocab" || generalType === "tokenizer" || looksLikeVocabulary || tensors.length === 0;
  if (info.vocabularyOnly) return { ...info, valid: false, reason: "a vocabulary or tokenizer file, not a model" };
  if (!architecture) return fail("the header names no architecture");

  const fileType = number("general.file_type");
  info.fileType = fileType !== null && FILE_TYPES[fileType] ? FILE_TYPES[fileType] : null;
  if (architecture) {
    info.contextLength = number(`${architecture}.context_length`);
    info.blockCount = number(`${architecture}.block_count`);
    info.embeddingLength = number(`${architecture}.embedding_length`);
  }

  // Parameters come from the tensor shapes; tensors that share storage (one offset) are counted once.
  const storage = new Map<number, number>();
  for (const tensor of tensors) storage.set(tensor.offset, Math.max(storage.get(tensor.offset) || 0, tensor.elements));
  const fromTensors = [...storage.values()].reduce((sum, n) => sum + n, 0);
  const fromMetadata = parameterCountFromMetadata(metadata.get("general.parameter_count"));
  if (fromTensors > 0) {
    info.parameterCount = fromTensors;
    info.parameterCountSource = "tensors";
  } else if (fromMetadata) {
    info.parameterCount = fromMetadata;
    info.parameterCountSource = "metadata";
  }

  // Quantisation is what the block weights are stored as, not what the file name claims.
  const tally = new Map<string, number>();
  for (const tensor of tensors) {
    const traits = GGML_TYPES[tensor.type];
    if (traits && /^blk\./.test(tensor.name)) tally.set(traits.name, (tally.get(traits.name) || 0) + 1);
  }
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const dominant = ranked[0];
  if (dominant) {
    // The main type, plus any other the block weights use: `Q4_K+Q6_K` rather than a guess at the recipe name.
    info.quantization = ranked.filter(([, n]) => n >= Math.max(1, dominant[1] / 20)).map(([name]) => name).join("+");
    info.quantizationSource = "tensors";
  } else if (info.fileType) {
    info.quantization = info.fileType;
    info.quantizationSource = "file-type";
  }

  // Whether the file holds everything the tensor table promises.
  const alignment = numeric(metadata.get("general.alignment")) || 32;
  const dataStart = alignUp(reader.offset, alignment);
  let end = dataStart;
  let known = true;
  for (const tensor of tensors) {
    const bytes = tensorBytes(tensor);
    if (bytes === null) {
      known = false;
      continue;
    }
    end = Math.max(end, dataStart + tensor.offset + bytes);
  }
  if (known && tensors.length) {
    info.dataEnd = end;
    // Some writers pad the last tensor out to the alignment; a little slack is not corruption.
    const slack = Math.max(alignment * tensors.length, 1024 * 1024);
    info.truncated = source.size < end;
    if (!info.truncated && source.size > end + Math.max(slack, source.size * 0.02)) {
      return fail(`the file holds ${source.size - end} bytes beyond its tensor table`);
    }
  }
  info.valid = true;
  return info;
}

/** A GGUF file on disk: the header and tensor table are read, the weights are not. */
export function ggufInfoFromFile(path: string): GgufInfo {
  const unreadable = { parameterCountSource: "unknown" as const, quantizationSource: "unknown" as const, tensorCount: 0, headerBytes: null, truncated: null, dataEnd: null, vocabularyOnly: false };
  let handle: number | null = null;
  try {
    handle = fs.openSync(path, "r");
    const { size } = fs.fstatSync(handle);
    const fd = handle;
    return ggufInfo({
      size,
      readSync: (offset, length) => {
        const buffer = Buffer.alloc(length);
        let read = 0;
        while (read < length) {
          const n = fs.readSync(fd, buffer, read, length - read, offset + read);
          if (n <= 0) break;
          read += n;
        }
        return read === length ? buffer : buffer.subarray(0, read);
      },
    });
  } catch (err) {
    return { valid: false, reason: (err as Error).message, ...unreadable };
  } finally {
    if (handle !== null) {
      try {
        fs.closeSync(handle);
      } catch {
        /* closing a read-only handle cannot lose data */
      }
    }
  }
}

/** A GGUF header already in memory: tests, small files. */
export function ggufInfoFromBuffer(buffer: Buffer): GgufInfo {
  return ggufInfo({ size: buffer.length, readSync: (offset, length) => buffer.subarray(offset, offset + length) });
}

export { CHUNK, HEADER_CAP, parameterCountFromMetadata, MAX_KEYS, MAX_TENSORS, Reader };
