/**
 * The drawing of /models add: the fields, then Discover, Save and Test, each answering
 * step by step with what to do next. Values and actions come in from the hooks module;
 * the key field is drawn without a value, so what is typed there stays out of state.
 */
import type { EngineInterface, RenderElement, RenderInputOf, RenderSurface } from 'claude-code'

import type { FlaudeImportForm, FlaudeImportRun, FlaudeStep } from '../types'
import { clip, MID, suggestId, wrap } from './core'
import { paneWidth } from './picker'

export const IMPORTER = 'models-add'

export interface ImporterActions {
  set: (field: keyof FlaudeImportForm, value: string) => void
  setKey: (value: string) => void
  discover: () => void
  save: () => void
  test: () => void
  /** Fold the result away and show the form again, values kept. */
  edit: () => void
  close: () => void
}

export interface ImporterValues {
  form: FlaudeImportForm
  run: FlaudeImportRun
  notice: string | null
  /** Rises each time the key was used: the field is then drawn anew, and empty. */
  keyEpoch: number
}

const PROTOCOLS = [
  { value: 'auto', label: 'auto' },
  { value: 'anthropic', label: 'anthropic' },
  { value: 'openai', label: 'openai' },
  { value: 'ollama', label: 'ollama' },
]

const AUTHS = [
  { value: 'none', label: 'none' },
  { value: 'key', label: 'key' },
  { value: 'broker', label: 'broker lease' },
]

/** The verdict column and the step's name, the same width on every row so details line up. */
export function stepName(name: string): string {
  const text = name.length >= 22 ? clip(name, 22) : name.padEnd(22, ' ')
  return `${text}  `
}

function stepMark(step: FlaudeStep, $: EngineInterface, e: RenderInputOf<'Pane', RenderSurface>): RenderElement {
  const { Text } = $.ui.resolve(e)
  if (step.ok === true) return <Text> PASS </Text>
  if (step.ok === false) return <Text inverse> FAIL </Text>
  return <Text dimColor> weak </Text>
}

const nothing = (): void => undefined

export function drawImporter($: EngineInterface, e: RenderInputOf<'Pane', RenderSurface>, values: ImporterValues, actions: ImporterActions): RenderElement {
  const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
  const width = paneWidth(e)
  const { form, run, notice, keyEpoch } = values
  const running = run.phase === 'running'
  const field = (key: keyof FlaudeImportForm, label: string, placeholder: string, onSubmit: () => void = nothing): RenderElement => (
    <Input key={`f:${key}`} label={label} value={form[key]} placeholder={placeholder} onInput={value => actions.set(key, value)} onSubmit={onSubmit} />
  )
  const detailRoom = Math.max(8, width - 30)
  // Only the certification's long result folds the form to one summary line. Discover and Save
  // answer in a few steps under the form, which stays: a key may still have to be entered.
  const folded = !running && run.lines.length > 0
  const formFields: Array<RenderElement | null> = [
    field('url', 'URL', 'http://127.0.0.1:11434/v1', actions.discover),
    field('id', 'Id', 'empty: taken from the URL'),
    field('name', 'Name', 'shown in lists'),
    <Select key="f:protocol" label="Protocol" options={PROTOCOLS} value={form.protocol} onSelect={value => actions.set('protocol', value)} />,
    field('models', 'Models', 'comma separated, as the vendor names them'),
    <Select key="f:auth" label="Auth" options={AUTHS} value={form.auth} onSelect={value => actions.set('auth', value)} />,
    form.auth === 'key' ? <Input key={`f:key:${keyEpoch}`} label="Key" placeholder="pasted here, used once" onInput={actions.setKey} onSubmit={actions.save} /> : null,
    form.auth === 'broker' ? field('brokerServer', 'Broker', 'the server the broker leases for') : null,
    form.auth === 'broker' ? field('consumerId', 'Consumer', 'flaude') : null,
    field('context', 'Context', 'tokens, or empty to measure'),
    field('numCtx', 'num_ctx', 'Ollama only: the window to hold open'),
  ]
  return (
    <Box flexDirection="column">
      {folded ? (
        <Text dimColor>{clip(`${form.url}  as  ${form.id.trim() || suggestId(form.url)}  ·  ${form.models || 'no model named'}`, width - 2)}</Text>
      ) : (
        formFields
      )}
      <Box flexDirection="column" marginY={1}>
        <Box flexDirection="row" columnGap={1}>
          {/* Buttons take no keyboard focus in a terminal pane, so each action also has one key. */}
          <Button key="discover" hotkey="d" onPress={actions.discover}>
            {running && run.title === 'Discovering' ? 'Discovering…' : 'Discover'}
          </Button>
          <Button key="save" hotkey="s" variant="primary" onPress={actions.save}>
            {running && run.title === 'Saving' ? 'Saving…' : 'Save'}
          </Button>
          <Button key="test" hotkey="t" onPress={actions.test}>
            {running && run.title.startsWith('Certifying') ? 'Testing…' : 'Test'}
          </Button>
          {folded ? <Button key="edit" hotkey="e" onPress={actions.edit}>Edit</Button> : null}
          <Button key="close" hotkey="q" plain label="close" role="dismiss" onPress={actions.close} />
        </Box>
        <Text dimColor>
          {folded ? 'e: edit the form' : 'd: discover   s: save   t: test'} q: close · a key acts once no field is focused (Tab past the last field)
        </Text>
      </Box>
      {running ? <Text dimColor>{run.title}… a cold local model can take minutes.</Text> : null}
      {run.steps.length ? (
        <Text dimColor>
          {run.phase === 'running' ? run.title : run.grade ? `Certified ${run.grade === 'A' ? 'A: full agentic coding' : run.grade === 'B' ? 'B: works with repair' : 'C: chat only'}` : 'Result'} {MID} {run.phase === 'running' ? '' : run.phase === 'done' ? 'done' : 'needs attention'}
        </Text>
      ) : null}
      {run.steps.map((step, index) => (
        <Box key={`step:${index}`} flexDirection="row">
          {stepMark(step, $, e)}
          <Text>{stepName(step.name)}</Text>
          <Text dimColor>{clip(step.detail, detailRoom)}</Text>
        </Box>
      ))}
      {notice ? wrap(notice, width).map(line => <Text inverse>{line}</Text>) : null}
    </Box>
  )
}
