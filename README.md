# 🤖 Agent Meter

A live side panel for [Claude Code](https://claude.com/claude-code) that shows every subagent as a
little robot, so you can watch your agents work.

- **Robot avatars, colored by model:** violet for Sonnet, teal for Haiku, amber for Opus. They blink
  and pulse while working, talk while they have something to say, and smile when they finish.
- **Cost and tokens:** total dollars spent, tokens in and out, and a cost split by model, plus each
  agent's own tokens, cost and elapsed time.
- **Speech bubbles:** every ~15 seconds Haiku turns an agent's recent steps into one plain-English
  sentence ("I'm drawing the cherry and lucky-seven pictures for the reels now"), and gives a short
  wrap-up when the agent finishes. The narrator's own token use is shown separately.
- **Status line:** how many agents are working and the total spent.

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
