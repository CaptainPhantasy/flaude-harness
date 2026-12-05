import assert from 'node:assert/strict'
import test from 'node:test'

const DAY = 86_400_000

import type { FlaudeModelRow, FlaudeSnapshot } from '../plugin/types'
import {
  appliedAnswer,
  certifiedLabel,
  clip,
  detailLines,
  emptyForm,
  explainFailure,
  findAnswer,
  importRequest,
  inferProtocol,
  KEY_NEEDED,
  normalizeQuestion,
  parseCertReport,
  parseList,
  pickerView,
  preanswerNote,
  pickerRow,
  RECORD_NOTE,
  REDACTED,
  redact,
  rowText,
  splashImage,
  statusLine,
  suggestId,
  switchCost,
  tokensLabel,
  userOnlyQuestion,
  validateForm,
  windowLabel,
  WIDE_ROW,
  wrap,
} from '../plugin/hooks/core'

const model = (id: string, extra: Partial<FlaudeModelRow> = {}): FlaudeModelRow => ({
  id,
  providerId: 'deepseek',
  protocol: 'anthropic',
  grade: 'B',
  window: { tokens: 128000, source: 'catalog' },
  preview: { reprocessTokens: 17806, fits: 'yes' },
  ...extra,
})

const snapshotOf = (models: FlaudeModelRow[], activeModel: string | null = null): FlaudeSnapshot => ({
  activeModel,
  lastInputTokens: 17806,
  models,
  fetchedAt: 0,
})

const rows = [
  model('deepseek/deepseek-flash', { active: true }),
  model('openai/gpt-6.2-sol', { providerId: 'openai', protocol: 'openai', grade: 'A', window: { tokens: 1050000, source: 'catalog' }, preview: { reprocessTokens: 17806, fits: 'yes' } }),
  model('ollama/chimera-beta-local:latest', { providerId: 'ollama', protocol: 'ollama', grade: 'B', local: true, window: { tokens: 65536, source: 'measured' }, preview: { reprocessTokens: 17806, fits: 'no' } }),
]

test('picker rows fit a 110-column pane and line up in columns', () => {
  const laid = rows.map(row => pickerRow(row, 110))
  for (const row of laid) {
    assert.ok(Array.from(rowText(row)).length <= 110, `row fits: ${rowText(row)}`)
  }
  assert.equal(new Set(laid.map(row => Array.from(row.head).length)).size, 1, 'every model column is the same width')
  const columnStarts = laid.map(row => rowText(row).length - row.tail.length + 2)
  assert.equal(new Set(columnStarts).size, 1, 'the provider column starts at the same cell in every row')
  assert.ok(rowText(laid[1]).endsWith('openai     openai     A   catalog 1050K   -'), 'provider, protocol, grade, window and source sit in fixed columns')
  assert.ok(rowText(laid[0]).startsWith('* deepseek/deepseek-flash'))
  assert.ok(rowText(laid[1]).startsWith('  openai/gpt-6.2-sol'))
  assert.ok(rowText(laid[2]).includes('measured 66K'))
  assert.equal(laid[0].key, 'row:deepseek/deepseek-flash', 'the address carries the model id for the focus hook')
  assert.equal(laid[0].strong, true)
  assert.equal(laid[1].strong, false)
  for (const row of laid) assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(rowText(row)), 'no emojis')
})

test('picker rows fit a narrow docked pane and cut a long id with one ellipsis', () => {
  const laid = rows.map(row => pickerRow(row, 44))
  for (const row of laid) assert.ok(Array.from(rowText(row)).length <= 44, rowText(row))
  assert.equal(rowText(laid[2]), '  ollama/chimera-beta-local:latest', 'fits whole')
  const long = pickerRow(model('a'.repeat(60) + '/model'), 44)
  assert.equal(Array.from(rowText(long)).length, 44)
  assert.ok(rowText(long).endsWith('…'))
  assert.equal(rowText(long).split('…').length, 2, 'one ellipsis')
  assert.equal(pickerRow(rows[0], WIDE_ROW).tail.length > 0, true)
  assert.equal(pickerRow(rows[0], WIDE_ROW - 1).tail, '', 'below the wide threshold the columns fold away')
})

test('the picker view describes the row with the focus ring, then the active row', () => {
  const view = pickerView(snapshotOf(rows, 'deepseek/deepseek-flash'), 'openai/gpt-6.2-sol', null, 110)
  assert.equal(view.rows.find(row => row.focus)?.model, 'openai/gpt-6.2-sol')
  assert.deepEqual(view.facts, ['openai · openai · grade A · catalog 1050K · -'])
  assert.equal(view.cost.join(' '), 'Switch cost: about 18K input tokens (17,806) are reprocessed uncached on openai. Fits the catalog 1050K window: yes.')
  for (const line of view.cost) assert.ok(Array.from(line).length <= 110, line)
  const fallback = pickerView(snapshotOf(rows, 'deepseek/deepseek-flash'), null, null, 110)
  assert.equal(fallback.rows.find(row => row.focus)?.model, 'deepseek/deepseek-flash')
  assert.ok(fallback.cost.join(' ').includes('Fits the catalog 128K window: yes'))
  const narrow = pickerView(snapshotOf(rows), 'ollama/chimera-beta-local:latest', 'Router refused. Reopen the pane.', 40)
  for (const line of [...narrow.facts, ...narrow.cost]) assert.ok(Array.from(line).length <= 40, line)
  assert.ok(narrow.cost.join(' ').includes('Older tool results will be trimmed to fit.'))
  assert.equal(narrow.note, 'Router refused. Reopen the pane.')
  assert.equal(pickerView(null, null, null, 110).loading, true)
  assert.equal(pickerView(snapshotOf([]), null, null, 110).empty, true)
})

test('labels name where a number comes from, and never invent one', () => {
  assert.equal(tokensLabel(null), 'unknown')
  assert.equal(tokensLabel(0), 'unknown')
  assert.equal(tokensLabel(999), '999')
  assert.equal(tokensLabel(65536), '66K')
  assert.equal(tokensLabel(1050000), '1050K', 'a number that is not clean in millions stays in thousands')
  assert.equal(tokensLabel(1500000), '1.5M')
  assert.equal(tokensLabel(1000000), '1M')
  assert.equal(windowLabel(null), 'unknown')
  assert.equal(windowLabel({ tokens: null, source: 'unknown' }), 'unknown')
  assert.equal(windowLabel({ tokens: 60000, source: 'measured' }), 'measured 60K')
  assert.equal(statusLine(snapshotOf(rows, 'deepseek/deepseek-flash')), 'deepseek/deepseek-flash · deepseek · window catalog 128K')
  assert.equal(statusLine(snapshotOf(rows)), undefined)
  assert.equal(statusLine(null), undefined)
  const unknown = switchCost(snapshotOf(rows, null), model('x/y', { window: null, preview: null }), 200)
  assert.ok(unknown[0].includes('Fits the unknown window: not known until a request has been sent'))
  const fresh = switchCost({ ...snapshotOf(rows), lastInputTokens: null }, model('x/y', { preview: { reprocessTokens: null, fits: 'unknown' } }), 110)
  assert.ok(fresh[0].includes('no request has been sent yet'))
})

test('a model says when it was last measured, and never invents a date', () => {
  const now = Date.parse('2026-12-05T12:00:00Z')
  const model = (certifiedAt?: string | null): FlaudeModelRow => ({ id: 'openai/gpt', providerId: 'openai', protocol: 'openai', grade: 'A', certifiedAt, window: { tokens: 1000, source: 'catalog' }, cloud: true })
  assert.equal(certifiedLabel(undefined, now), null)
  assert.equal(certifiedLabel('not a date', now), null)
  assert.equal(certifiedLabel(new Date(now - 10 * 60_000).toISOString(), now), 'measured under an hour ago')
  assert.equal(certifiedLabel(new Date(now - 3 * 3_600_000).toISOString(), now), 'measured 3 hours ago')
  assert.equal(certifiedLabel(new Date(now - 26 * DAY).toISOString(), now), 'measured 26 days ago')
  const lines = detailLines(model(new Date(now - 3 * 3_600_000).toISOString()), 96, now)
  assert.deepEqual(lines, ['openai · openai · grade A, measured 3 hours ago · catalog 1K · cloud'])
  // Without a date the line is what it was; narrow panes still split in two.
  assert.deepEqual(detailLines(model(null), 96, now), ['openai · openai · grade A · catalog 1K · cloud'])
  const narrow = detailLines(model(new Date(now - 3 * 3_600_000).toISOString()), 60, now)
  assert.equal(narrow.length, 2)
  assert.ok(narrow.every(line => Array.from(line).length <= 60), narrow.join(' | '))
})

test('wrap, clip and detail lines keep to the width they are given', () => {
  assert.deepEqual(wrap('one two three four', 9), ['one two', 'three', 'four'])
  assert.deepEqual(wrap('word', 9), ['word'])
  assert.deepEqual(wrap('', 9), [])
  assert.equal(clip('abcdefgh', 4), 'abc…')
  assert.equal(clip('abc', 4), 'abc')
  assert.equal(clip('abc', 0), '')
  assert.equal(detailLines(rows[1], 60).length, 1)
  assert.equal(detailLines(rows[1], 30).length, 2)
})

test('a question already answered is found by its words, in any order and spacing, and a near miss is not', () => {
  const entries = [
    { question: 'Which  database\nshould we use?', answer: 'Postgres' },
    { question: 'Which port should the router listen on?', answer: '4100' },
    { question: 'Which test runner should we use?', answer: '' },
  ]
  assert.equal(normalizeQuestion('Which  DATABASE should we use?'), 'which database should we use')
  assert.deepEqual(findAnswer(entries, 'which database should we use?'), { question: 'Which  database\nshould we use?', answer: 'Postgres' })
  assert.deepEqual(findAnswer(entries, 'Should we use which database?'), { question: 'Which  database\nshould we use?', answer: 'Postgres' })
  assert.equal(findAnswer(entries, 'Which database should we use for the audit log?'), null, 'a narrower question is a new question')
  assert.equal(findAnswer(entries, 'Which port should the proxy listen on?'), null)
  assert.equal(findAnswer(entries, 'Which test runner should we use?'), null, 'an empty answer answers nothing')
  assert.equal(findAnswer(entries, 'ok?'), null)
  assert.equal(findAnswer([], 'Which database should we use?'), null)
})

test('a question only the user can decide is recognised as such', () => {
  for (const question of [
    'Should I pay for the hosted plan?',
    'Which credit card should be charged?',
    'Should I push this to the remote and open a public PR?',
    'Do you want me to publish the package?',
    'Should the new repo be public or private?',
    'Do you want to deploy this now?',
    'Which of these files should I delete?',
    'Are you sure you want to force-push main?',
    'Can I use your API key for this?',
    'Which theme do you prefer?',
    'Would you like the tabs on the left?',
    'What name should the provider have?',
  ]) {
    const verdict = userOnlyQuestion(question)
    assert.equal(verdict.userOnly, true, question)
  }
  for (const question of [
    'Which database should we use for the audit log?',
    'Which port should the router listen on?',
    'Should the cache be enabled by default?',
    'Which test framework fits this repository?',
    'How many retries before failing over?',
  ]) {
    assert.deepEqual(userOnlyQuestion(question), { userOnly: false }, question)
  }
})

test('redaction removes keys by shape, by assignment and by the literal that was typed', () => {
  // Built at run time from two pieces, so no key-shaped literal stands in this file.
  const typed = ['0f1e2d3c4b5a69788796a5b4c3d2e1f0', 'SyntheticKeyForTests0123456789'].join('.')
  const text = [
    `POST ${'http://127.0.0.1:4100'}/flaude/add with key ${typed}`,
    'Authorization: Bearer ' + ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dBjftJeZ4CVP-a-secret'].join('.'),
    'api_key=' + 'sk-' + 'abcdefghijklmnopqrstuvwx',
    'the server answered: {"error":"invalid key ' + 'sk-' + 'abcdefghijklmnopqrstuvwx for this account"}',
    'commit 3f2a9c1b7d5e8f04a6c0b2d9e1f4a7c8d0e2b5a6 and path /Users/someone/Library/Application Support/x',
  ].join('\n')
  const out = redact(text, typed)
  assert.ok(!out.includes(typed))
  assert.ok(!out.includes('sk-' + 'abcdefghijklmnopqrstuvwx'))
  assert.ok(!out.includes('dBjftJeZ4CVP-a-secret'))
  assert.ok(out.includes(`key ${REDACTED}`))
  assert.ok(out.includes(`api_key=${REDACTED}`))
  assert.ok(out.includes('commit 3f2a9c1b7d5e8f04a6c0b2d9e1f4a7c8d0e2b5a6'), 'a commit hash is not a key')
  assert.ok(out.includes('/Users/someone/Library/Application Support/x'), 'a path is not a key')
  assert.equal(redact('token=[redacted] key=null flag=true'), 'token=[redacted] key=null flag=true')
  assert.equal(redact('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'), REDACTED)
  assert.equal(explainFailure({ status: 400, message: `a key is required: ${typed}` }, typed).title, 'a key is required: [redacted]')
})

test('the key never enters the form, the request body or the validation text', () => {
  const data = { ...emptyForm(), url: 'http://127.0.0.1:11434/v1', auth: 'key', models: 'chimera-beta-local:latest' }
  const body = importRequest(data) as Record<string, unknown>
  assert.equal('key' in body, false)
  assert.equal(Object.values(body).some(value => typeof value === 'string' && value.length > 40), false)
  assert.equal('key' in emptyForm(), false)
  assert.deepEqual(validateForm(data, 'save'), [], 'a key is not asked of the form: it is typed into its own field')
  assert.equal(KEY_NEEDED.field, 'form')
  assert.ok(KEY_NEEDED.fix.includes('used for the request and then dropped'))
})

test('before a question is asked, the records are put in front of the model once, and never as a verdict', () => {
  assert.equal(preanswerNote('Which editor?', null), null)
  assert.equal(preanswerNote('Which editor?', { passages: [], environment: [] }), null)
  const note = preanswerNote('Which editor should I use?', {
    passages: [{ file: 'HANDOFF.md', line: 4, text: 'Use Zed as the editor. api_key=sk-abcdefghijklmnopqrstuvwx' }],
    environment: ['this session\'s active model: openai/gpt'],
  })!
  assert.ok(note.startsWith('[FLAUDE] The user was not asked.'))
  assert.ok(note.includes('Question: Which editor should I use?'))
  assert.ok(note.includes('HANDOFF.md:4  Use Zed as the editor. api_key=[redacted]'), note)
  assert.ok(note.includes('environment  this session\'s active model: openai/gpt'))
  assert.ok(note.endsWith('The same question asked a second time is shown to the user.'))
  assert.equal(preanswerNote('Which editor?', { passages: [{ file: 'x.md', line: 1, text: '   ' }] }), null, 'a blank passage is nothing')
})

test('an answer a second vendor read in the records is applied with its place, and never when it is blank', () => {
  assert.equal(appliedAnswer(null), null)
  assert.equal(appliedAnswer({ applied: null }), null)
  assert.equal(appliedAnswer({ applied: { answer: '   ', file: 'HANDOFF.md', line: 1 } }), null)
  assert.equal(appliedAnswer({ applied: { answer: 'Use Zed.', file: 'HANDOFF.md', line: 1 } }), 'Use Zed. (HANDOFF.md:1)')
  assert.equal(appliedAnswer({ applied: { answer: 'Use Zed.', file: 'HANDOFF.md' } }), 'Use Zed. (HANDOFF.md)')
  assert.equal(appliedAnswer({ applied: { answer: 'Use Zed. api_key=sk-abcdefghijklmnopqrstuvwx', file: 'a.md', line: 3 } }), 'Use Zed. api_key=[redacted] (a.md:3)')
  assert.ok(RECORD_NOTE.startsWith("[FLAUDE] Answered from the project's own records by a second vendor"))
})

test('validation names each problem with the next thing to do', () => {
  const empty = validateForm(emptyForm(), 'discover')
  assert.equal(empty[0].field, 'url')
  assert.ok(empty[0].fix.includes('http://'))
  const bad = validateForm({ ...emptyForm(), url: 'ftp://x', id: 'my provider', context: 'ten', numCtx: '-1', protocol: 'grpc' }, 'save')
  const fields = bad.map(problem => problem.field)
  assert.deepEqual(fields, ['url', 'id', 'protocol', 'context', 'numCtx', 'models'])
  for (const problem of bad) assert.ok(problem.problem && problem.fix, problem.field)
  const ollama = validateForm({ ...emptyForm(), url: 'http://127.0.0.1:11434', models: 'm' }, 'save')
  assert.deepEqual(ollama.map(problem => problem.problem), ['Ollama answers on its OpenAI-shaped path.'])
  const broker = validateForm({ ...emptyForm(), url: 'http://broker.example.invalid/proxy/deepseek/anthropic', models: 'deepseek-flash', auth: 'broker' }, 'save')
  assert.deepEqual(broker.map(problem => problem.field), ['brokerServer'])
  const good = validateForm({ ...emptyForm(), url: 'http://broker.example.invalid/proxy/deepseek/anthropic', models: 'deepseek-flash', auth: 'broker', brokerServer: 'deepseek' }, 'save')
  assert.deepEqual(good, [])
})

test('the request is built from the form: ids, protocols and lists are derived where they can be', () => {
  assert.equal(suggestId('http://broker.example.invalid/proxy/deepseek/anthropic'), 'deepseek')
  assert.equal(suggestId('http://127.0.0.1:11434/v1'), 'ollama')
  assert.equal(suggestId('https://api.example-vendor.com/v1'), 'api.example-vendor.com')
  assert.equal(inferProtocol('http://broker.example.invalid/proxy/deepseek/anthropic'), 'anthropic')
  assert.equal(inferProtocol('http://127.0.0.1:11434/v1'), 'ollama')
  assert.equal(inferProtocol('https://api.example.com/v1'), 'openai')
  assert.deepEqual(parseList('a, b\nc  a,d,'), ['a', 'b', 'c', 'd'])
  const body = importRequest({ ...emptyForm(), url: 'http://broker.example.invalid/proxy/zai-glm/anthropic/', models: 'glm-5.4, glm-5.3-flash', auth: 'broker', brokerServer: 'zai-glm', context: '200000', numCtx: '4096' }) as Record<string, unknown>
  assert.equal(body.id, 'zai-glm')
  assert.equal(body.url, 'http://broker.example.invalid/proxy/zai-glm/anthropic')
  assert.equal(body.protocol, 'anthropic')
  assert.deepEqual(body.models, ['glm-5.4', 'glm-5.3-flash'])
  assert.equal(body.auth, 'broker')
  assert.equal(body.consumerId, 'flaude')
  assert.equal(body.context, 200000)
  assert.equal(body.numCtx, 4096)
  const plain = importRequest({ ...emptyForm(), url: 'http://127.0.0.1:11434/v1', models: 'm', auth: 'none', context: '', numCtx: '' }) as Record<string, unknown>
  assert.equal(plain.id, 'ollama')
  assert.equal(plain.protocol, 'ollama')
  assert.equal(plain.context, undefined)
  assert.equal(plain.brokerServer, undefined)
})

test('a certification report becomes steps with verdicts, and failures say what to do next', () => {
  const report = parseCertReport({
    grade: 'B',
    lines: [
      'Certifying deepseek/deepseek-flash (anthropic, broker lease (claude → deepseek))',
      '  PASS  completion             "PONG"',
      '  FAIL  single tool call       HTTP 502: the provider ended its reply early',
      '  weak  parallel tool calls    1 call(s) in one reply',
      'Grade B — works with repair; first byte 580 ms',
      'A grade C model stays selectable, and failover is armed behind it.',
    ],
  })
  assert.deepEqual(report.steps.map(step => [step.name, step.ok]), [
    ['completion', true],
    ['single tool call', false],
    ['parallel tool calls', null],
    ['grade', true],
  ])
  assert.equal(report.grade, 'B')
  assert.equal(report.steps[0].detail, '"PONG"')
  assert.equal(report.steps[3].detail, 'works with repair; first byte 580 ms')
  assert.equal(report.note, 'A grade C model stays selectable, and failover is armed behind it.')
  assert.equal(parseCertReport(null).grade, null)

  assert.ok(explainFailure({ status: 0, message: 'fetch failed' }).next.includes('flaude-admin doctor'))
  assert.ok(explainFailure({ status: 403, message: 'invalid control token' }).title.includes('refused the control token'))
  assert.ok(explainFailure({ status: 404, message: 'no control route' }).next.includes('flaude-admin add'))
  assert.equal(explainFailure({ status: 400, message: 'url is required' }).title, 'url is required')
  assert.ok(explainFailure({ status: 500, message: 'boom' }).next.includes('flaude-admin log'))
})

test('splashImage: the owner image is named under the plugin and sized to the pane', () => {
  const wide = splashImage('/app/plugin', 120)
  assert.equal(wide.file, '/app/plugin/assets/flaude-splash.png')
  assert.equal(wide.columns, 40)
  assert.equal(wide.rows, 20)
  assert.ok(wide.alt.includes('FLAUDE'))

  const narrow = splashImage('/app/plugin', 24)
  assert.equal(narrow.columns, 22)
  assert.equal(narrow.rows, 11)

  const tiny = splashImage('/app/plugin', 8)
  assert.equal(tiny.columns, 16)
  assert.equal(tiny.rows, 8)
})
