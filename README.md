# 🤖 Agent Meter

A live side panel for [Claude Code](https://claude.com/claude-code) that shows every subagent as a
little robot, so you can watch your agents work.

- **Robot avatars, colored by model:** violet for Sonnet, teal for Haiku, amber for Opus. Each agent
  gets its own robot (different heads and antennas). They bob and blink while working, talk while
  they have something to say, and get a green tick when they finish.
- **Cost for the whole session:** what the session has cost so far, how much of that the agents
  spent, the current spend per minute, and a cost split by model. Each agent shows its own cost,
  tokens, elapsed time and a small activity graph.
- **Speech bubbles in simple words:** every ~15 seconds Haiku turns what an agent is doing into one
  short sentence a non-coder can follow ("I'm making the search box show results as you type"),
  and gives a short wrap-up when the agent finishes. Untick **Simple-words summaries** and the
  bubbles show the agent's own words instead, with no extra model calls.
- **Read aloud:** each new bubble is spoken in a British male voice (macOS's "Daniel"). For a much
  more natural voice, download **Jamie (Premium)** or **Daniel (Enhanced)** in System Settings →
  Accessibility → Spoken Content → System Voice → Manage Voices; the panel picks the best one you
  have. Untick **Read aloud** for silence.
- **The main agent too:** the Claude you're talking to gets its own robot (with a gold star), showing
  whether it's working or waiting for you, what it has cost, and a simple summary of what it just told you. Untick
  **Show main agent** to hide it.
- **Details:** open any agent's card to see how full its memory is, a token breakdown, which files
  it changed and what it said earlier.
- **Notifications:** a toast when an agent finishes, and when your agents pass $1, $5, $10 and so on.
- **Status line:** how many agents are working and what they've spent.

The panel opens by itself at the start of each session. If you close it, type `/agent-meter`.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install agent-meter --marketplace cccadams99-create/agent-meter
```

Answer `y` to add the marketplace, then press Enter to install for your user.

From a shell:

```
claude plugin install agent-meter --marketplace cccadams99-create/agent-meter
```

In the Claude desktop app (Code tab), where `/plugin` doesn't run: click **+** next to the prompt
box, then **Plugins**, **Add marketplace** with `cccadams99-create/agent-meter`, then **Add plugin**.

Once installed for your user, it loads in every new Claude Code session, including the desktop
app's Code tab.

## Notes

- The speech bubbles use small Haiku calls, which count toward your Claude usage. They only run
  while subagents are working.
- Costs are the same estimates Claude Code's `/cost` shows, not a bill.

## License

MIT
