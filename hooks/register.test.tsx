import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'agent-meter',
  component: 'Pane',
  requestId: 'agent-meter',
  props: {
    title: 'Agent Meter',
    isFocused: false,
    bodyColumns: 48,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const now = Date.now()
const AGENTS = {
  a1: { id: 'a1', description: 'Build Slots game', model: 'claude-sonnet-5-5', status: 'running', label: 'x', startTime: now - 65000, input: 12000, output: 3400, cacheRead: 40000, cacheWrite: 2000, usd: 0.0812 },
  a2: { id: 'a2', description: 'Chiptune sound effects', model: 'claude-haiku-5-5', status: 'completed', label: 'y', startTime: now - 90000, endTime: now - 5000, input: 5000, output: 900, cacheRead: 0, cacheWrite: 0, usd: 0.0061 },
}
const TALK = {
  a1: { say: "I'm drawing the cherry and lucky-seven pictures for the reels now.", sayAt: now - 1000, isFinal: false, action: 'Editing SlotsView.swift', actionAt: now - 2000 },
  a2: { say: 'All done — the casino now beeps and boops like an old arcade.', sayAt: now - 9000, isFinal: true, action: '', actionAt: now },
}

test('the pane draws robots, costs and speech on every surface', async ($, on) => {
  on('state.get', (_, e) => {
    const key = (e as unknown as { key: string }).key
    const shape = key === 'agents' ? 'agents-2' : key === 'talk' ? 'talk-1' : 'narrator-1'
    const value = key === 'agents' ? AGENTS : key === 'talk' ? TALK : { calls: 2, input: 800, output: 60 }
    return { value: { value: { shape, value }, version: 1 } }
  })

  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Build Slots game/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /lucky-seven/ })).toBeTruthy()
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Text', text: /^\$0\.09$/ })).toBeTruthy()
      expect(await ui.find({ type: 'Svg' })).toBeTruthy()
    }
    await ui.unmount()
  }
})

test('empty state', async $ => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /No agents running yet/ })).toBeTruthy()
  await ui.unmount()
})
