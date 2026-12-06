import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRow, MainRow, NarratorUsage, Prefs, Said, SessionSpend, Talk } from '../types'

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

type Mood = 'working' | 'talking' | 'done' | 'failed' | 'waiting'

/** A small stable number from an agent id, so each robot keeps its own look. */
function hash(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return h
}

function robotSvg(color: string, mood: Mood, variant: number, isBoss = false): string {
  const visor = '#0F172A'
  const glow = mood === 'failed' ? '#F87171' : mood === 'waiting' ? '#CBD5E1' : '#7CF7E4'
  const bulb =
    mood === 'failed' ? '#F87171' : mood === 'done' ? '#22C55E' : mood === 'waiting' ? '#94A3B8' : '#FDE047'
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
          : `<rect x="28" y="36" width="8" height="2" rx="1" fill="${glow}" opacity="0.8"/>`
  const badge =
    mood === 'done'
      ? `<circle cx="52" cy="52" r="9" fill="#22C55E" stroke="#0F172A" stroke-width="2"/><path d="M47.5 52 l3 3 l6 -6.5" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`
      : mood === 'failed'
        ? `<circle cx="52" cy="52" r="9" fill="#EF4444" stroke="#0F172A" stroke-width="2"/><path d="M48.5 48.5 l7 7 M55.5 48.5 l-7 7" stroke="#fff" stroke-width="2.4" stroke-linecap="round"/>`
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
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'agent-meter', description: 'Open the live agent meter pane' })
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
          r => r.workflow && !DONE.has(r.status) && now - (r.lastSeen ?? r.startTime) > WORKFLOW_SILENT_MS,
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
            if (Math.abs(cur.usd - total) >= 0.00005) await update($, session, (): SessionSpend => ({ usd: total }))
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
          anyLive && first && now - first.t >= 10_000 ? ((spent - first.usd) / (now - first.t)) * 60_000 : 0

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
        $.ui.status(live > 0 ? (spent > 0 ? `🤖 ${live} working · ${usd(spent)}` : `🤖 ${live} working`) : all.length ? `🤖 agents ${usd(spent)}` : undefined)
      })()
    })
    stopTimer = () => timer.cancel()

    return next(e)
  })

  on('command.run', { command: 'agent-meter' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    return { text: 'Agent Meter opened.' }
  })

  // Every tool call a subagent makes becomes its latest "action".
  on('tool.call', async ($, e, next) => {
    const id = e.agentId
    if (id) {
      const input = e as unknown as Record<string, unknown>
      const action = describeCall(input)
      dirty.set(id, [...(dirty.get(id) ?? []), action].slice(-12))
      const tool = String(input.tool ?? '')
      const file = tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' ? base(input.file_path) : ''
      const now = Date.now()
      await update($, talk, prev => {
        const cur = prev[id] ?? EMPTY_TALK
        const files = file && !cur.files.includes(file) ? [...cur.files, file].slice(-12) : cur.files
        return { ...prev, [id]: { ...cur, action, actionAt: now, steps: cur.steps + 1, files } }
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
    return next(e)
  })

  // The main conversation's turns: when it is working, what each turn used, and what it said last.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const now = Date.now()
      await update($, main, m => ({ ...m, isWorking: true, turnStart: now, samples: [] }))
    } else {
      const id = e.agentId
      if ((await read($, agents))[id]?.workflow) {
        await update($, agents, old => {
          const r = old[id]
          return r && r.workflow ? { ...old, [id]: { ...r, status: 'running', endTime: undefined, lastSeen: Date.now() } } : old
        })
      }
    }
    return next(e)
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
          const input = row.input + (u?.input_tokens ?? 0)
          const output = row.output + (u?.output_tokens ?? 0)
          const cacheRead = row.cacheRead + (u?.cache_read_input_tokens ?? 0)
          const cacheWrite = row.cacheWrite + (u?.cache_creation_input_tokens ?? 0)
          return {
            ...old,
            [id]: { ...row, status, endTime: now, model: u?.model ?? row.model, input, output, cacheRead, cacheWrite },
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
            usd: 0,
            tokenCount: 0,
            contextWindow: 0,
            samples: old[id]?.samples ?? [],
            workflow: true as const,
            lastSeen: now,
          },
        }))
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
    const now = Date.now()

    const tot = rows.reduce((t, r) => ({ usd: t.usd + r.usd, inp: t.inp + totalIn(r), out: t.out + r.output }), {
      usd: 0,
      inp: 0,
      out: 0,
    })
    const liveRows = rows.filter(r => !DONE.has(r.status))
    const doneRows = rows.filter(r => DONE.has(r.status))
    const byModel = new Map<ModelKey, number>()
    for (const r of rows) if (!r.workflow) byModel.set(modelKey(r.model), (byModel.get(modelKey(r.model)) ?? 0) + r.usd)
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
          {rows.map(r => (
            <Box flexDirection="column" key={r.id}>
              <Text color={MODEL_COLOR[modelKey(r.model)]}>
                {DONE.has(r.status) ? '✓' : '●'} {MODEL_NAME[modelKey(r.model)]} · {r.description} · {r.workflow ? 'workflow' : usd(r.usd)} ·{' '}
                {tok(totalIn(r))} in / {tok(r.output)} out
              </Text>
              {talks[r.id]?.say ? <Text dimColor>  “{talks[r.id]?.say}”</Text> : null}
            </Box>
          ))}
        </Box>
      )
    }

    const { Box, Text, Svg, Button, Progress } = $.ui.resolve(e)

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
          borderColor={done || idle ? HAIRLINE : color + '80'}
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
                  color={mood === 'failed' ? 'error' : done ? 'success' : undefined}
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
                {r.workflow ? 'workflow' : usd(r.usd)}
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
          </Box>

          {isOpen ? details(r, t) : null}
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
        </Box>

        <Box flexDirection="row" gap="sm">
          {stat('This session', usd(sessionUsd), 'everything so far')}
          {stat(
            'Agents',
            usd(tot.usd),
            ratePerMin > 0.0005 ? `▲ ${usd(ratePerMin)}/min` : rows.some(r => r.workflow) ? 'workflow agents not priced' : rows.length ? `${agentShare}% of session` : undefined,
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

        {liveRows.map(r => card(r))}

        {doneRows.length > 0 ? (
          <Box flexDirection="row" alignItems="center" gap="sm">
            <Box flexGrow={1}>
              <Text size="caption" weight="semibold" dimColor>
                FINISHED · {doneRows.length}
              </Text>
            </Box>
            <Button
              key="clear"
              plain
              dimColor
              onPress={async () => {
                const gone = new Set(doneRows.map(r => r.id))
                await update($, agents, a => Object.fromEntries(Object.entries(a).filter(([id]) => !gone.has(id))))
                await update($, talk, a => Object.fromEntries(Object.entries(a).filter(([id]) => !gone.has(id))))
              }}
            >
              Clear finished
            </Button>
          </Box>
        ) : null}

        {doneRows.map(r => card(r))}
      </Box>
    )
  })
}
