/**
 * Pure helpers of the FLAUDE model manager: no engine, no state, no network.
 * Everything here is covered by tests/plugin.test.ts.
 */
import type {
  FlaudeImportForm,
  FlaudeImportRun,
  FlaudeLedgerEntry,
  FlaudeModelRow,
  FlaudeSnapshot,
  FlaudeStep,
} from '../types'

export type { FlaudeImportForm, FlaudeImportRun, FlaudeLedgerEntry, FlaudeModelRow, FlaudeSnapshot, FlaudeStep }

export const ELLIPSIS = '…'
export const MID = '·'
export const REDACTED = '[redacted]'

/**
 * The initial loading splash: the owner's image, sized to the pane. The terminal reads the file
 * itself; the plugin only names it. A square picture is about twice as many columns as rows
 * because a terminal cell is about twice as tall as it is wide.
 */
export function splashImage(root: string, width: number): { file: string; columns: number; rows: number; alt: string } {
  const columns = Math.max(16, Math.min(40, Math.floor(width) - 2))
  return {
    file: `${root}/assets/flaude-splash.png`,
    columns,
    rows: Math.max(8, Math.round(columns / 2)),
    alt: 'FLAUDE: a black cat on a prism inside an orange gear, with neon blue lettering',
  }
}

/** Cut to `width` cells, ending in an ellipsis when something was cut. */
export function clip(text: string, width: number): string {
  if (width <= 0) return ''
  const chars = Array.from(text)
  return chars.length <= width ? text : chars.slice(0, width - 1).join('') + ELLIPSIS
}

export function pad(text: string, width: number): string {
  const cut = clip(text, width)
  return cut + ' '.repeat(Math.max(0, width - Array.from(cut).length))
}

function thousands(n: number): string {
  const digits = String(Math.round(n))
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** A token count as a person reads it. A number that is not known reads `unknown`. */
export function tokensLabel(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return 'unknown'
  if (n >= 1000000 && n % 100000 === 0) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1000) return `${Math.round(n / 1000)}K`
  return String(Math.round(n))
}

/** The window with its label: where the number comes from is part of the answer. */
export function windowLabel(window?: { tokens: number | null; source: string } | null): string {
  if (!window || !window.tokens) return 'unknown'
  return `${window.source} ${tokensLabel(window.tokens)}`
}

export function sourceLabel(model: FlaudeModelRow): string {
  return model.local ? 'local' : model.cloud ? 'cloud' : '-'
}

export function gradeLabel(grade: string | null | undefined): string {
  return grade === 'A' || grade === 'B' || grade === 'C' ? grade : '-'
}

export interface PickerRow {
  /** The Button's address: the focus hook reads the model id from it. */
  key: string
  /** The active mark and the model id, drawn at full strength. */
  head: string
  /** The provider, protocol, grade, window and source, drawn dim; empty when the pane is narrow. */
  tail: string
  strong: boolean
}

/** From this width on, a row carries the provider, protocol, grade, window and source inline. */
export const WIDE_ROW = 84

/** One picker row, fitted to the pane and never past its width. */
export function pickerRow(model: FlaudeModelRow, width: number): PickerRow {
  const mark = model.active ? '* ' : '  '
  const key = `row:${model.id}`
  const strong = !!model.active
  if (width >= WIDE_ROW) {
    const tail = `  ${pad(model.providerId, 10)} ${pad(model.protocol ?? '?', 10)} ${gradeLabel(model.grade)}   ${pad(windowLabel(model.window), 15)} ${sourceLabel(model)}`
    return { key, strong, head: mark + pad(model.id, width - 54), tail }
  }
  return { key, strong, head: mark + clip(model.id, Math.max(8, width - 2)), tail: '' }
}

export function rowText(row: PickerRow): string {
  return row.head + row.tail
}

export interface PickerRowView {
  key: string
  model: string
  head: string
  tail: string
  strong: boolean
  focus: boolean
  dim: boolean
}

export interface PickerView {
  width: number
  loading: boolean
  empty: boolean
  rows: PickerRowView[]
  facts: string[]
  cost: string[]
  note: string | null
}

/** Everything the picker pane draws, as plain data: the row holding the focus ring is the one it describes. */
export function pickerView(snapshot: FlaudeSnapshot | null, highlighted: string | null, note: string | null, width: number): PickerView {
  const room = Math.max(28, width)
  const models = snapshot?.models ?? []
  const current = models.find(model => model.id === highlighted) ?? models.find(model => model.active) ?? models[0]
  const focusFirst = highlighted ?? current?.id ?? null
  return {
    width: room,
    loading: !snapshot,
    empty: !!snapshot && !models.length,
    rows: models.map(model => {
      const row = pickerRow(model, room)
      return { ...row, model: model.id, focus: model.id === focusFirst, dim: model.id !== focusFirst }
    }),
    facts: current ? detailLines(current, room) : [],
    cost: snapshot && current ? switchCost(snapshot, current, room) : [],
    note,
  }
}

/** Word-wrap to `width` cells; a word longer than the line is cut. */
export function wrap(text: string, width: number): string[] {
  const room = Math.max(8, width)
  const lines: string[] = []
  let line = ''
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (!line) line = clip(word, room)
    else if (Array.from(`${line} ${word}`).length <= room) line = `${line} ${word}`
    else {
      lines.push(line)
      line = clip(word, room)
    }
  }
  if (line) lines.push(line)
  return lines
}

/** What switching to this model costs, in words, before it happens. */
export function switchCost(snapshot: FlaudeSnapshot, model: FlaudeModelRow, width: number): string[] {
  const tokens = model.preview?.reprocessTokens ?? snapshot.lastInputTokens
  const fits = model.preview?.fits ?? null
  const first =
    tokens === null || tokens === undefined
      ? 'Switch cost: no request has been sent yet, so there is nothing to reprocess.'
      : `Switch cost: about ${tokensLabel(tokens)} input tokens (${thousands(tokens)}) are reprocessed uncached on ${model.providerId}.`
  const second =
    fits === 'yes'
      ? `Fits the ${windowLabel(model.window)} window: yes.`
      : fits === 'no'
        ? `Fits the ${windowLabel(model.window)} window: no. Older tool results will be trimmed to fit.`
        : `Fits the ${windowLabel(model.window)} window: not known until a request has been sent.`
  return wrap(`${first} ${second}`, width)
}

/** When a model was last measured, as a person reads it: 3 hours ago, 12 days ago. Unknown when it never was. */
export function certifiedLabel(certifiedAt?: string | null, now: number = Date.now()): string | null {
  const at = typeof certifiedAt === 'string' ? Date.parse(certifiedAt) : NaN
  if (!Number.isFinite(at)) return null
  const age = Math.max(0, now - at)
  if (age < 3_600_000) return 'measured under an hour ago'
  const hours = Math.floor(age / 3_600_000)
  if (hours < 48) return `measured ${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return `measured ${days} day${days === 1 ? '' : 's'} ago`
}

/** The highlighted model's facts: one line when they fit, two when they do not. */
export function detailLines(model: FlaudeModelRow, width: number, now: number = Date.now()): string[] {
  const measured = certifiedLabel(model.certifiedAt, now)
  const grade = measured ? `grade ${gradeLabel(model.grade)}, ${measured}` : `grade ${gradeLabel(model.grade)}`
  const facts = [model.providerId, model.protocol ?? '?', grade, windowLabel(model.window), sourceLabel(model)]
  const one = facts.join(` ${MID} `)
  if (Array.from(one).length <= width) return [one]
  return [facts.slice(0, 2).join(` ${MID} `), facts.slice(2).join(` ${MID} `)]
}

export function statusLine(snapshot: FlaudeSnapshot | null): string | undefined {
  if (!snapshot || !snapshot.activeModel) return undefined
  const model = snapshot.models.find(m => m.id === snapshot.activeModel)
  const parts = [snapshot.activeModel, model?.providerId, `window ${windowLabel(model?.window)}`]
  return parts.filter(Boolean).join(` ${MID} `)
}

/** Lower-case, punctuation to single spaces: the same ask reads the same however it is spaced. */
export function normalizeQuestion(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'are', 'should', 'you', 'your', 'use', 'using'])

function keywords(normalized: string): Set<string> {
  return new Set(normalized.split(' ').filter(word => word.length > 2 && !STOP.has(word)))
}

export interface Answered {
  question: string
  answer: string
}

/**
 * The answer this session already gave to the same question, or null.
 * Two rules, both exact: the same words, or the same significant words in another order.
 * A near miss is no match: a wrong answer given silently is worse than a question asked twice.
 */
export function findAnswer(entries: ReadonlyArray<{ question: string; answer: string }>, question: string): Answered | null {
  const target = normalizeQuestion(question)
  if (target.length < 4) return null
  const usable = entries.filter(entry => entry.answer && entry.answer.trim())
  const exact = usable.find(entry => normalizeQuestion(entry.question) === target)
  if (exact) return { question: exact.question, answer: exact.answer }
  const wanted = keywords(target)
  if (wanted.size < 2) return null
  const same = usable.find(entry => {
    const have = keywords(normalizeQuestion(entry.question))
    return have.size === wanted.size && [...wanted].every(word => have.has(word))
  })
  return same ? { question: same.question, answer: same.answer } : null
}

export interface PreanswerReply {
  passages?: Array<{ file: string; line: number; text: string }> | null
  environment?: string[] | null
  /** Set when a second vendor read the records and found the answer: it is applied without asking the user. */
  applied?: { answer?: unknown; file?: unknown; line?: unknown } | null
}

export const RECORD_NOTE =
  "[FLAUDE] Answered from the project's own records by a second vendor, so the user was not asked. If the record turns out not to apply to this task, say so before relying on it."

/**
 * The answer a second vendor read in the project's records, with its place, or null when there is none.
 * The place travels with the answer, so the model can say where it came from and check it.
 */
export function appliedAnswer(reply: PreanswerReply | null): string | null {
  const applied = reply?.applied
  if (!applied || typeof applied.answer !== 'string' || !applied.answer.trim()) return null
  const file = typeof applied.file === 'string' && applied.file.trim() ? applied.file.trim() : null
  const line = typeof applied.line === 'number' && applied.line > 0 ? `:${applied.line}` : ''
  const where = file ? ` (${file}${line})` : ''
  return `${redact(clip(applied.answer.trim(), 400))}${where}`
}

/**
 * What the model is told when the project's own records may already answer its question.
 * Null when they hold nothing, so the question goes to the user as it was.
 * The records are put in front of the model; whether they answer the question is the model's to judge,
 * and the same question asked again is shown to the user.
 */
export function preanswerNote(question: string, reply: PreanswerReply | null): string | null {
  const passages = (reply?.passages ?? []).filter(p => p && typeof p.file === 'string' && typeof p.text === 'string' && p.text.trim())
  const environment = (reply?.environment ?? []).filter(e => typeof e === 'string' && e.trim())
  if (!passages.length && !environment.length) return null
  return [
    "[FLAUDE] The user was not asked. Before a question reaches them, the project's own records are checked, and they hold this:",
    `Question: ${redact(question)}`,
    ...passages.slice(0, 3).map(p => `${p.file}:${p.line}  ${redact(clip(p.text, 400))}`),
    ...environment.slice(0, 2).map(e => `environment  ${redact(clip(e, 400))}`),
    'If these answer the question, do not ask it: continue with what they say, and mention in one line which record you took it from.',
    'Ask again only if they truly leave the question open. The same question asked a second time is shown to the user.',
  ].join('\n')
}

const USER_ONLY: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: 'payment', re: /\b(pay|payment|paying|purchase|buy|buying|billing|charge|charged|spend|spending|budget|credit card|subscription|price|cost)\b/i },
  { name: 'publication', re: /\b(publish|publishing|release to|deploy|deploying|push|pushes|pushing|public|publicly|share (with|publicly)|visibility|send (to|the)|post (it|this)|notify|email|invite)\b/i },
  { name: 'destruction', re: /\b(delete|deleting|remove|removal|destroy|drop|wipe|overwrite|erase|purge|quarantine|force[- ]push|reset --hard|irreversible|cannot be undone|permanently)\b/i },
  { name: 'authorisation', re: /\b(authori[sz]e|authori[sz]ation|approve|approval|permission|credential|credentials|secret|secrets|password|api key|login|sign in|authenticate)\b/i },
  { name: 'personal preference', re: /\b(prefer|preference|favo(u)?rite|taste|do you want|would you like|are you sure|are you comfortable|how do you feel|what name|call it)\b/i },
]

/** Why a question is the user's alone to answer, or null when a steward may answer it from the record. */
export function userOnlyQuestion(question: string): { userOnly: true; name: string } | { userOnly: false } {
  for (const rule of USER_ONLY) if (rule.re.test(question)) return { userOnly: true, name: rule.name }
  return { userOnly: false }
}

const SECRET_PATTERNS: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b[0-9a-fA-F]{32}\.[A-Za-z0-9]{10,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g,
  /\bbearer\s+[A-Za-z0-9._~+/-]{12,}/gi,
]

/** Anything that carries a credential to a screen, a log or a state value passes through here. */
export function redact(text: string, secret?: string | null): string {
  let out = String(text ?? '')
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, REDACTED)
  out = out.replace(
    /\b(api[_-]?key|auth[_-]?token|access[_-]?token|secret|password|passwd|lease[_-]?token|token|key)(\s*[=:]\s*)(["']?)([^\s"',;}\]]{6,})\3/gi,
    (_whole, name: string, sep: string, _quote: string, value: string) => {
      const bare = value.replace(/[.,;]+$/, '')
      const already = bare.startsWith('[redacted') || /^(redacted|null|none|true|false|undefined|\$\w+|<[^>]+>|\[[^\]]+\])$/.test(bare)
      return already ? `${name}${sep}${value}` : `${name}${sep}${REDACTED}`
    },
  )
  // The key that was typed goes last, whole: nothing it produced can then be half-matched.
  return secret && secret.length >= 4 ? out.split(secret).join(REDACTED) : out
}

export function emptyForm(): FlaudeImportForm {
  return { url: '', id: '', name: '', protocol: 'auto', models: '', auth: 'none', brokerServer: '', consumerId: 'flaude', context: '', numCtx: '' }
}

export function idleRun(): FlaudeImportRun {
  return { phase: 'idle', title: '', steps: [], grade: null, lines: [], at: 0 }
}

/** A provider id the person did not give: the broker's server, Ollama, or the host. */
export function suggestId(url: string): string {
  const match = /^https?:\/\/[^/]+\/proxy\/([^/]+)/i.exec(url.trim())
  if (match?.[1]) return match[1].toLowerCase()
  if (/ollama|:11434/i.test(url)) return 'ollama'
  const host = /^https?:\/\/([^/:?#]+)/i.exec(url.trim())
  return (host?.[1] ?? '').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-')
}

export function inferProtocol(url: string): 'anthropic' | 'openai' | 'ollama' {
  const text = url.toLowerCase()
  if (/ollama|:11434\b/.test(text)) return 'ollama'
  if (/anthropic/.test(text)) return 'anthropic'
  return 'openai'
}

/** A comma, space or newline separated list, trimmed, without repeats, in the order written. */
export function parseList(text: string): string[] {
  const out: string[] = []
  for (const item of text.split(/[\s,]+/)) {
    const clean = item.trim()
    if (clean && !out.includes(clean)) out.push(clean)
  }
  return out
}

export interface FieldProblem {
  field: keyof FlaudeImportForm | 'form'
  problem: string
  fix: string
}

function wholeNumber(text: string): number | null | false {
  if (!text.trim()) return null
  return /^\d+$/.test(text.trim()) && Number(text.trim()) > 0 ? Number(text.trim()) : false
}

/** Shown when key authentication is chosen and the Key field is empty. The key itself never enters the form. */
export const KEY_NEEDED: FieldProblem = {
  field: 'form',
  problem: 'Key authentication is chosen and the Key field is empty.',
  fix: 'Paste the key into the Key field. It is used for the request and then dropped.',
}

/** What stands in the way, field by field, each with the next thing to do. Empty when ready. */
export function validateForm(form: FlaudeImportForm, purpose: 'discover' | 'save'): FieldProblem[] {
  const problems: FieldProblem[] = []
  const url = form.url.trim()
  if (!url) problems.push({ field: 'url', problem: 'The endpoint address is missing.', fix: 'Give the base URL, for example http://127.0.0.1:11434/v1.' })
  else if (!/^https?:\/\/\S+$/i.test(url)) problems.push({ field: 'url', problem: 'The address does not start with http:// or https://.', fix: 'Give the full base URL of the provider.' })
  const id = form.id.trim()
  if (id && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) problems.push({ field: 'id', problem: `"${clip(id, 24)}" cannot be a provider id.`, fix: 'Use letters, digits, dots, dashes or underscores, starting with a letter or digit.' })
  const protocol = form.protocol === 'auto' ? inferProtocol(url) : form.protocol
  if (form.protocol !== 'auto' && !['anthropic', 'openai', 'ollama'].includes(form.protocol)) {
    problems.push({ field: 'protocol', problem: `"${clip(form.protocol, 24)}" is not a protocol.`, fix: 'Choose auto, anthropic, openai or ollama.' })
  }
  if (form.auth === 'broker' && !form.brokerServer.trim()) {
    problems.push({ field: 'brokerServer', problem: 'The broker server is missing.', fix: 'Name the server the broker leases for, for example deepseek, openai or zai-glm.' })
  }
  if (wholeNumber(form.context) === false) problems.push({ field: 'context', problem: `"${clip(form.context, 16)}" is not a token count.`, fix: 'Give a whole number of tokens, or leave it empty to measure.' })
  if (wholeNumber(form.numCtx) === false) problems.push({ field: 'numCtx', problem: `"${clip(form.numCtx, 16)}" is not a token count.`, fix: 'Give the context the local server should hold open, for example 65536.' })
  if (protocol === 'ollama' && url && !/\/v\d+\/?$/.test(url)) {
    problems.push({ field: 'url', problem: 'Ollama answers on its OpenAI-shaped path.', fix: 'End the address with /v1, for example http://127.0.0.1:11434/v1.' })
  }
  if (purpose === 'save' && parseList(form.models).length === 0) {
    problems.push({ field: 'models', problem: 'No model is named.', fix: 'Type the model names the vendor uses, or press Discover to list them.' })
  }
  return problems
}

/** The body of `POST /flaude/add`. The key is not in it: the caller adds it to that one request. */
export function importRequest(form: FlaudeImportForm): Record<string, unknown> {
  const url = form.url.trim().replace(/\/+$/, '')
  const context = wholeNumber(form.context)
  const numCtx = wholeNumber(form.numCtx)
  return {
    id: form.id.trim() || suggestId(url),
    name: form.name.trim() || undefined,
    url,
    protocol: form.protocol === 'auto' ? inferProtocol(url) : form.protocol,
    models: parseList(form.models),
    auth: form.auth,
    brokerServer: form.auth === 'broker' ? form.brokerServer.trim() || undefined : undefined,
    consumerId: form.auth === 'broker' ? form.consumerId.trim() || 'flaude' : undefined,
    context: typeof context === 'number' ? context : undefined,
    numCtx: typeof numCtx === 'number' ? numCtx : undefined,
  }
}

export interface Failure {
  title: string
  next: string
}

/** A failure in words, with the next thing to do. The text is redacted before it is shown. */
export function explainFailure(error: { status?: number; message: string }, secret?: string | null): Failure {
  const message = redact(error.message || '', secret).trim()
  const status = error.status ?? 0
  if (status === -1) {
    return { title: message, next: 'The router is running but did not answer in time, or failed on its side. Try again; if it persists, read the session log with: flaude-admin log -n 20' }
  }
  if (status === 0) {
    return { title: 'No live FLAUDE session answered on this machine.', next: 'Start Claude Code through the flaude launcher: it starts this session’s router. Check with: flaude-admin doctor' }
  }
  if (status === 403) return { title: 'This session’s router refused the control token.', next: 'The router restarted under the same session. Reopen this pane; the token is read again each time.' }
  if (status === 404) return { title: message || 'The running router has no such route.', next: 'Update FLAUDE, or do the same from a shell with: flaude-admin add …' }
  if (status === 503) return { title: message || 'The session cannot run this.', next: message || 'Run it from a shell with: flaude-admin test <model>' }
  return { title: message || `The router answered HTTP ${status}.`, next: status >= 500 ? 'Look at the session log with: flaude-admin log -n 20' : 'Correct what the message names and try again.' }
}

export interface CertSummary {
  steps: FlaudeStep[]
  grade: string | null
  note: string | null
}

/** The certification's own lines, each a step with its verdict. */
export function parseCertReport(report: { grade?: string | null; lines?: string[] } | null): CertSummary {
  const steps: FlaudeStep[] = []
  let grade = typeof report?.grade === 'string' ? report.grade : null
  let note: string | null = null
  for (const raw of report?.lines ?? []) {
    const line = String(raw).trimEnd()
    const step = /^(PASS|FAIL|weak)\s{2,}(\S.*?)(?:\s{2,}(\S.*))?$/.exec(line.trim())
    if (step && step[1] && step[2]) {
      steps.push({ name: step[2].trim(), ok: step[1] === 'PASS' ? true : step[1] === 'FAIL' ? false : null, detail: (step[3] ?? '').trim() })
      continue
    }
    const graded = /^Grade\s+([ABC])\b/.exec(line.trim())
    if (graded) {
      grade = graded[1] ?? grade
      steps.push({ name: 'grade', ok: true, detail: line.trim().replace(/^Grade\s+[ABC]\s*[—-]\s*/, '') })
      continue
    }
    if (/^Certifying\b/.test(line.trim())) continue
    if (line.trim()) note = line.trim()
  }
  return { steps, grade, note }
}
