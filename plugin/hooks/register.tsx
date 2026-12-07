/**
 * FLAUDE model manager. `/models` switches the vendor this session routes to, live.
 * `/models add` imports and certifies a provider. And a question this session already
 * answered is answered again from the record, unless it is the user's alone to decide.
 *
 * The atoms are declared here, in the hooks module, and every read and write of them is
 * made here; the drawing modules receive plain values and actions.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { FlaudeImportForm, FlaudeImportRun, FlaudeLedgerEntry, FlaudeModelRow, FlaudeSnapshot, FlaudeStep } from '../types'
import {
  emptyForm,
  explainFailure,
  appliedAnswer,
  findAnswer,
  normalizeQuestion,
  preanswerNote,
  RECORD_NOTE,
  type PreanswerReply,
  idleRun,
  importRequest,
  KEY_NEEDED,
  parseCertReport,
  parseList,
  pickerView,
  redact,
  statusLine,
  suggestId,
  userOnlyQuestion,
  validateForm,
} from './core'
import { drawImporter, type ImporterActions } from './importer'
import { paneWidth, drawPicker, type PickerActions } from './picker'
import { keyIsHeld, peekKey, setKey, takeKey } from './secret'

/*
 * The way to the control plane: this session's router, on loopback.
 *
 * This lives in the hooks module, not beside it, because the engine follows `$` only into a
 * function declared in the same file. Passing `$` to a function imported from another plugin
 * file makes the whole module refuse to load ("$ is followed only into a function declared in
 * this same file, never across an import"), which takes `/models` with it.
 *
 * The router's address and control token are read from the session's file for every call, so a
 * router restarted under the same session is found again, and no token is ever kept in
 * `$.state` or `$.store`. Requests go through the host (`$.http.fetch`), so no `node` needs to
 * be on PATH and nothing is assumed about the platform beyond its state folder.
 */

interface RouterFile {
  baseUrl?: string
  controlToken?: string
}

class ControlError extends Error {
  status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ControlError'
    this.status = status
  }
}

function join(...parts: string[]): string {
  return parts.filter(Boolean).join('/')
}

/** Where FLAUDE keeps state on this machine, from what the launcher set, then the platform's default. */
async function stateDir($: EngineInterface): Promise<string | null> {
  const explicit = await $.env.get('FLAUDE_STATE_DIR')
  if (explicit) return explicit
  const data = await $.env.get('FLAUDE_DATA_DIR')
  if (data) return data
  const local = await $.env.get('LOCALAPPDATA')
  if (local) return join(local, 'flaude')
  const home = await $.env.get('FLAUDE_HOME')
  if (home) return join(home, 'state')
  const user = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  return user ? join(user, '.config', 'flaude', 'state') : null
}

async function readJson($: EngineInterface, path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await $.fs.read(path))
  } catch {
    return undefined
  }
}

async function sessionId($: EngineInterface, dir: string): Promise<string | null> {
  const named = await $.env.get('FLAUDE_SESSION')
  if (named) return named
  const current = await readJson($, join(dir, 'current.json'))
  const id = (current as { sessionId?: unknown } | null)?.sessionId
  return typeof id === 'string' && id ? id : null
}

/** This session's router as its file names it now, or null when none is live for this session. */
async function findRouter($: EngineInterface): Promise<{ baseUrl: string; controlToken: string } | null> {
  const dir = await stateDir($)
  if (!dir) return null
  const id = await sessionId($, dir)
  if (!id) return null
  const file = (await readJson($, join(dir, 'sessions', id, 'router.json'))) as RouterFile | undefined
  if (!file || typeof file.baseUrl !== 'string' || typeof file.controlToken !== 'string') return null
  return { baseUrl: file.baseUrl.replace(/\/+$/, ''), controlToken: file.controlToken }
}

/** One call to the control plane. Throws ControlError, with a message that is already redacted. */
async function control<T>(
  $: EngineInterface,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  secret?: string | null,
): Promise<T> {
  const router = await findRouter($)
  if (!router) {
    throw new ControlError(0, 'No live FLAUDE session answered on this machine.')
  }
  // From here on the session exists: a failure is the router's, not a missing session.
  let status = 0
  let text = ''
  try {
    const response = await $.http.fetch(`${router.baseUrl}${path}`, {
      method,
      headers: { 'x-flaude-control': router.controlToken, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    status = response.status
    text = response.text
  } catch (error) {
    throw new ControlError(-1, `The session’s router did not answer (${redact((error as Error)?.message || 'no answer', secret)}).`)
  }
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  const reply = (parsed ?? {}) as { error?: unknown }
  if (status < 200 || status >= 300) {
    const message = typeof reply.error === 'string' && reply.error ? reply.error : `The router answered HTTP ${status}.`
    throw new ControlError(status, redact(message, secret))
  }
  return parsed as T
}

/** Certification is polled: every 2 s, for at most 15 minutes (a cold local model loads gigabytes). */
const TEST_POLL_MS = 2000
const TEST_LIMIT_MS = 15 * 60 * 1000
const LEDGER_NOTE = "[FLAUDE] Answered from this session's decision ledger: the user had already answered this. They were not asked again."


const snapshot = atom({ plugin: 'flaude-models', key: 'snapshot' } as const, null, { shape: 'snapshot-1' })
const highlighted = atom({ plugin: 'flaude-models', key: 'highlighted' } as const, null)
const form = atom({ plugin: 'flaude-models', key: 'form' } as const, emptyForm(), { shape: 'form-1' })
const run = atom({ plugin: 'flaude-models', key: 'run' } as const, idleRun(), { shape: 'run-1' })
const notice = atom({ plugin: 'flaude-models', key: 'notice' } as const, null)
const keyEpoch = atom({ plugin: 'flaude-models', key: 'keyEpoch' } as const, 0)

interface ModelsReply {
  activeModel: string | null
  lastInputTokens: number | null
  models: FlaudeModelRow[]
}

interface UseReply {
  activeModel: string
  provider: string
}

interface DiscoverReply {
  ok: boolean
  protocol: string
  models: string[]
  steps: FlaudeStep[]
}

interface AddReply {
  ok: boolean
  provider: { id: string; protocol?: string; auth?: string }
  models: string[]
}

interface TestReply {
  ok: boolean
  grade: string
  lines: string[]
  /** Set when certification runs as a job in the router; poll `GET /flaude/test?job=` until `done`. */
  job?: string
  done?: boolean
  error?: string | null
}

/** Put a failure in words on the pane, with the next thing to do. */
async function fail($: EngineInterface, error: unknown, secret?: string | null): Promise<void> {
  const failure = explainFailure(error as { status?: number; message: string }, secret ?? null)
  await update($, notice, () => `${failure.title} ${failure.next}`)
}

/** The line under the prompt names where this session's requests go. */
async function syncStatus($: EngineInterface): Promise<void> {
  $.ui.status(statusLine(await read($, snapshot)))
}

async function markActive($: EngineInterface, activeModel: string): Promise<void> {
  await update($, snapshot, value =>
    value
      ? { ...value, activeModel, models: value.models.map(model => ({ ...model, active: model.id === activeModel })) }
      : value,
  )
}

/** Read the models and the session's routing from the control plane. */
async function refresh($: EngineInterface): Promise<void> {
  try {
    const reply = await control<ModelsReply>($, 'GET', '/flaude/models')
    await update($, snapshot, () => ({
      activeModel: reply.activeModel,
      lastInputTokens: reply.lastInputTokens,
      models: Array.isArray(reply.models) ? reply.models : [],
      fetchedAt: Date.now(),
    }))
    await update($, notice, () => null)
  } catch (error) {
    await fail($, error)
  }
  await syncStatus($)
}

/** Switch this session to a model, live: the next request goes to the new vendor. */
async function activate($: EngineInterface, model: string): Promise<void> {
  try {
    const reply = await control<UseReply>($, 'POST', '/flaude/use', { model })
    await markActive($, reply.activeModel)
    await update($, notice, () => null)
    await syncStatus($)
    $.ui.toast(`Now routing to ${reply.activeModel} (${reply.provider}). The next request goes there.`)
  } catch (error) {
    await fail($, error)
  }
}

/** Move the focus ring by `delta` rows, wrapping at the ends. */
async function move($: EngineInterface, delta: number): Promise<void> {
  const models = (await read($, snapshot))?.models ?? []
  if (!models.length) return
  const lit = await read($, highlighted)
  const here = Math.max(0, models.findIndex(model => model.id === lit))
  const next = models[(here + delta + models.length * 2) % models.length]
  if (!next) return
  // The described row follows at once; the focus ring follows where the surface lets it.
  await update($, highlighted, () => next.id)
  try {
    await $.ui.focus({ requestId: 'models', key: `row:${next.id}` })
  } catch {
    /* a surface that gives this pane no keyboard keeps the ring where it is */
  }
}

async function openPicker($: EngineInterface): Promise<string> {
  await update($, notice, () => null)
  const snap = await read($, snapshot)
  if (!snap || Date.now() - snap.fetchedAt > 15000) await refresh($)
  const opened = await $.ui.open({ id: 'models', title: 'Models', focus: true, closeOnEscape: true })
  return opened.isPlaced
    ? 'Models pane opened. Move with j and k or the arrows; Enter switches.'
    : `Models pane is open and will draw when the terminal is wider (${opened.reason}).`
}

function pickerActions($: EngineInterface): PickerActions {
  return {
    activate: model => void activate($, model),
    move: delta => void move($, delta),
    refresh: () => void refresh($),
    close: () => void $.ui.close({ id: 'models' }),
  }
}

// ---- /models add ----

async function openImporter($: EngineInterface): Promise<string> {
  await update($, notice, () => null)
  const opened = await $.ui.open({ id: 'models-add', title: 'Add a provider', focus: true, closeOnEscape: true })
  return opened.isPlaced
    ? 'Add-a-provider pane opened. Give the URL, then press Discover, Save and Test.'
    : `Add-a-provider pane is open and will draw when the terminal is wider (${opened.reason}).`
}

async function begin($: EngineInterface, title: string): Promise<void> {
  await update($, notice, () => null)
  await update($, run, (): FlaudeImportRun => ({ ...idleRun(), phase: 'running', title, at: Date.now() }))
}

async function end($: EngineInterface, phase: 'done' | 'failed', steps: FlaudeStep[], grade: string | null = null, lines: string[] = []): Promise<void> {
  await update($, run, value => ({ ...value, phase, steps, grade, lines, at: Date.now() }))
}

/** What stands in the way before anything is sent, shown field by field with the next thing to do. */
async function blocking($: EngineInterface, purpose: 'discover' | 'save'): Promise<boolean> {
  const data = await read($, form)
  const problems = validateForm(data, purpose)
  if (data.auth === 'key' && !keyIsHeld()) problems.push(KEY_NEEDED)
  if (!problems.length) return false
  // The field's name stays short enough for its column; the problem and the fix take the rest of the row.
  await end($, 'failed', problems.map(problem => ({ name: problem === KEY_NEEDED ? 'key' : problem.field, ok: false, detail: `${problem.problem} ${problem.fix}` })))
  return true
}

/** Ask the endpoint which models it serves, step by step, and fill in what was learned. */
async function discover($: EngineInterface): Promise<void> {
  if (await blocking($, 'discover')) return
  const data = await read($, form)
  await begin($, 'Discovering')
  const key = data.auth === 'key' ? takeKey() : ''
  try {
    const reply = await control<DiscoverReply>(
      $,
      'POST',
      '/flaude/discover',
      { url: data.url.trim(), protocol: data.protocol === 'auto' ? undefined : data.protocol, key: key || undefined },
      key,
    )
    const protocol = importRequest(data).protocol as string
    await update($, form, value => ({
      ...value,
      id: value.id.trim() || (reply.ok ? suggestId(value.url) : value.id),
      protocol: value.protocol === 'auto' && ['anthropic', 'openai', 'ollama'].includes(reply.protocol) ? reply.protocol : value.protocol,
      models: parseList(value.models).length ? value.models : (reply.models ?? []).join(', '),
    }))
    const steps = (reply.steps ?? []).map(step => ({ name: step.name, ok: step.ok, detail: redact(step.detail, key) }))
    if (!reply.ok && !steps.some(step => step.ok === false)) steps.push({ name: 'discovery', ok: false, detail: 'the endpoint listed no model' })
    await end($, reply.ok ? 'done' : 'failed', steps)
    if (!reply.ok) {
      await update($, notice, () => `The endpoint did not list its models. Its protocol reads as ${reply.protocol || protocol}. Type the model names by hand, then press Save.`)
    }
  } catch (error) {
    await end($, 'failed', [])
    await fail($, error, key)
  } finally {
    if (key) await update($, keyEpoch, value => value + 1)
  }
}

/** Register the provider and its models with this session's control plane. */
async function save($: EngineInterface): Promise<void> {
  if (await blocking($, 'save')) return
  const data = await read($, form)
  await begin($, 'Saving')
  const key = data.auth === 'key' ? takeKey() : ''
  try {
    const body = importRequest(data)
    const reply = await control<AddReply>($, 'POST', '/flaude/add', key ? { ...body, key } : body, key)
    await update($, form, (): FlaudeImportForm => ({
      ...emptyForm(),
      url: data.url,
      id: String(body.id),
      name: data.name,
      protocol: data.protocol,
      auth: data.auth,
      brokerServer: data.brokerServer,
      consumerId: data.consumerId,
    }))
    await end($, 'done', [
      { name: 'provider', ok: true, detail: `${reply.provider.id} (${reply.provider.protocol ?? 'auto'}, ${reply.provider.auth ?? 'none'})` },
      ...(reply.models ?? []).map(id => ({ name: 'model', ok: true as const, detail: id })),
    ])
    await refresh($)
    $.ui.toast(`Registered ${reply.provider.id} with ${(reply.models ?? []).length} model(s). Press Test to certify the first one.`)
  } catch (error) {
    await end($, 'failed', [])
    await fail($, error, key)
  } finally {
    if (key) await update($, keyEpoch, value => value + 1)
  }
}

/** Certify the saved provider's first model through the router, on the path Claude Code uses. */
async function test($: EngineInterface): Promise<void> {
  const data = await read($, form)
  const saved = (await read($, run)).steps.filter(step => step.name === 'model').map(step => step.detail)
  const first = parseList(data.models)[0] ?? ''
  const model = saved[0] ?? `${data.id.trim() || suggestId(data.url)}/${first}`
  if (!model || model.endsWith('/')) {
    await end($, 'failed', [{ name: 'model', ok: false, detail: 'No model is named to test.' }])
    await update($, notice, () => 'There is no model to certify yet. Name at least one model in the Models field, press Save, then Test.')
    return
  }
  await begin($, `Certifying ${model}`)
  const key = data.auth === 'key' ? peekKey() : ''
  try {
    // Certification runs as a job in the router: a cold local model can take minutes.
    const started = await control<TestReply>($, 'POST', '/flaude/test', { model }, key)
    let reply: TestReply = started
    let waited = 0
    while (started.job && !reply.done && waited < TEST_LIMIT_MS) {
      await $.clock.sleep(TEST_POLL_MS)
      waited += TEST_POLL_MS
      reply = await control<TestReply>($, 'GET', `/flaude/test?job=${encodeURIComponent(started.job)}`, undefined, key)
      if (!reply.done) await update($, run, value => ({ ...value, title: `Certifying ${model} (${Math.round(waited / 1000)} s)` }))
    }
    if (!reply.done) throw new ControlError(-1, `Certification did not finish within ${Math.round(TEST_LIMIT_MS / 60000)} minutes.`)
    await update($, run, value => ({ ...value, title: 'Testing' }))
    const report = parseCertReport(reply)
    await end($, reply.ok && report.grade !== 'C' ? 'done' : 'failed', report.steps, report.grade, (reply.lines ?? []).map(line => redact(line, key)))
  } catch (error) {
    await end($, 'failed', [])
    await fail($, error, key)
  }
}

function importerActions($: EngineInterface): ImporterActions {
  return {
    set: (field, value) => void update($, form, current => ({ ...current, [field]: value })),
    setKey,
    discover: () => void discover($),
    save: () => void save($),
    test: () => void test($),
    edit: () => void update($, run, idleRun),
    close: () => void $.ui.close({ id: 'models-add' }),
  }
}

// ---- the steward of questions ----

function asEntries(reply: unknown): FlaudeLedgerEntry[] {
  const list = Array.isArray(reply)
    ? reply
    : Array.isArray((reply as { entries?: unknown } | null)?.entries)
      ? (reply as { entries: unknown[] }).entries
      : (reply as { ledger?: unknown[] } | null)?.ledger
  return (Array.isArray(list) ? list : []).filter(
    (entry): entry is FlaudeLedgerEntry =>
      !!entry && typeof (entry as FlaudeLedgerEntry).question === 'string' && typeof (entry as FlaudeLedgerEntry).answer === 'string',
  )
}

/** The questions this session already answered, kept by the router. */
async function ledger($: EngineInterface): Promise<FlaudeLedgerEntry[]> {
  try {
    return asEntries(await control($, 'GET', '/flaude/ledger'))
  } catch (error) {
    if ((error as ControlError).status !== 404) return []
    try {
      return asEntries(await control($, 'GET', '/flaude/goal'))
    } catch {
      return []
    }
  }
}

/** The project's own switch: `<project>/.flaude/steward.json` with `{"interviewRefusal": false}`. */
async function refusalEnabled($: EngineInterface): Promise<boolean> {
  try {
    const root = (await $.session.root()) || (await $.session.cwd())
    const settings = JSON.parse(await $.fs.read(`${root}/.flaude/steward.json`)) as { interviewRefusal?: unknown } | null
    return settings?.interviewRefusal !== false
  } catch {
    return true
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'models',
      description: 'Switch the vendor this session routes to; add or certify a provider',
      argumentHint: '[add | <model>]',
      immediate: true,
    })
    await refresh($)
    return next(e)
  })

  // The status line follows every prompt: the engine's own notices can replace it between turns.
  on('prompt.submit', async ($, e, next) => {
    void refresh($)
    return next(e)
  })

  on('command.run', { command: 'models' }, async ($, e) => {
    const args = e.args.trim()
    if (/^add\b/i.test(args)) return { text: await openImporter($) }
    if (!args) return { text: await openPicker($) }
    try {
      const reply = await control<UseReply>($, 'POST', '/flaude/use', { model: args })
      await markActive($, reply.activeModel)
      await update($, notice, () => null)
      await syncStatus($)
      return { text: `Now routing to ${reply.activeModel} (${reply.provider}). The next request goes there.` }
    } catch (error) {
      const failure = explainFailure(error as { status?: number; message: string })
      return { text: `${failure.title} ${failure.next}` }
    }
  })

  on('ui.render', { component: 'Pane', requestId: 'models' }, async ($, e) =>
    drawPicker($, e, pickerView(await read($, snapshot), await read($, highlighted), await read($, notice), paneWidth(e)), pickerActions($)),
  )
  on('ui.render', { component: 'Pane', requestId: 'models-add' }, async ($, e) =>
    drawImporter($, e, { form: await read($, form), run: await read($, run), notice: await read($, notice), keyEpoch: await read($, keyEpoch) }, importerActions($)),
  )

  // The row holding the focus ring is the one the picker describes.
  on('ui.focus', { component: 'Pane', requestId: 'models' }, async ($, e, next) => {
    const moved = await next(e)
    if (moved.deny === undefined && e.element?.startsWith('row:')) await update($, highlighted, () => e.element?.slice(4) ?? null)
    return moved
  }).catch(($, e, next) => next(e))

  // Before the user is asked: what this session already answered is answered from the record; a
  // record a second vendor reads as the answer is applied; any other record is put in front of the model once.
  // A question the records were shown for already goes to the user the next time: never a loop.
  const bounced = new Set<string>()
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const asked = e.questions ?? []
    async function record<T>(result: T): Promise<T> {
      const answers = (result as { result?: { answers?: Record<string, unknown> } } | null)?.result?.answers
      for (const question of asked) {
        const answer = answers?.[question.question]
        if (typeof answer === 'string' && answer.trim()) {
          await control($, 'POST', '/flaude/ledger', { question: question.question, header: question.header, answer }).catch(() => undefined)
        }
      }
      return result
    }
    if (!(await refusalEnabled($)) || !asked.length || asked.some(question => userOnlyQuestion(question.question).userOnly)) {
      return record(await next(e))
    }
    const entries = await ledger($)
    const answered = new Map<string, string>()
    const fresh = asked.filter(question => {
      const hit = findAnswer(entries, question.question)
      if (hit) answered.set(question.question, hit.answer)
      return !hit
    })
    if (!fresh.length) return { result: { questions: e.questions, answers: Object.fromEntries(answered) }, context: [LEDGER_NOTE] }
    const shown: string[] = []
    const fromRecords: string[] = []
    const kept = []
    for (const question of fresh) {
      if (bounced.has(normalizeQuestion(question.question))) {
        kept.push(question)
        continue
      }
      try {
        const reply = await control<PreanswerReply>($, 'POST', '/flaude/preanswer', { question: question.question })
        const applied = appliedAnswer(reply)
        if (applied) {
          // A second vendor read the answer in the records: it is applied, and kept with the session's decisions.
          answered.set(question.question, applied)
          fromRecords.push(RECORD_NOTE)
          await control($, 'POST', '/flaude/ledger', { question: question.question, header: question.header, answer: applied, source: 'record' }).catch(() => undefined)
          continue
        }
        const made = preanswerNote(question.question, reply)
        if (made) {
          bounced.add(normalizeQuestion(question.question))
          shown.push(made)
        } else kept.push(question)
      } catch {
        // A router that cannot answer is no reason to hold a question back.
        kept.push(question)
      }
    }
    if (shown.length) return { deny: shown.join('\n\n') }
    const notes = [...(answered.size ? [LEDGER_NOTE] : []), ...fromRecords]
    if (!kept.length) return { result: { questions: e.questions, answers: Object.fromEntries(answered) }, context: notes }
    if (!answered.size) return record(await next(e))
    // Only what is new reaches the user; the model then receives one set of answers.
    const ran = await next({ ...e, questions: kept })
    if (ran.deny !== undefined || ran.isError === true) return ran
    return { result: { ...ran.result, answers: { ...ran.result.answers, ...Object.fromEntries(answered) } }, context: [...(ran.context ?? []), ...notes] }
  }).catch(($, e, next) => next(e))
}

