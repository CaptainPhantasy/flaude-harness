import assert from "node:assert/strict";
import crypto from "node:crypto";
import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { loadRegistry } from "../src/core/registry";
import { ggufInfoFromBuffer, HEADER_CAP, Reader } from "../src/local/gguf";
import {
  familyOf,
  formatParameters,
  hashFile,
  LibraryEntry,
  loadLibraryConfig,
  quantizationFromName,
  readMlxFolder,
  registerOllamaModels,
  saveLibraryConfig,
  scanLibrary,
} from "../src/local/scan";
import { listLocalServers, reapOrphanedServers, RunningServer, startLocalServer, stopLocalServer } from "../src/local/serve";

/** A byte writer for GGUF fields: little-endian, lengths as 64-bit. */
class Writer {
  private parts: Buffer[] = [];
  get length(): number {
    return this.parts.reduce((n, part) => n + part.length, 0);
  }
  u32(n: number): this {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n >>> 0);
    return this.raw(b);
  }
  u64(n: number | bigint): this {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return this.raw(b);
  }
  f32(n: number): this {
    const b = Buffer.alloc(4);
    b.writeFloatLE(n);
    return this.raw(b);
  }
  str(text: string): this {
    const b = Buffer.from(text, "utf8");
    this.u64(b.length);
    return this.raw(b);
  }
  raw(b: Buffer): this {
    this.parts.push(b);
    return this;
  }
  bytes(): Buffer {
    return Buffer.concat(this.parts);
  }
}

interface Tensor {
  name: string;
  shape: number[];
  type: number;
  offset?: number;
}

const BYTES_PER_ELEMENT: Record<number, number> = { 0: 4, 1: 2 };

/** A small, valid GGUF written field by field, the way llama.cpp lays one out. */
function ggufFixture(options: { tensors?: Tensor[]; tokens?: number; type?: string } = {}): Buffer {
  const tensors = options.tensors ?? [];
  const header = new Writer().u32(0x46554747).u32(3).u64(tensors.length).u64(options.tokens === undefined ? 7 : 8);
  header.str("general.architecture").u32(8).str("llama");
  header.str("general.name").u32(8).str("Fixture Model");
  header.str("general.type").u32(8).str(options.type ?? "model");
  header.str("general.file_type").u32(4).u32(15);
  header.str("llama.context_length").u32(4).u32(8192);
  header.str("llama.block_count").u32(4).u32(2);
  header.str("llama.embedding_length").u32(4).u32(64);
  if (options.tokens !== undefined) {
    header.str("tokenizer.ggml.tokens").u32(9).u32(8).u64(options.tokens);
    for (let i = 0; i < options.tokens; i++) header.str(`token-${String(i).padStart(8, "0")}-xxxxxxxxxxxx`);
  }
  for (const tensor of tensors) {
    header.str(tensor.name).u32(tensor.shape.length);
    for (const dimension of tensor.shape) header.u64(dimension);
    header.u32(tensor.type);
    header.u64(tensor.offset ?? 0);
  }
  const head = header.bytes();
  const dataStart = Math.ceil(head.length / 32) * 32;
  let end = dataStart;
  for (const tensor of tensors) {
    const bytes = tensor.shape.reduce((a, b) => a * b, 1) * (BYTES_PER_ELEMENT[tensor.type] ?? 0);
    end = Math.max(end, dataStart + (tensor.offset ?? 0) + bytes);
  }
  return Buffer.concat([head, Buffer.alloc(dataStart - head.length), Buffer.alloc(end - dataStart, 7)]);
}

const TENSORS: Tensor[] = [
  { name: "token_embd.weight", shape: [64, 32], type: 0, offset: 0 },
  { name: "blk.0.attn.weight", shape: [64, 64], type: 1, offset: 8192 },
  // Shares storage with the embedding, as tied models do.
  { name: "output.weight", shape: [64, 32], type: 0, offset: 0 },
];

const made: string[] = [];
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flaude-local-"));
  made.push(dir);
  return dir;
};
after(() => {
  // These folders are this file's own; nothing in them is wanted afterwards.
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const write = (dir: string, name: string, content: string | Buffer): string => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

test("gguf: a valid header reads back what was written, without touching the weights", () => {
  const info = ggufInfoFromBuffer(ggufFixture({ tensors: TENSORS }));
  assert.equal(info.valid, true, info.reason);
  assert.equal(info.version, 3);
  assert.equal(info.architecture, "llama");
  assert.equal(info.name, "Fixture Model");
  assert.equal(info.contextLength, 8192);
  assert.equal(info.blockCount, 2);
  assert.equal(info.embeddingLength, 64);
  assert.equal(info.tensorCount, 3);
  // 64x32 in F32 plus 64x64 in F16; the tied output tensor shares storage and is not counted twice.
  assert.equal(info.parameterCount, 64 * 32 + 64 * 64);
  assert.equal(info.parameterCountSource, "tensors");
  assert.equal(info.quantization, "F16", "the block weights decide the quantisation, not the file type field");
  assert.equal(info.quantizationSource, "tensors");
  assert.equal(info.truncated, false);
  assert.ok(info.headerBytes !== null && info.headerBytes! > 100 && info.headerBytes! < 1024, String(info.headerBytes));
  assert.equal(info.vocabularyOnly, false);
});

test("gguf: a header larger than one read window is parsed across window growth", () => {
  // 250,000 tokens of about 36 bytes: far past the reader's one-mebibyte window.
  const info = ggufInfoFromBuffer(ggufFixture({ tensors: TENSORS, tokens: 250_000 }));
  assert.equal(info.valid, true, info.reason);
  assert.equal(info.contextLength, 8192);
  assert.equal(info.tensorCount, 3);
  assert.equal(info.parameterCount, 64 * 32 + 64 * 64);
  assert.ok(info.headerBytes! > 8_000_000);
});

test("gguf: truncation, a bad magic, a vocabulary file and an unknown version are reported, never thrown", () => {
  const whole = ggufFixture({ tensors: TENSORS });
  const cut = ggufInfoFromBuffer(whole.subarray(0, whole.length - 4096));
  assert.equal(cut.valid, true);
  assert.equal(cut.truncated, true);
  assert.equal(cut.dataEnd, whole.length);

  const magic = Buffer.from(whole);
  magic.writeUInt32LE(0x47475546, 0);
  assert.match(ggufInfoFromBuffer(magic).reason!, /magic number is missing/);

  const version = Buffer.from(whole);
  version.writeUInt32LE(4, 4);
  assert.match(ggufInfoFromBuffer(version).reason!, /version 4 is not supported/);

  const vocabulary = ggufInfoFromBuffer(ggufFixture({ type: "vocab" }));
  assert.equal(vocabulary.vocabularyOnly, true);
  assert.equal(vocabulary.valid, false);

  const empty = ggufInfoFromBuffer(ggufFixture());
  assert.equal(empty.vocabularyOnly, true, "a file with no tensors is not a model");
  assert.match(ggufInfoFromBuffer(Buffer.alloc(10)).reason!, /too small/);
});

test("gguf: the reader refuses a field whose length or count cannot be true", () => {
  const bogus = new Writer().u32(0x46554747).u32(3).u64(1).u64(0).str("x").u32(2).u64(99).bytes();
  assert.match(ggufInfoFromBuffer(bogus).reason!, /count field is not plausible|ends inside the header/);
  const stringTooLong = new Writer().u32(0x46554747).u32(3).u64(0).u64(1).u64(2 ** 48).bytes();
  assert.match(ggufInfoFromBuffer(stringTooLong).reason!, /length|ends inside the header/);
  assert.throws(() => new Reader({ size: 2 ** 40, readSync: () => Buffer.alloc(0) }, 16).u64(), /header|window|allow/);
  assert.ok(HEADER_CAP >= 64 * 1024 * 1024);
});

test("gguf: the real models on this machine, when their folders are reachable", { skip: process.platform === "win32" }, async () => {
  const { ggufInfoFromFile } = await import("../src/local/gguf");
  const f16 = "/Volumes/SanDisk1Tb/HFModels/Models/floyd-slm-v3-floyd-plus-locoremind-f16.gguf";
  const whole = "/Volumes/Storage/DIOXUS/google_gemma-3-12b-it-Q4_K_M.gguf";
  const partial = "/Volumes/Storage/DIOXUS/gemma-3-12b-it-Q4_K_M.gguf";
  const vocabulary = "~/llama.cpp/models/ggml-vocab-gemma-4.gguf";
  for (const file of [f16, whole, partial, vocabulary]) {
    if (!fs.existsSync(file)) {
      assert.ok(true, `${file} is not reachable from this test run; nothing to assert`);
      continue;
    }
  }
  if (fs.existsSync(f16)) {
    const info = ggufInfoFromFile(f16);
    assert.equal(info.valid, true, info.reason);
    assert.equal(info.architecture, "qwen35");
    assert.equal(info.contextLength, 262144);
    assert.equal(info.truncated, false);
    assert.ok(info.parameterCount! > 4e9 && info.parameterCount! < 4.5e9, String(info.parameterCount));
    assert.equal(fs.statSync(f16).size, info.dataEnd, "the file ends exactly where its tensor table says");
  }
  if (fs.existsSync(whole) && fs.existsSync(partial)) {
    const complete = ggufInfoFromFile(whole);
    const truncated = ggufInfoFromFile(partial);
    assert.equal(complete.truncated, false);
    assert.equal(truncated.truncated, true, "the same tensor table in a smaller file is an incomplete download");
    assert.equal(truncated.dataEnd, complete.dataEnd);
    assert.ok(fs.statSync(partial).size < truncated.dataEnd!);
  }
  if (fs.existsSync(vocabulary)) {
    const info = ggufInfoFromFile(vocabulary);
    assert.equal(info.vocabularyOnly, true);
    assert.equal(info.valid, false);
  }
});

test("names: the model beneath the quantisation, and the quantisation itself", () => {
  assert.equal(familyOf("gemma-3-12b-it-Q4_K_M.gguf"), "gemma-3-12b-it");
  assert.equal(familyOf("google_gemma-3-12b-it-Q4_K_M"), "gemma-3-12b-it");
  assert.equal(familyOf("Gemma 3 12b It"), "gemma-3-12b-it");
  assert.equal(familyOf("floyd-slm-v3-floyd-plus-locoremind-f16.gguf"), "floyd-slm-v3-floyd-plus-locoremind");
  assert.equal(familyOf("Merged_Model"), "merged-model");
  assert.equal(familyOf("qwen2.5-7b-instruct-bf16"), "qwen2.5-7b-instruct");
  assert.equal(quantizationFromName("x-Q4_K_M.gguf"), "Q4_K_M");
  assert.equal(quantizationFromName("x-IQ4_XS.gguf"), "IQ4_XS");
  assert.equal(quantizationFromName("x-Q8_0.gguf"), "Q8_0");
  assert.equal(quantizationFromName("x-f16.gguf"), "F16");
  assert.equal(quantizationFromName("chimera-beta-local:latest"), null);
  assert.equal(formatParameters(4_200_000_000), "4.2B");
  assert.equal(formatParameters(900_000_000), "900M");
  assert.equal(formatParameters(null), "unknown");
});

test("hash: identity is the content, in full below the limit and by samples above it", () => {
  const dir = tempDir();
  const a = write(dir, "a.bin", crypto.randomBytes(4096));
  const b = write(dir, "deep/b.bin", fs.readFileSync(a));
  const changed = Buffer.from(fs.readFileSync(a));
  changed[2000] ^= 0xff;
  const c = write(dir, "c.bin", changed);
  assert.equal(hashFile(a, 4096), `sha256:${crypto.createHash("sha256").update(fs.readFileSync(a)).digest("hex")}`);
  assert.equal(hashFile(a, 4096), hashFile(b, 4096), "two paths, one content");
  assert.notEqual(hashFile(a, 4096), hashFile(c, 4096));
  // Above a (here tiny) limit: three samples, and a change in the middle is still seen.
  assert.match(hashFile(a, 4096, 1024), /^sample:[0-9a-f]{64}$/);
  assert.equal(hashFile(a, 4096, 1024), hashFile(b, 4096, 1024));
  assert.notEqual(hashFile(a, 4096, 1024), hashFile(c, 4096, 1024));
  const longer = write(dir, "longer.bin", Buffer.concat([fs.readFileSync(a), Buffer.alloc(16)]));
  assert.notEqual(hashFile(a, 4096, 1024), hashFile(longer, 4112, 1024), "the size is part of the identity");
});

test("mlx: a folder is an MLX model when it has a config with a model type and weights beside it", () => {
  const dir = tempDir();
  assert.equal(readMlxFolder(dir), null, "an empty folder is not a model");
  const config = { model_type: "qwen3_5", hidden_size: 256, max_position_embeddings: 4096, torch_dtype: "bfloat16", _name_or_path: "/elsewhere/floyd-mlx" };
  write(dir, "config.json", JSON.stringify(config));
  assert.equal(readMlxFolder(dir), null, "a config without weights is not a model");
  write(dir, "1.safetensors", Buffer.alloc(2048));
  write(dir, "shard/2.safetensors", Buffer.alloc(1024));
  const found = readMlxFolder(dir)!;
  assert.equal(found.weightFiles, 2);
  assert.equal(found.bytes, 3072);
  assert.equal(found.contextTokens, 4096);
  assert.equal(found.parameterCount, 1536, "2048 bytes... 3072 bytes at two bytes per parameter");
  assert.equal(found.name, "floyd-mlx", "the folder's own name is what is shown");
  assert.equal(found.quantization, null);
  const quantized = tempDir();
  write(quantized, "config.json", JSON.stringify({ ...config, quantization: { bits: 4 } }));
  write(quantized, "model.safetensors", Buffer.alloc(1000));
  assert.equal(readMlxFolder(quantized)!.quantization, "4-bit");
  assert.equal(readMlxFolder(quantized)!.parameterCount, 2000);
  write(dir, "nested/config.json", JSON.stringify({ model_type: "other" }));
  write(dir, "nested/x.safetensors", Buffer.alloc(8));
  assert.equal(readMlxFolder(path.join(dir, "nested"))!.name, "nested");
});

function fakeOllama(port: number, models: string[]): http.Server {
  const server = http.createServer((req, res) => {
    const reply = (body: unknown): void => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/tags") {
      return reply({ models: models.map((model) => ({ name: model, model, size: 6_500_000_000 })) });
    }
    if (req.url === "/api/show") {
      let text = "";
      req.on("data", (chunk: Buffer) => (text += chunk.toString()));
      req.on("end", () => {
        const name = String((JSON.parse(text || "{}") as { model?: string }).model || "");
        if (/cloud/.test(name)) return reply({ model_info: { "general.type": "cloud" }, details: { family: "gpt-oss", parameter_size: "120B" }, remote_model: "gpt-oss" });
        return reply({
          parameters: "num_ctx 16384",
          details: { family: "qwen35", parameter_size: "9.0B", quantization_level: "Q5_K_M" },
          model_info: { "general.architecture": "qwen35", "qwen35.context_length": 262144, "general.parameter_count": 9.0 },
          capabilities: ["completion", "tools", "thinking"],
        });
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return server.listen(port, "127.0.0.1");
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("scan: one entry per distinct content, duplicates listed, vocabularies skipped, MLX and Ollama found", async () => {
  const root = tempDir();
  const ollamaPort = await freePort();
  const ollama = fakeOllama(ollamaPort, ["chimera-beta-local:latest", "gpt-oss:120b-cloud"]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  try {
    const model = ggufFixture({ tensors: TENSORS });
    write(root, "one/model-Q4_K_M.gguf", model);
    write(root, "two/same-model.gguf", model);
    write(root, "three/other-F16.gguf", ggufFixture({ tensors: [TENSORS[0]] }));
    write(root, "vocab/ggml-vocab-test.gguf", ggufFixture({ type: "vocab" }));
    write(root, "tiny/model.gguf", model.subarray(0, 200));
    write(root, "cut/model-F16.gguf", model.subarray(0, model.length - 512));
    const mlxRoot = path.join(root, "mlx/floyd-mlx");
    write(mlxRoot, "config.json", JSON.stringify({ model_type: "qwen3_5", max_position_embeddings: 4096 }));
    write(mlxRoot, "a.safetensors", Buffer.alloc(4096));

    const report = await scanLibrary({ roots: [root], minBytes: 1, ollamaUrl: `http://127.0.0.1:${ollamaPort}` });
    assert.equal(report.filesVisited > 0, true);
    assert.equal(report.ollama.reachable, true);
    assert.equal(report.ollama.models, 2);
    const byId = new Map(report.entries.map((entry) => [entry.id, entry]));

    const gemma = byId.get("local-gguf/fixture-model-q4_k_m")!;
    assert.ok(gemma, `ids were ${[...byId.keys()].join(", ")}`);
    assert.equal(gemma.kind, "gguf");
    assert.equal(gemma.family, "fixture-model");
    assert.equal(gemma.path, fs.realpathSync(path.join(root, "one/model-Q4_K_M.gguf")));
    assert.deepEqual(gemma.duplicates, [fs.realpathSync(path.join(root, "two/same-model.gguf"))].map((p) => p.replace(/\/$/, "")), "the second copy is listed, not counted twice");
    assert.equal(gemma.contextTokens, 8192);
    assert.equal(gemma.contextSource, "metadata");
    assert.equal(gemma.cloud, false);
    assert.equal(gemma.registration.protocol, "openai");
    assert.equal(gemma.registration.providerId, "local-fixture-model-q4_k_m");
    assert.ok(byId.get("local-gguf/fixture-model-f16"), "a different quantisation is its own entry");
    const mlx = byId.get("local-mlx/floyd-mlx")!;
    assert.equal(mlx.kind, "mlx");
    assert.equal(mlx.contextTokens, 4096);
    assert.equal(mlx.contextSource, "config");
    assert.equal(mlx.details.parameterCountSource, "size-estimate");

    const local = byId.get("local-ollama/qwen35-9.0b-q5_k_m")!;
    assert.equal(local.kind, "ollama");
    assert.equal(local.name, "chimera-beta-local:latest");
    assert.equal(local.cloud, false);
    assert.equal(local.contextTokens, 262144);
    assert.equal(local.contextSource, "api");
    assert.equal(local.details.runtimeNumCtx, 16384, "what the server would use unless FLAUDE sets it");
    assert.equal(local.details.servedBy, "this machine");
    assert.equal(local.registration.upstream, "chimera-beta-local:latest");
    assert.equal(local.registration.options?.num_ctx, 65536);
    const cloud = report.entries.find((entry) => entry.name === "gpt-oss:120b-cloud")!;
    assert.equal(cloud.cloud, true, "a cloud variant is labelled as served elsewhere (R145)");
    assert.equal(cloud.details.servedBy, "Ollama Cloud");

    const reasons = new Map(report.skipped.map((item) => [path.basename(item.path), item.reason]));
    assert.match(reasons.get("ggml-vocab-test.gguf")!, /vocabulary|under/);
    assert.match(reasons.get("cut/model-F16.gguf") ?? reasons.get("model-F16.gguf") ?? "", /incomplete: the tensor table needs 512 more bytes/);
    assert.ok([...reasons.values()].some((reason) => /ends inside the header|too small/.test(reason)), "a fragment is skipped with a reason");
  } finally {
    ollama.close();
  }
  const unreachable = await scanLibrary({ roots: [root], minBytes: 1, ollamaUrl: "http://127.0.0.1:1" });
  assert.equal(unreachable.ollama.reachable, false);
  assert.ok(unreachable.ollama.error);
  assert.equal(unreachable.entries.some((entry) => entry.kind === "ollama"), false, "a dead Ollama is reported, not invented");
  const absent = await scanLibrary({ roots: [path.join(root, "nowhere")], ollamaUrl: null });
  assert.equal(absent.skipped[0].reason, "not found");
  assert.equal(absent.ollama.url, null);
});

test("library config: saved roots are what a scan without roots uses", async () => {
  const stateDir = tempDir();
  assert.deepEqual(loadLibraryConfig(stateDir).roots, []);
  const root = tempDir();
  write(root, "m/model-F16.gguf", ggufFixture({ tensors: TENSORS }));
  const config = saveLibraryConfig(stateDir, [root, root]);
  assert.deepEqual(config.roots, [root]);
  assert.deepEqual(loadLibraryConfig(stateDir).roots, [root]);
  const report = await scanLibrary({ stateDir, minBytes: 1, ollamaUrl: null });
  assert.deepEqual(report.roots, [root]);
  assert.equal(report.entries.length, 1);
});

test("registry: Ollama models merge by what is served, and leave the rest of the registry alone", async () => {
  const dir = tempDir();
  const registryFile = path.join(dir, "registry.json");
  fs.writeFileSync(
    registryFile,
    JSON.stringify({
      version: 1,
      alias: { flaude: "openai/gpt-6.2-sol" },
      chain: ["openai/gpt-6.2-sol"],
      providers: [{ id: "openai", name: "OpenAI", protocol: "openai", baseUrl: "http://broker.example.invalid/proxy/openai", auth: { type: "broker", brokerServer: "openai", consumerId: "claudx" } }],
      models: [{ id: "openai/gpt-6.2-sol", providerId: "openai", upstream: "gpt-6.2-sol", context: { tokens: 1050000, source: "catalog" } }],
    }),
  );
  const entry = (name: string): LibraryEntry => ({
    id: `local-ollama/${name}`,
    kind: "ollama",
    name,
    family: name,
    slug: name,
    local: true,
    cloud: false,
    path: null,
    bytes: null,
    hash: null,
    duplicates: [],
    contextTokens: 262144,
    contextSource: "api",
    parameterCount: null,
    quantization: null,
    architecture: "qwen35",
    registration: { protocol: "ollama", providerId: "ollama", upstream: name, baseUrl: "http://127.0.0.1:11434/v1", options: { num_ctx: 65536 } },
    details: {},
  });
  const first = registerOllamaModels(registryFile, [entry("chimera-beta-local:latest")], "http://127.0.0.1:11434");
  assert.deepEqual(first, { added: ["ollama/chimera-beta-local:latest"], updated: [] });
  const once = loadRegistry(registryFile);
  assert.equal(once.models.length, 2, "the broker model is untouched");
  assert.equal(once.alias.flaude, "openai/gpt-6.2-sol", "an existing alias is not replaced");
  const provider = once.providers.find((p) => p.id === "ollama")!;
  assert.equal(provider.protocol, "ollama");
  assert.equal(provider.auth.type, "none");
  assert.equal(provider.baseUrl, "http://127.0.0.1:11434/v1");
  assert.deepEqual(provider.options, { num_ctx: 65536 });
  const model = once.models.find((m) => m.id === "ollama/chimera-beta-local:latest")!;
  assert.equal(model.context.source, "measured");
  assert.equal(model.context.tokens, 262144);
  assert.equal(model.local, true);
  const second = registerOllamaModels(registryFile, [entry("chimera-beta-local:latest"), entry("llama3.2:latest")], "http://127.0.0.1:11434");
  assert.deepEqual(second, { added: ["ollama/llama3.2:latest"], updated: ["ollama/chimera-beta-local:latest"] });
  assert.equal(loadRegistry(registryFile).providers.filter((p) => p.id === "ollama").length, 1);
  registerOllamaModels(registryFile, [entry("llama3.2:latest")], "http://127.0.0.1:11434");
  const pruned = loadRegistry(registryFile);
  assert.equal(pruned.models.some((m) => m.id === "ollama/chimera-beta-local:latest"), false, "a model Ollama no longer serves comes off");
  assert.equal(pruned.models.some((m) => m.id === "openai/gpt-6.2-sol"), true);
});

/** A stand-in for llama-server and mlx_lm.server: same ports, same readiness, same model id. */
const FAKE_SERVER = `
"use strict";
const http = require("node:http");
const args = process.argv.slice(2);
const get = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const port = Number(get("--port"));
const marker = get("--alias") || get("--model");
const readyAt = Date.now() + Number(process.env.FAKE_SERVER_LOAD_MS || 500);
const server = http.createServer((req, res) => {
  if (Date.now() < readyAt) { res.writeHead(503); res.end(); return; }
  if (req.url === "/health") { res.writeHead(200, { "content-type": "application/json" }); res.end('{"status":"ok"}'); return; }
  if (req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ object: "list", data: [{ id: marker }] })); return; }
  res.writeHead(404); res.end();
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => { if (server.closeAllConnections) server.closeAllConnections(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 300).unref(); });
`;

function libraryEntry(dir: string, kind: "gguf" | "mlx", slug: string): LibraryEntry {
  const target = kind === "mlx" ? (write(path.join(dir, slug), "config.json", "{}"), path.join(dir, slug)) : write(dir, `${slug}.gguf`, Buffer.alloc(64));
  return {
    id: `local-${kind}/${slug}`,
    kind,
    name: slug,
    family: slug,
    slug,
    local: true,
    cloud: false,
    path: target,
    bytes: 64,
    hash: null,
    duplicates: [],
    contextTokens: 8192,
    contextSource: kind === "gguf" ? "metadata" : "config",
    parameterCount: 1024,
    quantization: "F16",
    architecture: "llama",
    registration: { protocol: "openai", providerId: `local-${slug}`, upstream: slug, baseUrl: "" },
    details: {},
  };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("serve: start, reuse for a second session, detach one, stop at the last; registry follows", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const registryFile = path.join(dir, "registry.json");
  const script = write(dir, "fake-server.js", FAKE_SERVER);
  const entry = libraryEntry(dir, "gguf", "tiny-test");
  const serve = { stateDir, registryFile, executable: process.execPath, extraArgs: [script], env: { ...process.env, FAKE_SERVER_LOAD_MS: "400" } };
  const messages: string[] = [];

  const server = await startLocalServer(entry, { ...serve, sessionId: "session-a", contextTokens: 4096, onProgress: (m) => messages.push(m) });
  try {
    assert.match(server.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/, "loopback only");
    assert.equal(server.contextTokens, 4096);
    assert.equal(server.marker, "tiny-test");
    assert.equal(alive(server.pid), true);
    assert.ok(messages.some((m) => /context 4096/.test(m)));
    const registry = loadRegistry(registryFile);
    assert.equal(registry.models[0].id, "local-tiny-test/tiny-test");
    assert.equal(registry.models[0].context.tokens, 4096);
    assert.equal(registry.providers[0].baseUrl, `${server.baseUrl}/v1`);
    assert.equal(registry.providers[0].auth.type, "none");
    assert.equal(registry.alias.flaude, "local-tiny-test/tiny-test", "the first model becomes the default");

    const again = await startLocalServer(entry, { ...serve, sessionId: "session-b" });
    assert.equal(again.token, server.token, "a second session reuses the running server");
    assert.equal(again.sessions.length, 2);
    assert.equal(listLocalServers({ stateDir }).length, 1);

    const detached = await stopLocalServer({ sessionId: "session-a" }, { stateDir, registryFile });
    assert.equal(detached.detached.length, 1);
    assert.equal(detached.stopped.length, 0);
    assert.equal(alive(server.pid), true, "one session left: the server stays");
    assert.equal(loadRegistry(registryFile).models.length, 1);

    const stopped = await stopLocalServer({ sessionId: "session-b" }, { stateDir, registryFile });
    assert.equal(stopped.stopped.length, 1);
    for (let i = 0; i < 50 && alive(server.pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(server.pid), false, "the last session out stops the server");
    assert.equal(listLocalServers({ stateDir }).length, 0);
    assert.equal(loadRegistry(registryFile).models.length, 0, "its model leaves the registry with it");
    assert.equal(loadRegistry(registryFile).providers.length, 0);
    const third = await stopLocalServer({ sessionId: "session-b" }, { stateDir, registryFile });
    assert.equal(third.stopped.length, 0, "stopping again is a no-op");
  } finally {
    await stopLocalServer({ token: server.token }, { stateDir, registryFile });
  }
});

test("serve: stopping by model, with no session named, stops it for every session (R144)", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const registryFile = path.join(dir, "registry.json");
  const script = write(dir, "fake-server.js", FAKE_SERVER);
  const entry = libraryEntry(dir, "gguf", "by-model");
  const serve = { stateDir, registryFile, executable: process.execPath, extraArgs: [script], env: { ...process.env, FAKE_SERVER_LOAD_MS: "100" } };
  const server = await startLocalServer(entry, { ...serve, sessionId: "session-a", contextTokens: 4096 });
  try {
    const again = await startLocalServer(entry, { ...serve, sessionId: "session-b" });
    assert.equal(again.sessions.length, 2);
    const report = await stopLocalServer({ entryId: entry.id }, { stateDir, registryFile });
    assert.equal(report.detached.length, 0);
    assert.equal(report.skipped.length, 0);
    assert.equal(report.stopped.length, 1, "naming the model alone stops the server");
    for (let i = 0; i < 50 && alive(server.pid); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(server.pid), false);
    assert.equal(listLocalServers({ stateDir }).length, 0);
  } finally {
    await stopLocalServer({ token: server.token }, { stateDir, registryFile });
  }
});

test("serve: MLX needs Apple Silicon and its server; GGUF names what to install when llama-server is absent", async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const registryFile = path.join(dir, "registry.json");
  const mlx = libraryEntry(dir, "mlx", "mlx-test");
  const gguf = libraryEntry(dir, "gguf", "gguf-test");
  // No executable override: the server binaries must come from PATH, which holds nothing here.
  const mlxAttempt = startLocalServer(mlx, { sessionId: "s", stateDir, registryFile, env: { PATH: "", HOME: dir } });
  const ggufAttempt = startLocalServer(gguf, { sessionId: "s", stateDir, registryFile, env: { PATH: "", HOME: dir } });
  await assert.rejects(mlxAttempt, /MLX models run on Apple Silicon Macs only|mlx_lm\.server/);
  await assert.rejects(ggufAttempt, /llama-server.*PATH|FLAUDE_LLAMA_SERVER/);
  assert.equal(listLocalServers({ stateDir }).length, 0);
  await assert.rejects(startLocalServer({ ...gguf, kind: "ollama" }, { sessionId: "s", stateDir, registryFile }), /Ollama/);
  await assert.rejects(startLocalServer({ ...gguf, path: path.join(dir, "gone.gguf") }, { sessionId: "s", stateDir, registryFile }), /not on this machine any more/);
});

test("serve: a process FLAUDE did not start is never signalled; orphans of dead sessions are reaped", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const registryFile = path.join(dir, "registry.json");
  const script = write(dir, "fake-server.js", FAKE_SERVER);
  fs.mkdirSync(stateDir, { recursive: true });

  // Someone else's server on this machine: same shape, not ours.
  const port = await freePort();
  const theirs: ChildProcess = spawn(process.execPath, [script, "--port", String(port), "--alias", "theirs"], { stdio: "ignore", env: { ...process.env, FAKE_SERVER_LOAD_MS: "0" } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const foreign: RunningServer = {
    token: "not-ours",
    entryId: "local-gguf/theirs",
    slug: "theirs",
    kind: "gguf",
    modelPath: "/nowhere/theirs.gguf",
    pid: theirs.pid as number,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    contextTokens: 8192,
    marker: "ours-not-theirs",
    sessions: [{ sessionId: "ghost", pid: process.pid }],
    startedAt: new Date().toISOString(),
    executable: "unknown",
  };
  // A server FLAUDE did start, for a session that has since died without releasing it.
  const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await new Promise((resolve) => dead.on("exit", resolve));
  const port2 = await freePort();
  const orphanProcess: ChildProcess = spawn(process.execPath, [script, "--port", String(port2), "--alias", "orphan"], { stdio: "ignore", env: { ...process.env, FAKE_SERVER_LOAD_MS: "0" } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const orphan: RunningServer = { ...foreign, token: "orphan", entryId: "local-gguf/orphan", slug: "orphan", pid: orphanProcess.pid as number, port: port2, baseUrl: `http://127.0.0.1:${port2}`, marker: "orphan", sessions: [{ sessionId: "dead-session", pid: dead.pid as number }] };
  const deadPid = dead.pid as number;
  assert.equal(alive(deadPid), false);
  fs.writeFileSync(path.join(stateDir, "local-servers.json"), JSON.stringify([foreign, orphan]));

  try {
    const result = await stopLocalServer({ sessionId: "ghost" }, { stateDir, registryFile });
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /serves 'theirs', not 'ours-not-theirs'/);
    assert.equal(alive(theirs.pid as number), true, "a process that is not FLAUDE's is left running");
    const reaped = await reapOrphanedServers({ stateDir, registryFile });
    assert.equal(reaped.stopped.length, 1);
    assert.equal(reaped.stopped[0].token, "orphan");
    for (let i = 0; i < 50 && alive(orphanProcess.pid as number); i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alive(orphanProcess.pid as number), false, "a server whose session died is stopped");
    assert.equal(alive(theirs.pid as number), true);
    const remaining = listLocalServers({ stateDir });
    assert.equal(remaining.some((server) => server.token === "orphan"), false);
  } finally {
    for (const child of [theirs, orphanProcess]) {
      if (child.pid && alive(child.pid)) child.kill();
    }
  }
});

test("serve: a server that fails to become ready is reported with its own output and leaves nothing behind", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir();
  const stateDir = path.join(dir, "state");
  const registryFile = path.join(dir, "registry.json");
  const failing = write(dir, "fails.js", 'process.stderr.write("model file is corrupt: missing tensor blk.0.attn.weight\\n"); process.exit(3);');
  const entry = libraryEntry(dir, "gguf", "broken");
  await assert.rejects(
    startLocalServer(entry, { sessionId: "s", stateDir, registryFile, executable: process.execPath, extraArgs: [failing], readyTimeoutMs: 5000 }),
    /could not serve broken: node fails\.js exited with code 3:[\s\S]*missing tensor blk\.0\.attn\.weight/,
    "the server's own last words travel with the failure",
  );
  assert.equal(listLocalServers({ stateDir }).length, 0);
  assert.equal(fs.existsSync(registryFile), false, "nothing was registered");
  const silent = write(dir, "silent.js", "setInterval(() => {}, 1000);");
  await assert.rejects(startLocalServer(entry, { sessionId: "s", stateDir, registryFile, executable: process.execPath, extraArgs: [silent], readyTimeoutMs: 900 }), /did not become ready in 1 s/);
  assert.equal(listLocalServers({ stateDir }).length, 0);
});
