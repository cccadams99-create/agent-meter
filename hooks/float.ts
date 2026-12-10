import type { EngineInterface } from 'claude-code'

// The floating window is a small Mac app outside Claude Code. It and the plugin share one folder:
// float/CONTRACT.md says what each side writes there.

export type FloatStatus = 'working' | 'waiting' | 'stuck' | 'done' | 'stopped'
export type FloatAgent = {
  id: string
  name: string
  model: string
  color: string
  status: FloatStatus
  stuckWhy?: 'quiet' | 'loop'
  say: string
  usd: number
  isEstimate: boolean
  startedAt: number
  endedAt?: number
  canReply: boolean
  /** True when the window may ask for this agent to be stopped. */
  canStop: boolean
  group?: string
  stage?: string
}
export type FloatSnapshot = {
  v: 1
  sessionId: string
  label: string
  folder: string
  updatedAt: number
  sessionUsd: number
  agentsUsd: number
  main: { model: string; color: string; status: 'working' | 'waiting'; say: string; usd: number }
  agents: FloatAgent[]
  /** The Claude app's own id for this chat, when it runs inside the app: the window opens the chat by it. */
  host?: string
  /** When the chat began (ms); 0 when that is not known. The window counts a chat begun today in full. */
  since?: number
}
/** `do: 'stop'` asks for the agent in `to` to be stopped; without it the text is a reply. */
export type FloatReply = { to: string; text: string; do?: 'stop' }

const APP = 'AgentMeterFloat'
/** A reply older than this was typed for a moment that has passed: it is thrown away, not sent late. */
const REPLY_MAX_AGE_MS = 2 * 60_000

/** A session id is used in paths and commands: only a plain name will do. */
export const isPlainId = (id: string) => /^[A-Za-z0-9_-]{1,128}$/.test(id)

/** True for a path or command a tool should not touch: the folder replies and the switch live in. */
export const touchesFloat = (text: string) =>
  // The files by their path, or the shared folder named and then either of them (a `cd` there, then a write).
  /agent-meter\/(outbox|float\.json)/.test(text) || /\.claude\/agent-meter(?![\w-])[\s\S]*(outbox|float\.json)/.test(text)

/** True when dotted version `a` is lower than `b`; false when either is not plain numbers (then they just differ). */
export const isOlder = (a: string, b: string): boolean => {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split('.').map(Number) : undefined)
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return a !== b
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d < 0
  }
  return false
}

/** The shared folder: `~/.claude/agent-meter`, or wherever AGENT_METER_HOME says (tests). Empty when neither is known. */
export async function floatHome($: EngineInterface): Promise<string> {
  const set = await $.env.get('AGENT_METER_HOME')
  if (set) return set
  const home = await $.env.get('HOME')
  return home ? `${home}/.claude/agent-meter` : ''
}

/** Whether the window is switched on: `float.json`, which the app's own Quit also writes. */
export async function readSwitch($: EngineInterface, home: string): Promise<boolean> {
  try {
    const v: unknown = JSON.parse(await $.fs.read(`${home}/float.json`))
    return typeof v === 'object' && v !== null && (v as { on?: unknown }).on === true
  } catch {
    return false
  }
}

export async function writeSwitch($: EngineInterface, home: string, isOn: boolean): Promise<void> {
  await $.process.run(['/bin/mkdir', '-p', home])
  await $.process.run(['/bin/chmod', '700', home])
  await $.fs.write(`${home}/float.json`, JSON.stringify({ on: isOn }))
}

/** Makes this chat's folders once, so a write never meets a missing directory. */
export async function prepare($: EngineInterface, home: string, sessionId: string): Promise<void> {
  await $.process.run(['/bin/mkdir', '-p', `${home}/sessions`, `${home}/outbox/${sessionId}`])
  await $.process.run(['/bin/chmod', '700', home])
}

const lastLine = (s: string) => s.trim().split('\n').pop()?.trim() ?? ''

/**
 * Builds the app if this version of the plugin has not built it yet, then starts it (a no-op when it
 * is already running). Answers why not when it could not: no Mac, no Swift compiler, a build error.
 */
export async function ensureApp($: EngineInterface, home: string): Promise<{ ok: true } | { ok: false; why: string }> {
  try {
    const app = `${home}/${APP}.app`
    const manifest: unknown = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`))
    const version = String((manifest as { version?: unknown }).version ?? 'dev')
    let have = ''
    try {
      have = (await $.fs.read(`${app}/Contents/Resources/version`)).trim()
    } catch {
      // not built yet
    }
    // A chat still on an older copy of the plugin never builds its older window over a newer one.
    if (!have || isOlder(have, version)) {
      // build.sh takes turns with any other chat building at the same moment, and skips a build already done.
      const built = await $.process.run(['/bin/sh', `${$.plugin.root}/float/build.sh`, version], { timeoutMs: 600_000 })
      if (built.exitCode !== 0) {
        // No new build, no window at all: an older copy that works is better than none.
        if (!have) return { ok: false, why: lastLine(built.stderr) || lastLine(built.stdout) || 'the build failed' }
      } else if (have && !built.stdout.includes('already built')) {
        // The copy still running is the old program: it is closed, and seen gone, so the new one starts.
        await $.process.run(['/usr/bin/pkill', '-x', APP])
        for (let i = 0; i < 10 && (await isRunning($)); i++) await $.clock.sleep(300)
      }
    }
    const opened = await $.process.run(['/usr/bin/open', '-g', app])
    return opened.exitCode === 0 ? { ok: true } : { ok: false, why: lastLine(opened.stderr) || 'the window did not open' }
  } catch (err) {
    return { ok: false, why: err instanceof Error ? err.message : String(err) }
  }
}

/** The Claude app's id for this chat ("local_…"), or '' in a terminal. Read from the environment the app starts Claude in. */
export async function hostId($: EngineInterface): Promise<string> {
  try {
    const out = (await $.process.run(['/usr/bin/printenv', 'CLAUDE_CODE_HOST_SESSION_ID'])).stdout.trim()
    return /^local_[A-Za-z0-9-]{1,64}$/.test(out) ? out : ''
  } catch {
    return ''
  }
}

/** Whether the window's app is running now. */
export async function isRunning($: EngineInterface): Promise<boolean> {
  try {
    return (await $.process.run(['/usr/bin/pgrep', '-x', APP])).exitCode === 0
  } catch {
    return true // cannot tell: do not start it over and over
  }
}

/** Removes what a chat that is over left behind: its snapshot and any replies nobody will read. */
export async function forget($: EngineInterface, home: string, sessionId: string): Promise<void> {
  if (!home || !isPlainId(sessionId)) return
  try {
    await $.process.run(['/bin/rm', '-rf', `${home}/sessions/${sessionId}.json`, `${home}/sessions/${sessionId}.json.tmp`, `${home}/outbox/${sessionId}`])
  } catch {
    // nothing to remove
  }
}

/** Writes this chat's snapshot whole: to a side file, then moved into place, so the app never reads half of it. */
export async function writeSnapshot($: EngineInterface, home: string, snap: FloatSnapshot): Promise<void> {
  const file = `${home}/sessions/${snap.sessionId}.json`
  await $.fs.write(`${file}.tmp`, JSON.stringify(snap))
  // Moved with the system's own mv: not every Claude Code build gives a plugin a rename.
  await $.process.run(['/bin/mv', '-f', `${file}.tmp`, file])
}

export async function removeSnapshot($: EngineInterface, home: string, sessionId: string): Promise<void> {
  try {
    await $.process.run(['/bin/rm', '-f', `${home}/sessions/${sessionId}.json`])
  } catch {
    // never written, or already gone
  }
}

/** The replies typed in the window for this chat, oldest first; each file is removed as it is taken. */
export async function takeReplies($: EngineInterface, home: string, sessionId: string): Promise<FloatReply[]> {
  const dir = `${home}/outbox/${sessionId}`
  let names: string[]
  try {
    names = (await $.fs.list(dir))
      .filter(f => f.kind === 'file' && f.name.endsWith('.json'))
      .map(f => f.name)
      .sort()
  } catch {
    return []
  }
  const out: FloatReply[] = []
  const now = Date.now()
  for (const name of names.slice(0, 20)) {
    // Claimed first, by a move only one reader can win, so a reply is never sent twice.
    const mine = `${dir}/${name}.${Math.random().toString(36).slice(2, 10)}.taken`
    try {
      if ((await $.process.run(['/bin/mv', `${dir}/${name}`, mine])).exitCode !== 0) continue
    } catch {
      continue
    }
    let reply: FloatReply | undefined
    try {
      const v: unknown = JSON.parse(await $.fs.read(mine))
      const o = (typeof v === 'object' && v !== null ? v : {}) as { to?: unknown; text?: unknown; do?: unknown }
      const text = typeof o.text === 'string' ? o.text.trim().slice(0, 4000) : ''
      // The file's name starts with when it was written.
      const at = Number.parseInt(name, 10)
      const isFresh = Number.isFinite(at) && now - at < REPLY_MAX_AGE_MS && at - now < 60_000
      if (typeof o.to === 'string' && o.to && text && isFresh) reply = { to: o.to, text, ...(o.do === 'stop' ? { do: 'stop' as const } : {}) }
    } catch {
      // not a reply
    }
    try {
      await $.process.run(['/bin/rm', '-f', mine])
    } catch {
      // left behind under a name nobody reads
    }
    if (reply) out.push(reply)
  }
  return out
}
