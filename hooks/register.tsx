import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { AgentRow, NarratorUsage, Talk } from '../types'

const PANE = 'agent-meter'
const TITLE = 'Agent Meter'

const agents = atom({ plugin: 'agent-meter', key: 'agents' } as const, {}, { shape: 'agents-2' })
const talk = atom({ plugin: 'agent-meter', key: 'talk' } as const, {}, { shape: 'talk-1' })
const narrator = atom(
  { plugin: 'agent-meter', key: 'narrator' } as const,
  { calls: 0, input: 0, output: 0 },
  { shape: 'narrator-1' },
)

const DONE = new Set(['completed', 'failed', 'killed'])
const NARRATE_EVERY_MS = 15_000
const TALKING_MS = 6_000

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

const tok = (n: number) =>
  n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n)
const usd = (n: number) => '$' + (n === 0 ? '0.00' : n < 0.01 ? n.toFixed(4) : n.toFixed(2))
const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
}
const ago = (ms: number) => (ms < 5000 ? 'just now' : dur(ms) + ' ago')
const base = (p: unknown) => (typeof p === 'string' ? p.split('/').pop() || p : '')
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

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
      return `Searching the web`
    default:
      return tool.startsWith('mcp__') ? `Using ${tool.split('__').pop()}` : `Using ${tool}`
  }
}

// ---------- robot avatar ----------

type Mood = 'working' | 'talking' | 'done' | 'failed' | 'waiting'

function robotSvg(color: string, mood: Mood): string {
  const visor = '#0F172A'
  const glow = mood === 'failed' ? '#F87171' : '#7CF7E4'
  const bulb = mood === 'failed' ? '#F87171' : mood === 'done' ? '#22C55E' : mood === 'waiting' ? '#94A3B8' : '#FDE047'
  const pulse =
    mood === 'working' || mood === 'talking'
      ? `<animate attributeName="opacity" values="1;0.25;1" dur="1.1s" repeatCount="indefinite"/>`
      : ''
  const blink = `<animate attributeName="ry" values="3.4;3.4;0.4;3.4" keyTimes="0;0.92;0.96;1" dur="3.8s" repeatCount="indefinite"/>`
  let eyes: string
  if (mood === 'done') {
    eyes = `<path d="M22 31 q4 -5 8 0 M34 31 q4 -5 8 0" stroke="${glow}" stroke-width="2.6" fill="none" stroke-linecap="round"/>`
  } else if (mood === 'failed') {
    eyes = `<path d="M23 26 l6 6 M29 26 l-6 6 M35 26 l6 6 M41 26 l-6 6" stroke="${glow}" stroke-width="2.4" stroke-linecap="round"/>`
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
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
<line x1="32" y1="7" x2="32" y2="15" stroke="${color}" stroke-width="3" stroke-linecap="round"/>
<circle cx="32" cy="6" r="4" fill="${bulb}">${pulse}</circle>
<rect x="6" y="25" width="7" height="14" rx="3" fill="${color}" opacity="0.75"/>
<rect x="51" y="25" width="7" height="14" rx="3" fill="${color}" opacity="0.75"/>
<rect x="11" y="14" width="42" height="36" rx="11" fill="${color}"/>
<rect x="16" y="20" width="32" height="22" rx="7" fill="${visor}"/>
${eyes}${mouth}
<rect x="22" y="51" width="20" height="9" rx="4" fill="${color}" opacity="0.6"/>
</svg>`
}

function splitBarSvg(parts: { color: string; value: number }[]): string {
  const total = parts.reduce((n, p) => n + p.value, 0) || 1
  let x = 0
  const rects = parts
    .filter(p => p.value > 0)
    .map(p => {
      const w = (p.value / total) * 300
      const r = `<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="8" fill="${p.color}"/>`
      x += w
      return r
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 8" width="300" height="8" preserveAspectRatio="none">
<clipPath id="c"><rect width="300" height="8" rx="4"/></clipPath>
<g clip-path="url(#c)"><rect width="300" height="8" fill="#94A3B8" opacity="0.2"/>${rects}</g></svg>`
}

const TAIL = (fill: string, stroke: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9" width="16" height="9"><path d="M2 9 L9 0 L14 9 Z" fill="${fill}" stroke="${stroke}" stroke-width="1"/><rect x="0" y="8" width="16" height="2" fill="${fill}"/></svg>`

// ---------- module ----------

export const register: Register = on => {
  let stopTimer: (() => void) | undefined
  // Narration bookkeeping lives here: it may start over on a reload.
  const dirty = new Map<string, string[]>() // agentId -> recent actions not yet narrated
  const lastNarrated = new Map<string, number>()
  const inFlight = new Set<string>()

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'agent-meter', description: 'Open the live agent meter pane' })
    void $.ui.open({ id: PANE, title: TITLE })

    const say = async (id: string, text: string, isFinal: boolean) => {
      const now = Date.now()
      await update($, talk, prev => ({
        ...prev,
        [id]: {
          action: prev[id]?.action ?? '',
          actionAt: prev[id]?.actionAt ?? now,
          say: text,
          sayAt: now,
          isFinal,
        },
      }))
    }

    const narrate = async (id: string, prompt: string, isFinal: boolean) => {
      inFlight.add(id)
      try {
        const r = await $.model.complete({
          model: 'haiku',
          effort: 'low',
          maxTokens: 120,
          timeoutMs: 12_000,
          system:
            'You narrate for a busy person who is watching AI coding agents work. ' +
            'Speak AS the agent, first person, warm and plain, like a coworker giving a quick update. ' +
            'No file paths, no code, no jargon unless unavoidable. Reply with the sentence(s) only, no quotes.',
          prompt,
        })
        if (r.isAnswered && r.text.trim()) {
          await update($, narrator, n => ({
            calls: n.calls + 1,
            input: n.input + r.usage.input_tokens + r.usage.cache_read_input_tokens + r.usage.cache_creation_input_tokens,
            output: n.output + r.usage.output_tokens,
          }))
          await say(id, clip(r.text.trim().replace(/^"|"$/g, ''), 220), isFinal)
        }
      } finally {
        inFlight.delete(id)
        lastNarrated.set(id, Date.now())
      }
    }

    stopTimer?.()
    const timer = $.clock.every(1500, () => {
      void (async () => {
        const list = await $.agent.list()
        const now = Date.now()
        if (list.length > 0) {
          await update($, agents, prev => {
            const out: Record<string, AgentRow> = { ...prev }
            for (const a of list) {
              const u = a.usage ?? []
              out[a.id] = {
                id: a.id,
                description: a.description,
                model: a.model ?? prev[a.id]?.model ?? '',
                status: a.status,
                label: clip((a.label || a.description).split('\n')[0] ?? '', 140),
                startTime: a.startTime,
                endTime: DONE.has(a.status) ? (prev[a.id]?.endTime ?? now) : undefined,
                input: u.reduce((n, x) => n + x.input_tokens, 0),
                output: u.reduce((n, x) => n + x.output_tokens, 0),
                cacheRead: u.reduce((n, x) => n + x.cache_read_input_tokens, 0),
                cacheWrite: u.reduce((n, x) => n + x.cache_creation_input_tokens, 0),
                usd: a.cost?.usd ?? prev[a.id]?.usd ?? 0,
              }
            }
            return out
          })
        }

        // Narrate agents with fresh activity, at most every NARRATE_EVERY_MS each, two at a time.
        const rows = await read($, agents)
        for (const [id, actions] of dirty) {
          if (inFlight.size >= 2) break
          const row = rows[id]
          if (!row || DONE.has(row.status) || inFlight.has(id) || actions.length === 0) continue
          if (now - (lastNarrated.get(id) ?? 0) < NARRATE_EVERY_MS) continue
          dirty.set(id, [])
          void narrate(
            id,
            `Your task: ${row.description}\n` +
              (row.label && row.label !== row.description ? `Your own latest note: ${row.label}\n` : '') +
              `What you just did, oldest first:\n- ${actions.slice(-8).join('\n- ')}\n\n` +
              'In ONE short sentence (max 20 words), tell the person what you are working on right now and why.',
            false,
          )
        }

        const all = Object.values(rows)
        const live = all.filter(r => !DONE.has(r.status)).length
        const spent = all.reduce((n, r) => n + r.usd, 0)
        $.ui.status(all.length ? `🤖 ${live} working · ${usd(spent)}` : undefined)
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
      const action = describeCall(e as unknown as Record<string, unknown>)
      const list = dirty.get(id) ?? []
      dirty.set(id, [...list, action].slice(-12))
      const now = Date.now()
      await update($, talk, prev => ({
        ...prev,
        [id]: {
          say: prev[id]?.say ?? '',
          sayAt: prev[id]?.sayAt ?? 0,
          isFinal: false,
          action,
          actionAt: now,
        },
      }))
    }
    return next(e)
  })

  // When an agent hands in its report, turn it into a plain-English wrap-up.
  on('agent.report', async ($, e, next) => {
    const r = await next(e)
    const text = e.text.trim()
    if (text) {
      const prompt =
        `You just finished (status: ${e.status}). Your final report was:\n"""\n${clip(text, 4000)}\n"""\n\n` +
        'In 1-2 short sentences (max 35 words), tell the person what you got done and anything they should know.'
      void (async () => {
        try {
          const res = await $.model.complete({
            model: 'haiku',
            effort: 'low',
            maxTokens: 140,
            timeoutMs: 15_000,
            system:
              'You narrate for a busy person watching AI coding agents. Speak AS the agent, first person, warm and plain. No file paths or code. Reply with the sentence(s) only.',
            prompt,
          })
          if (res.isAnswered && res.text.trim()) {
            await update($, narrator, n => ({
              calls: n.calls + 1,
              input: n.input + res.usage.input_tokens + res.usage.cache_read_input_tokens + res.usage.cache_creation_input_tokens,
              output: n.output + res.usage.output_tokens,
            }))
            const now = Date.now()
            await update($, talk, prev => ({
              ...prev,
              [e.agentId]: {
                action: prev[e.agentId]?.action ?? '',
                actionAt: prev[e.agentId]?.actionAt ?? now,
                say: clip(res.text.trim(), 260),
                sayAt: now,
                isFinal: true,
              },
            }))
          }
        } catch {
          // narration is best-effort
        }
      })()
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
    const now = Date.now()

    const tot = rows.reduce(
      (t, r) => ({ usd: t.usd + r.usd, inp: t.inp + r.input + r.cacheRead + r.cacheWrite, out: t.out + r.output }),
      { usd: 0, inp: 0, out: 0 },
    )
    const live = rows.filter(r => !DONE.has(r.status)).length
    const byModel = new Map<ModelKey, number>()
    for (const r of rows) byModel.set(modelKey(r.model), (byModel.get(modelKey(r.model)) ?? 0) + r.usd)

    // ----- terminal / other surfaces: a compact text version -----
    if (e.surface !== 'desktop') {
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box flexDirection="column">
          <Text bold>
            {TITLE} · {usd(tot.usd)} · {live} working
          </Text>
          {rows.length === 0 && <Text dimColor>No agents yet.</Text>}
          {rows.map(r => (
            <Box flexDirection="column" key={r.id}>
              <Text color={MODEL_COLOR[modelKey(r.model)]}>
                {DONE.has(r.status) ? '✓' : '●'} {MODEL_NAME[modelKey(r.model)]} · {r.description} · {usd(r.usd)}
              </Text>
              {talks[r.id]?.say ? <Text dimColor>  “{talks[r.id]?.say}”</Text> : null}
            </Box>
          ))}
        </Box>
      )
    }

    const { Box, Text, Svg } = $.ui.resolve(e)

    const stat = (label: string, value: string, sub?: string) => (
      <Box flexDirection="column" flexGrow={1} padding="sm" borderStyle="round" borderColor="#94A3B833">
        <Text size="caption" dimColor>
          {label}
        </Text>
        <Text size="heading" weight="semibold" tabular>
          {value}
        </Text>
        {sub ? (
          <Text size="caption" dimColor tabular>
            {sub}
          </Text>
        ) : null}
      </Box>
    )

    const card = (r: AgentRow) => {
      const mk = modelKey(r.model)
      const color = MODEL_COLOR[mk]
      const done = DONE.has(r.status)
      const t: Talk | undefined = talks[r.id]
      const talking = !!t?.say && now - t.sayAt < TALKING_MS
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
      const statusWord =
        mood === 'failed' ? 'Stopped' : done ? 'Finished' : mood === 'waiting' ? 'Waiting' : 'Working'
      const said = t?.say || (done ? '' : `On it — ${r.description.toLowerCase()}.`)
      const bubbleBg = color + '1F'
      const bubbleBorder = color + '66'

      return (
        <Box
          key={r.id}
          flexDirection="column"
          padding="md"
          gap="xs"
          borderStyle="round"
          borderColor={done ? '#94A3B833' : color + '80'}
        >
          <Box flexDirection="row" alignItems="center" gap="md">
            <Svg source={robotSvg(color, mood)} alt={`${MODEL_NAME[mk]} robot, ${statusWord}`} width={done ? 40 : 52} height={done ? 40 : 52} />
            <Box flexDirection="column" flexGrow={1} flexShrink={1}>
              <Text weight="semibold" wrap="truncate-end" dimColor={done}>
                {r.description}
              </Text>
              <Box flexDirection="row" gap="sm" alignItems="center">
                <Text size="caption" weight="bold" color={color}>
                  {MODEL_NAME[mk].toUpperCase()}
                </Text>
                <Text size="caption" color={mood === 'failed' ? 'error' : done ? 'success' : undefined} dimColor={mood === 'waiting'}>
                  {statusWord}
                </Text>
                <Text size="caption" dimColor tabular>
                  {dur((r.endTime ?? now) - r.startTime)}
                </Text>
              </Box>
            </Box>
            <Box flexDirection="column" alignItems="flex-end">
              <Text weight="semibold" tabular>
                {usd(r.usd)}
              </Text>
              <Text size="caption" dimColor tabular>
                {tok(r.input + r.cacheRead + r.cacheWrite)} in · {tok(r.output)} out
              </Text>
            </Box>
          </Box>

          {said ? (
            <Box flexDirection="column" marginLeft={done ? 'sm' : 'md'}>
              <Box marginLeft="sm">
                <Svg source={TAIL(bubbleBg, bubbleBorder)} alt="" width={16} height={9} />
              </Box>
              <Box backgroundColor={bubbleBg} borderStyle="round" borderColor={bubbleBorder} paddingX="md" paddingY="sm">
                <Text size={done ? 'footnote' : 'body'} italic={!t?.say}>
                  {said}
                </Text>
              </Box>
            </Box>
          ) : null}

          {!done && t?.action ? (
            <Text size="caption" dimColor wrap="truncate-end">
              ↳ {t.action} · {ago(now - t.actionAt)}
            </Text>
          ) : null}
        </Box>
      )
    }

    const legend = [...byModel.entries()].sort((a, b) => b[1] - a[1])

    return (
      <Box flexDirection="column" gap="md" padding="sm">
        <Box flexDirection="column" gap="xs">
          <Text size="title" weight="bold">
            {TITLE}
          </Text>
          <Text size="footnote" dimColor>
            {rows.length === 0
              ? 'Your agents will show up here as they start.'
              : `${live} working · ${rows.length - live} finished`}
          </Text>
        </Box>

        <Box flexDirection="row" gap="sm">
          {stat('Spent', usd(tot.usd), narr.calls ? `+ narrator ${tok(narr.input + narr.output)} tok` : undefined)}
          {stat('Tokens in', tok(tot.inp))}
          {stat('Tokens out', tok(tot.out))}
        </Box>

        {legend.length > 0 ? (
          <Box flexDirection="column" gap="xs">
            <Svg
              source={splitBarSvg(legend.map(([k, v]) => ({ color: MODEL_COLOR[k], value: v })))}
              alt="Cost split by model"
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
            </Box>
          </Box>
        ) : null}

        {rows.length === 0 ? (
          <Box flexDirection="row" alignItems="center" gap="md" padding="md" borderStyle="round" borderColor="#94A3B833">
            <Svg source={robotSvg('#94A3B8', 'waiting')} alt="Idle robot" width={44} height={44} />
            <Text dimColor>No agents running yet.</Text>
          </Box>
        ) : null}

        {rows.map(card)}
      </Box>
    )
  })
}
