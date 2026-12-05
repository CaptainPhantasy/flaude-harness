/**
 * The drawing of /models. Everything it shows arrives as plain data (core.pickerView) and
 * everything it does arrives as an action, so the atoms stay in the hooks module.
 */
import type { EngineInterface, RenderElement, RenderInputOf, RenderSurface } from 'claude-code'

import { splashImage, type PickerView } from './core'

export const PICKER = 'models'

export interface PickerActions {
  activate: (model: string) => void
  move: (delta: number) => void
  refresh: () => void
  close: () => void
}

function noteRow($: EngineInterface, e: RenderInputOf<'Pane', RenderSurface>, note: string | null): RenderElement | null {
  if (!note) return null
  const { Text } = $.ui.resolve(e)
  return <Text inverse>{note}</Text>
}

export function drawPicker($: EngineInterface, e: RenderInputOf<'Pane', RenderSurface>, view: PickerView, actions: PickerActions): RenderElement {
  const { Box, Text, Button } = $.ui.resolve(e)
  const note = noteRow($, e, view.note)
  if (view.loading) {
    if (e.surface === 'terminal') {
      const { Box: TermBox, Text: TermText, Image } = $.ui.resolve({ surface: 'terminal', component: e.component })
      const splash = splashImage($.plugin.root, paneWidth(e))
      return (
        <TermBox flexDirection="column">
          <Image source={{ file: splash.file, format: 'png' }} columns={splash.columns} rows={splash.rows} alt={splash.alt} />
          <TermText dimColor>Reading the models of this session…</TermText>
          {note}
        </TermBox>
      )
    }
    return (
      <Box flexDirection="column">
        <Text dimColor>Reading the models of this session…</Text>
        {note}
      </Box>
    )
  }
  if (view.empty) {
    return (
      <Box flexDirection="column">
        <Text>No model is registered yet.</Text>
        <Text dimColor>Add one with /models add, or from a shell with: flaude-admin add</Text>
        {note}
      </Box>
    )
  }
  const rows = view.rows.map(row => (
    <Button key={row.key} plain dimColor={row.dim} autoFocus={row.focus ? true : undefined} onPress={() => actions.activate(row.model)}>
      <Text weight={row.strong ? 'semibold' : 'regular'}>{row.head}</Text>
      {row.tail ? <Text dimColor>{row.tail}</Text> : null}
    </Button>
  ))
  return (
    <Box flexDirection="column">
      {rows}
      <Box flexDirection="column" marginY={1}>
        {view.facts.map(line => (
          <Text dimColor>{line}</Text>
        ))}
        {view.cost.map(line => (
          <Text>{line}</Text>
        ))}
      </Box>
      <Box flexDirection="row" columnGap={2}>
        <Button key="next" hotkey="j" plain label="next" onPress={() => actions.move(1)} />
        <Button key="previous" hotkey="k" plain label="previous" onPress={() => actions.move(-1)} />
        <Button key="refresh" hotkey="r" plain label="refresh" onPress={actions.refresh} />
        <Button key="close" hotkey="q" plain label="close" role="dismiss" onPress={actions.close} />
      </Box>
      <Text dimColor>Enter switches to the highlighted row. Esc closes.</Text>
      {note}
    </Box>
  )
}

/** The body's width in cells: what the pane was given, else the viewport's. */
export function paneWidth(e: RenderInputOf<'Pane', RenderSurface>): number {
  return e.props.bodyColumns || e.viewport?.columns || 60
}
