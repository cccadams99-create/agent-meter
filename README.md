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
- **The main agent too:** the Claude you're talking to gets its own robot (with a gold star), showing
  whether it's working or waiting for you, what it has cost, and a simple summary of what it just told you. Untick
  **Show main agent** to hide it.
- **Details:** open any agent's card to see how full its memory is, a token breakdown, which files
  it changed and what it said earlier.
- **Big runs in one card:** when a workflow starts four or more agents, they fold into one card with a
  progress bar and a count per stage ("Review · 5 of 8 done"). Press **Show all robots** to see each one.
- **Workflow agents are priced:** each one shows an estimated cost (marked ≈), worked out from the tokens
  it used at list prices, live as it works.
- **Stuck detector:** a robot looks worried, its card turns amber and you get a toast when an agent has
  shown no sign of life for 4 minutes while it isn't waiting on a step or on your OK, or makes the same
  exact step four times in a row.
- **Reply to an agent:** press **Reply** on any card, type, press Enter. It goes to that agent, or to the
  main chat as a prompt of yours. (Workflow agents run to the end by themselves, so they take no replies.)
- **Floating window (Mac):** tick **Floating window (all chats)**, or type `/agent-float`, and a small
  window opens in front of everything, on every desktop, showing the agents of every open Claude chat
  with their costs. Click a row there to reply. Double-click a chat's title to jump to that chat in the
  Claude desktop app. The card of a chat lights up, with a short sound, when it is your turn, when an
  agent finishes, or when one looks stuck. The header shows what all your chats have cost today; the gear
  sets a daily limit (the figure turns amber near it and red past it) and switches the sounds off. The
  red Stop on an agent's row, pressed twice, stops that agent. Control+Option+M or the robot in the menu bar shows and
  hides it; untick the box, type `/agent-float` again, or choose Quit from the robot's menu to switch it
  off. The first switch-on builds the window on your Mac (about a minute; needs Apple's command line
  tools, `xcode-select --install`).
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
- Costs marked ≈ (workflow agents) are the meter's own estimate from token counts at list prices, so they
  can be a little off, and are no bill either.

## License

MIT
