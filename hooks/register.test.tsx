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
const seed = (on: On, extra: Record<string, unknown> = {}) => {
  const held = new Map<string, { value: unknown; version: number }>([
    ...Object.entries(extra).map(([k, v]): [string, { value: unknown; version: number }] => [k, { value: v, version: 1 }]),
    ['agents', { value: { shape: 'agents-3', value: AGENTS }, version: 1 }],
    ['talk', { value: { shape: 'talk-2', value: TALK }, version: 1 }],
    ['narrator', { value: { shape: 'narrator-1', value: { calls: 2, input: 800, output: 60 } }, version: 1 }],
    ['session', { value: { shape: 'session-1', value: { usd: 0.5 } }, version: 1 }],
  ])
  for (const [k, v] of Object.entries(extra)) held.set(k, { value: v, version: 1 })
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

test('a workflow agent gets an estimated price from its tokens', async ($, on) => {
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
  await $.turn.complete({
    answer: '',
    durationMs: 1000,
    isAborted: false,
    turnId: 'turn1',
    agentId: 'wf1',
    reason: 'answer',
    // Fable 5.2 at $8 in / $40 out per million: 1000 in + 500 out = $0.028.
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-fable-5-2' },
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /≈ \$0\.028/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^workflow$/ })).toBeFalsy()
  await ui.unmount()
})

const wf = (id: string, stage: string, status: string, usd: number) => ({
  id, description: `${stage.toLowerCase()}:${id}`, model: 'claude-fable-5-2', status, startTime: now - 60000,
  ...(status === 'completed' ? { endTime: now - 1000 } : {}),
  input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, usd, tokenCount: 1500, contextWindow: 0, samples: [],
  workflow: true, lastSeen: now - 1000, run: 'wf_big', stage,
})
const BIG = {
  w1: wf('w1', 'Review', 'completed', 0.1),
  w2: wf('w2', 'Review', 'completed', 0.1),
  w3: wf('w3', 'Review', 'running', 0.1),
  w4: wf('w4', 'Verify', 'completed', 0.1),
  w5: wf('w5', 'Verify', 'running', 0.1),
}

test('a big workflow run folds into one card, counted by stage, and opens on a press', async ($, on) => {
  seed(on, { agents: { shape: 'agents-3', value: BIG }, talk: { shape: 'talk-2', value: {} } })
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /Big run · 5 robots/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /2 of 3 done/ })).toBeTruthy() // Review
    expect(await ui.find({ type: 'Text', text: /1 of 2 done/ })).toBeTruthy() // Verify
    expect(await ui.find({ type: 'Text', text: /review:w3/ })).toBeFalsy()
    await ui.unmount()
  }
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /≈ \$0\.500/ })).toBeTruthy()
  await ui.press({ key: 'group:wf_big' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /review:w3/ })).toBeTruthy()
  await ui.unmount()
})

test('an agent flagged as stuck looks worried and says why', async ($, on) => {
  seed(on, { stuck: { shape: 'stuck-1', value: { a1: { why: 'quiet', since: now - 300000 } } } })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Might be stuck/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /No sign of life for 5m/ })).toBeTruthy()
  await ui.unmount()
})

test('a workflow agent is priced live as each response lands, and not twice when its turn ends', async ($, on) => {
  seed(on)
  on('agent.spawn', () => ({ model: 'claude-fable-5-2', agentId: 'wf2' }))
  on('turn.complete', () => ({ text: '' }))
  const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'claude-fable-5-2' }
  on('turn.step', async function* (_, e) {
    yield* []
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage }
  })
  await $.agent.spawn({
    tool_use_id: 't2',
    prompt: 'Check the totals',
    description: 'verify:totals',
    subagentType: 'workflow',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'claude-fable-5-2',
    background: true,
    fork: false,
    workflow: { runId: 'wf_test02', agentIndex: 1 },
  })
  const step = $.turn.step({ turnId: 'turn2', index: 0, model: 'claude-fable-5-2', messageCount: 1, agentId: 'wf2' })
  for await (const _ of step) void _
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /≈ \$0\.028/ })).toBeTruthy()
  await ui.unmount()

  await $.turn.complete({ answer: '', durationMs: 1000, isAborted: false, turnId: 'turn2', agentId: 'wf2', reason: 'answer', usage })
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /≈ \$0\.028/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /≈ \$0\.056/ })).toBeFalsy()
  await ui.unmount()
})

test('clearing a finished workflow run keeps its cost out of the main chat', async ($, on) => {
  const done = Object.fromEntries(Object.entries(BIG).map(([k, v]) => [k, { ...v, status: 'completed', endTime: now - 1000 }]))
  seed(on, { agents: { shape: 'agents-3', value: done }, talk: { shape: 'talk-2', value: {} }, session: { shape: 'session-1', value: { usd: 2 } } })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /FINISHED · 5/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /^\$1\.500$/ })).toBeTruthy() // main chat: $2 less the run's $0.50
  await ui.press({ key: 'clear' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /Big run/ })).toBeFalsy()
  expect(await ui.find({ type: 'Text', text: /^\$1\.500$/ })).toBeTruthy()
  await ui.unmount()
})

test('Reply opens a box on an agent card and sends what is typed to that agent', async ($, on) => {
  seed(on)
  const sent: { to: string; text: string }[] = []
  on('session.send', (_, e) => {
    sent.push({ to: e.to, text: e.text })
    return { isDelivered: true as const }
  })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'say:a1' })).toBeFalsy()
  await ui.press({ key: 'reply:a1' })
  await ui.unmount()

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'say:a1' })).toBeTruthy()
  await ui.input({ key: 'say:a1', text: '  Skip the docs folder.  ', kind: 'submit' })
  await ui.unmount()
  expect(sent.length).toBe(1)
  expect(sent[0]?.to).toBe('a1')
  expect(sent[0]?.text).toBe('Skip the docs folder.')

  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ key: 'say:a1' })).toBeFalsy() // the box closes once sent
  await ui.unmount()
})

test('a reply on the main chat card is submitted as a prompt', async ($, on) => {
  seed(on, { prefs: { shape: 'prefs-4', value: { narrate: true, showMain: true, open: { 'reply:main': true } } } })
  const prompts: string[] = []
  on('prompt.submit', (_, e) => {
    prompts.push(e.text)
    return { text: e.text }
  })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.input({ key: 'say:main', text: 'What is left to do?', kind: 'submit' })
  await ui.unmount()
  expect(prompts).toEqual(['What is left to do?'])
})

test('the floating window switch writes the on/off file, builds the app once and opens it', async ($, on) => {
  seed(on)
  const files = new Map<string, string>([['/plug/.claude-plugin/plugin.json', '{"version":"9.9.9"}']])
  const ran: string[][] = []
  on('env.get', (_, e) => ({ value: e.name === 'AGENT_METER_HOME' ? '/tmp/am-test' : undefined }))
  on('fs.read', (_, e) => {
    const text = files.get(String(e.path).replace(/^.*(?=\/\.claude-plugin\/plugin\.json$)/, '/plug'))
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    return { value: { exitCode: 0, stdout: 'built', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  let ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'float' }))?.text).toBe('☐ Floating window (all chats)')
  await ui.press({ key: 'float' })
  await ui.unmount()

  expect(files.get('/tmp/am-test/float.json')).toBe('{"on":true}')
  expect(ran.some(a => a[0] === '/bin/sh' && String(a[1]).endsWith('/float/build.sh') && a[2] === '9.9.9')).toBe(true)
  expect(ran.some(a => a[0] === '/usr/bin/open' && a[2] === '/tmp/am-test/AgentMeterFloat.app')).toBe(true)
  ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ key: 'float' }))?.text).toBe('☑ Floating window (all chats)')
  await ui.unmount()
})
