import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { ensureApp, floatHome, forget, hostId, isPlainId, isRunning, prepare, readSwitch, takeReplies, touchesFloat, writeSnapshot, writeSwitch } from './float'
import type { FloatAgent, FloatSnapshot, FloatStatus } from './float'
import type { AgentRow, MainRow, NarratorUsage, Prefs, Said, SessionSpend, StepSum, Stuck, Talk } from '../types'

const PANE = 'agent-meter'
const TITLE = 'Agent Meter'

const agents = atom({ plugin: 'agent-meter', key: 'agents' } as const, {}, { shape: 'agents-3' })
const talk = atom({ plugin: 'agent-meter', key: 'talk' } as const, {}, { shape: 'talk-2' })
const narrator = atom(
  { plugin: 'agent-meter', key: 'narrator' } as const,
  { calls: 0, input: 0, output: 0 },
  { shape: 'narrator-1' },
)
const prefs = atom(
  { plugin: 'agent-meter', key: 'prefs' } as const,
  { narrate: true, showMain: true, open: {} },
  { shape: 'prefs-4' },
)
const session = atom({ plugin: 'agent-meter', key: 'session' } as const, { usd: 0 }, { shape: 'session-1' })
const EMPTY_MAIN: MainRow = {
  model: '',
  isWorking: false,
  turnStart: 0,
  turnEnd: 0,
  turns: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  tokenCount: 0,
  contextWindow: 0,
  samples: [],
}
const main = atom({ plugin: 'agent-meter', key: 'main' } as const, EMPTY_MAIN, { shape: 'main-1' })
const stuck = atom({ plugin: 'agent-meter', key: 'stuck' } as const, {}, { shape: 'stuck-1' })
/** The main conversation's key among the speech bubbles. */
const MAIN = 'main'

const DONE = new Set(['completed', 'failed', 'killed'])

/** How every bubble is worded: for someone who has never written code. */
const SIMPLE =
  'You explain what an AI helper is doing to someone who has never written code. ' +
  'Speak AS the helper, first person, warm and friendly, the way you would tell a friend. ' +
  'Use short everyday words. Never mention files, code, functions, commands, tools, tests, or any technical ' +
  'term or name; describe the goal in real-world terms instead (for example "making the buttons look nicer" ' +
  'or "double-checking my work for mistakes"). Never invent progress the notes do not show. ' +
  'Reply with the sentence(s) only, no quotes.'
const NARRATE_EVERY_MS = 15_000
const TALKING_MS = 6_000
/** A workflow agent that has shown no sign of life for this long is taken as stopped. */
const WORKFLOW_SILENT_MS = 10 * 60_000
const BUDGET_STEPS = [1, 5, 10, 25, 50, 100, 250]
/** A working agent with no step open and no sign of life for this long might be stuck. */
const QUIET_MS = 4 * 60_000
/** The same exact step this many times in a row looks like a loop. */
const LOOP_REPEATS = 4
/** A workflow run with at least this many agents is folded into one card. */
const GROUP_MIN = 4
const WARN = '#F59E0B'

// ---------- prices ----------

/** List prices in dollars per million tokens: new input, output, and input read from the cache. */
type Rate = { inp: number; out: number; read: number }
function rateFor(model: string, promptTokens = 0): Rate {
  const s = model.toLowerCase()
  if (s.includes('fable-5-2') || s.includes('mythos-5-2')) return { inp: 8, out: 40, read: 0.2 }
  if (s.includes('fable-5-1') || s.includes('mythos-5-1')) return { inp: 10, out: 50, read: 0.25 }
  if (s.includes('fable') || s.includes('mythos')) return { inp: 10, out: 50, read: 1 }
  if (s.includes('opus-5-5')) return { inp: 4, out: 20, read: 0.2 }
  if (s.includes('opus-4-1') || s.includes('opus-4-0') || s.includes('opus-4-2025') || s.includes('3-opus') || s.includes('opus-3'))
    return { inp: 15, out: 75, read: 1.5 }
  if (s.includes('opus')) return { inp: 5, out: 25, read: 0.5 }
  if (s.includes('sonnet-5-5')) return { inp: 2, out: 10, read: 0.1 }
  if (s.includes('sonnet-5')) return { inp: 2, out: 10, read: 0.2 }
  if (s.includes('sonnet')) return { inp: 3, out: 15, read: 0.3 }
  // Haiku 5.5 costs five times as much on a request whose prompt is over 100K tokens.
  if (s.includes('haiku-5')) return promptTokens > 100_000 ? { inp: 0.5, out: 2.5, read: 0.05 } : { inp: 0.1, out: 0.5, read: 0.01 }
  if (s.includes('haiku')) return { inp: 1, out: 5, read: 0.1 }
  return { inp: 4, out: 20, read: 0.2 }
}

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  ephemeral_1h_input_tokens?: number
  model?: string
}

/** What a response cost at list price: an estimate. A cache write costs 1.25x input for five minutes, 2x for an hour. */
function priceOf(model: string, u: Usage): number {
  const r = rateFor(model, u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens)
  const hour = Math.min(u.ephemeral_1h_input_tokens ?? 0, u.cache_creation_input_tokens)
  const five = u.cache_creation_input_tokens - hour
  return (
    (u.input_tokens * r.inp + u.output_tokens * r.out + u.cache_read_input_tokens * r.read + five * r.inp * 1.25 + hour * r.inp * 2) /
    1e6
  )
}
const sumOf = (model: string, u: Usage): StepSum => ({
  input: u.input_tokens,
  output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens,
  cacheWrite: u.cache_creation_input_tokens,
  usd: priceOf(u.model ?? model, u),
})
const NO_SUM: StepSum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0 }

/** Calls an agent repeats on purpose while it waits for something: checking on a job, sleeping, watching. */
function isPolling(e: Record<string, unknown>): boolean {
  const tool = String(e.tool ?? '')
  if (tool === 'TaskOutput' || tool === 'BashOutput' || tool === 'Monitor' || tool === 'TaskGet' || tool === 'TaskList') return true
  return tool === 'Bash' && /^\s*sleep\b/.test(String(e.command ?? ''))
}

/** A fingerprint of a tool call: the tool and all its arguments, without the ids that differ on every call. */
function callSig(e: Record<string, unknown>): string {
  try {
    const { tool_use_id: _a, agentId: _b, requestMeta: _c, consent: _d, ...rest } = e
    const json = JSON.stringify(rest)
    return `${json.length}:${hash(json)}`
  } catch {
    return ''
  }
}

/** A workflow agent's stage: the part of its label before a colon ("review:bugs" is in "Review"). */
function stageOf(label: string): string {
  const m = /^([A-Za-z][\w-]{0,23}):(?!\/)/.exec(label)
  const s = m?.[1] ?? ''
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''
}

// ---------- formatting ----------

type ModelKey = 'SONNET' | 'HAIKU' | 'OPUS' | 'FABLE' | 'OTHER'
function modelKey(m: string): ModelKey {
  const s = m.toLowerCase()
  if (s.includes('haiku')) return 'HAIKU'
  if (s.includes('sonnet')) return 'SONNET'
  if (s.includes('opus')) return 'OPUS'
  if (s.includes('fable')) return 'FABLE'
  return 'OTHER'
}
const MODEL_COLOR: Record<ModelKey, string> = {
  SONNET: '#8B7CF6',
  HAIKU: '#14B8A6',
  OPUS: '#F59E0B',
  FABLE: '#EC4899',
  OTHER: '#94A3B8',
}
const MODEL_NAME: Record<ModelKey, string> = {
  SONNET: 'Sonnet',
  HAIKU: 'Haiku',
  OPUS: 'Opus',
  FABLE: 'Fable',
  OTHER: 'Agent',
}
const HAIRLINE = '#94A3B833'

const tok = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n))
const usd = (n: number) => '$' + (n === 0 ? '0.00' : n < 0.01 ? n.toFixed(4) : n < 10 ? n.toFixed(3) : n.toFixed(2))
const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}
const ago = (ms: number) => (ms < 5000 ? 'just now' : dur(ms) + ' ago')
const base = (p: unknown) => (typeof p === 'string' ? p.split('/').pop() || p : '')
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const totalIn = (r: AgentRow) => r.input + r.cacheRead + r.cacheWrite

/** One deterministic, human phrase for a tool call. */
function describeCall(e: Record<string, unknown>): string {
  const tool = String(e.tool ?? '')
  switch (tool) {
    case 'Read':
      return `Reading ${base(e.file_path)}`
    case 'Edit':
    case 'MultiEdit':
      return `Editing ${base(e.file_path)}`
    case 'Write':
      return `Writing ${base(e.file_path)}`
    case 'Bash':
      return typeof e.description === 'string' && e.description
        ? clip(e.description, 70)
        : `Running ${clip(String(e.command ?? '').split('\n')[0] ?? '', 50)}`
    case 'Grep':
      return `Searching for “${clip(String(e.pattern ?? ''), 30)}”`
    case 'Glob':
      return `Looking for files ${clip(String(e.pattern ?? ''), 30)}`
    case 'WebFetch':
      return 'Reading a web page'
    case 'WebSearch':
      return 'Searching the web'
    case 'Agent':
      return 'Starting a helper agent'
    default:
      return tool.startsWith('mcp__') ? `Using ${tool.split('__').pop()}` : `Using ${tool}`
  }
}

const EMPTY_TALK: Talk = {
  say: '',
  sayAt: 0,
  isNarrated: false,
  isFinal: false,
  log: [],
  action: '',
  actionAt: 0,
  steps: 0,
  files: [],
}

// ---------- drawings ----------

type Mood = 'working' | 'talking' | 'done' | 'failed' | 'waiting' | 'stuck'

/** A small stable number from an agent id, so each robot keeps its own look. */
function hash(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h
}

function robotSvg(color: string, mood: Mood, variant: number, isBoss = false): string {
  const visor = '#0F172A'
  const glow = mood === 'failed' ? '#F87171' : mood === 'waiting' ? '#CBD5E1' : mood === 'stuck' ? '#FBBF24' : '#7CF7E4'
  const bulb =
    mood === 'failed'
      ? '#F87171'
      : mood === 'done'
        ? '#22C55E'
        : mood === 'waiting'
          ? '#94A3B8'
          : mood === 'stuck'
            ? '#F97316'
            : '#FDE047'
  const live = mood === 'working' || mood === 'talking'
  const pulse = live ? `<animate attributeName="opacity" values="1;0.25;1" dur="1.1s" repeatCount="indefinite"/>` : ''
  const blink = `<animate attributeName="ry" values="3.4;3.4;0.4;3.4" keyTimes="0;0.92;0.96;1" dur="3.8s" repeatCount="indefinite"/>`
  const bob = live
    ? `<animateTransform attributeName="transform" type="translate" values="0 0;0 -1.5;0 0" dur="1.6s" repeatCount="indefinite"/>`
    : ''

  // Three head shapes and three antennas, picked by the agent's id.
  const v = variant % 3
  const head =
    v === 0
      ? `<rect x="11" y="14" width="42" height="36" rx="11" fill="${color}"/>`
      : v === 1
        ? `<rect x="11" y="15" width="42" height="35" rx="5" fill="${color}"/>`
        : `<path d="M11 50 V30 a21 17 0 0 1 42 0 V50 a4 4 0 0 1 -4 4 H15 a4 4 0 0 1 -4 -4 Z" transform="translate(0 -4)" fill="${color}"/>`
  const a = Math.floor(variant / 3) % 3
  const antenna =
    a === 0
      ? `<line x1="32" y1="7" x2="32" y2="15" stroke="${color}" stroke-width="3" stroke-linecap="round"/><circle cx="32" cy="6" r="4" fill="${bulb}">${pulse}</circle>`
      : a === 1
        ? `<line x1="24" y1="8" x2="26" y2="15" stroke="${color}" stroke-width="2.5" stroke-linecap="round"/><line x1="40" y1="8" x2="38" y2="15" stroke="${color}" stroke-width="2.5" stroke-linecap="round"/><circle cx="24" cy="7" r="3" fill="${bulb}">${pulse}</circle><circle cx="40" cy="7" r="3" fill="${bulb}">${pulse}</circle>`
        : `<path d="M32 15 V10 H40" stroke="${color}" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/><circle cx="42" cy="10" r="3.5" fill="${bulb}">${pulse}</circle>`

  let eyes: string
  if (mood === 'done') {
    eyes = `<path d="M22 31 q4 -5 8 0 M34 31 q4 -5 8 0" stroke="${glow}" stroke-width="2.6" fill="none" stroke-linecap="round"/>`
  } else if (mood === 'failed') {
    eyes = `<path d="M23 26 l6 6 M29 26 l-6 6 M35 26 l6 6 M41 26 l-6 6" stroke="${glow}" stroke-width="2.4" stroke-linecap="round"/>`
  } else if (mood === 'stuck') {
    // Wide eyes under worried brows.
    eyes = `<path d="M22 24.5 l7 -2 M42 24.5 l-7 -2" stroke="${glow}" stroke-width="2" stroke-linecap="round"/><circle cx="26" cy="30" r="3.2" fill="${glow}"/><circle cx="38" cy="30" r="3.2" fill="${glow}"/>`
  } else if (mood === 'waiting') {
    eyes = `<rect x="22.5" y="28" width="7" height="2.4" rx="1.2" fill="${glow}"/><rect x="34.5" y="28" width="7" height="2.4" rx="1.2" fill="${glow}"/>`
  } else {
    eyes = `<ellipse cx="26" cy="29" rx="3.4" ry="3.4" fill="${glow}">${blink}</ellipse><ellipse cx="38" cy="29" rx="3.4" ry="3.4" fill="${glow}">${blink}</ellipse>`
  }
  const mouth =
    mood === 'talking'
      ? `<rect x="27" y="35" width="10" height="3" rx="1.5" fill="${glow}"><animate attributeName="height" values="2;6;3;5;2" dur="0.6s" repeatCount="indefinite"/></rect>`
      : mood === 'done'
        ? `<path d="M27 36 q5 4 10 0" stroke="${glow}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`
        : mood === 'failed'
          ? `<path d="M27 38 q5 -4 10 0" stroke="${glow}" stroke-width="2.2" fill="none" stroke-linecap="round"/>`
          : mood === 'stuck'
            ? `<path d="M27 38 q2.5 -3 5 0 t5 0" stroke="${glow}" stroke-width="2" fill="none" stroke-linecap="round"/>`
          : `<rect x="28" y="36" width="8" height="2" rx="1" fill="${glow}" opacity="0.8"/>`
  const badge =
    mood === 'done'
      ? `<circle cx="52" cy="52" r="9" fill="#22C55E" stroke="#0F172A" stroke-width="2"/><path d="M47.5 52 l3 3 l6 -6.5" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
      : mood === 'failed'
        ? `<circle cx="52" cy="52" r="9" fill="#EF4444" stroke="#0F172A" stroke-width="2"/><path d="M48.5 48.5 l7 7 M55.5 48.5 l-7 7" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>`
        : mood === 'stuck'
          ? `<circle cx="52" cy="52" r="9" fill="${WARN}" stroke="#0F172A" stroke-width="2"/><path d="M49.3 49.6 a2.8 2.8 0 1 1 3.9 2.6 q-1.2 .6 -1.2 2" stroke="#0F172A" stroke-width="2.2" fill="none" stroke-linecap="round"/><circle cx="52" cy="57" r="1.3" fill="#0F172A"/>`
        : isBoss
          ? `<circle cx="52" cy="52" r="9" fill="#FACC15" stroke="#0F172A" stroke-width="2"/><path d="M52 46.2 l1.8 3.7 4 .6 -2.9 2.8 .7 4 -3.6 -1.9 -3.6 1.9 .7 -4 -2.9 -2.8 4 -.6 Z" fill="#0F172A"/>`
          : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<ellipse cx="32" cy="61" rx="15" ry="2.2" fill="#000" opacity="0.18"/>
<g>${bob}
${antenna}
<rect x="6" y="25" width="7" height="14" rx="3" fill="${color}" opacity="0.75"/>
<rect x="51" y="25" width="7" height="14" rx="3" fill="${color}" opacity="0.75"/>
${head}
<rect x="16" y="20" width="32" height="22" rx="7" fill="${visor}"/>
<rect x="19" y="22" width="12" height="2" rx="1" fill="#fff" opacity="0.12"/>
${eyes}${mouth}
<rect x="22" y="51" width="20" height="8" rx="4" fill="${color}" opacity="0.6"/>
</g>${badge}
</svg>`
}

/** Bars of how many tokens each recent reading added: how busy the agent has been. */
function sparkSvg(samples: number[], color: string): string {
  const deltas: number[] = []
  for (let i = 1; i < samples.length; i++) deltas.push(Math.max(0, (samples[i] ?? 0) - (samples[i - 1] ?? 0)))
  const bars = deltas.slice(-15)
  while (bars.length < 15) bars.unshift(0)
  const max = Math.max(1, ...bars)
  const rects = bars
    .map((d, i) => {
      const h = d === 0 ? 1.5 : Math.max(2.5, (d / max) * 16)
      return `<rect x="${i * 5}" y="${(18 - h).toFixed(1)}" width="3.4" height="${h.toFixed(1)}" rx="1" fill="${color}" opacity="${d === 0 ? 0.25 : (0.4 + 0.6 * (i / 14)).toFixed(2)}"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 74 18" width="74" height="18">${rects}</svg>`
}

function splitBarSvg(parts: { color: string; value: number }[]): string {
  const total = parts.reduce((n, p) => n + p.value, 0) || 1
  let x = 0
  const rects = parts
    .filter(p => p.value > 0)
    .map(p => {
      const w = (p.value / total) * 300
      const r = `<rect x="${x.toFixed(2)}" y="0" width="${Math.max(0, w - 1.5).toFixed(2)}" height="8" rx="3" fill="${p.color}"/>`
      x += w
      return r
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 8" width="300" height="8"><rect width="300" height="8" rx="4" fill="#94A3B8" opacity="0.18"/>${rects}</svg>`
}

const tailSvg = (fill: string, stroke: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9" width="16" height="9"><path d="M2 9.5 L8 1 L14 9.5" fill="${fill}" stroke="${stroke}" stroke-width="1" stroke-linejoin="round"/></svg>`

// ---------- module ----------

/** An agent's final words, turned into a plain-English wrap-up. */
async function wrapUp($: EngineInterface, id: string, text: string, status: string): Promise<void> {
  if (!text) return
  const put = async (said: string, isNarrated: boolean) => {
    const now = Date.now()
    await update($, talk, prev => {
      const cur = prev[id] ?? EMPTY_TALK
      const log: Said[] = cur.say ? [...cur.log, { text: cur.say, at: cur.sayAt }].slice(-4) : cur.log
      return { ...prev, [id]: { ...cur, say: said, sayAt: now, isNarrated, isFinal: true, log } }
    })
  }
  try {
    const p = await read($, prefs)
    if (!p.narrate) {
      await put(clip(oneLine(text), 240), false)
      return
    }
    const res = await $.model.complete({
      model: 'haiku',
      effort: 'low',
      maxTokens: 140,
      timeoutMs: 15_000,
      system: SIMPLE + ' If the report mentions a problem or something left undone, say so plainly.',
      prompt:
        `You just finished (status: ${status}). Your final report was:\n"""\n${clip(text, 4000)}\n"""\n\n` +
        'In 1-2 short sentences (max 35 words), tell the person what you got done and anything they should know, in the simplest everyday words.',
    })
    if (res.isAnswered && res.text.trim()) {
      await update($, narrator, n => ({
        calls: n.calls + 1,
        input: n.input + res.usage.input_tokens + res.usage.cache_read_input_tokens + res.usage.cache_creation_input_tokens,
        output: n.output + res.usage.output_tokens,
      }))
      const said = clip(oneLine(res.text).replace(/^["“]|["”]$/g, ''), 260)
      await put(said, true)
    } else {
      await put(clip(oneLine(text), 240), false)
    }
  } catch {
    // narration is best-effort
  }
}

// The floating window: where its folder is, and what this chat last wrote there.
const float = { home: '', sid: '', folder: '', ready: '', isStarted: false, isBusy: false, lastCheck: 0, lastJson: '', lastWrite: 0, lastAlive: 0, host: '' }

/** Sends the person's words to the main chat, as a prompt of theirs, or to one of its agents, as a message. */
const deliver = async ($: EngineInterface, to: string, raw: string, isTyped: boolean): Promise<void> => {
  const text = raw.trim().slice(0, 4000)
  if (!text) return
  try {
    if (to === MAIN) {
      // Words typed in the pane are the person's own, and the engine saw them typed. A reply file from the
      // floating window is only a file: it goes in under the plugin's name, never as the person speaking.
      const sent = isTyped ? $.prompt.submit({ text, asUser: true }) : $.prompt.submit({ text })
      void sent.catch(() => $.ui.toast('That reply could not be handed to the main chat.', { timeoutMs: 8000 }))
      $.ui.toast('💬 Sent to the main chat')
      return
    }
    const name = clip((await read($, agents))[to]?.description ?? 'that agent', 40)
    // Words from the person lift an earlier Stop: the agent may work again.
    halted.delete(to)
    const sent = await $.session.send({ to: { agentId: to }, text })
    $.ui.toast(sent.isDelivered ? `💬 Sent to ${name}` : `Could not reach ${name}: ${clip(sent.reason, 80)}`, { timeoutMs: 8000 })
  } catch (err) {
    $.ui.toast(`Could not send that: ${clip(err instanceof Error ? err.message : String(err), 80)}`, { timeoutMs: 8000 })
  }
}

/** Switches the floating window on (building and starting its app) or off (the app closes itself). */
const setFloat = async ($: EngineInterface, isOn: boolean): Promise<void> => {
  if (!float.home) float.home = await floatHome($)
  if (!float.home) {
    $.ui.toast('The floating window needs a home folder, and none is set here.')
    return
  }
  try {
    // Marked started first, so this chat's own tick does not start the app a second time meanwhile.
    float.isStarted = isOn
    float.lastAlive = Date.now()
    await writeSwitch($, float.home, isOn)
    await update($, prefs, p => ({ ...p, float: isOn }))
    if (!isOn) {
      if (float.sid) await forget($, float.home, float.sid)
      $.ui.toast('Floating window off')
      return
    }
    $.ui.toast('Opening the floating window… the first time takes about a minute to set up.', { timeoutMs: 8000 })
    const made = await ensureApp($, float.home)
    float.isStarted = made.ok
    if (made.ok) {
      $.ui.toast('🤖 Floating window on · Control+Option+M shows or hides it', { timeoutMs: 8000 })
    } else {
      await writeSwitch($, float.home, false)
      await update($, prefs, p => ({ ...p, float: false }))
      $.ui.toast(`The floating window could not start: ${clip(made.why, 120)}`, { timeoutMs: 12000 })
    }
  } catch (err) {
    $.ui.toast(`The floating window could not be switched: ${clip(err instanceof Error ? err.message : String(err), 100)}`, { timeoutMs: 10000 })
  }
}

/** What the floating window shows for this chat, as float/CONTRACT.md lays it out. */
const snapshot = async ($: EngineInterface, now: number): Promise<FloatSnapshot> => {
  const rows = Object.values(await read($, agents))
  const talks = await read($, talk)
  const flagged = await read($, stuck)
  const me = await read($, main)
  const sess = await read($, session)
  const agentsUsd = rows.reduce((n, r) => n + r.usd, 0) + (sess.clearedUsd ?? 0)
  const sessionUsd = Math.max(sess.usd, agentsUsd)
  // Runs big enough to fold, named in the order they started.
  const sizes = new Map<string, number>()
  for (const r of rows) if (r.workflow && r.run) sizes.set(r.run, (sizes.get(r.run) ?? 0) + 1)
  const big = [...sizes].filter(([, n]) => n >= GROUP_MIN).map(([run]) => run)
  const groupOf = (r: AgentRow) => {
    const i = r.run ? big.indexOf(r.run) : -1
    return i < 0 ? undefined : big.length > 1 ? `Big run ${i + 1}` : 'Big run'
  }
  const list: FloatAgent[] = rows
    .filter(r => !DONE.has(r.status) || now - (r.endTime ?? now) < 10 * 60_000)
    .sort((a, b) => (DONE.has(a.status) ? 1 : 0) - (DONE.has(b.status) ? 1 : 0) || b.startTime - a.startTime)
    .slice(0, 80)
    .map(r => {
      const mk = modelKey(r.model)
      const flag = DONE.has(r.status) ? undefined : flagged[r.id]
      const status: FloatStatus =
        r.status === 'completed'
          ? 'done'
          : DONE.has(r.status)
            ? 'stopped'
            : flag
              ? 'stuck'
              : r.status === 'pending' || r.status === 'idle' || r.status === 'waiting'
                ? 'waiting'
                : 'working'
      const group = groupOf(r)
      return {
        id: r.id,
        name: clip(r.description, 80),
        model: MODEL_NAME[mk],
        color: MODEL_COLOR[mk],
        status,
        ...(flag ? { stuckWhy: flag.why } : {}),
        say: clip(talks[r.id]?.say ?? '', 260),
        usd: r.usd,
        isEstimate: !!r.workflow,
        startedAt: r.startTime,
        ...(DONE.has(r.status) ? { endedAt: r.endTime ?? now } : {}),
        canReply: !r.workflow,
        canStop: !r.workflow && !DONE.has(r.status),
        ...(group ? { group } : {}),
        ...(group && r.stage ? { stage: r.stage } : {}),
      }
    })
  const mk = modelKey(me.model)
  return {
    v: 1,
    sessionId: float.sid,
    label: me.label || float.folder || 'Claude chat',
    folder: float.folder,
    updatedAt: now,
    sessionUsd,
    agentsUsd,
    main: {
      model: MODEL_NAME[mk],
      color: MODEL_COLOR[mk],
      status: me.isWorking ? 'working' : 'waiting',
      say: clip(talks[MAIN]?.say ?? '', 260),
      usd: Math.max(0, sessionUsd - agentsUsd),
    },
    agents: list,
    ...(float.host ? { host: float.host } : {}),
    ...(sess.since !== undefined ? { since: sess.since } : {}),
  }
}

// Agents the person stopped from the floating window: every tool call they still try is refused.
const halted = new Set<string>()
const HALT_WORDS = 'The person pressed Stop for this agent in the Agent Meter window. Make no more tool calls: reply now with one line on what you finished.'

/** Stops one agent the person pressed Stop on: the engine's own stop where it takes it, and no more tools either way. */
const stopAgent = async ($: EngineInterface, id: string): Promise<void> => {
  const row = (await read($, agents))[id]
  if (!row || row.workflow || DONE.has(row.status)) return
  halted.add(id)
  const name = clip(row.description, 40)
  let isStopped = false
  try {
    const r = (await $.tool.call({ tool: 'TaskStop', task_id: id } as never)) as { deny?: unknown; isError?: unknown }
    // A refusal or an error both mean it is still running.
    isStopped = r?.deny === undefined && r?.isError !== true
  } catch {
    // not a task the engine can stop by id: it is told to stop instead
  }
  if (!isStopped) {
    try {
      await $.session.send({ to: { agentId: id }, text: HALT_WORDS })
    } catch {
      // its next tool call is refused all the same
    }
  }
  $.ui.toast(`⏹ Stopping ${name}`, { timeoutMs: 6000 })
}

/** Every two seconds: is the window on, this chat's snapshot for it, and the replies typed in it. */
const floatTick = async ($: EngineInterface, now: number): Promise<void> => {
  if (float.isBusy || now - float.lastCheck < 2000) return
  float.isBusy = true
  float.lastCheck = now
  try {
    // When this chat began, noted once, window on or off. One already costing money when first noted began before the plugin
    // could tell (0): the window then counts only what it adds from here on.
    if ((await read($, session)).since === undefined) {
      await update($, session, v => (v.since === undefined ? { ...v, since: v.usd > 0.25 ? 0 : now } : v))
    }
    if (!float.home) float.home = await floatHome($)
    if (!float.home) return
    const isOn = await readSwitch($, float.home)
    if (((await read($, prefs)).float ?? false) !== isOn) await update($, prefs, p => ({ ...p, float: isOn }))
    if (!isOn) {
      float.isStarted = false
      return
    }
    // A /clear goes on under a new session id, with no session.start.
    const sid = await $.session.id()
    if (!isPlainId(sid)) return
    if (sid !== float.sid) {
      if (float.sid) {
        await forget($, float.home, float.sid)
        // A new chat in the same window gets its own name from its own first prompt.
        await update($, main, m => (m.label ? { ...m, label: undefined } : m))
        // Money carried over from before the /clear was counted under the old id: the window counts this
        // one only from here on.
        await update($, session, v => ({ ...v, since: 0 }))
      }
      float.sid = sid
      float.lastJson = ''
    }
    if (float.ready !== sid) {
      await prepare($, float.home, sid)
      float.folder = base(await $.session.root())
      float.host = await hostId($)
      float.ready = sid
    }
    // Started once, then looked in on every half minute: a window that died is opened again.
    const isDue = now - float.lastAlive >= 30_000
    if (!float.isStarted || (isDue && !(await isRunning($)))) {
      const isFirst = !float.isStarted
      float.isStarted = true
      float.lastAlive = now
      const made = await ensureApp($, float.home)
      if (!made.ok && isFirst) $.ui.toast(`The floating window could not start: ${clip(made.why, 120)}`, { timeoutMs: 12000 })
    } else if (isDue) {
      float.lastAlive = now
    }
    const snap = await snapshot($, now)
    const json = JSON.stringify({ ...snap, updatedAt: 0 })
    if (json !== float.lastJson || now - float.lastWrite >= 10_000) {
      await writeSnapshot($, float.home, snap)
      float.lastJson = json
      float.lastWrite = now
    }
    for (const reply of await takeReplies($, float.home, sid)) {
      if (reply.do === 'stop') {
        // Only an agent can be stopped this way; a stop for anything else is dropped, never sent on as words.
        if (reply.to !== MAIN) await stopAgent($, reply.to)
      } else await deliver($, reply.to, reply.text, false)
    }
  } catch {
    // the window is a mirror: the meter itself never depends on it
  } finally {
    float.isBusy = false
  }
}
const warned = new Set<string>() // agents already toasted as maybe stuck

export const register: Register = on => {
  let stopTimer: (() => void) | undefined
  // Bookkeeping that may start over on a reload.
  const dirty = new Map<string, string[]>() // agentId -> actions not yet narrated
  const lastNarrated = new Map<string, number>()
  const inFlight = new Set<string>()
  const announced = new Set<string>() // finished agents already toasted
  const spendLog: { t: number; usd: number }[] = [] // agents' total over the last minute
  let budgetIdx = -1
  let ratePerMin = 0
  const alive = new Map<string, number>() // agentId -> its last sign of life
  let bootAt = Date.now() // nothing is called quiet for what happened before a reload, or while the computer slept
  let lastTick = bootAt
  const open = new Map<string, number>() // agentId -> tool calls it is waiting on right now
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'agent-meter', description: 'Open the live agent meter pane' })
    await $.command.register({ name: 'agent-float', description: 'Switch the floating all-chats agent window on or off' })
    void $.ui.open({ id: PANE, title: TITLE })

    // The narration switch is remembered across sessions.
    const stored = await $.store.get('narrate')
    if (typeof stored === 'boolean') await update($, prefs, p => ({ ...p, narrate: stored }))
    const storedMain = await $.store.get('showMain')
    if (typeof storedMain === 'boolean') await update($, prefs, p => ({ ...p, showMain: storedMain }))
    try {
      const model = await $.session.model()
      await update($, main, m => (m.model === model ? m : { ...m, model }))
    } catch {
      // the model shows once a turn has run
    }

    // Agents that had finished before a reload are not announced again.
    const before = await read($, agents)
    for (const r of Object.values(before)) if (DONE.has(r.status)) announced.add(r.id)
    for (const id of Object.keys(await read($, stuck))) warned.add(id)
    const spentBefore = Object.values(before).reduce((n, r) => n + r.usd, 0)
    budgetIdx = BUDGET_STEPS.filter(s => spentBefore >= s).length - 1

    const say = async (id: string, text: string, isNarrated: boolean, isFinal: boolean) => {
      const now = Date.now()
      await update($, talk, prev => {
        const cur = prev[id] ?? EMPTY_TALK
        if (cur.say === text) return prev
        const log: Said[] = cur.say ? [...cur.log, { text: cur.say, at: cur.sayAt }].slice(-4) : cur.log
        return { ...prev, [id]: { ...cur, say: text, sayAt: now, isNarrated, isFinal, log } }
      })
    }

    /** The agent's own latest words, read from its transcript: free, no model call. */
    const ownWords = async (id: string | undefined): Promise<string> => {
      try {
        const found = await $.session.messages(id === undefined ? { last: 8 } : { agentId: id, last: 8 })
        if ('deny' in found) return ''
        for (let i = found.length - 1; i >= 0; i--) {
          const m = found[i]
          if (m && m.role === 'assistant' && m.text.trim()) return oneLine(m.text)
        }
      } catch {
        // best-effort
      }
      return ''
    }

    const narrate = async (id: string, task: string, actions: string[]) => {
      inFlight.add(id)
      const isMe = id === MAIN
      const who = isMe ? undefined : task
      // A bubble for the main conversation is dropped if its turn ended meanwhile: the wrap-up wins.
      const stillOn = async () => !isMe || (await read($, main)).isWorking
      try {
        const own = await ownWords(isMe ? undefined : id)
        const p = await read($, prefs)
        if (!p.narrate) {
          // Narration is off: show the agent's own words, or its latest step.
          const text = own ? clip(own, 200) : (actions.at(-1) ?? '')
          if (text && (await stillOn())) {
            await say(id, text, false, false)
          }
          return
        }
        const r = await $.model.complete({
          model: 'haiku',
          effort: 'low',
          maxTokens: 120,
          timeoutMs: 12_000,
          system: SIMPLE,
          prompt:
            `Your task: ${task}\n` +
            (own ? `What you last said to yourself: ${clip(own, 600)}\n` : '') +
            `What you just did, oldest first:\n- ${actions.slice(-8).join('\n- ') || '(nothing yet)'}\n\n` +
            'In ONE short sentence (max 20 words), tell the person what you are working on right now, in the simplest everyday words.',
        })
        if (!(await stillOn())) return
        if (r.isAnswered && r.text.trim()) {
          await update($, narrator, n => ({
            calls: n.calls + 1,
            input: n.input + r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens,
            output: n.output + r.usage.output_tokens,
          }))
          const text = clip(oneLine(r.text).replace(/^["“]|["”]$/g, ''), 220)
          await say(id, text, true, false)
        } else if (own) {
          await say(id, clip(own, 200), false, false)
        }
      } catch {
        // narration is best-effort
      } finally {
        inFlight.delete(id)
        lastNarrated.set(id, Date.now())
      }
    }

    stopTimer?.()
    const timer = $.clock.every(1500, () => {
      void (async () => {
        const now = Date.now()
        // A long gap between ticks means the computer slept: silence across it says nothing.
        if (now - lastTick > 30_000) bootAt = now
        lastTick = now
        const list = await $.agent.list()
        const prev = await read($, agents)
        const anyListed = list.some(a => !DONE.has(a.status))
        const isNew = list.some(a => prev[a.id] === undefined || prev[a.id]?.status !== a.status)

        if (list.length > 0 && (anyListed || isNew)) {
          await update($, agents, old => {
            const out: Record<string, AgentRow> = { ...old }
            for (const a of list) {
              const u = a.usage ?? []
              const was = old[a.id]
              out[a.id] = {
                id: a.id,
                description: a.description,
                model: a.model ?? was?.model ?? '',
                status: a.status,
                startTime: a.startTime,
                endTime: DONE.has(a.status) ? (was?.endTime ?? now) : undefined,
                input: u.reduce((n, x) => n + x.input_tokens, 0),
                output: u.reduce((n, x) => n + x.output_tokens, 0),
                cacheRead: u.reduce((n, x) => n + x.cache_read_input_tokens, 0),
                cacheWrite: u.reduce((n, x) => n + x.cache_creation_input_tokens, 0),
                usd: a.cost?.usd ?? was?.usd ?? 0,
                tokenCount: a.tokenCount || was?.tokenCount || 0,
                contextWindow: a.contextWindowSize ?? was?.contextWindow ?? 0,
                samples: a.tokenSamples.length ? [...a.tokenSamples] : (was?.samples ?? []),
              }
            }
            return out
          })
        }

        // No list says when a workflow agent is gone (stopped, retried, run remotely): silence does.
        const quiet = Object.values(await read($, agents)).filter(
          r =>
            r.workflow &&
            !DONE.has(r.status) &&
            !open.get(r.id) &&
            now - Math.max(r.lastSeen ?? r.startTime, alive.get(r.id) ?? 0, bootAt) > WORKFLOW_SILENT_MS,
        )
        if (quiet.length > 0) {
          await update($, agents, old => {
            const out: Record<string, AgentRow> = { ...old }
            for (const q of quiet) {
              const r = old[q.id]
              if (r && !DONE.has(r.status)) out[q.id] = { ...r, status: 'killed', endTime: now }
            }
            return out
          })
        }

        const rows = await read($, agents)
        const all = Object.values(rows)
        const spent = all.reduce((n, r) => n + r.usd, 0)
        const anyLive = all.some(r => !DONE.has(r.status))

        // The whole session's cost, the main conversation included.
        try {
          const use = await $.session.usage()
          const total = use.cost?.usd
          if (total !== undefined) {
            const cur = await read($, session)
            if (Math.abs(cur.usd - total) >= 0.00005) await update($, session, (v): SessionSpend => ({ ...v, usd: total }))
          }
          // The main conversation's memory, and a reading of it for its activity graph while it works.
          const used = use.context.tokens ?? 0
          const m = await read($, main)
          if (m.isWorking || m.tokenCount !== used || m.contextWindow !== use.context.window) {
            await update($, main, old => ({
              ...old,
              tokenCount: used,
              contextWindow: use.context.window,
              samples: old.isWorking ? [...old.samples, used].slice(-16) : old.samples,
            }))
          }
        } catch {
          // no ledger on this host
        }

        // Spend rate over the last minute, while anything is running.
        spendLog.push({ t: now, usd: spent })
        while (spendLog.length > 1 && now - (spendLog[0]?.t ?? now) > 60_000) spendLog.shift()
        const first = spendLog[0]
        ratePerMin =
          anyLive && first && now - first.t >= 10_000 ? Math.max(0, ((spent - first.usd) / (now - first.t)) * 60_000) : 0

        // Agents that might be stuck: working, yet quiet for a long while, or making the same exact step over and over.
        const talks = await read($, talk)
        const found: Record<string, Stuck> = {}
        const before = await read($, stuck)
        const listed = new Set(list.filter(a => !DONE.has(a.status)).map(a => a.id))
        for (const r of all) {
          // Only agents the meter can hear: one running elsewhere (a teammate's own pane, a remote run) is never
          // called quiet, and neither is one whose row the engine no longer lists.
          if (r.status !== 'running' || !alive.has(r.id) || (!r.workflow && !listed.has(r.id))) continue
          const t = talks[r.id]
          // An agent waiting on a step (a command, another agent, the person's OK) is not quiet.
          const waiting = (open.get(r.id) ?? 0) > 0
          const seen = Math.max(alive.get(r.id) ?? 0, t?.actionAt ?? 0, r.lastSeen ?? 0, r.startTime, bootAt)
          const why: Stuck['why'] | undefined =
            (t?.repeats ?? 0) >= LOOP_REPEATS ? 'loop' : !waiting && now - seen > QUIET_MS ? 'quiet' : undefined
          if (!why) continue
          const was = before[r.id]
          found[r.id] = was && was.why === why ? was : { why, since: why === 'quiet' ? seen : now }
        }
        const changed =
          Object.keys(found).length !== Object.keys(before).length ||
          Object.entries(found).some(([id, f]) => before[id]?.why !== f.why)
        if (changed) await update($, stuck, () => found)
        for (const id of warned) if (!found[id]) warned.delete(id)
        const fresh = Object.entries(found).filter(([id]) => !warned.has(id) && rows[id])
        for (const [id] of fresh) warned.add(id)
        const one = fresh[0]
        if (fresh.length === 1 && one) {
          const [id, f] = one
          $.ui.toast(
            `⚠️ ${clip(rows[id]?.description ?? 'An agent', 40)} might be stuck · ${f.why === 'loop' ? 'repeating the same step' : `quiet for ${dur(now - f.since)}`}`,
            { timeoutMs: 8000 },
          )
        } else if (fresh.length > 1) {
          $.ui.toast(`⚠️ ${fresh.length} agents might be stuck`, { timeoutMs: 8000 })
        }
        const stuckCount = Object.keys(found).length
        void floatTick($, now)

        // Toasts: an agent finishing, and round-number spend marks.
        for (const r of all) {
          if (!DONE.has(r.status) || announced.has(r.id)) continue
          announced.add(r.id)
          if (r.workflow) continue // a workflow can run dozens: no toast each
          const word = r.status === 'completed' ? 'finished' : 'stopped'
          $.ui.toast(`🤖 ${clip(r.description, 40)} ${word} · ${usd(r.usd)} · ${dur((r.endTime ?? now) - r.startTime)}`)
        }
        const idx = BUDGET_STEPS.filter(s => spent >= s).length - 1
        if (idx > budgetIdx) {
          budgetIdx = idx
          $.ui.toast(`💸 Your agents have now spent over $${BUDGET_STEPS[idx]}`, { timeoutMs: 8000 })
        }

        // Speech bubbles: agents with fresh activity, at most every NARRATE_EVERY_MS each, two at a time.
        for (const [id, actions] of dirty) {
          if (inFlight.size >= 2) break
          if (inFlight.has(id) || actions.length === 0) continue
          const last = lastNarrated.get(id)
          // The first bubble comes quickly; later ones are spaced out.
          if (last !== undefined && now - last < NARRATE_EVERY_MS) continue
          if (id === MAIN) {
            // The main conversation gets bubbles while its turn runs.
            if (!(await read($, main)).isWorking) continue
            dirty.set(id, [])
            void narrate(id, 'Helping the person in the main chat', actions)
            continue
          }
          const row = rows[id]
          if (!row || DONE.has(row.status)) continue
          if (last === undefined && now - row.startTime < 3000) continue
          dirty.set(id, [])
          void narrate(id, row.description, actions)
        }

        const live = all.filter(r => !DONE.has(r.status)).length
        const warn = stuckCount > 0 ? ` · ⚠ ${stuckCount} maybe stuck` : ''
        $.ui.status(
          live > 0
            ? spent > 0
              ? `🤖 ${live} working${warn} · ${usd(spent)}`
              : `🤖 ${live} working${warn}`
            : all.length
              ? `🤖 agents ${usd(spent)}`
              : undefined,
        )
      })()
    })
    stopTimer = () => timer.cancel()

    return next(e)
  })

  on('command.run', { command: 'agent-float' }, async $ => {
    if (!float.home) float.home = await floatHome($)
    const isOn = float.home ? await readSwitch($, float.home) : false
    void setFloat($, !isOn)
    return { text: isOn ? 'Floating window: switching off.' : 'Floating window: switching on.' }
  })

  // The chat's name in the floating window is the first thing the person asked in it.
  on('prompt.submit', async ($, e, next) => {
    try {
      const text = oneLine(e.text)
      if (text && !e.command && !e.isMeta && e.origin.kind !== 'plugin' && !(await read($, main)).label) {
        await update($, main, m => (m.label ? m : { ...m, label: clip(text, 48) }))
      }
    } catch {
      // a name is a nicety
    }
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    try {
      if (float.home && float.sid) await forget($, float.home, float.sid)
      if (e.reason === 'clear') await update($, main, m => (m.label ? { ...m, label: undefined } : m))
    } catch {
      // tidying up never holds a chat open
    }
    return next(e)
  })

  on('command.run', { command: 'agent-meter' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Agent Meter opened.' }
  })

  // Every tool call a subagent makes becomes its latest "action".
  on('tool.call', async ($, e, next) => {
    // Replies and the on/off switch are files only the floating window writes. A tool that could write them
    // could speak to any open chat, so Claude's own tools are kept out of them.
    {
      const call = e as unknown as Record<string, unknown>
      const target = Object.values(call)
        .filter((v): v is string => typeof v === 'string')
        .join(' ')
      if (touchesFloat(target)) {
        return { deny: "Agent Meter: the floating window's reply and switch files are off limits to tools." }
      }
    }
    const id = e.agentId
    if (id && halted.has(id)) return { deny: HALT_WORDS }
    if (id) {
      const input = e as unknown as Record<string, unknown>
      const action = describeCall(input)
      dirty.set(id, [...(dirty.get(id) ?? []), action].slice(-12))
      const tool = String(input.tool ?? '')
      const file = tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' ? base(input.file_path) : ''
      const now = Date.now()
      const sig = isPolling(input) ? '' : callSig(input)
      alive.set(id, now)
      await update($, talk, prev => {
        const cur = prev[id] ?? EMPTY_TALK
        const files = file && !cur.files.includes(file) ? [...cur.files, file].slice(-12) : cur.files
        const repeats = sig && sig === cur.sig ? (cur.repeats ?? 1) + 1 : 1
        return { ...prev, [id]: { ...cur, action, actionAt: now, steps: cur.steps + 1, files, tool, sig, repeats } }
      })
      // A workflow agent reports its tokens only when it ends: until then its graph follows its steps.
      if ((await read($, agents))[id]?.workflow) {
        await update($, agents, old => {
          const r = old[id]
          if (!r || !r.workflow || r.status === 'completed') return old
          const samples = [...r.samples, (r.samples.at(-1) ?? 0) + 1].slice(-16)
          return { ...old, [id]: { ...r, status: 'running', endTime: undefined, samples, lastSeen: now } }
        })
      }
    } else {
      // The main conversation's own step.
      const input = e as unknown as Record<string, unknown>
      const action = describeCall(input)
      const tool = String(input.tool ?? '')
      const file = tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' ? base(input.file_path) : ''
      const now = Date.now()
      dirty.set(MAIN, [...(dirty.get(MAIN) ?? []), action].slice(-12))
      await update($, talk, prev => {
        const cur = prev[MAIN] ?? EMPTY_TALK
        const files = file && !cur.files.includes(file) ? [...cur.files, file].slice(-12) : cur.files
        return { ...prev, [MAIN]: { ...cur, action, actionAt: now, steps: cur.steps + 1, files } }
      })
    }
    if (!id) return next(e)
    // The call is open until it returns: the agent is waiting on it (or on the person's OK), not stuck.
    open.set(id, (open.get(id) ?? 0) + 1)
    try {
      return await next(e)
    } finally {
      const left = (open.get(id) ?? 1) - 1
      if (left > 0) open.set(id, left)
      else open.delete(id)
      alive.set(id, Date.now())
    }
  })

  // The main conversation's turns: when it is working, what each turn used, and what it said last.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const now = Date.now()
      await update($, main, m => ({ ...m, isWorking: true, turnStart: now, samples: [] }))
    } else {
      const id = e.agentId
      alive.set(id, Date.now())
      // A new turn starts its count of repeated steps afresh.
      if (((await read($, talk))[id]?.repeats ?? 0) > 1) {
        await update($, talk, prev => {
          const cur = prev[id]
          return cur ? { ...prev, [id]: { ...cur, sig: '', repeats: 0 } } : prev
        })
      }
      if ((await read($, agents))[id]?.workflow) {
        await update($, agents, old => {
          const r = old[id]
          return r && r.workflow ? { ...old, [id]: { ...r, status: 'running', endTime: undefined, lastSeen: Date.now() } } : old
        })
      }
    }
    return next(e)
  })

  // Every model response of an agent: a sign of life as it streams, and for a workflow agent (whose cost
  // no list reports) its tokens and an estimated price as each response lands.
  on('turn.step', async function* ($, e, next) {
    const id = e.agentId
    const stream = next(e)
    for await (const chunk of stream) {
      if (id) alive.set(id, Date.now())
      yield chunk
    }
    if (!id) return
    try {
      const r = await stream.result
      const u = r.usage
      if (!u || !(await read($, agents))[id]?.workflow) return
      const now = Date.now()
      await update($, agents, old => {
        const row = old[id]
        if (!row || !row.workflow || row.status === 'completed') return old
        const add = sumOf(e.model || row.model, u)
        const was = row.turn ?? NO_SUM
        return {
          ...old,
          [id]: {
            ...row,
            status: 'running',
            endTime: undefined,
            model: u.model || row.model,
            input: row.input + add.input,
            output: row.output + add.output,
            cacheRead: row.cacheRead + add.cacheRead,
            cacheWrite: row.cacheWrite + add.cacheWrite,
            usd: row.usd + add.usd,
            // How full its memory is now: everything this response was answered over.
            tokenCount: add.input + add.cacheRead + add.cacheWrite + add.output,
            lastSeen: now,
            turn: {
              input: was.input + add.input,
              output: was.output + add.output,
              cacheRead: was.cacheRead + add.cacheRead,
              cacheWrite: was.cacheWrite + add.cacheWrite,
              usd: was.usd + add.usd,
            },
          },
        }
      })
    } catch {
      // the meter never gets in a response's way
    }
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined) {
      // A workflow agent's run is one turn: its end is the agent finishing.
      const id = e.agentId
      if ((await read($, agents))[id]?.workflow) {
        const now = Date.now()
        const u = e.usage
        const status = e.reason === 'answer' ? 'completed' : e.reason === 'aborted' ? 'killed' : 'failed'
        await update($, agents, old => {
          const row = old[id]
          if (!row) return old
          // The turn's own total takes the place of what its steps had added up to.
          const model = u?.model ?? row.model
          // Each response was priced as it landed. The turn's own total only fills in what the meter did not
          // hear (responses before a reload), priced at the turn's model.
          const stepped = row.turn ?? NO_SUM
          const missed: Usage = {
            input_tokens: Math.max(0, (u?.input_tokens ?? 0) - stepped.input),
            output_tokens: Math.max(0, (u?.output_tokens ?? 0) - stepped.output),
            cache_read_input_tokens: Math.max(0, (u?.cache_read_input_tokens ?? 0) - stepped.cacheRead),
            cache_creation_input_tokens: Math.max(0, (u?.cache_creation_input_tokens ?? 0) - stepped.cacheWrite),
            ephemeral_1h_input_tokens: row.turn ? 0 : u?.ephemeral_1h_input_tokens,
          }
          const { turn: _turn, ...rest } = row
          return {
            ...old,
            [id]: {
              ...rest,
              status,
              endTime: now,
              model,
              input: row.input + missed.input_tokens,
              output: row.output + missed.output_tokens,
              cacheRead: row.cacheRead + missed.cache_read_input_tokens,
              cacheWrite: row.cacheWrite + missed.cache_creation_input_tokens,
              usd: row.usd + priceOf(model, missed),
            },
          }
        })
        dirty.delete(id)
        const answer = e.answer.trim()
        if (answer) void wrapUp($, id, answer, status)
        else {
          const said = status === 'completed' ? 'All done. I handed my result back.' : 'I was stopped before I finished.'
          await update($, talk, prev => {
            const cur = prev[id] ?? EMPTY_TALK
            const log: Said[] = cur.say ? [...cur.log, { text: cur.say, at: cur.sayAt }].slice(-4) : cur.log
            return { ...prev, [id]: { ...cur, say: said, sayAt: now, isNarrated: false, isFinal: true, log } }
          })
        }
      }
    }
    if (e.agentId === undefined) {
      const now = Date.now()
      const u = e.usage
      await update($, main, m => ({
        ...m,
        isWorking: false,
        turnEnd: now,
        turns: m.turns + 1,
        model: u?.model ?? m.model,
        input: m.input + (u?.input_tokens ?? 0),
        output: m.output + (u?.output_tokens ?? 0),
        cacheRead: m.cacheRead + (u?.cache_read_input_tokens ?? 0),
        cacheWrite: m.cacheWrite + (u?.cache_creation_input_tokens ?? 0),
      }))
      dirty.set(MAIN, [])
      lastNarrated.set(MAIN, now)
      const answer = oneLine(e.answer)
      if (answer) {
        // Sum up the reply in simple words, off the turn's own path.
        void (async () => {
          const put = async (text: string, isNarrated: boolean) => {
            const at = Date.now()
            await update($, talk, prev => {
              const cur = prev[MAIN] ?? EMPTY_TALK
              if (cur.say === text) return prev
              const log: Said[] = cur.say ? [...cur.log, { text: cur.say, at: cur.sayAt }].slice(-4) : cur.log
              return { ...prev, [MAIN]: { ...cur, say: text, sayAt: at, isNarrated, isFinal: false, log } }
            })
          }
          try {
            const p = await read($, prefs)
            if (!p.narrate) {
              await put(clip(answer, 220), false)
              return
            }
            const res = await $.model.complete({
              model: 'haiku',
              effort: 'low',
              maxTokens: 140,
              timeoutMs: 15_000,
              system: SIMPLE,
              prompt:
                `Here is the reply you just gave the person:\n"""\n${clip(e.answer, 4000)}\n"""\n\n` +
                'In 1-2 short sentences (max 35 words), sum up what you told them and what, if anything, you need from them, in the simplest everyday words.',
            })
            // A newer turn may have started while this was being written.
            if ((await read($, main)).isWorking) return
            if (res.isAnswered && res.text.trim()) {
              await update($, narrator, n => ({
                calls: n.calls + 1,
                input: n.input + res.usage.input_tokens + res.usage.cache_read_input_tokens + res.usage.cache_creation_input_tokens,
                output: n.output + res.usage.output_tokens,
              }))
              const text = clip(oneLine(res.text).replace(/^["“]|["”]$/g, ''), 260)
              await put(text, true)
            } else {
              await put(clip(answer, 220), false)
            }
          } catch {
            // narration is best-effort
          }
        })()
      }
    }
    return r
  })

  // When an agent hands in its report, turn it into a plain-English wrap-up.
  on('agent.report', async ($, e, next) => {
    const r = await next(e)
    // Its stopped run is over: a later run of the same agent may use tools again.
    if (e.agentId) halted.delete(e.agentId)
    void wrapUp($, e.agentId, e.text.trim(), e.status)
    return r
  })

  // A workflow's agents are in no `$.agent.list()`: each is put on the meter as it starts.
  on('agent.spawn', async ($, e, next) => {
    const r = await next(e)
    try {
      if (e.workflow && r.deny === undefined && r.agentId) {
        const id = r.agentId
        const now = Date.now()
        const label = oneLine(e.description || '') || clip(oneLine(e.prompt || ''), 60) || `Workflow agent ${e.workflow.agentIndex}`
        await update($, agents, old => ({
          ...old,
          [id]: {
            id,
            description: label,
            model: r.model ?? e.model ?? e.parentModel ?? '',
            status: 'running',
            startTime: old[id]?.startTime ?? now,
            input: old[id]?.input ?? 0,
            output: old[id]?.output ?? 0,
            cacheRead: old[id]?.cacheRead ?? 0,
            cacheWrite: old[id]?.cacheWrite ?? 0,
            usd: old[id]?.usd ?? 0,
            tokenCount: old[id]?.tokenCount ?? 0,
            contextWindow: 0,
            samples: old[id]?.samples ?? [],
            workflow: true as const,
            lastSeen: now,
            run: e.workflow?.runId || undefined,
            stage: stageOf(oneLine(e.description || '')),
          },
        }))
        alive.set(id, now)
      }
    } catch {
      // the meter never gets in a spawn's way
    }
    return r
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const rows = Object.values(await read($, agents)).sort((a, b) => {
      const la = DONE.has(a.status) ? 1 : 0
      const lb = DONE.has(b.status) ? 1 : 0
      return la - lb || b.startTime - a.startTime
    })
    const talks = await read($, talk)
    const narr: NarratorUsage = await read($, narrator)
    const pref: Prefs = await read($, prefs)
    const sess: SessionSpend = await read($, session)
    const me: MainRow = await read($, main)
    const stuckNow: Record<string, Stuck> = await read($, stuck)
    const now = Date.now()

    const tot = rows.reduce((t, r) => ({ usd: t.usd + r.usd, inp: t.inp + totalIn(r), out: t.out + r.output }), {
      usd: 0,
      inp: 0,
      out: 0,
    })
    const liveRows = rows.filter(r => !DONE.has(r.status))
    const doneRows = rows.filter(r => DONE.has(r.status))
    const byModel = new Map<ModelKey, number>()
    for (const r of rows) byModel.set(modelKey(r.model), (byModel.get(modelKey(r.model)) ?? 0) + r.usd)
    // Workflow agents cleared off the list still spent what they spent: it stays in the agents' total.
    tot.usd += sess.clearedUsd ?? 0
    const sessionUsd = Math.max(sess.usd, tot.usd)
    // The main conversation, drawn as one more robot: its cost is what the agents did not spend.
    const mainRow: AgentRow = {
      id: MAIN,
      description: 'Claude · main chat',
      model: me.model,
      status: me.isWorking ? 'running' : 'idle',
      startTime: me.turnStart || now,
      endTime: me.isWorking ? undefined : me.turnEnd || now,
      input: me.input,
      output: me.output,
      cacheRead: me.cacheRead,
      cacheWrite: me.cacheWrite,
      usd: Math.max(0, sessionUsd - tot.usd),
      tokenCount: me.tokenCount,
      contextWindow: me.contextWindow,
      samples: me.samples,
    }

    // A big workflow run is folded into one card, its agents counted by stage.
    const isStuck = (r: AgentRow) => !DONE.has(r.status) && stuckNow[r.id] !== undefined
    const cost = (r: AgentRow) => (r.workflow ? '≈ ' + usd(r.usd) : usd(r.usd))
    const byRun = new Map<string, AgentRow[]>()
    for (const r of rows) if (r.workflow && r.run) byRun.set(r.run, [...(byRun.get(r.run) ?? []), r])
    const groups = [...byRun].filter(([, m]) => m.length >= GROUP_MIN).map(([key, m]) => {
      const done = m.filter(r => DONE.has(r.status)).length
      const stages = new Map<string, AgentRow[]>()
      for (const r of m) stages.set(r.stage ?? '', [...(stages.get(r.stage ?? '') ?? []), r])
      const only = stages.size === 1 ? [...stages.keys()][0] : ''
      return {
        key,
        rows: m,
        done,
        working: m.length - done,
        stopped: m.filter(r => r.status === 'failed' || r.status === 'killed').length,
        stuck: m.filter(isStuck).length,
        usd: m.reduce((n, r) => n + r.usd, 0),
        title: `${only || 'Big run'} · ${m.length} robots`,
        stages: stages.size > 1 ? [...stages].map(([name, rs]) => ({ name: name || 'Other', rows: rs })) : [],
      }
    })
    type Group = (typeof groups)[number]
    const folded = new Set(groups.flatMap(g => g.rows.map(r => r.id)))
    const liveGroups = groups.filter(g => g.working > 0)
    const doneGroups = groups.filter(g => g.working === 0)
    const liveSolo = liveRows.filter(r => !folded.has(r.id))
    const doneSolo = doneRows.filter(r => !folded.has(r.id))
    const shownDone = [...doneSolo, ...doneGroups.flatMap(g => g.rows)]
    const tally = (rs: AgentRow[]) => {
      const done = rs.filter(r => DONE.has(r.status)).length
      const st = rs.filter(isStuck).length
      return `${done} of ${rs.length} done${st ? ` · ⚠ ${st} might be stuck` : ''}`
    }

    // ----- terminal and other surfaces: a compact text version -----
    if (e.surface !== 'desktop') {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          <Text bold>
            {TITLE} · session {usd(sessionUsd)} · agents {usd(tot.usd)} · {liveRows.length} working
          </Text>
          {pref.showMain ? (
            <Text color={MODEL_COLOR[modelKey(me.model)]}>
              ★ {MODEL_NAME[modelKey(me.model)]} · main chat · {usd(mainRow.usd)} · {me.isWorking ? 'working' : 'waiting for you'}
            </Text>
          ) : null}
          {rows.length === 0 && <Text dimColor>No subagents yet.</Text>}
          {groups.map(g => (
            <Box flexDirection="column" key={`group:${g.key}`}>
              <Text bold>
                {g.working > 0 ? '▣' : '✓'} {g.title} · {tally(g.rows)} · ≈ {usd(g.usd)}
              </Text>
              {g.stages.map(st => (
                <Text dimColor>
                  {'  '}
                  {st.name} · {tally(st.rows)}
                </Text>
              ))}
            </Box>
          ))}
          {rows
            .filter(r => !folded.has(r.id))
            .map(r => (
              <Box flexDirection="column" key={r.id}>
                <Text color={isStuck(r) ? WARN : MODEL_COLOR[modelKey(r.model)]}>
                  {DONE.has(r.status) ? '✓' : isStuck(r) ? '⚠' : '●'} {MODEL_NAME[modelKey(r.model)]} · {r.description} · {cost(r)} ·{' '}
                  {tok(totalIn(r))} in / {tok(r.output)} out{isStuck(r) ? ' · might be stuck' : ''}
                </Text>
                {talks[r.id]?.say ? <Text dimColor>  “{talks[r.id]?.say}”</Text> : null}
              </Box>
            ))}
        </Box>
      )
    }

    const { Box, Text, Svg, Button, Progress, Input } = $.ui.resolve(e)

    const stat = (label: string, value: string, sub?: string) => (
      <Box flexDirection="column" flexGrow={1} paddingX="md" paddingY="sm" borderStyle="round" borderColor={HAIRLINE}>
        <Text size="caption" dimColor>
          {label}
        </Text>
        <Text size="heading" weight="semibold" tabular>
          {value}
        </Text>
        <Text size="caption" dimColor tabular>
          {sub ?? ' '}
        </Text>
      </Box>
    )

    const toggleOpen = (id: string) => () =>
      update($, prefs, p => ({ ...p, open: { ...p.open, [id]: !p.open[id] } }))

    const bubble = (color: string, text: string, isQuiet: boolean, small: boolean) => {
      const bg = color + (isQuiet ? '14' : '1F')
      const edge = color + (isQuiet ? '40' : '66')
      return (
        <Box flexDirection="column">
          <Box marginLeft="lg">
            <Svg source={tailSvg(bg, edge)} alt="" width={16} height={9} />
          </Box>
          <Box backgroundColor={bg} borderStyle="round" borderColor={edge} paddingX="md" paddingY="sm">
            <Text size={small ? 'footnote' : 'body'}>{text}</Text>
          </Box>
        </Box>
      )
    }

    const details = (r: AgentRow, t: Talk) => {
      const share = r.contextWindow > 0 ? Math.min(1, r.tokenCount / r.contextWindow) : 0
      return (
        <Box flexDirection="column" gap="xs" paddingX="sm" paddingTop="xs">
          {r.contextWindow > 0 ? (
            <Progress
              label="Memory used"
              value={r.tokenCount}
              max={r.contextWindow}
              valueText={`${Math.round(share * 100)}% of ${tok(r.contextWindow)}`}
              color={share > 0.8 ? 'warning' : undefined}
            />
          ) : null}
          <Text size="caption" dimColor tabular>
            Tokens: {tok(r.input)} new in · {tok(r.cacheRead)} from cache · {tok(r.cacheWrite)} saved to cache ·{' '}
            {tok(r.output)} out
          </Text>
          <Text size="caption" dimColor>
            {t.steps} steps{t.files.length ? ` · changed ${t.files.join(', ')}` : ' · no files changed'}
          </Text>
          {t.log.length > 0 ? (
            <Box flexDirection="column" gap="xs" paddingTop="xs">
              <Text size="caption" weight="semibold" dimColor>
                Earlier
              </Text>
              {[...t.log].reverse().map(s => (
                <Text size="caption" dimColor>
                  “{s.text}” · {ago(now - s.at)}
                </Text>
              ))}
            </Box>
          ) : null}
        </Box>
      )
    }

    const card = (r: AgentRow, isMain = false) => {
      const mk = modelKey(r.model)
      const color = MODEL_COLOR[mk]
      const done = DONE.has(r.status)
      const t: Talk = talks[r.id] ?? EMPTY_TALK
      const talking = !!t.say && now - t.sayAt < TALKING_MS
      const mood: Mood =
        r.status === 'failed' || r.status === 'killed'
          ? 'failed'
          : done
            ? 'done'
            : isStuck(r)
              ? 'stuck'
              : talking
                ? 'talking'
              : r.status === 'pending' || r.status === 'idle' || r.status === 'waiting'
                ? 'waiting'
                : 'working'
      const idle = isMain && mood === 'waiting'
      const statusWord = idle
        ? 'Waiting for you'
        : mood === 'failed'
          ? 'Stopped'
          : done
            ? 'Finished'
            : mood === 'stuck'
              ? 'Might be stuck'
              : mood === 'waiting'
              ? 'Waiting'
              : 'Working'
      const said = t.say || (done || isMain ? '' : 'Getting started…')
      const timeText = idle
        ? me.turns > 0
          ? `${me.turns} ${me.turns === 1 ? 'turn' : 'turns'}`
          : ''
        : dur((r.endTime ?? now) - r.startTime)
      const isOpen = !!pref.open[r.id]
      const size = done ? 38 : 54

      return (
        <Box
          key={r.id}
          flexDirection="column"
          padding="md"
          gap="xs"
          borderStyle="round"
          borderColor={done || idle ? HAIRLINE : mood === 'stuck' ? WARN : color + '80'}
        >
          <Box flexDirection="row" alignItems="center" gap="md">
            <Svg
              source={robotSvg(color, mood, isMain ? 0 : hash(r.id), isMain)}
              alt={`${MODEL_NAME[mk]} robot, ${statusWord.toLowerCase()}`}
              width={size}
              height={size}
            />
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              <Text weight="semibold" wrap="truncate-end" dimColor={done}>
                {r.description}
              </Text>
              <Box flexDirection="row" gap="sm" alignItems="center">
                <Text size="caption" weight="bold" color={color}>
                  {MODEL_NAME[mk].toUpperCase()}
                </Text>
                <Text
                  size="caption"
                  color={mood === 'failed' ? 'error' : done ? 'success' : mood === 'stuck' ? 'warning' : undefined}
                  dimColor={mood === 'waiting'}
                >
                  {statusWord}
                </Text>
                <Text size="caption" dimColor tabular>
                  {timeText}
                </Text>
              </Box>
            </Box>
            <Box flexDirection="column" alignItems="flex-end" gap="xs">
              <Text weight="semibold" tabular>
                {cost(r)}
              </Text>
              {done || idle ? (
                <Text size="caption" dimColor tabular>
                  {tok(totalIn(r) + r.output)} tokens
                </Text>
              ) : (
                <Svg source={sparkSvg(r.samples, color)} alt="Recent activity" width={74} height={18} />
              )}
            </Box>
          </Box>

          {said ? bubble(color, said, done || idle || !t.say, done) : null}

          {mood === 'stuck' ? (
            <Text size="caption" color="warning">
              ⚠{' '}
              {stuckNow[r.id]?.why === 'loop'
                ? `Doing the same step over and over (${t.repeats ?? LOOP_REPEATS} times in a row)`
                : `No sign of life for ${dur(now - (stuckNow[r.id]?.since ?? now))}`}
              . You can ask Claude to check on it or stop it.
            </Text>
          ) : null}

          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1} flexShrink={1}>
              <Text size="caption" dimColor wrap="truncate-end">
                {done
                  ? `${t.steps} steps · ${tok(totalIn(r))} in · ${tok(r.output)} out`
                  : t.action
                    ? `↳ ${t.action} · ${ago(now - t.actionAt)}`
                    : `${tok(totalIn(r))} in · ${tok(r.output)} out`}
              </Text>
            </Box>
            <Button key={`open:${r.id}`} plain dimColor onPress={toggleOpen(r.id)}>
              {isOpen ? 'Hide details' : 'Details'}
            </Button>
            {r.workflow ? null : (
              <Button key={`reply:${r.id}`} plain dimColor onPress={toggleOpen(`reply:${r.id}`)}>
                {pref.open[`reply:${r.id}`] ? 'Cancel reply' : 'Reply'}
              </Button>
            )}
          </Box>

          {!r.workflow && pref.open[`reply:${r.id}`] ? (
            <Input
              key={`say:${r.id}`}
              placeholder={isMain ? 'Say something to the main chat…' : `Say something to this agent…`}
              submitLabel="send"
              autoFocus
              onSubmit={async value => {
                await deliver($, r.id, value, true)
                await update($, prefs, p => ({ ...p, open: { ...p.open, [`reply:${r.id}`]: false } }))
              }}
            />
          ) : null}

          {isOpen ? details(r, t) : null}
        </Box>
      )
    }

    const groupCard = (g: Group) => {
      const live = g.working > 0
      const openKey = `group:${g.key}`
      const isOpen = !!pref.open[openKey]
      const color = MODEL_COLOR[modelKey(g.rows[0]?.model ?? '')]
      const mood: Mood = g.stuck > 0 ? 'stuck' : live ? 'working' : g.stopped === g.rows.length ? 'failed' : 'done'
      const start = Math.min(...g.rows.map(r => r.startTime))
      const end = live ? now : Math.max(...g.rows.map(r => r.endTime ?? r.startTime))
      // The freshest thing any working robot of the run said.
      const voice = g.rows
        .filter(r => !DONE.has(r.status) && talks[r.id]?.say)
        .sort((a, b) => (talks[b.id]?.sayAt ?? 0) - (talks[a.id]?.sayAt ?? 0))[0]
      return (
        <Box
          key={openKey}
          flexDirection="column"
          padding="md"
          gap="xs"
          borderStyle="round"
          borderColor={!live ? HAIRLINE : g.stuck > 0 ? WARN : color + '80'}
        >
          <Box flexDirection="row" alignItems="center" gap="md">
            <Svg source={robotSvg(color, mood, hash(g.key))} alt={`Workflow run, ${live ? 'working' : 'finished'}`} width={live ? 54 : 38} height={live ? 54 : 38} />
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              <Text weight="semibold" wrap="truncate-end" dimColor={!live}>
                {g.title}
              </Text>
              <Box flexDirection="row" gap="sm" alignItems="center" flexWrap="wrap">
                <Text size="caption" color={live ? undefined : 'success'}>
                  {live ? `${g.working} working` : 'Finished'}
                </Text>
                {g.stuck > 0 ? (
                  <Text size="caption" color="warning">
                    ⚠ {g.stuck} might be stuck
                  </Text>
                ) : null}
                {g.stopped > 0 ? (
                  <Text size="caption" color="error">
                    {g.stopped} stopped
                  </Text>
                ) : null}
                <Text size="caption" dimColor tabular>
                  {dur(end - start)}
                </Text>
              </Box>
            </Box>
            <Box flexDirection="column" alignItems="flex-end" gap="xs">
              <Text weight="semibold" tabular>
                ≈ {usd(g.usd)}
              </Text>
              <Text size="caption" dimColor tabular>
                {tok(g.rows.reduce((n, r) => n + totalIn(r) + r.output, 0))} tokens
              </Text>
            </Box>
          </Box>

          <Progress label="Finished" value={g.done} max={g.rows.length} valueText={`${g.done} of ${g.rows.length}`} />

          {g.stages.map(st => (
            <Box flexDirection="row" gap="sm">
              <Box flexGrow={1} flexShrink={1}>
                <Text size="caption" wrap="truncate-end">
                  {st.name}
                </Text>
              </Box>
              <Text size="caption" dimColor tabular>
                {tally(st.rows)} · ≈ {usd(st.rows.reduce((n, r) => n + r.usd, 0))}
              </Text>
            </Box>
          ))}

          {voice ? bubble(color, talks[voice.id]?.say ?? '', false, true) : null}

          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1} flexShrink={1}>
              <Text size="caption" dimColor wrap="truncate-end">
                {voice ? `↳ ${voice.description}` : ' '}
              </Text>
            </Box>
            <Button key={openKey} plain dimColor onPress={toggleOpen(openKey)}>
              {isOpen ? 'Hide robots' : `Show all ${g.rows.length} robots`}
            </Button>
          </Box>

          {isOpen ? (
            <Box flexDirection="column" gap="sm">
              {g.rows.map(r => card(r))}
            </Box>
          ) : null}
        </Box>
      )
    }

    const legend = [...byModel.entries()].sort((a, b) => b[1] - a[1])
    const agentShare = sessionUsd > 0 ? Math.round((tot.usd / sessionUsd) * 100) : 0

    return (
      <Box flexDirection="column" gap="md" padding="sm">
        <Box flexDirection="row" alignItems="center" gap="sm">
          <Box flexDirection="column" flexGrow={1}>
            <Text size="title" weight="bold">
              {TITLE}
            </Text>
            <Text size="footnote" dimColor>
              {rows.length === 0
                ? 'Your agents show up here as they start.'
                : `${liveRows.length} working · ${doneRows.length} finished`}
            </Text>
          </Box>
        </Box>

        <Box flexDirection="row" gap="lg" flexWrap="wrap">
          <Button
            key="showMain"
            plain
            onPress={async () => {
              const next = !pref.showMain
              await update($, prefs, p => ({ ...p, showMain: next }))
              await $.store.set('showMain', next)
            }}
          >
            {pref.showMain ? '☑' : '☐'} Show main agent
          </Button>
          <Button
            key="narrate"
            plain
            onPress={async () => {
              const next = !pref.narrate
              await update($, prefs, p => ({ ...p, narrate: next }))
              await $.store.set('narrate', next)
            }}
          >
            {pref.narrate ? '☑' : '☐'} Simple-words summaries
          </Button>
          <Button key="float" plain onPress={() => setFloat($, !pref.float)}>
            {pref.float ? '☑' : '☐'} Floating window (all chats)
          </Button>
        </Box>

        <Box flexDirection="row" gap="sm">
          {stat('This session', usd(sessionUsd), 'everything so far')}
          {stat(
            'Agents',
            usd(tot.usd),
            ratePerMin > 0.0005
              ? `▲ ${usd(ratePerMin)}/min`
              : rows.length
                ? `${agentShare}% of session${rows.some(r => r.workflow) ? ' · part estimated' : ''}`
                : undefined,
          )}
          {stat('Agent tokens', tok(tot.inp + tot.out), rows.length ? `${tok(tot.inp)} in · ${tok(tot.out)} out` : undefined)}
        </Box>

        {legend.length > 0 ? (
          <Box flexDirection="column" gap="xs">
            <Svg
              source={splitBarSvg(legend.map(([k, v]) => ({ color: MODEL_COLOR[k], value: v })))}
              alt="Agent cost split by model"
              width={300}
              height={8}
            />
            <Box flexDirection="row" gap="md" flexWrap="wrap">
              {legend.map(([k, v]) => (
                <Text size="caption" tabular>
                  <Text color={MODEL_COLOR[k]}>● </Text>
                  {MODEL_NAME[k]} {usd(v)}
                </Text>
              ))}
              {narr.calls > 0 ? (
                <Text size="caption" dimColor tabular>
                  Narrator {tok(narr.input + narr.output)} tokens
                </Text>
              ) : null}
            </Box>
          </Box>
        ) : null}

        {rows.length === 0 ? (
          <Box flexDirection="row" alignItems="center" gap="md" padding="md" borderStyle="round" borderColor={HAIRLINE}>
            <Svg source={robotSvg('#94A3B8', 'waiting', 0)} alt="Idle robot" width={48} height={48} />
            <Box flexDirection="column" flexShrink={1}>
              <Text weight="semibold">No subagents yet</Text>
              <Text size="footnote" dimColor>
                When Claude hands work to subagents, each one appears here with its cost and a running commentary.
              </Text>
            </Box>
          </Box>
        ) : null}

        {pref.showMain ? card(mainRow, true) : null}

        {liveGroups.map(g => groupCard(g))}

        {liveSolo.map(r => card(r))}

        {shownDone.length > 0 ? (
          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1}>
              <Text size="caption" weight="semibold" dimColor>
                FINISHED · {shownDone.length}
              </Text>
            </Box>
            <Button
              key="clear"
              plain
              dimColor
              onPress={async () => {
                const gone = new Set(shownDone.map(r => r.id))
                // A cleared workflow agent never comes back from any list, so its cost is kept apart.
                const lost = shownDone.filter(r => r.workflow).reduce((n, r) => n + r.usd, 0)
                if (lost > 0) await update($, session, v => ({ ...v, clearedUsd: (v.clearedUsd ?? 0) + lost }))
                await update($, agents, a => Object.fromEntries(Object.entries(a).filter(([id]) => !gone.has(id))))
                await update($, talk, a => Object.fromEntries(Object.entries(a).filter(([id]) => !gone.has(id))))
              }}
            >
              Clear finished
            </Button>
          </Box>
        ) : null}

        {doneGroups.map(g => groupCard(g))}

        {doneSolo.map(r => card(r))}
      </Box>
    )
  })
}
