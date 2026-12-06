#!/usr/bin/env node
/**
 * `flaude-admin`: the control plane's command line. It never prints a credential.
 *
 *   flaude-admin list                        registered models; * marks the active one
 *   flaude-admin use <model> [--session ID]  switch a live session and new sessions
 *   flaude-admin status [--session ID]       what a live session is routing to
 *   flaude-admin sessions                    live routers on this machine
 *   flaude-admin add …                       register a provider and its models
 *   flaude-admin key <provider>              store a direct key from stdin in an owner-only file
 *   flaude-admin log [-n N]                  the redacted flight recorder
 *   flaude-admin test [<model>]              certify a model, or every model
 *   flaude-admin certify --stale             re-certify what is due; --every N sets the interval
 *   flaude-admin --version                    the installed program's version
 */
import fs from "node:fs";
import path from "node:path";
import { loadBrokerConfig, SafeError } from "../core/broker";
import { Credentials } from "../core/credentials";
import { dropLock, takeLock } from "../core/lock";
import { FlightRecorder } from "../core/log";
import { resolvePaths } from "../core/paths";
import { FingerprintStore, redactText, SecretFirewall } from "../core/redact";
import { contextLabel, loadRegistry, Model, Protocol, readJson, Registry, resolveModel, saveRegistry, writeJsonAtomic } from "../core/registry";
import { discover, guessProtocol, registerProvider, storeKey } from "../core/register";
import { loadGoal, loadLedger, restoreSession, sessionRecords } from "../router/steward";
import { defaultRoots, describeEntry, loadLibraryConfig, reapOrphanedServers, registerOllamaModels, saveLibraryConfig, scanLibrary, startLocalServer, stopLocalServer, listLocalServers, type LibraryEntry, type ScanReport } from "../local";
import { installCli } from "../install/cli";
import { Governor } from "../router/governor";
import { listSessions, SessionFile } from "../router/server";
import { findClaude, governorWindow, isStewardWrapped, stewardPromptFile } from "../launcher/flaude";
import { ageLabel, certify, certificationAge, CERTIFY_LOCK_MS, DEFAULT_CERTIFY_DAYS, staleModels } from "./certify";
import { findPreset, presetLines } from "./presets";
import { ask, askHidden, interactive, parseSelection } from "./prompt";

type Value = string | true | string[];

interface Flags {
  positional: string[];
  options: Record<string, Value>;
}

const SWITCHES = new Set(["dry-run", "json", "session-only", "stale", "quiet", "save", "key", "none", "help"]);

function parse(argv: string[]): Flags {
  const positional: string[] = [];
  const options: Record<string, Value> = {};
  const push = (key: string, value: string): void => {
    const current = options[key];
    options[key] = current === undefined ? value : Array.isArray(current) ? [...current, value] : [String(current), value];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) push(arg.slice(2, eq), arg.slice(eq + 1));
      // A switch takes no value, so the word after it is still a positional: `use --dry-run p/m`.
      else if (!SWITCHES.has(arg.slice(2)) && i + 1 < argv.length && !argv[i + 1].startsWith("--")) push(arg.slice(2), argv[++i]);
      else options[arg.slice(2)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

const one = (flags: Flags, key: string): string | undefined => {
  const value = flags.options[key];
  return typeof value === "string" ? value : undefined;
};

const many = (flags: Flags, key: string): string[] => {
  const value = flags.options[key];
  if (value === undefined || value === true) return [];
  return Array.isArray(value) ? value : [value];
};

const pad = (text: string, width: number): string => (text.length >= width ? text : text + " ".repeat(width - text.length));

function fail(message: string): never {
  throw new SafeError(message);
}

function pickSession(flags: Flags, paths = resolvePaths()): SessionFile {
  const sessions = listSessions(paths.sessionsDir);
  const wanted = one(flags, "session");
  const session = wanted ? sessions.find((s) => s.sessionId.startsWith(wanted)) : sessions[0];
  if (!session) fail(wanted ? `no live FLAUDE session starts with '${wanted}'` : "no live FLAUDE session on this machine");
  return session;
}

async function control<T>(session: SessionFile, route: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${session.baseUrl}/flaude/${route}`, {
    ...init,
    headers: { "x-flaude-control": session.controlToken, "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as T;
  const error = (body as { error?: string } | null)?.error;
  if (!res.ok) fail(error || `the session answered HTTP ${res.status}`);
  return body;
}

async function cmdList(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  if (flags.options.json === true) {
    const live = listSessions(paths.sessionsDir);
    const session = typeof flags.options.session === "string" ? live.find((x) => x.sessionId.startsWith(String(flags.options.session))) : live[0];
    if (session) return cmdListJson(session);
    const reg = loadRegistry(paths.registryFile);
    const active = readJson<{ model: string }>(paths.activeModelFile, null)?.model ?? null;
    process.stdout.write(
      JSON.stringify({
        activeModel: active,
        lastInputTokens: null,
        models: reg.models.map((m) => ({ id: m.id, providerId: m.providerId, protocol: reg.providers.find((p) => p.id === m.providerId)?.protocol, grade: m.grade ?? null, certifiedAt: typeof m.certified?.certifiedAt === "string" ? m.certified.certifiedAt : null, local: !!m.local, cloud: !!m.cloud, active: m.id === active, window: { tokens: m.context?.tokens ?? null, source: m.context?.source ?? "unknown" }, preview: { reprocessTokens: null, fits: "unknown" } })),
      }) + "\n",
    );
    return 0;
  }
  const reg = loadRegistry(paths.registryFile);
  const active = readJson<{ model: string }>(paths.activeModelFile, null)?.model || null;
  const credentials = new Credentials(loadBrokerConfig(), paths.secretsDir);
  const governor = new Governor(path.join(paths.stateDir, "governor.json"));
  if (!reg.models.length) {
    process.stdout.write(
      "No models are registered. Add one, for example:\n" +
        "  flaude-admin add --id ollama --url http://127.0.0.1:11434/v1 --protocol ollama --model chimera-beta-local:latest\n",
    );
    return 0;
  }
  process.stdout.write(`  ${pad("MODEL", 44)}${pad("PROVIDER", 12)}${pad("PROTOCOL", 10)}${pad("WINDOW", 20)}${pad("GRADE", 8)}${pad("SOURCE", 8)}AUTH\n`);
  for (const model of reg.models) {
    const provider = reg.providers.find((p) => p.id === model.providerId);
    const mark = model.id === active ? "*" : " ";
    const source = model.local ? "local" : model.cloud ? "cloud" : "-";
    const window = governor.windowFor(model, provider);
    const windowLabel = window.tokens ? `${window.source} ${window.tokens >= 1000 ? `${Math.round(window.tokens / 1000)}K` : window.tokens}` : "unknown";
    const age = ageLabel(certificationAge(model));
    const grade = age ? `${model.grade || "-"} ${age}` : model.grade || "-";
    process.stdout.write(
      `${mark} ${pad(model.id.slice(0, 43), 44)}${pad(model.providerId.slice(0, 11), 12)}${pad(provider?.protocol || "?", 10)}${pad(windowLabel.slice(0, 19), 20)}${pad(grade, 8)}${pad(source, 8)}${provider ? credentials.describe(provider.auth) : "unknown"}\n`,
    );
  }
  process.stdout.write(
    "\n* = active for new sessions. Switch a live session with: flaude-admin use <model>\nWindow labels: measured = this model rejected more than this; catalog = supplied at registration; unknown = not established.\nGrade column: the certification grade and how long ago it was measured (3h, 12d). Measure again with: flaude-admin test <model>\n",
  );
  return 0;
}

async function cmdListJson(session: SessionFile): Promise<number> {
  process.stdout.write(JSON.stringify(await control<any>(session, "models")) + "\n");
  return 0;
}

interface SwitchPreview {
  reprocessTokens: number | null;
  window: { tokens: number | null; source: string };
  fits: "yes" | "no" | "unknown";
}

async function previewFor(session: SessionFile, modelId: string): Promise<SwitchPreview | null> {
  try {
    const models = await control<{ lastInputTokens: number | null; models: Array<{ id: string; window: { tokens: number | null; source: string }; preview: { reprocessTokens: number | null; fits: "yes" | "no" | "unknown" } }> }>(session, "models");
    const entry = models.models.find((m) => m.id === modelId);
    return entry ? { reprocessTokens: entry.preview.reprocessTokens, window: entry.window, fits: entry.preview.fits } : null;
  } catch {
    return null;
  }
}

const previewText = (preview: SwitchPreview | null): string =>
  preview
    ? `the last request carried ${preview.reprocessTokens ?? "?"} input tokens; the new vendor reprocesses them uncached; target window ${preview.window.source} ${preview.window.tokens ? `${Math.round(preview.window.tokens / 1000)}K` : "not established"}; fits: ${preview.fits}`
    : "not available (no live session)";

async function cmdUse(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  const name = flags.positional[0];
  if (!name) fail("usage: flaude-admin use <model> [--session ID] [--session-only] [--dry-run] [--json]");
  const target = resolveModel(reg, name);
  if (!target) fail(`unknown model '${redactText(name)}'; run: flaude-admin list`);
  const asJson = flags.options.json === true;
  const live = listSessions(paths.sessionsDir);
  const wanted = typeof flags.options.session === "string" ? String(flags.options.session) : null;
  const session = wanted ? live.find((x) => x.sessionId.startsWith(wanted)) : live[0];
  // What the switch costs the live session, before it happens (R125).
  const preview = session ? await previewFor(session, target.model.id) : null;
  if (flags.options["dry-run"] === true) {
    if (asJson) process.stdout.write(JSON.stringify({ ok: true, model: target.model.id, dryRun: true, preview }) + "\n");
    else process.stdout.write(`Switch cost for ${target.model.id}: ${previewText(preview)}.\n`);
    return 0;
  }
  if (flags.options["session-only"] !== true) writeJsonAtomic(paths.activeModelFile, { model: target.model.id });
  if (!session) {
    if (flags.options["session-only"] === true) {
      if (asJson) process.stdout.write(JSON.stringify({ ok: false, session: null, model: target.model.id, reason: "no live session" }) + "\n");
      else process.stdout.write(`No live FLAUDE session, so nothing was switched. Run without --session-only to change new sessions.\n`);
      return 1;
    }
    if (asJson) process.stdout.write(JSON.stringify({ ok: true, activeModel: target.model.id, session: null, preview }) + "\n");
    else process.stdout.write(`Active model for new sessions: ${target.model.id}\n`);
    return 0;
  }
  const result = await control<{ activeModel: string; provider: string }>(session, "use", { method: "POST", body: JSON.stringify({ model: target.model.id }) });
  if (asJson) process.stdout.write(JSON.stringify({ ok: true, session: session.sessionId, ...result, preview }) + "\n");
  else process.stdout.write(`Session ${session.sessionId} now routes to ${result.activeModel} (provider ${result.provider}).\n`);
  return 0;
}

async function cmdStatus(flags: Flags): Promise<number> {
  const session = pickSession(flags);
  interface Status {
    sessionId: string;
    pid: number;
    requests: number;
    errors: number;
    activeModel: string | null;
    lastModel: string | null;
    lastProvider: string | null;
    providers: Array<{ id: string; auth: string; available: boolean; reason?: string }>;
  }
  const status = await control<Status>(session, "status");
  process.stdout.write(
    [
      `Session       ${status.sessionId}`,
      `Router        ${session.baseUrl} (pid ${status.pid}, loopback only)`,
      `Active model  ${status.activeModel || "(none)"}`,
      `Last request  ${status.lastModel || "(none)"} via ${status.lastProvider || "(none)"}`,
      `Requests      ${status.requests}, errors ${status.errors}`,
      ...status.providers.map((p) => `Credentials    ${p.id}: ${p.auth}${p.available ? "" : ` — ${p.reason || "unavailable"}`}`),
    ].join("\n") + "\n",
  );
  return 0;
}

function cmdSessions(): number {
  const sessions = listSessions(resolvePaths().sessionsDir);
  if (!sessions.length) {
    process.stdout.write("No live FLAUDE sessions.\n");
    return 0;
  }
  for (const s of sessions) {
    process.stdout.write(`${pad(s.sessionId, 24)}${pad(String(s.pid), 8)}${pad(s.baseUrl, 24)}${pad(s.activeModel || "(none)", 44)}requests ${s.requests}\n`);
  }
  return 0;
}

/** Standard input only when something was really piped in; an idle pipe never blocks the command. */
function pipedInput(): string | null {
  if (process.stdin.isTTY) return null;
  try {
    const stat = fs.fstatSync(0);
    if (!stat.isFIFO() && !stat.isFile()) return null;
  } catch {
    return null;
  }
  return fs.readFileSync(0, "utf8").replace(/\r?\n$/, "");
}

async function cmdAdd(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  if (flags.options.list === true) {
    process.stdout.write("Known providers:\n" + presetLines().join("\n") + "\n\nAdd one with: flaude-admin add <name>\n");
    return 0;
  }
  const positionalWord = flags.positional[0] && !flags.positional[0].includes("://") ? flags.positional[0] : undefined;
  const preset = findPreset(one(flags, "id") || positionalWord);
  const wantsJson = flags.options.json === true;
  const canAsk = interactive() && !wantsJson;

  let id = (one(flags, "id") || positionalWord || "").trim();
  let url = (one(flags, "url") || preset?.url || "").trim();
  let protocol = (one(flags, "protocol") || preset?.protocol || "").trim();
  let models = many(flags, "model");

  if (!id && canAsk) {
    process.stdout.write("Known providers:\n" + presetLines().join("\n") + "\n\n");
    id = (await ask("Provider name, or the id you want to give a custom one")).trim();
  }
  if (!id) {
    fail("usage: flaude-admin add <preset> | add --id <provider> --url <base url> --model <name> [--model …] [--protocol anthropic|openai|ollama] [--name NAME] [--broker SERVER --consumer ID | --key | --none] [--context N] [--num-ctx N] [--alias NAME] [--json]\n       flaude-admin add --list   known providers");
  }
  const chosen = preset || findPreset(id);
  if (!url && canAsk) url = (await ask(`Base URL for ${chosen?.name || id}`, chosen?.url)).trim();
  if (!url) fail("a provider needs a base URL: pass --url, or add a known provider by name");

  const hasBroker = flags.options.broker !== undefined;
  const localServer = chosen?.local === true || /127\.0\.0\.1|localhost|\[::1\]/.test(url);
  let auth: "none" | "key" | "broker" = hasBroker ? "broker" : flags.options.none === true || localServer ? "none" : "key";
  if (!hasBroker && flags.options.none !== true && !localServer && flags.options.key !== true) {
    auth = "key";
  }

  // A key is asked for only when one is needed, and never echoed.
  let interactiveKey: string | null = null;
  if (auth === "key" && canAsk && !fs.existsSync(Credentials.keyFile(paths.secretsDir, id))) {
    const envName = chosen?.keyEnv;
    const fromEnv = envName ? (process.env[envName] || "").trim() : "";
    if (fromEnv) {
      interactiveKey = fromEnv;
      process.stdout.write(`Using the key in ${envName}.\n`);
    } else {
      process.stdout.write(`Paste the API key for ${chosen?.name || id} (it is not echoed, and it is stored owner-only).\n`);
      interactiveKey = await askHidden("API key");
      if (!interactiveKey) fail("no key given; nothing was registered");
    }
  }

  // Models: discovered from the endpoint when none were named.
  if (!models.length) {
    const res = await discover(url, protocol || undefined, interactiveKey || undefined);
    if (res.ok && res.models.length) {
      if (canAsk) {
        process.stdout.write("Models found:\n" + res.models.map((m, i) => `  ${String(i + 1).padStart(2)}. ${m}`).join("\n") + "\n");
        const answer = await ask("Add which? (all, or numbers like 1,3)", "all");
        const picked = parseSelection(answer, res.models.length);
        if (!picked) fail("that selection did not match the list; nothing was registered");
        models = picked.map((i) => res.models[i]);
      } else {
        models = res.models;
      }
    } else if (canAsk) {
      process.stdout.write(`Could not list models from ${url}; enter the model names, comma separated.\n`);
      models = (await ask("Models")).split(",").map((m) => m.trim()).filter(Boolean);
    }
  }
  if (!models.length) {
    fail(`no models to register: the endpoint at ${url} did not list any, and none were named with --model`);
  }

  try {
    const context = Number(one(flags, "context"));
    const numCtx = Number(one(flags, "num-ctx"));
    const result = registerProvider(reg, {
      id,
      name: one(flags, "name") || chosen?.name,
      url,
      protocol: (protocol || "") as Protocol | "",
      models,
      auth,
      brokerServer: typeof flags.options.broker === "string" ? flags.options.broker : undefined,
      consumerId: one(flags, "consumer"),
      context: Number.isFinite(context) ? context : null,
      numCtx: Number.isFinite(numCtx) ? numCtx : null,
      alias: one(flags, "alias") ?? null,
    });
    // A piped key is stored once, owner-only, and never echoed.
    const piped = !interactiveKey && auth === "key" && !fs.existsSync(Credentials.keyFile(paths.secretsDir, id)) ? pipedInput() : null;
    const keyValue = interactiveKey || piped;
    if (keyValue) storeKey({ secretsDir: paths.secretsDir, fingerprintFile: paths.fingerprintFile }, id, keyValue, new SecretFirewall(readJson(paths.fingerprintFile, null)));
    saveRegistry(paths.registryFile, reg);
    const out = { ok: true, provider: { id: result.provider.id, name: result.provider.name, protocol: result.provider.protocol, auth: result.provider.auth.type }, models: result.models.map((m) => m.id), created: result.created };
    if (wantsJson) process.stdout.write(JSON.stringify(out) + "\n");
    else process.stdout.write(`Registered ${result.provider.name}: ${result.models.length} model(s), protocol ${result.provider.protocol}, auth ${result.provider.auth.type === "broker" ? `broker lease (${result.provider.auth.consumerId} → ${result.provider.auth.brokerServer})` : result.provider.auth.type}.\nNext: flaude-admin test ${result.models[0].id}   (grade it before you rely on it)\n`);
  } catch (err) {
    fail(err instanceof Error ? err.message : "could not register the provider");
  }
  return 0;
}

function cmdKey(flags: Flags): number {
  const paths = resolvePaths();
  const providerId = flags.positional[0];
  if (!providerId) fail("usage: printf '%s' \"$KEY\" | flaude-admin key <provider>");
  const clean = pipedInput();
  if (!clean) fail("pipe the key in; it is never taken from an argument or printed");
  storeKey({ secretsDir: paths.secretsDir, fingerprintFile: paths.fingerprintFile }, providerId, clean, new SecretFirewall(readJson(paths.fingerprintFile, null)));
  process.stdout.write(`Stored the key for '${providerId}' in an owner-only file and registered its fingerprint with the outbound firewall.\n`);
  return 0;
}

async function cmdDiscover(flags: Flags): Promise<number> {
  const url = one(flags, "url") || "";
  if (!url) fail("usage: flaude-admin discover --url <base url> [--protocol anthropic|openai|ollama] [--key-stdin] [--json]");
  let key: string | undefined;
  if (flags.options["key-stdin"] === true) {
    key = pipedInput() || undefined;
    if (!key) fail("--key-stdin needs the key piped in");
  }
  const result = await discover(url, one(flags, "protocol"), key);
  if (flags.options.json === true) process.stdout.write(JSON.stringify(result) + "\n");
  else {
    for (const step of result.steps) process.stdout.write(`${step.ok ? "ok   " : "FAIL "} ${pad(step.name, 16)} ${step.detail}\n`);
    if (result.models.length) process.stdout.write(`models: ${result.models.join(", ")}\n`);
  }
  return result.ok ? 0 : 1;
}

function cmdLedger(flags: Flags): number {
  const paths = resolvePaths();
  const live = listSessions(paths.sessionsDir);
  const wanted = one(flags, "session");
  const session = wanted ? live.find((x) => x.sessionId.startsWith(wanted)) : live[0];
  const dir = session ? path.join(paths.sessionsDir, session.sessionId) : null;
  const entries = dir ? loadLedger(path.join(dir, "ledger.json")) : [];
  const goal = dir ? loadGoal(path.join(dir, "goal.json")) : { first: null, rest: [] };
  if (flags.options.json === true) {
    process.stdout.write(JSON.stringify({ session: session?.sessionId ?? null, entries, goal }) + "\n");
    return 0;
  }
  if (!session) process.stdout.write("No live FLAUDE session.\n");
  else if (!entries.length) process.stdout.write("No question has been asked and answered in this session.\n");
  for (const entry of entries) process.stdout.write(`${entry.date.slice(0, 19)}Z  ${entry.question.replace(/\n/g, " ")}\n    answered: ${String(entry.answer).slice(0, 200)}\n`);
  return 0;
}

function cmdLog(flags: Flags): number {
  const paths = resolvePaths();
  const count = Number(one(flags, "n") || 20);
  let lines: string[];
  try {
    lines = fs.readFileSync(paths.flightLog, "utf8").trim().split("\n").filter(Boolean);
  } catch {
    process.stdout.write("No flight log yet.\n");
    return 0;
  }
  for (const line of lines.slice(-count)) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const usage = event.usage as Record<string, unknown> | undefined;
      const flat: Record<string, unknown> = Object.fromEntries(Object.entries(event).filter(([, v]) => v !== null && typeof v !== "object"));
      if (usage) flat.tokens = `${usage.input_tokens ?? "?"}+${usage.output_tokens ?? "?"}`;
      const repairs = event.repairs as Record<string, unknown> | undefined;
      if (repairs && Number(repairs.repaired)) flat.repaired = repairs.repaired;
      if (Number(event.redactions)) flat.redactions = event.redactions;
      process.stdout.write(JSON.stringify(flat) + "\n");
    } catch {
      process.stdout.write(redactText(line.slice(0, 200)) + "\n");
    }
  }
  return 0;
}

async function cmdTest(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  const name = flags.positional[0];
  const targets = name ? [name] : reg.models.map((m) => m.id);
  if (!targets.length) fail("no models are registered; run: flaude-admin add");
  let failed = 0;
  for (const id of targets) {
    const report = await certify({ paths, registry: reg, modelId: id, log: new FlightRecorder([paths.flightLog]) });
    if (flags.options.json === true) process.stdout.write(JSON.stringify({ ok: true, ...report }) + "\n");
    else for (const line of report.lines) process.stdout.write(line + "\n");
    if (report.grade === "C") failed++;
  }
  return failed ? 1 : 0;
}

/**
 * The schedule (R126). `--every N` sets how old a result may be; `--stale` re-certifies what is due.
 * Only cloud models are re-run here: a local model is never loaded in the background, where it would
 * take memory and speed from the session that has just started.
 */
async function cmdCertify(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  if (flags.options.every !== undefined) {
    const days = Number(flags.options.every);
    if (!Number.isInteger(days) || days < 0 || days > 365) fail("--every takes a whole number of days from 0 (off) to 365");
    reg.certifyEveryDays = days;
    saveRegistry(paths.registryFile, reg);
    process.stdout.write(
      days > 0
        ? `A cloud model is certified again when its result is older than ${days} day(s). That runs in the background when the next FLAUDE session starts.\n`
        : "Certification on a schedule is off. A model is certified when it is added, and by: flaude-admin test <model>\n",
    );
    return 0;
  }
  const quiet = flags.options.quiet === true;
  if (flags.options.stale !== true) return cmdTest(flags);
  const lock = path.join(paths.stateDir, "certify.lock");
  if (!takeLock(lock, CERTIFY_LOCK_MS)) {
    if (!quiet) process.stdout.write("Another re-certification is already running on this machine; nothing was started.\n");
    return 0;
  }
  try {
    // Read again under the lock: a run that has just finished may have certified some of these.
    const current = loadRegistry(paths.registryFile);
    const due = staleModels(current);
    if (!due.length) {
      if (!quiet) process.stdout.write("Every model's certification is current.\n");
      return 0;
    }
    let ran = 0;
    for (const model of due) {
      if (model.local === true) {
        if (!quiet) process.stdout.write(`Skipped ${model.id}: a local model is not loaded in the background. Measure it with: flaude-admin test ${model.id}\n`);
        continue;
      }
      const report = await certify({ paths, registry: current, modelId: model.id, log: new FlightRecorder([paths.flightLog]) });
      ran++;
      if (!quiet) for (const line of report.lines) process.stdout.write(line + "\n");
    }
    // One line on the flight recorder says what the background run did.
    new FlightRecorder([paths.flightLog]).write({ event: "certify-run", ran, skipped: due.filter((m) => m.local === true).map((m) => m.id), due: due.length });
    return 0;
  } finally {
    dropLock(lock);
  }
}

async function cmdDoctor(): Promise<number> {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  const credentials = new Credentials(loadBrokerConfig(), paths.secretsDir);
  const governor = new Governor(path.join(paths.stateDir, "governor.json"));
  const rows: Array<{ check: string; result: string; ok: boolean }> = [];
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  rows.push({ check: `runtime   Node ${process.versions.node} on ${paths.platform}`, result: nodeMajor >= 22 ? "ok" : "Node 22 or newer is required", ok: nodeMajor >= 22 });
  const claude = findClaude();
  rows.push({ check: "claude    Claude Code on PATH", result: claude ? claude.command : "not found; set FLAUDE_CLAUDE_BIN", ok: !!claude });
  const prompt = claude && isStewardWrapped(claude.command) ? "appended by the steward launcher" : stewardPromptFile() ? `appended from ${stewardPromptFile()}` : "none (STEWARD_PROMPT=0 or no steward prompt found)";
  rows.push({ check: "steward   system prompt", result: prompt, ok: !prompt.startsWith("none") });
  for (const dir of [paths.stateDir, paths.secretsDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const mode = (fs.statSync(dir).mode & 0o777).toString(8).padStart(3, "0");
      rows.push({ check: `state     ${dir.replace(paths.flaudeHome, "<config>")}`, result: paths.platform === "windows" ? "present" : `mode ${mode}`, ok: paths.platform === "windows" || mode === "700" });
    } catch (err) {
      rows.push({ check: `state     ${dir.replace(paths.flaudeHome, "<config>")}`, result: (err as Error).message, ok: false });
    }
  }
  rows.push({ check: `registry  ${reg.models.length} model(s), ${reg.providers.length} provider(s)`, result: reg.models.length ? reg.models.map((m) => `${m.id} [${governor.window(m).source}]`).join(", ") : "none registered", ok: reg.models.length > 0 });
  // The threshold the launcher will hand Claude Code (R124): the active model's known window, else
  // the smallest known window of the chain.
  const next = readJson<{ model: string }>(paths.activeModelFile, null)?.model || reg.alias.flaude || reg.models[0]?.id || "flaude";
  const threshold = governorWindow(reg, next);
  rows.push({
    check: "window    compaction threshold, next session",
    result: threshold ? `${threshold} tokens, from ${next}` : `not set: no window is known for ${next} or for the failover chain`,
    ok: true,
  });
  const due = staleModels(reg);
  const every = typeof reg.certifyEveryDays === "number" ? reg.certifyEveryDays : DEFAULT_CERTIFY_DAYS;
  const schedule = every > 0 ? `cloud models are certified again after ${every} day(s), when a session starts` : "the schedule is off";
  rows.push({
    check: "certify   certification",
    result: due.length
      ? `${reg.models.length - due.length} of ${reg.models.length} current; due: ${due.map((m) => m.id).join(", ")} (${schedule}; a local model by: flaude-admin test <model>)`
      : `${reg.models.length} of ${reg.models.length} current (${schedule})`,
    ok: true,
  });
  let usable = 0;
  for (const provider of reg.providers) {
    const availability = credentials.available(provider);
    if (availability.ok) usable++;
    rows.push({ check: `provider  ${provider.id} (${provider.protocol})`, result: `${credentials.describe(provider.auth)}${availability.ok ? "" : ` — ${availability.reason}`}`, ok: availability.ok });
  }
  const broker = loadBrokerConfig();
  if (broker) {
    try {
      const res = await fetch(`${broker.url}/health`, { signal: AbortSignal.timeout(5000) });
      rows.push({ check: `broker    ${broker.url}/health`, result: res.ok ? "reachable" : `HTTP ${res.status}`, ok: res.ok });
    } catch (err) {
      rows.push({ check: `broker    ${broker.url}/health`, result: `unreachable (${(err as { cause?: { code?: string } })?.cause?.code || "error"})`, ok: false });
    }
  } else {
    rows.push({ check: "broker    secret broker", result: "no credentials on this machine; broker-leased providers are unavailable", ok: !reg.providers.some((p) => p.auth.type === "broker") });
  }
  try {
    const reaped = await reapOrphanedServers({ stateDir: paths.stateDir, registryFile: paths.registryFile });
    if (reaped.stopped.length) rows.push({ check: "local     orphaned servers", result: `stopped ${reaped.stopped.map((server) => server.slug).join(", ")}`, ok: true });
    const running = listLocalServers({ stateDir: paths.stateDir });
    if (running.length) rows.push({ check: `local     ${running.length} server(s) running`, result: running.map((server) => `${server.slug} on ${server.baseUrl}`).join("; "), ok: true });
  } catch (err) {
    rows.push({ check: "local     servers", result: (err as Error).message, ok: false });
  }
  const sessions = listSessions(paths.sessionsDir);
  rows.push({ check: `sessions  ${sessions.length} live`, result: sessions.length ? sessions.map((s) => `${s.sessionId} → ${s.activeModel || "(none)"}`).join("; ") : "none", ok: true });
  for (const session of sessions) {
    const launched = readJson<{ env?: Record<string, string> }>(path.join(paths.sessionsDir, session.sessionId, "settings.json"), null)?.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    rows.push({ check: `window    session ${session.sessionId}`, result: launched ? `${launched} tokens, as launched` : "not set at launch", ok: true });
  }
  for (const session of sessions) {
    try {
      const status = await control<{ providers: Array<{ id: string; circuitOpen: boolean; health: { requests: number; errors: number; consecutiveErrors: number; lastStatus: number | null } }> }>(session, "status");
      // Health is scored from live traffic (R119): these numbers are what orders the failover chain.
      for (const p of status.providers) {
        const h = p.health;
        rows.push({ check: `health    ${p.id}`, result: `${h.requests} request(s), ${h.errors} error(s), ${h.consecutiveErrors} in a row, last HTTP ${h.lastStatus ?? "-"}${p.circuitOpen ? ", circuit open" : ""}`, ok: !p.circuitOpen });
      }
    } catch {
      /* a session that ended between listing and asking is not a fault */
    }
  }
  for (const row of rows) process.stdout.write(`${row.ok ? "ok   " : "FAIL "} ${pad(row.check, 58)} ${row.result}\n`);
  const healthy = rows.every((row) => row.ok);
  process.stdout.write(healthy ? "\nAll checks passed.\n" : `\n${rows.filter((r) => !r.ok).length} check(s) need attention.\n`);
  return healthy && usable > 0 ? 0 : 1;
}

function cmdCost(flags: Flags): number {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  const days = Number(one(flags, "days") || 7);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(paths.flightLog, "utf8").split("\n").filter(Boolean);
  } catch {
    process.stdout.write("No flight log yet.\n");
    return 0;
  }
  interface Row { requests: number; input: number; output: number; cost: number; currency: string | null; unpriced: boolean }
  const rows = new Map<string, Row>();
  for (const line of lines) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.event !== "request" || !event.usage || String(event.ts) < since) continue;
    const usage = event.usage;
    const input = (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
    const output = usage.output_tokens || 0;
    const key = `${String(event.ts).slice(0, 10)} ${event.provider} ${event.model}`;
    const row = rows.get(key) || { requests: 0, input: 0, output: 0, cost: 0, currency: null, unpriced: false };
    row.requests++;
    row.input += input;
    row.output += output;
    // A price is used only when the registry states one, with its source. Nothing is estimated.
    const pricing = reg.providers.find((p) => p.id === event.provider)?.pricing;
    if (pricing) {
      row.currency = pricing.currency;
      row.cost += (input / 1_000_000) * pricing.inputPerMillion + (output / 1_000_000) * pricing.outputPerMillion;
    } else row.unpriced = true;
    rows.set(key, row);
  }
  if (!rows.size) {
    process.stdout.write(`No requests in the last ${days} day(s).\n`);
    return 0;
  }
  process.stdout.write(`${pad("DAY", 12)}${pad("PROVIDER", 12)}${pad("MODEL", 40)}${pad("REQ", 6)}${pad("IN", 11)}${pad("OUT", 9)}COST\n`);
  let total = 0;
  let currency: string | null = null;
  let unpriced = 0;
  for (const [key, row] of [...rows].sort()) {
    const [day, provider, model] = key.split(" ");
    process.stdout.write(
      `${pad(day, 12)}${pad(provider.slice(0, 11), 12)}${pad(model.slice(0, 39), 40)}${pad(String(row.requests), 6)}${pad(String(row.input), 11)}${pad(String(row.output), 9)}${row.unpriced ? "price unknown" : `${row.cost.toFixed(4)} ${row.currency}`}\n`,
    );
    if (row.unpriced) unpriced++;
    else {
      total += row.cost;
      currency = row.currency;
    }
  }
  process.stdout.write(
    `\nTotal ${total.toFixed(4)} ${currency || ""}${unpriced ? `; ${unpriced} row(s) carry no price in the registry and are not estimated (set one with: flaude-admin price <provider> …)` : ""}\n`,
  );
  return 0;
}

function cmdPrice(flags: Flags): number {
  const paths = resolvePaths();
  const reg = loadRegistry(paths.registryFile);
  const providerId = flags.positional[0];
  const input = Number(one(flags, "in"));
  const output = Number(one(flags, "out"));
  const source = one(flags, "source");
  if (!providerId || !(input >= 0) || !(output >= 0) || !source) {
    fail("usage: flaude-admin price <provider> --in <per million input tokens> --out <per million output tokens> --source <where the price comes from> [--currency USD]");
  }
  const provider = reg.providers.find((p) => p.id === providerId);
  if (!provider) fail(`unknown provider '${providerId}'`);
  provider.pricing = { inputPerMillion: input, outputPerMillion: output, currency: one(flags, "currency") || "USD", source, date: new Date().toISOString().slice(0, 10) };
  saveRegistry(paths.registryFile, reg);
  process.stdout.write(`Recorded the price for '${providerId}' per million tokens (${provider.pricing.currency}); source: ${source}.\n`);
  return 0;
}

function cmdExport(flags: Flags): number {
  const paths = resolvePaths();
  // The identity moves whole: the registry with its preferences, then the goal and the decisions of the recent sessions.
  const scrub = (text: unknown): unknown => (typeof text === "string" ? redactText(text) : text);
  const sessions = sessionRecords(paths.sessionsDir).map((record) => ({
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    goal: { first: record.goal.first ? { ...record.goal.first, text: scrub(record.goal.first.text) } : null, rest: record.goal.rest.map((m) => ({ ...m, text: scrub(m.text) })) },
    ledger: record.ledger.map((entry) => ({ ...entry, question: scrub(entry.question), answer: scrub(entry.answer) })),
  }));
  const payload = { format: "flaude-registry", version: 1, exportedAt: new Date().toISOString(), registry: loadRegistry(paths.registryFile), sessions };
  const out = one(flags, "out");
  const what = `providers, models, alias, chain, grades and prices, and the goal and decisions of ${sessions.length} session(s)`;
  if (out) {
    writeJsonAtomic(out, payload);
    process.stdout.write(`Wrote ${out}: ${what}. No credentials: keys stay in owner-only files and leases stay with the broker.\n`);
  } else process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  return 0;
}

function cmdImport(flags: Flags): number {
  const paths = resolvePaths();
  const file = flags.positional[0];
  if (!file) fail("usage: flaude-admin import <file.json>");
  const incoming = readJson<{ format?: string; registry?: Registry; sessions?: unknown }>(file, null);
  if (!incoming || incoming.format !== "flaude-registry" || !incoming.registry) fail("not a FLAUDE registry export");
  const reg = loadRegistry(paths.registryFile);
  let added = 0;
  let replaced = 0;
  for (const provider of incoming.registry.providers || []) {
    if (!provider?.id) continue;
    if (reg.providers.some((p) => p.id === provider.id)) replaced++;
    else added++;
    reg.providers = reg.providers.filter((p) => p.id !== provider.id).concat(provider);
  }
  let models = 0;
  for (const model of incoming.registry.models || []) {
    if (!model?.id || !model.providerId || !model.upstream) continue;
    reg.models = reg.models.filter((m) => m.id !== model.id).concat(model);
    models++;
  }
  for (const [alias, id] of Object.entries(incoming.registry.alias || {})) if (typeof id === "string") reg.alias[alias] = id;
  if (!reg.chain.length) reg.chain = reg.models.map((m) => m.id);
  saveRegistry(paths.registryFile, reg);
  // Sessions come back under their own ids, beside whatever this machine already holds.
  let restored = 0;
  for (const record of Array.isArray(incoming.sessions) ? incoming.sessions : []) if (restoreSession(paths.sessionsDir, record) === "restored") restored++;
  process.stdout.write(
    `Imported ${added} new provider(s), replaced ${replaced}, ${models} model(s)${restored ? `, and the goal and decisions of ${restored} session(s)` : ""}. Credentials are not imported: broker-leased providers work at once; key-based providers need: flaude-admin key <provider>.\n`,
  );
  return 0;
}

const libraryRoots = (flags: Flags, paths = resolvePaths()): string[] => {
  if (flags.positional.length) return flags.positional.map(expandHome);
  const saved = loadLibraryConfig(paths.stateDir).roots;
  return saved.length ? saved : defaultRoots();
};

function printScan(report: ScanReport): void {
  if (!report.entries.length) {
    process.stdout.write(`No models found under: ${report.roots.join(", ")}\n`);
  } else {
    process.stdout.write(`${pad("MODEL", 44)}${pad("KIND", 7)}${pad("PARAMETERS", 12)}${pad("QUANT", 10)}${pad("CONTEXT", 14)}WHERE\n`);
    for (const entry of report.entries) process.stdout.write(`${pad(entry.name.slice(0, 43), 44)}${pad(entry.kind, 7)}${pad(entry.parameterCount ? (entry.parameterCount / 1e9).toFixed(1) + "B" : "-", 12)}${pad((entry.quantization || "-").slice(0, 9), 10)}${pad(entry.contextTokens ? String(entry.contextTokens) : "unknown", 14)}${entry.path || "ollama"}\n`);
  }
  const dupes = report.entries.filter((entry) => entry.duplicates.length);
  if (dupes.length) process.stdout.write(`\nDuplicate copies (same content, shown once each): ${dupes.map((entry) => `${entry.name} (${entry.duplicates.length})`).join(", ")}\n`);
  const vocab = report.skipped.filter((item) => /vocab|tokenizer/i.test(item.reason)).length;
  if (vocab || report.skipped.length > vocab) process.stdout.write(`Skipped ${report.skipped.length} file(s): ${vocab} tokenizer or vocabulary file(s), ${report.skipped.length - vocab} too small or unreadable.\n`);
  process.stdout.write(`Ollama: ${report.ollama.reachable ? `${report.ollama.models} model(s) at ${report.ollama.url}` : `not reachable${report.ollama.error ? ` (${report.ollama.error})` : ""}`}\n`);
}

async function cmdScan(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const roots = libraryRoots(flags, paths);
  if (flags.options.save === true) saveLibraryConfig(paths.stateDir, roots);
  const report = await scanLibrary({ roots, stateDir: paths.stateDir, onProgress: flags.options.json === true ? undefined : (message) => process.stderr.write(`\r${pad(message.slice(0, 110), 110)}`) });
  if (flags.options.json === true) {
    process.stdout.write(JSON.stringify(report) + "\n");
    return 0;
  }
  process.stderr.write("\r" + " ".repeat(110) + "\r");
  printScan(report);
  if (flags.options.save === true) {
    const ollama = report.entries.filter((entry) => entry.kind === "ollama");
    const registered = ollama.length && report.ollama.url ? registerOllamaModels(paths.registryFile, ollama, report.ollama.url) : { added: [] as string[], updated: [] as string[] };
    process.stdout.write(`Saved ${roots.length} root(s). ${ollama.length ? `Registered ${registered.added.length} and refreshed ${registered.updated.length} Ollama model(s).` : ""}\n`);
  }
  return 0;
}

function cmdRoots(flags: Flags): number {
  const paths = resolvePaths();
  const [action, ...values] = flags.positional;
  const current = loadLibraryConfig(paths.stateDir).roots;
  if (!action || action === "list") {
    if (!current.length) process.stdout.write(`No roots saved. Defaults on this platform: ${defaultRoots().join(", ")}\n`);
    for (const root of current) process.stdout.write(`${root}\n`);
    return 0;
  }
  if (action === "add" && values.length) {
    const roots = [...current];
    for (const value of values.map(expandHome)) if (!roots.includes(value)) roots.push(value);
    saveLibraryConfig(paths.stateDir, roots);
    process.stdout.write(`Saved ${roots.length} root(s).\n`);
    return 0;
  }
  if (action === "remove" && values.length) {
    const roots = current.filter((root) => !values.map(expandHome).includes(root));
    saveLibraryConfig(paths.stateDir, roots);
    process.stdout.write(`Saved ${roots.length} root(s).\n`);
    return 0;
  }
  fail("usage: flaude-admin roots list | add <folder>… | remove <folder>…");
}

function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? `${process.env.HOME || process.env.USERPROFILE || ""}${value.slice(1)}` : value;
}

async function findEntry(id: string, paths = resolvePaths()): Promise<LibraryEntry | null> {
  const report = await scanLibrary({ roots: libraryRoots({ positional: [], options: {} }, paths), stateDir: paths.stateDir });
  return report.entries.find((entry) => entry.id === id || entry.slug === id || entry.name === id) || null;
}

async function cmdServe(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const id = flags.positional[0];
  if (!id) fail("usage: flaude-admin serve <model id from: flaude-admin scan> [--context N]");
  const entry = await findEntry(id, paths);
  if (!entry) fail(`no local model named '${redactText(id)}'; run: flaude-admin scan`);
  if (entry.kind === "ollama") {
    process.stdout.write(`${entry.name} is served by Ollama at http://127.0.0.1:11434; add it with: flaude-admin add --id ollama --url http://127.0.0.1:11434/v1 --protocol ollama --model ${entry.name} --num-ctx 65536\n`);
    return 0;
  }
  const context = Number(one(flags, "context"));
  const server = await startLocalServer(entry, {
    sessionId: one(flags, "session") || process.env.FLAUDE_SESSION || `cli-${process.pid}`,
    contextTokens: Number.isFinite(context) && context > 0 ? context : undefined,
    stateDir: paths.stateDir,
    registryFile: paths.registryFile,
    onProgress: (message) => process.stderr.write(`${message}\n`),
  });
  process.stdout.write(`Serving ${entry.name} on ${server.baseUrl} (pid ${server.pid}, context ${server.contextTokens ?? "-"}). It stops with the session that asked for it, or with: flaude-admin stop ${entry.id}\n`);
  return 0;
}

async function cmdStop(flags: Flags): Promise<number> {
  const paths = resolvePaths();
  const report = await stopLocalServer(
    { entryId: flags.positional[0], sessionId: one(flags, "session") || (flags.positional[0] ? undefined : process.env.FLAUDE_SESSION) },
    { stateDir: paths.stateDir, registryFile: paths.registryFile },
  );
  const running = listLocalServers({ stateDir: paths.stateDir });
  for (const skipped of report.skipped) process.stdout.write(`kept ${skipped.server.slug}: ${skipped.reason}\n`);
  process.stdout.write(`Stopped ${report.stopped.length} server(s); ${running.length} still running.\n`);
  return 0;
}

async function cmdReap(): Promise<number> {
  const paths = resolvePaths();
  const report = await reapOrphanedServers({ stateDir: paths.stateDir, registryFile: paths.registryFile });
  for (const skipped of report.skipped) process.stdout.write(`kept ${skipped.server.slug}: ${skipped.reason}\n`);
  process.stdout.write(`Stopped ${report.stopped.length} server(s) no live session owns.\n`);
  return 0;
}

function usage(): number {
  process.stdout.write(
    [
      "flaude-admin — control plane for the FLAUDE harness",
      "  list                        registered models; * marks the active one",
      "  use <model> [--session ID]  switch live sessions and new sessions",
      "  status [--session ID]       what a live session is routing to",
      "  sessions                    live routers on this machine",
      "  add --id ID --url URL --model M [--model M] [--protocol P] [--broker SERVER --consumer ID | --key | --none] [--context N] [--num-ctx N] [--alias NAME] [--name NAME]",
      "  key <provider>              store a direct key read from stdin",
      "  log [-n N]                  the redacted flight recorder",
      "  scan [<root>…] [--save]  local models (GGUF, MLX, Ollama) under the saved or given roots",
      "  roots list | add | remove <folder>",
      "  serve <model> [--context N] start an owned loopback server for a local model; stop <model> stops it",
      "  reap                      stop local servers no live session owns",
      "  update | rollback | uninstall | install-doctor   the installed program",
      "  cost [--days N]            tokens and cost per day, provider and model; a missing price is shown as unknown",
      "  price <provider> --in N --out N --source TEXT [--currency USD]",
      "  export [--out FILE]        providers, models, grades and prices; never a credential",
      "  import <FILE>              merge an export into this machine's registry",
      "  use <model> [--dry-run]    show what the switch costs before making it",
      "  test [<model>]             certify a model (or all): tool calls in one step and in sequence, streaming, obedience, structured output, recall at depth; grades A, B or C",
      "  certify --stale            certify the models whose result is due (the launcher runs this in the background)",
      "  certify --every N          re-certify a cloud model after N days; 0 turns the schedule off",
      "  doctor                     probe runtime, Claude Code, steward prompt, registry, credentials, broker, live sessions",
    ].join("\n") + "\n",
  );
  return 0;
}

/** The version of the installed program, read from the package beside the compiled code. */
export function flaudeVersion(baseDir: string = path.join(__dirname, "..", "..", "..")): string {
  try {
    const file = path.join(baseDir, "package.json");
    return String(JSON.parse(fs.readFileSync(file, "utf8")).version || "unknown");
  } catch {
    return "unknown";
  }
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parse(rest);
  if (command === "--version" || command === "-v" || command === "version") {
    process.stdout.write(`flaude ${flaudeVersion()}  (node ${process.version}, ${process.platform} ${process.arch})\n`);
    return 0;
  }
  switch (command) {
    case "list":
    case "models":
      return cmdList(flags);
    case "use":
      return cmdUse(flags);
    case "status":
      return cmdStatus(flags);
    case "sessions":
      return cmdSessions();
    case "add":
      return await cmdAdd(flags);
    case "key":
      return cmdKey(flags);
    case "log":
      return cmdLog(flags);
    case "test":
      return cmdTest(flags);
    case "certify":
      return flags.options.stale === true || flags.options.every !== undefined ? cmdCertify(flags) : cmdTest(flags);
    case "doctor":
      return cmdDoctor();
    case "discover":
      return cmdDiscover(flags);
    case "ledger":
    case "goal":
      return cmdLedger(flags);
    case "cost":
      return cmdCost(flags);
    case "scan":
    case "models-local":
      return cmdScan(flags);
    case "roots":
      return cmdRoots(flags);
    case "serve":
      return cmdServe(flags);
    case "stop":
      return cmdStop(flags);
    case "reap":
      return cmdReap();
    case "update": {
      // An installed program cannot be newer than itself: an update needs the new release's folder.
      const source = one(flags, "source") || process.env.FLAUDE_APP || "";
      const mine = path.join(__dirname, "..", "..");
      if (!one(flags, "source") && source && path.resolve(source) === path.resolve(mine)) {
        process.stdout.write(
          "This is the installed program itself. To update, point at the newer release's folder:\n  flaude-admin update --source <new-release-folder>\nThe previous program is kept for: flaude-admin rollback\n",
        );
        return 0;
      }
      return installCli(["update", ...rest]);
    }
    case "rollback":
    case "uninstall":
    case "install-doctor":
      return installCli([command === "install-doctor" ? "doctor" : command, ...rest]);
    case "price":
      return cmdPrice(flags);
    case "export":
      return cmdExport(flags);
    case "import":
      return cmdImport(flags);
    default:
      return usage();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`flaude-admin: ${err instanceof Error ? redactText(err.message) : "failed"}\n`);
      process.exit(1);
    },
  );
}
