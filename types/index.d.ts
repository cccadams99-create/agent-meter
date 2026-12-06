export type AgentRow = {
  id: string
  description: string
  model: string
  status: string
  startTime: number
  endTime?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  usd: number
  /** Tokens in its context now, and the window they are a share of. */
  tokenCount: number
  contextWindow: number
  /** Recent tokenCount readings, oldest first: the activity sparkline. */
  samples: number[]
  /** True for an agent a workflow script started: the engine lists none of those, so its row is kept by hand. */
  workflow?: true
  /** When a workflow agent last showed a sign of life. */
  lastSeen?: number
}

export type Said = { text: string; at: number }

/** What an agent is "saying": the bubble, earlier bubbles, and its raw activity. */
export type Talk = {
  say: string
  sayAt: number
  /** True when `say` was written by the narrator; false for the agent's own words. */
  isNarrated: boolean
  isFinal: boolean
  log: Said[]
  action: string
  actionAt: number
  steps: number
  files: string[]
}

export type NarratorUsage = { calls: number; input: number; output: number }
export type Prefs = { narrate: boolean; showMain: boolean; open: Record<string, boolean> }

/** The main conversation: the Claude the person is talking to. */
export type MainRow = {
  model: string
  isWorking: boolean
  turnStart: number
  turnEnd: number
  turns: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tokenCount: number
  contextWindow: number
  samples: number[]
}
export type SessionSpend = { usd: number }

declare module 'claude-code' {
  interface PluginState {
    'agent-meter': {
      agents: Shaped<Record<string, AgentRow>>
      talk: Shaped<Record<string, Talk>>
      narrator: Shaped<NarratorUsage>
      prefs: Shaped<Prefs>
      session: Shaped<SessionSpend>
      main: Shaped<MainRow>
    }
  }
}
