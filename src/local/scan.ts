/**
 * Local model library (R143, R145). Finds GGUF files, MLX folders and the Ollama store, reads
 * what each one is from its own metadata, and de-duplicates by content — never by inode — so
 * the result is the same on APFS, ext4 and NTFS.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectPlatform, Platform } from "../core/paths";
import { loadRegistry, Model, modelId, Provider, Protocol, readJson, saveRegistry, writeJsonAtomic } from "../core/registry";
import { ggufInfoFromFile } from "./gguf";

export type EntryKind = "gguf" | "mlx" | "ollama";

export interface Registration {
  protocol: Protocol;
  providerId: string;
  upstream: string;
  baseUrl: string;
  options?: Record<string, unknown>;
}

export interface LibraryEntry {
  id: string;
  kind: EntryKind;
  name: string;
  /** The model beneath the quantisation: `gemma-3-12b-it`, not `gemma-3-12b-it-Q4_K_M`. */
  family: string;
  slug: string;
  local: true;
  /** Served by a cloud API rather than by this machine. */
  cloud: boolean;
  path: string | null;
  bytes: number | null;
  /** `sha256:…` in full below a gibibyte, `sample:…` (size, head, middle, tail) above it. */
  hash: string | null;
  duplicates: string[];
  contextTokens: number | null;
  contextSource: "metadata" | "api" | "config" | "unknown";
  parameterCount: number | null;
  quantization: string | null;
  architecture: string | null;
  registration: Registration;
  details: Record<string, unknown>;
}

export interface ScanOptions {
  /** Files or folders to scan. Default: the saved roots, else the platform's defaults. */
  roots?: string[];
  /** Files smaller than this are not models. Default 100 MiB, which excludes tokenizer vocabularies. */
  minBytes?: number;
  /** Ollama's address; `null` skips it. Default `http://127.0.0.1:11434`. */
  ollamaUrl?: string | null;
  /** The window FLAUDE asks Ollama for. */
  ollamaNumCtx?: number;
  /** Where the saved roots live. */
  stateDir?: string;
  maxDepth?: number;
  /** Skip the file walk and list only Ollama's store. */
  skipFiles?: boolean;
  onProgress?: (message: string) => void;
}

export interface ScanReport {
  entries: LibraryEntry[];
  skipped: Array<{ path: string; reason: string }>;
  roots: string[];
  ollama: { url: string | null; reachable: boolean; models: number; error?: string };
  filesVisited: number;
}

export const DEFAULT_MIN_BYTES = 100 * 1024 * 1024;
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_NUM_CTX = 65536;
const FULL_HASH_LIMIT = 1024 * 1024 * 1024;
const SAMPLE = 1024 * 1024;
const MAX_FILES = 400_000;
const SKIP_DIRS = new Set(["node_modules", "__pycache__"]);

/** Where model libraries live by convention on each platform. None is required to exist. */
export function defaultRoots(env: NodeJS.ProcessEnv = process.env, platform: Platform = detectPlatform()): string[] {
  const home = os.homedir();
  const roots = [
    env.XDG_CACHE_HOME ? path.join(env.XDG_CACHE_HOME, "huggingface", "hub") : path.join(home, ".cache", "huggingface", "hub"),
    path.join(home, ".cache", "lm-studio", "models"),
  ];
  if (platform === "macos") {
    roots.push(path.join(home, ".lmstudio", "models"), path.join(home, "Library", "Application Support", "lmstudio", "models"));
  } else if (platform === "windows") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    roots.push(path.join(home, ".lmstudio", "models"), path.join(local, "nomic.ai", "GPT4All"));
  } else {
    roots.push(path.join(home, ".lmstudio", "models"));
  }
  return [...new Set(roots)];
}

export interface LibraryConfig {
  version: 1;
  roots: string[];
}

export function libraryConfigFile(stateDir: string): string {
  return path.join(stateDir, "library.json");
}

/** The roots the user chose; empty until they choose any. */
export function loadLibraryConfig(stateDir: string): LibraryConfig {
  const stored = readJson<Partial<LibraryConfig>>(libraryConfigFile(stateDir), null);
  return { version: 1, roots: Array.isArray(stored?.roots) ? stored.roots.filter((r): r is string => typeof r === "string" && r.length > 0) : [] };
}

export function saveLibraryConfig(stateDir: string, roots: string[]): LibraryConfig {
  const config: LibraryConfig = { version: 1, roots: [...new Set(roots.map((r) => path.resolve(r)))] };
  writeJsonAtomic(libraryConfigFile(stateDir), config);
  return config;
}

export const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-") || "model";

/** The model beneath the quantisation and the vendor prefix. */
export function familyOf(name: string): string {
  let text = name.toLowerCase().replace(/\.gguf$/i, "").replace(/^google[_-]/, "");
  text = text.replace(/[-_ ]?\b(iq\d+(?:_[a-z0-9]+)+|q\d+(?:_[a-z0-9]+)*|bf16|fp8|f16|f32)\b/g, "");
  text = text.replace(/^[-_ ]+|[-_ ]+$/g, "").replace(/[-_ ]+/g, "-");
  return text || slugify(name);
}

export function quantizationFromName(name: string): string | null {
  const match = /\b(IQ[0-9]+(?:_[A-Z0-9]+)+|Q[0-9](?:_[A-Z0-9]+)*|BF16|FP8|F16|F32)\b/i.exec(name);
  return match ? match[1].toUpperCase() : null;
}

export function formatParameters(count: number | null): string {
  if (!count) return "unknown";
  if (count >= 1e9) return `${(count / 1e9).toFixed(count >= 1e10 ? 0 : 1)}B`;
  if (count >= 1e6) return `${Math.round(count / 1e6)}M`;
  return String(count);
}

function readChunk(fd: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buffer, read, length - read, offset + read);
    if (n <= 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

/** Content identity of a file. Big files are identified by size and three samples: reading 8 GiB to hash it is not worth the wait. */
export function hashFile(file: string, bytes: number, fullHashLimit = FULL_HASH_LIMIT): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(file, "r");
  try {
    if (bytes > fullHashLimit) {
      // Three samples of up to a mebibyte, never more than a quarter of the file each.
      const sample = Math.min(SAMPLE, Math.max(1, Math.floor(bytes / 4)));
      const middle = Math.floor(bytes / 2 - sample / 2);
      hash.update(`${bytes}\n`);
      for (const [offset, length] of [[0, sample], [middle, sample], [bytes - sample, sample]] as Array<[number, number]>) {
        hash.update(readChunk(fd, offset, length));
      }
      return `sample:${hash.digest("hex")}`;
    }
    for (let offset = 0; offset < bytes; ) {
      const chunk = readChunk(fd, offset, Math.min(4 * SAMPLE, bytes - offset));
      if (!chunk.length) break;
      hash.update(chunk);
      offset += chunk.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  return `sha256:${hash.digest("hex")}`;
}

interface Budget {
  files: number;
}

function isOllamaStore(target: string, home: string): boolean {
  return target.startsWith(path.join(home, ".ollama", "models") + path.sep);
}

/**
 * Every regular file under a folder, in name order, each folder before the next: the same tree
 * always yields the same order. Links to files are followed; loops are not.
 */
function* walk(root: string, limits: { maxDepth: number; home: string; budget: Budget }, onFolder?: (dir: string) => void): Generator<string> {
  const seen = new Set<string>();
  const visit = function* (dir: string, depth: number): Generator<string> {
    let real: string;
    let entries: fs.Dirent[];
    try {
      real = fs.realpathSync(dir);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (seen.has(real) || isOllamaStore(real, limits.home)) return;
    seen.add(real);
    onFolder?.(dir);
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      if (limits.budget.files++ > MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(full);
          if (stat.isDirectory()) {
            if (depth < limits.maxDepth) yield* visit(full, depth + 1);
          } else if (stat.isFile()) {
            yield full;
          }
        } catch {
          /* a dangling link is not a model */
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
        if (depth < limits.maxDepth) yield* visit(full, depth + 1);
      } else if (entry.isFile()) {
        yield full;
      }
    }
  };
  yield* visit(root, 0);
}

export interface MlxFolder {
  name: string;
  config: Record<string, unknown>;
  weightFiles: number;
  bytes: number;
  contextTokens: number | null;
  /** An estimate from the weight bytes; `parameterCountSource` says so. */
  parameterCount: number | null;
  quantization: string | null;
}

/** An MLX folder: a `config.json` with a `model_type`, beside its weights. */
export function readMlxFolder(dir: string, configText?: string): MlxFolder | null {
  let config: Record<string, unknown>;
  try {
    config = configText ? JSON.parse(configText) : JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  } catch {
    return null;
  }
  if (!config || typeof config.model_type !== "string") return null;
  let weightFiles = 0;
  let bytes = 0;
  const collect = (folder: string, depth: number): void => {
    if (depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      try {
        if (entry.isDirectory()) collect(full, depth + 1);
        else if (entry.isFile() && /\.safetensors$/i.test(entry.name)) {
          weightFiles++;
          bytes += fs.statSync(full).size;
        }
      } catch {
        /* unreadable: counted as absent */
      }
    }
  };
  collect(dir, 0);
  if (!weightFiles) return null;
  const text = config.text_config && typeof config.text_config === "object" ? (config.text_config as Record<string, unknown>) : config;
  const n = (key: string): number | null => {
    for (const source of [text, config]) {
      const value = Number(source[key]);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return null;
  };
  const quant = config.quantization && typeof config.quantization === "object" ? (config.quantization as Record<string, unknown>) : null;
  const bits = quant ? Number(quant.bits) : NaN;
  // An estimate: the weight bytes divided by what one parameter occupies at this precision.
  // It is reported as an estimate, never as the model's own figure.
  const bytesEach = Number.isFinite(bits) && bits > 0 ? bits / 8 : /float32|f32/.test(String(config.torch_dtype || "")) ? 4 : 2;
  const parameters = weightFiles && bytes ? Math.round(bytes / bytesEach) : null;
  const name = typeof config._name_or_path === "string" && config._name_or_path ? path.basename(String(config._name_or_path).replace(/[\\/]+$/, "")) : path.basename(dir);
  return {
    name,
    config,
    weightFiles,
    bytes,
    contextTokens: n("max_position_embeddings") || n("n_positions"),
    parameterCount: parameters,
    quantization: Number.isFinite(bits) && bits > 0 ? `${bits}-bit` : quantizationFromName(path.basename(dir)),
  };
}

interface OllamaShow {
  parameters?: string;
  details?: Record<string, unknown>;
  model_info?: Record<string, unknown>;
  capabilities?: string[];
  remote_model?: string;
}

async function ollamaJson<T>(baseUrl: string, route: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

function registryModel(entry: LibraryEntry, providerId: string, upstream: string): Model {
  const measured = entry.contextSource === "metadata" || entry.contextSource === "api";
  return {
    id: modelId(providerId, upstream),
    providerId,
    upstream,
    displayName: entry.name,
    context: {
      tokens: entry.contextTokens,
      source: entry.contextTokens ? (measured ? "measured" : "catalog") : "unknown",
      date: new Date().toISOString().slice(0, 10),
      note: entry.contextTokens ? "read from the model's own metadata" : undefined,
    },
    local: !entry.cloud,
    cloud: entry.cloud || undefined,
  };
}

/**
 * Bring a registry's `ollama` provider in line with what Ollama serves right now. Models the
 * user registered under other providers are not touched.
 */
export function registerOllamaModels(registryFile: string, entries: LibraryEntry[], ollamaUrl: string, numCtx = DEFAULT_OLLAMA_NUM_CTX): { added: string[]; updated: string[] } {
  const registry = loadRegistry(registryFile);
  const ollama = entries.filter((e) => e.kind === "ollama");
  const provider: Provider = {
    id: "ollama",
    name: "Ollama",
    protocol: "ollama",
    baseUrl: `${ollamaUrl.replace(/\/+$/, "")}/v1`,
    auth: { type: "none" },
    local: true,
    options: { num_ctx: numCtx },
  };
  registry.providers = registry.providers.filter((p) => p.id !== "ollama").concat(provider);
  const served = new Set(ollama.map((e) => e.registration.upstream));
  const models = registry.models.filter((m) => m.providerId !== "ollama" || served.has(m.upstream));
  const added: string[] = [];
  const updated: string[] = [];
  for (const entry of ollama) {
    const upstream = entry.registration.upstream;
    const before = models.find((m) => m.providerId === "ollama" && m.upstream === upstream);
    const fresh = registryModel(entry, "ollama", upstream);
    if (before) {
      // A certification the user ran stands until it is run again.
      models[models.indexOf(before)] = { ...fresh, grade: before.grade, certified: before.certified };
      updated.push(fresh.id);
    } else {
      models.push(fresh);
      added.push(fresh.id);
    }
  }
  registry.models = models;
  if (!Object.keys(registry.alias).length && registry.models.length) registry.alias.flaude = registry.models[0].id;
  registry.chain = registry.models.map((m) => m.id);
  saveRegistry(registryFile, registry);
  return { added, updated };
}

/** Scan the library. Nothing is read but headers, folder listings and hashes. */
export async function scanLibrary(options: ScanOptions = {}): Promise<ScanReport> {
  const minBytes = options.minBytes ?? DEFAULT_MIN_BYTES;
  const maxDepth = options.maxDepth ?? 8;
  const ollamaUrl = options.ollamaUrl === undefined ? (process.env.FLAUDE_OLLAMA_URL ?? DEFAULT_OLLAMA_URL) : options.ollamaUrl;
  const numCtx = options.ollamaNumCtx ?? DEFAULT_OLLAMA_NUM_CTX;
  const chosen = options.roots?.length ? options.roots : options.stateDir ? loadLibraryConfig(options.stateDir).roots : [];
  const roots = (chosen.length ? chosen : defaultRoots()).map((r) => path.resolve(r));
  const report: ScanReport = { entries: [], skipped: [], roots, ollama: { url: ollamaUrl, reachable: false, models: 0 }, filesVisited: 0 };
  const note = options.onProgress || (() => undefined);
  const byHash = new Map<string, LibraryEntry>();
  const seenPaths = new Set<string>();
  const taken = new Set<string>();
  const home = os.homedir();
  const budget: Budget = { files: 0 };

  const uniqueSlug = (base: string): string => {
    let slug = slugify(base);
    for (let n = 2; taken.has(slug); n++) slug = `${slugify(base)}-${n}`;
    taken.add(slug);
    return slug;
  };

  const add = (entry: LibraryEntry): void => {
    // One entry per real path: a folder named twice as a root is not a second copy.
    const where = entry.path ? path.resolve(entry.path).replace(/\\/g, "/").replace(/\/$/, "").toLowerCase() : "";
    if (where) {
      if (seenPaths.has(where)) return;
      seenPaths.add(where);
    }
    if (entry.hash) {
      const existing = byHash.get(entry.hash);
      if (existing) {
        existing.duplicates.push(entry.path || "");
        return;
      }
      byHash.set(entry.hash, entry);
    }
    entry.slug = uniqueSlug(entry.slug);
    entry.id = `local-${entry.kind}/${entry.slug}`;
    if (entry.kind !== "ollama") {
      entry.registration.providerId = `local-${entry.slug}`;
      entry.registration.upstream = entry.slug;
    }
    report.entries.push(entry);
  };

  for (const root of options.skipFiles ? [] : roots) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(root);
    } catch {
      report.skipped.push({ path: root, reason: "not found" });
      continue;
    }
    if (!stat.isFile() && !stat.isDirectory()) continue;
    const before = budget.files;
    const folders: string[] = [];
    const files: string[] = stat.isFile() ? [root] : [...walk(root, { maxDepth, home, budget }, (dir) => folders.push(dir))];
    note(`scanned ${root}: ${budget.files - before} entries`);
    for (const file of files) {
      if (/\.gguf$/i.test(file)) {
        let bytes = 0;
        let real = file;
        try {
          bytes = fs.statSync(file).size;
          real = fs.realpathSync(file);
        } catch {
          report.skipped.push({ path: file, reason: "unreadable" });
          continue;
        }
        if (bytes < minBytes) {
          report.skipped.push({ path: file, reason: `under ${Math.round(minBytes / 1024 / 1024)} MB` });
          continue;
        }
        const info = ggufInfoFromFile(file);
        if (!info.valid) {
          report.skipped.push({ path: file, reason: info.reason || "not a usable GGUF model" });
          continue;
        }
        if (info.truncated) {
          report.skipped.push({ path: file, reason: `incomplete: the tensor table needs ${(info.dataEnd || 0) - bytes} more bytes` });
          continue;
        }
        const name = info.name || path.basename(real);
        const family = familyOf(name);
        const quantization = info.quantization || quantizationFromName(file);
        const slugQuant = (quantizationFromName(file) || quantization || "").toLowerCase();
        add({
          id: "",
          kind: "gguf",
          name,
          family,
          slug: `${family}${slugQuant ? `-${slugQuant}` : ""}`,
          local: true,
          cloud: false,
          path: real,
          bytes,
          hash: hashFile(real, bytes),
          duplicates: [],
          contextTokens: info.contextLength ?? null,
          contextSource: info.contextLength ? "metadata" : "unknown",
          parameterCount: info.parameterCount ?? null,
          quantization,
          architecture: info.architecture ?? null,
          registration: { protocol: "openai", providerId: "", upstream: "", baseUrl: "" },
          details: {
            headerBytes: info.headerBytes,
            tensorCount: info.tensorCount,
            blockCount: info.blockCount,
            embeddingLength: info.embeddingLength,
            fileType: info.fileType,
            ggufVersion: info.version,
            parameterCountSource: info.parameterCountSource,
            quantizationSource: info.quantizationSource,
            claimedQuantization: quantizationFromName(file),
          },
        });
      } else if (stat.isFile() && root === file) {
        report.skipped.push({ path: file, reason: "not a .gguf file" });
      }
    }
    for (const dir of folders) {
      const mlx = readMlxFolder(dir);
      if (!mlx) continue;
      const family = familyOf(mlx.name);
      const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, "config.json"))).digest("hex");
      add({
        id: "",
        kind: "mlx",
        name: mlx.name,
        family,
        slug: `${family}${mlx.quantization ? `-${mlx.quantization}` : ""}`,
        local: true,
        cloud: false,
        path: dir,
        bytes: mlx.bytes,
        hash: `mlx:${digest}:${mlx.bytes}`,
        duplicates: [],
        contextTokens: mlx.contextTokens,
        contextSource: mlx.contextTokens ? "config" : "unknown",
        parameterCount: mlx.parameterCount,
        quantization: mlx.quantization,
        architecture: String(mlx.config.model_type),
        registration: { protocol: "openai", providerId: "", upstream: "", baseUrl: "" },
        details: { weightFiles: mlx.weightFiles, parameterCountSource: mlx.parameterCount ? "size-estimate" : "unknown" },
      });
    }
  }

  if (ollamaUrl) {
    try {
      const tags = await ollamaJson<{ models?: Array<{ name?: string; model?: string; size?: number }> }>(ollamaUrl, "/api/tags", undefined, 4000);
      report.ollama.reachable = true;
      for (const item of tags.models || []) {
        const name = item.model || item.name || "";
        if (!name) continue;
        let show: OllamaShow = {};
        try {
          show = await ollamaJson<OllamaShow>(ollamaUrl, "/api/show", { model: name });
        } catch {
          /* the listing is enough to show it */
        }
        const info = show.model_info || {};
        const architecture = typeof info["general.architecture"] === "string" ? String(info["general.architecture"]) : null;
        const rawContext = architecture ? Number(info[`${architecture}.context_length`]) : NaN;
        const hasContext = Number.isFinite(rawContext) && rawContext > 0;
        const details = show.details || {};
        const cloud = /-cloud$/i.test(name) || !!show.remote_model || info["general.type"] === "cloud";
        const runtime = /num_ctx\s+(\d+)/i.exec(show.parameters || "");
        const rawParams = Number(info["general.parameter_count"]);
        const sizeLabel = typeof details.parameter_size === "string" ? details.parameter_size : "";
        const family = familyOf(`${details.family || "ollama"}-${sizeLabel || "model"}`);
        const quantization = typeof details.quantization_level === "string" ? details.quantization_level.toUpperCase() : null;
        const slug = uniqueSlug(`${family}${quantization ? `-${quantization}` : ""}`);
        report.entries.push({
          id: `local-ollama/${slug}`,
          kind: "ollama",
          name,
          family,
          slug,
          local: true,
          cloud,
          path: null,
          bytes: item.size ?? null,
          hash: null,
          duplicates: [],
          contextTokens: hasContext ? rawContext : null,
          contextSource: hasContext ? "api" : "unknown",
          parameterCount: Number.isFinite(rawParams) && rawParams > 0 ? (rawParams < 10_000 ? Math.round(rawParams * 1e9) : rawParams) : null,
          quantization,
          architecture,
          registration: { protocol: "ollama", providerId: "ollama", upstream: name, baseUrl: `${ollamaUrl.replace(/\/+$/, "")}/v1`, options: { num_ctx: numCtx } },
          details: {
            capabilities: show.capabilities || [],
            runtimeNumCtx: runtime ? Number(runtime[1]) : null,
            format: details.format ?? null,
            families: details.families ?? null,
            servedBy: cloud ? "Ollama Cloud" : "this machine",
          },
        });
        report.ollama.models++;
      }
    } catch (err) {
      report.ollama.error = (err as { cause?: { code?: string } })?.cause?.code || (err as Error).message;
    }
  }
  report.filesVisited = budget.files;
  note(`found ${report.entries.length} model(s)`);
  return report;
}

export function describeEntry(entry: LibraryEntry): string {
  const parts = [formatParameters(entry.parameterCount)];
  if (entry.quantization) parts.push(entry.quantization);
  parts.push(entry.contextTokens ? `context ${entry.contextTokens >= 1000 ? `${Math.round(entry.contextTokens / 1000)}K` : entry.contextTokens} (${entry.contextSource})` : "context unknown");
  if (entry.bytes) parts.push(entry.bytes >= 1024 ** 3 ? `${(entry.bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(entry.bytes / 1024 ** 2)} MiB`);
  if (entry.cloud) parts.push("cloud");
  return parts.join(", ");
}
