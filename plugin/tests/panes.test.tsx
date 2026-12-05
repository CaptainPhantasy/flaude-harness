import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { ToolCallResult } from 'claude-code'

import { pickerRow, rowText } from '../hooks/core'

// Run with `claude plugin test plugin`: the engine's own `$` beneath the plugin, each surface
// validating the trees. Nothing here reaches a network or a disk: `on` answers for the host.

const PLUGIN = 'flaude-models'

const MODELS = {
  activeModel: 'deepseek/deepseek-flash',
  lastInputTokens: 17806,
  models: [
    { id: 'deepseek/deepseek-flash', providerId: 'deepseek', protocol: 'anthropic', grade: 'B', local: false, cloud: false, active: true, window: { tokens: null, source: 'unknown' }, preview: { reprocessTokens: 17806, fits: 'unknown' } },
    { id: 'openai/gpt-6.2-sol', providerId: 'openai', protocol: 'openai', grade: 'A', local: false, cloud: false, active: false, window: { tokens: 1050000, source: 'catalog' }, preview: { reprocessTokens: 17806, fits: 'yes' } },
    { id: 'ollama/chimera-beta-local:latest', providerId: 'ollama', protocol: 'ollama', grade: 'B', local: true, cloud: false, active: false, window: { tokens: 65536, source: 'measured' }, preview: { reprocessTokens: 17806, fits: 'no' } },
  ],
}

const PANE = (id: string, title: string, bodyColumns: number) =>
  ({ plugin: PLUGIN, component: 'Pane', requestId: id, props: { title, isFocused: true, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } }) as const

const SECRET = 'typed-key-value-0123456789'

/** The host as the tests need it: one live router, files that exist or do not, a ledger. */
function host(on: Parameters<TestBody>[1], replies: Record<string, unknown>, seen: string[] = []) {
  mock.env(on, { FLAUDE_STATE_DIR: '/state', FLAUDE_SESSION: 's1' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'models' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.close', () => ({ value: undefined }))
  on('fs.read', (_, e) =>
    e.path.endsWith('/sessions/s1/router.json') ? { value: JSON.stringify({ baseUrl: 'http://127.0.0.1:4100/', controlToken: 'control-token' }) } : { deny: 'ENOENT' },
  )
  on('http.fetch', (_, e) => {
    const path = new URL(e.url).pathname
    seen.push(`${e.init?.method ?? 'GET'} ${path}${typeof e.init?.body === 'string' ? ` ${e.init.body}` : ''}`)
    const reply = replies[path]
    return reply instanceof Array
      ? { value: { status: reply[0], ok: (reply[0] as number) < 300, headers: {}, text: JSON.stringify(reply[1]) } }
      : { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(reply ?? { ok: true }) } }
  })
}

test('the picker lists the models on each surface, and pressing a row switches the session', async ($, on) => {
  const seen: string[] = []
  host(on, { '/flaude/models': MODELS, '/flaude/use': { ok: true, activeModel: 'openai/gpt-6.2-sol', provider: 'openai' } }, seen)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  let switched = false
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE('models', 'Models', 110), surface })
    expect((await ui.findAll({ type: 'Button' })).map(button => button.key)).toEqual([
      'row:deepseek/deepseek-flash',
      'row:openai/gpt-6.2-sol',
      'row:ollama/chimera-beta-local:latest',
      'next',
      'previous',
      'refresh',
      'close',
    ])
    expect((await ui.find({ type: 'Button', key: 'row:openai/gpt-6.2-sol' }))?.text).toBe(rowText(pickerRow({ ...MODELS.models[1]!, active: switched }, 110)))
    if (!switched) {
      expect((await ui.find({ type: 'Text', text: /grade B · unknown/ }))?.text).toBe('deepseek · anthropic · grade B · unknown · -')
      expect(await ui.find({ type: 'Text', text: /no request has been sent/ })).toBeUndefined()
    }

    await ui.press({ key: 'row:openai/gpt-6.2-sol' })
    switched = true
    expect(seen.filter(line => line.startsWith('POST /flaude/use'))).toHaveLength(surface === 'terminal' ? 1 : 2)
    expect((await ui.find({ type: 'Text', text: /grade A · catalog 1050K/ }))?.text).toBe('openai · openai · grade A · catalog 1050K · -')
    expect((await ui.find({ type: 'Button', key: 'row:openai/gpt-6.2-sol' }))?.text).toBe(rowText(pickerRow({ ...MODELS.models[1]!, active: true }, 110)))
    expect((await ui.find({ type: 'Button', key: 'row:deepseek/deepseek-flash' }))?.text).toBe(rowText(pickerRow({ ...MODELS.models[0]!, active: false }, 110)))
    await ui.unmount()
  }
  expect(seen.filter(line => line === 'POST /flaude/use {"model":"openai/gpt-6.2-sol"}')).toHaveLength(2)

  // A docked pane at 44 columns folds the columns away and still fits.
  const narrow = await $.ui.mount({ ...PANE('models', 'Models', 44), surface: 'terminal' })
  expect((await narrow.find({ type: 'Button', key: 'row:deepseek/deepseek-flash' }))?.text).toBe('  deepseek/deepseek-flash')
  expect(await narrow.find({ type: 'Text', text: /window: yes/ })).toBeDefined()
  await narrow.press({ key: 'next' })
  await narrow.press({ key: 'next' })
  expect(await narrow.find({ type: 'Text', text: /grade B · measured 66K · local/ })).toBeDefined()
  expect(await narrow.find({ type: 'Text', text: /Older tool results/ })).toBeDefined()
  await narrow.unmount()
})

test('a failure to reach the router is said in words on the picker, with what to do', async ($, on) => {
  const seen: string[] = []
  on('fs.read', () => ({ deny: 'ENOENT' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'models' } }))
  on('ui.status', () => ({ value: undefined }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE('models', 'Models', 110), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Reading the models/ })).toBeDefined()
  await ui.unmount()
  expect(seen).toEqual([])
})

test('the import pane discovers, and the key travels with its request and nowhere else', async ($, on) => {
  const seen: string[] = []
  host(
    on,
    {
      '/flaude/models': MODELS,
      '/flaude/discover': { ok: true, protocol: 'ollama', models: ['chimera-beta-local:latest', 'gemma-3-12b'], steps: [{ name: 'address', ok: true, detail: 'http://127.0.0.1:11434/v1' }, { name: 'reach', ok: true, detail: 'HTTP 200' }, { name: 'authentication', ok: true, detail: 'credential accepted' }, { name: 'discovery', ok: true, detail: '2 model(s)' }] },
      '/flaude/add': { ok: true, provider: { id: 'ollama', protocol: 'ollama', auth: 'key' }, models: ['ollama/chimera-beta-local:latest', 'ollama/gemma-3-12b'] },
    },
    seen,
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  seen.length = 0
  const ui = await $.ui.mount({ ...PANE('models-add', 'Add a provider', 110), surface: 'desktop' })

  // Nothing is sent while a required field is empty; the pane says which and what to do.
  await ui.press({ key: 'discover' })
  expect(seen).toEqual([])
  expect(await ui.find({ type: 'Text', text: /The endpoint address is missing\./ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /Give the base URL/ })).toBeDefined()

  await ui.input({ key: 'f:url', text: 'http://127.0.0.1:11434/v1', kind: 'change' })
  await ui.select({ key: 'f:auth', value: 'key' })
  await ui.press({ key: 'discover' })
  expect(await ui.find({ type: 'Text', text: /Key authentication is chosen and the Key field is empty\./ })).toBeDefined()
  expect(seen).toEqual([])

  expect((await ui.find({ type: 'Input', key: 'f:key:0' }))?.text ?? '').toBe('')
  await ui.input({ key: 'f:key:0', text: SECRET, kind: 'change' })
  await ui.press({ key: 'discover' })
  expect(await ui.find({ type: 'Input', key: 'f:key:0' })).toBeUndefined()
  expect((await ui.find({ type: 'Input', key: 'f:key:1' }))?.text ?? '').toBe('')
  expect(seen.some(line => line.startsWith('POST /flaude/discover {"url":"http://127.0.0.1:11434/v1","key":"' + SECRET + '"}'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'authentication' })).toBeDefined()
  expect((await ui.find({ type: 'Input', key: 'f:models' }))?.text).toBe('chimera-beta-local:latest, gemma-3-12b')
  expect(await ui.findAll({ type: 'Text', text: SECRET })).toEqual([])

  // The key was used for that one request: saving asks for it again, and nothing shows it.
  await ui.press({ key: 'save' })
  expect(await ui.find({ type: 'Text', text: /Key authentication is chosen and the Key field is empty\./ })).toBeDefined()
  expect(seen.filter(line => line.startsWith('POST /flaude/add'))).toEqual([])

  await ui.input({ key: 'f:key:1', text: SECRET, kind: 'change' })
  await ui.press({ key: 'save' })
  const added = seen.find(line => line.startsWith('POST /flaude/add'))
  expect(added).toBeDefined()
  expect(added && added.includes('"key":"' + SECRET + '"')).toBe(true)
  expect(added && added.includes('"models":["chimera-beta-local:latest","gemma-3-12b"]')).toBe(true)
  expect(await ui.findAll({ type: 'Text', text: SECRET })).toEqual([])
  expect(((await ui.find({ type: 'Input', key: 'f:key:2' }))?.text ?? '')).toBe('')
  expect(await ui.find({ type: 'Input', key: 'f:key:1' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'ollama/chimera-beta-local:latest' })).toBeDefined()
  await ui.unmount()
})

test('a question already answered is answered from the ledger; the user decides what is theirs', async ($, on) => {
  const seen: string[] = []
  host(
    on,
    {
      '/flaude/goal': { goal: null, ledger: [{ id: 'q_1', date: '2026-12-04T22:00:00.000Z', question: 'Which database should we use?', header: 'Database', answer: 'Postgres', source: 'observed' }] },
      '/flaude/ledger': [404, { error: 'not found' }],
    },
    seen,
  )
  // Beneath the plugin stands the dialog the engine would open: it answers as a person would.
  on('tool.call', (_, e) => {
    const questions = (e as { questions?: Array<{ question: string }> }).questions ?? []
    return { result: { questions, answers: Object.fromEntries(questions.map(question => [question.question, 'answered by the person'])) } }
  })

  const answersOf = (ran: ToolCallResult<'AskUserQuestion'>): Record<string, string> => {
    if (ran.deny !== undefined || ran.isError === true) throw new Error('the call did not answer')
    return ran.result.answers
  }
  const question = (text: string, header: string) => ({ question: text, header, options: [{ label: 'One', description: 'first' }, { label: 'Two', description: 'second' }], multiSelect: false })

  const again = (await $.tool.call({ tool: 'AskUserQuestion', questions: [question('Which database should we use?', 'Database')] })) as ToolCallResult<'AskUserQuestion'>
  expect(answersOf(again)).toEqual({ 'Which database should we use?': 'Postgres' })

  const fresh = (await $.tool.call({ tool: 'AskUserQuestion', questions: [question('Which cache should we use?', 'Cache')] })) as ToolCallResult<'AskUserQuestion'>
  expect(answersOf(fresh)).toEqual({ 'Which cache should we use?': 'answered by the person' })

  const mixed = (await $.tool.call({ tool: 'AskUserQuestion', questions: [question('WHICH DATABASE SHOULD WE USE?', 'Database'), question('Which cache should we use?', 'Cache')] })) as ToolCallResult<'AskUserQuestion'>
  expect(answersOf(mixed)).toEqual({ 'Which cache should we use?': 'answered by the person', 'WHICH DATABASE SHOULD WE USE?': 'Postgres' })

  const mine = (await $.tool.call({ tool: 'AskUserQuestion', questions: [question('Which credit card should be charged?', 'Payment')] })) as ToolCallResult<'AskUserQuestion'>
  expect(answersOf(mine)).toEqual({ 'Which credit card should be charged?': 'answered by the person' })
  expect(seen.some(line => line.startsWith('POST /flaude/ledger'))).toBe(true)
})
