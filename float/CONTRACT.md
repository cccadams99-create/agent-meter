# Floating meter: how the plugin and the Mac app talk

The floating window is a small Mac app (`AgentMeterFloat.app`). It cannot see inside Claude Code, and a
plugin cannot draw outside it, so the two share one folder: `~/.claude/agent-meter/` (mode 700).

```
~/.claude/agent-meter/
  float.json                     {"on": true|false}   the on/off switch, written by either side
  AgentMeterFloat.app            the built app (float/build.sh puts it here)
  sessions/<sessionId>.json      one per open chat, written by that chat's plugin
  outbox/<sessionId>/<name>.json one per reply typed in the window, written by the app
  spend.json                     the app's own count of today's spend; the plugin never reads it
```

## sessions/<sessionId>.json (plugin writes, app reads)

Written whole (to `<file>.tmp`, then renamed) when something changed, at most every 2 s, and at least
every 10 s as a heartbeat. The app drops a chat whose `updatedAt` is older than 45 s and may delete the
file once it is older than a day. A reader can meet a missing or half-written file: skip it, read again.

```jsonc
{
  "v": 1,
  "sessionId": "abc",
  "label": "Fix the search page",       // the chat's first prompt, clipped; else its folder's name
  "folder": "FN Stores",                // last part of the session's directory
  "updatedAt": 1765300000000,           // ms since 1970
  "sessionUsd": 4.21,                   // the whole chat, an estimate
  "agentsUsd": 1.30,
  "main": { "model": "Fable", "color": "#EC4899", "status": "working" | "waiting", "say": "...", "usd": 2.91 },
  "agents": [
    {
      "id": "a1",
      "name": "Build the search page",
      "model": "Sonnet", "color": "#8B7CF6",
      "status": "working" | "waiting" | "stuck" | "done" | "stopped",
      "stuckWhy": "quiet" | "loop",      // only with status "stuck"
      "say": "I'm wiring the search box to the results list.",  // may be ""
      "usd": 0.08, "isEstimate": false,  // true: draw the cost with a leading "≈ "
      "startedAt": 1765299990000, "endedAt": 1765300000000,     // endedAt only when done/stopped
      "canReply": true,                  // false for workflow agents: no reply box
      "canStop": true,                   // optional (1.5.0): true while the plugin can stop it; draws a Stop button
      "group": "Big run",                // optional: agents sharing a group fold into one row "Big run · 5 of 8 done"
      "stage": "Review"                  // optional, within a group
    }
  ]
}
```

## outbox/<sessionId>/<name>.json (app writes, plugin reads then deletes)

`<name>` is `<ms since 1970>-<random>`; written to `<name>.tmp` then renamed to `<name>.json`, so the
plugin never reads half a file. The plugin delivers files in name order and removes each one.

```jsonc
{ "v": 1, "to": "main" | "<agent id>", "text": "the reply, 1 to 4000 characters", "at": 1765300000000 }
```

`to: "main"` is typed into that chat as a prompt. An agent id is sent to that agent as a message.

## float.json

`{"on": true}` means the window should be running. The plugin starts the app when it reads `true` and the
app is not running; the app quits itself when it reads `false` (it checks once a second). The app's own
Quit menu item writes `false` first, so the plugin does not start it again.

## Opening a chat (added 1.4.1)

A snapshot may carry `"host": "local_…"`, the Claude desktop app's own id for the chat (absent in a terminal).
Double-clicking a chat's title opens `claude://code/continue?session=<host>`.

## Stopping an agent (added 1.5.0)

Stop in the window writes an ordinary outbox file with one more field, `"do": "stop"`, addressed to the
agent's id. The plugin stops that agent (the engine's own stop where it takes one, and every tool call the
agent still tries is refused) and never passes the text on. A plugin older than 1.5.0 does not know `do`
and sends the text to the agent as a reply, so the text is itself a polite request to stop. A stop for
`main`, a workflow agent or a finished agent is dropped.

## Today's spend (added 1.5.0)

A snapshot may carry `"since"`: when the chat began, ms since 1970, or 0 when the plugin cannot tell.
The app keeps `spend.json` (`day`, per-chat `base`/`last`/`banked`, a 14-day `history`) and shows the
growth of every chat's `sessionUsd` since midnight. A chat first seen with `since` today counts in full;
any other counts only what it adds after the app first sees it. The daily limit and the sound switch are
the app's own settings (the gear in the window, or the robot's menu).
