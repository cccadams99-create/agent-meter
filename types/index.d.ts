export type AgentRow = {
  id: string
  description: string
  model: string
  status: string
  label: string
  startTime: number
  endTime?: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  usd: number
}

/** What an agent is "saying": the narrated bubble plus its latest raw action. */
export type Talk = {
  say: string
  sayAt: number
  isFinal: boolean
  action: string
  actionAt: number
}

export type NarratorUsage = { calls: number; input: number; output: number }

declare module 'claude-code' {
  interface PluginState {
    'agent-meter': {
      agents: Shaped<Record<string, AgentRow>>
      talk: Shaped<Record<string, Talk>>
      narrator: Shaped<NarratorUsage>
    }
  }
}
