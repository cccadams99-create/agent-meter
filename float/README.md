# Agent Meter floating window

A small Mac app that stays in front of everything and shows every open Claude chat, its agents and what
they cost. Click a row to type a reply to that chat or agent.

It only talks to the plugin through files; `CONTRACT.md` is the fixed description of those files.

## Build

```sh
sh float/build.sh 1.2.3      # the version is optional ("dev" when left out)
```

This needs Apple's command line tools (`xcode-select --install`), nothing else. It puts
`AgentMeterFloat.app` in `~/.claude/agent-meter/` and prints `built <path>`. It is safe to run while the
old window is open.

## Using it

- **Show or hide:** click the robot in the menu bar, or press Control+Option+M anywhere.
- **Shrink:** the up-arrow button turns it into a small bar with just the totals. Click the bar to open it again.
- **Reply:** click the main chat row or an agent row, type, press Enter. Esc cancels.
- **Switch off:** right-click the robot in the menu bar and choose "Quit Agent Meter window".
  The app also quits by itself when `float.json` says `{"on": false}`, and will not start while it says so.

## Try it with sample chats (never touches the real folder)

`AGENT_METER_HOME` replaces `~/.claude/agent-meter` for the build, the app and the sample script.

```sh
export AGENT_METER_HOME=/private/tmp/agent-meter-try
sh float/build.sh
sh float/fixtures/play.sh &                # copies fixtures/sessions in and keeps them "live"
"$AGENT_METER_HOME/AgentMeterFloat.app/Contents/MacOS/AgentMeterFloat" &
```

Replies you type land in `$AGENT_METER_HOME/outbox/<chat>/`. To finish:

```sh
echo '{"on": false}' > "$AGENT_METER_HOME/float.json"   # the app quits within a second or two
kill %1                                                  # stops the sample script
```

Start the app's program directly, as above: `open` does not pass `AGENT_METER_HOME` on.

## Checks without a window

```sh
"$AGENT_METER_HOME/AgentMeterFloat.app/Contents/MacOS/AgentMeterFloat" --self-test float/fixtures
```

Reads the sample files, checks bad files are skipped, groups fold, money is written correctly, and that a
reply is written to a throwaway outbox exactly as the contract says. Exits 0 when all pass, 1 otherwise.

For screenshots, `AGENT_METER_DEBUG` opens the window in a set state and prints its window number:
`pill`, `groups`, `reply:<sessionId>:<to>`, `send:<text>`, `hide` (hides after 3 s), `low` (opens the small
bar from the bottom edge of the screen) (comma-separated). After 2 s it also prints the window's level, whether
it can be seen, and its position.

## Files

- `AgentMeterFloat.swift`: the whole app.
- `build.sh`: builds, signs (ad hoc) and swaps in the app.
- `fixtures/sessions/*.json`: three sample chats. `fixtures/play.sh` keeps them live.
