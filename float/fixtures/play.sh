#!/bin/sh
# Copies the sample chats into $AGENT_METER_HOME/sessions and keeps them "live" until you press Control+C.
# Refuses to run without AGENT_METER_HOME, so it can never write into the real ~/.claude/agent-meter.
#   AGENT_METER_HOME=/private/tmp/agent-meter-try sh play.sh [once]

set -u
[ -n "${AGENT_METER_HOME:-}" ] || { echo "Set AGENT_METER_HOME to a scratch folder first." >&2; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd) || exit 1
OUT="$AGENT_METER_HOME/sessions"
mkdir -p "$OUT" || exit 1
chmod 700 "$AGENT_METER_HOME"

refresh() {
  NOW=$(($(date +%s) * 1000))
  for f in "$HERE"/sessions/*.json; do
    name=$(basename "$f")
    # Same files, with the times moved to "just now" (written whole, then renamed, as the plugin does).
    sed -e "s/\"updatedAt\": *[0-9]*/\"updatedAt\": $NOW/" \
        -e "s/\"since\": *[0-9]*/\"since\": $((NOW - 600000))/" \
        -e "s/\"startedAt\": *[0-9]*/\"startedAt\": $((NOW - 300000))/g" \
        -e "s/\"endedAt\": *[0-9]*/\"endedAt\": $((NOW - 60000))/g" "$f" >"$OUT/$name.tmp" &&
      mv "$OUT/$name.tmp" "$OUT/$name"
  done
}

refresh
[ "${1:-}" = "once" ] && exit 0
echo "Sample chats are live in $OUT. Press Control+C to stop."
while sleep 5; do refresh; done
