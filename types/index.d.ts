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
  /** The workflow run that started it, and the stage its label names (the part before a colon), if any. */
  run?: string
  stage?: string
  /** What the steps of its turn in progress have added so far, replaced by the turn's own total when it ends. */
  turn?: StepSum
}

/** Tokens and estimated dollars summed over model responses. */
export type StepSum = { input: number; output: number; cacheRead: number; cacheWrite: number; usd: number }

/** Why an agent might be stuck, and since when it has looked that way. */
export type Stuck = { why: 'quiet' | 'loop'; since: number }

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
  /** The latest tool, a fingerprint of its call (empty for a call made to wait), and how many times in a row that same call was made. */
  tool?: string
  sig?: string
  repeats?: number
}

export type NarratorUsage = { calls: number; input: number; output: number }
/** `float`: whether the floating window (all chats, in front of everything) is switched on. */
export type Prefs = { narrate: boolean; showMain: boolean; open: Record<string, boolean>; float?: boolean }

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
  /** The chat's name in the floating window: its first prompt, clipped. */
  label?: string
}
/**
 * `clearedUsd`: what workflow agents removed with Clear finished had cost.
 * `since`: when this chat began (ms), for the floating window's "today" total; 0 when it began before the
 * plugin could tell.
 */
export type SessionSpend = { usd: number; clearedUsd?: number; since?: number }

declare module 'claude-code' {
  interface PluginState {
    'agent-meter': {
      agents: Shaped<Record<string, AgentRow>>
      talk: Shaped<Record<string, Talk>>
      narrator: Shaped<NarratorUsage>
      prefs: Shaped<Prefs>
      session: Shaped<SessionSpend>
      main: Shaped<MainRow>
      stuck: Shaped<Record<string, Stuck>>
    }
  }
}
