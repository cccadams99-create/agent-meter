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
  a1: { id: 'a1', description: 'Build the search page', model: 'claude-sonnet-5-5', status: 'running', startTime: now - 65000, input: 12000, output: 3400, cacheRead: 40000, cacheWrite: 2000, usd: 0.0812, tokenCount: 61000, contextWindow: 200000, samples: [1000, 4000, 9000, 9000, 22000, 61000] },
  a2: { id: 'a2', description: 'Write the release notes', model: 'claude-haiku-5-5', status: 'completed', startTime: now - 90000, endTime: now - 5000, input: 5000, output: 900, cacheRead: 0, cacheWrite: 0, usd: 0.0061, tokenCount: 5900, contextWindow: 200000, samples: [] },
}
const TALK = {
  a1: { say: "I'm wiring the search box to the results list now.", sayAt: now - 1000, isNarrated: true, isFinal: false, log: [{ text: 'Reading how the page is laid out first.', at: now - 30000 }], action: 'Editing Search.tsx', actionAt: now - 2000, steps: 7, files: ['Search.tsx'] },
  a2: { say: 'All done. The notes cover every change since the last release.', sayAt: now - 9000, isNarrated: true, isFinal: true, log: [], action: '', actionAt: now, steps: 3, files: ['NOTES.md'] },
}

// Stands for the engine's state store, seeded as an earlier tick of the mod left it.
type On = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>[1]
const seed = (on: On) => {
  const held = new Map<string, { value: unknown; version: number }>([
    ['agents', { value: { shape: 'agents-3', value: AGENTS }, version: 1 }],
    ['talk', { value: { shape: 'talk-2', value: TALK }, version: 1 }],
    ['narrator', { value: { shape: 'narrator-1', value: { calls: 2, input: 800, output: 60 } }, version: 1 }],
    ['session', { value: { shape: 'session-1', value: { usd: 0.5 } }, version: 1 }],
  ])
  on('state.get', (_, e) => {
    const key = (e as unknown as { key: string }).key
    return { value: held.get(key) ?? { value: undefined, version: 0 } }
  })
  on('state.set', (_, e) => {
    const { key, value } = e as unknown as { key: string; value: unknown }
    const version = (held.get(key)?.version ?? 0) + 1
    held.set(key, { value, version })
    return { value: { isSet: true as const, version } }
  })
}

test('the pane draws robots, costs and speech on every surface', async ($, on) => {
  seed(on)
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Build the search page/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /wiring the search box/ })).toBeTruthy()
    if (surface === 'desktop') {
      expect(await ui.find({ type: 'Text', text: /^\$0\.500$/ })).toBeTruthy() // whole session
      expect(await ui.find({ type: 'Text', text: /^\$0\.087$/ })).toBeTruthy() // agents
      expect(await ui.find({ type: 'Svg' })).toBeTruthy()
      expect(await ui.find({ type: 'Text', text: /FINISHED · 1/ })).toBeTruthy()
    }
    await ui.unmount()
  }
})

// The store above stands in for the engine's, so nothing redraws a mounted pane
// after a write: each check after a press draws the pane afresh.
test('Details opens an agent card, Clear finished removes done agents', async ($, on) => {
  seed(on)
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Earlier/ })).toBeFalsy()
  await ui.press({ key: 'open:a1' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Earlier/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /changed Search\.tsx/ })).toBeTruthy()
  await ui.press({ key: 'clear' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Write the release notes/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /Build the search page/ })).toBeTruthy()
  await ui.unmount()
})

test('the narration switch flips and is remembered', async ($, on) => {
  seed(on)
  const stored: Record<string, unknown> = {}
  on('store.set', (_, e) => {
    stored[e.key] = e.value
    return { value: { isSet: true, version: 1 } }
  })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'narrate' }))?.text).toBe('☑ Simple-words summaries')
  await ui.press({ key: 'narrate' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'narrate' }))?.text).toBe('☐ Simple-words summaries')
  expect(stored.narrate).toBe(false)
  await ui.unmount()
})

test('the main agent shows by default and the checkbox hides it', async ($, on) => {
  seed(on)
  const stored: Record<string, unknown> = {}
  on('store.set', (_, e) => {
    stored[e.key] = e.value
    return { value: { isSet: true, version: 1 } }
  })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Claude · main chat/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /Waiting for you/ })).toBeTruthy()
  // Session $0.50, agents $0.0873: the main chat is the rest.
  expect(await ui.find({ type: 'Text', text: /^\$0\.413$/ })).toBeTruthy()
  expect((await ui.find({ key: 'showMain' }))?.text).toBe('☑ Show main agent')
  await ui.press({ key: 'showMain' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Claude · main chat/ })).toBeFalsy()
  expect((await ui.find({ key: 'showMain' }))?.text).toBe('☐ Show main agent')
  expect(stored.showMain).toBe(false)
  await ui.unmount()
})

test('empty state', async $ => {
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /No subagents yet/ })).toBeTruthy()
  await ui.unmount()
})

test('a workflow agent is put on the meter when it starts and ticked when its turn ends', async ($, on) => {
  seed(on)
  on('agent.spawn', () => ({ model: 'claude-fable-5-2', agentId: 'wf1' }))
  on('turn.complete', () => ({ text: '' }))
  await $.agent.spawn({
    tool_use_id: 't1',
    prompt: 'Review the search page for bugs',
    description: 'review:bugs',
    subagentType: 'workflow',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-fable-5-2',
    background: true,
    fork: false,
    workflow: { runId: 'wf_test01', agentIndex: 1 },
  })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /review:bugs/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /FINISHED · 1/ })).toBeTruthy()
  await ui.unmount()

  await $.turn.complete({
    answer: '',
    durationMs: 1000,
    isAborted: false,
    turnId: 'turn1',
    agentId: 'wf1',
    reason: 'answer',
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-fable-5-2' },
  })
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /FINISHED · 2/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /handed my result back/ })).toBeTruthy()
  await ui.unmount()
})
