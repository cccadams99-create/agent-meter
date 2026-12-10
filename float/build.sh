#!/bin/sh
# Builds the floating window app into ~/.claude/agent-meter/AgentMeterFloat.app
# (or into $AGENT_METER_HOME when that is set, so a test build never touches the real folder).
#
#   sh build.sh [version]
#
# Safe to run while the old app is open: the new app is built in a temporary folder and swapped in.
# Prints "built <path>" on success. On failure prints one line and exits non-zero
# (set AGENT_METER_VERBOSE=1 to also see the compiler's full output).

set -u

fail() {
  echo "build failed: $1" >&2
  exit 1
}

HERE=$(cd "$(dirname "$0")" && pwd) || fail "cannot find the float folder"
VERSION=$(printf '%s' "${1:-dev}" | tr -cd 'A-Za-z0-9._-')
[ -n "$VERSION" ] || VERSION=dev

DEST="${AGENT_METER_HOME:-$HOME/.claude/agent-meter}"
APP="$DEST/AgentMeterFloat.app"

[ "$(uname -s)" = "Darwin" ] || fail "the floating window only works on a Mac"
command -v swiftc >/dev/null 2>&1 || fail "the Swift compiler (swiftc) is missing. Install it with: xcode-select --install"
# /usr/bin/swiftc exists on every Mac as a stand-in that only asks to install the real tools.
xcrun --find swiftc >/dev/null 2>&1 || fail "Apple's command line tools are not installed. Install them with: xcode-select --install"
command -v codesign >/dev/null 2>&1 || fail "codesign is missing. Install Apple's command line tools with: xcode-select --install"
ls "$HERE"/*.swift >/dev/null 2>&1 || fail "no Swift files found in $HERE"

mkdir -p "$DEST" || fail "cannot create $DEST"
chmod 700 "$DEST" || fail "cannot set permissions on $DEST"

# One build at a time: chats that ask at the same moment wait their turn, and then find the work done.
LOCK="$DEST/.build.lock"
WAITED=0
until mkdir "$LOCK" 2>/dev/null; do
  # A lock left by a build that died (older than 8 minutes) is cleared.
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +8 2>/dev/null)" ]; then rmdir "$LOCK" 2>/dev/null; continue; fi
  [ "$WAITED" -lt 480 ] || fail "another build has been running for too long"
  sleep 2
  WAITED=$((WAITED + 2))
done
trap 'rmdir "$LOCK" 2>/dev/null' EXIT
if [ "$VERSION" != "dev" ] && [ "$(cat "$APP/Contents/Resources/version" 2>/dev/null)" = "$VERSION" ]; then
  echo "already built $APP"
  exit 0
fi

# Built next to its final place, so the swap at the end is a plain rename.
WORK=$(mktemp -d "$DEST/.build.XXXXXX") || fail "cannot create a temporary folder in $DEST"
trap 'rm -rf "$WORK"; rmdir "$LOCK" 2>/dev/null' EXIT
trap 'exit 1' INT TERM HUP

NEW="$WORK/AgentMeterFloat.app"
mkdir -p "$NEW/Contents/MacOS" "$NEW/Contents/Resources" || fail "cannot create the app folder"

if ! swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos13.0" \
  -module-cache-path "$WORK/module-cache" \
  -o "$NEW/Contents/MacOS/AgentMeterFloat" \
  "$HERE"/*.swift >"$WORK/swiftc.log" 2>&1; then
  [ -n "${AGENT_METER_VERBOSE:-}" ] && cat "$WORK/swiftc.log" >&2
  FIRST=$(grep -m 1 'error' "$WORK/swiftc.log" 2>/dev/null || head -n 1 "$WORK/swiftc.log")
  fail "the Swift compiler stopped: ${FIRST:-no details given}"
fi
if [ -n "${AGENT_METER_VERBOSE:-}" ]; then cat "$WORK/swiftc.log" >&2; fi

cat >"$NEW/Contents/Info.plist" <<EOF || fail "cannot write Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>en</string>
  <key>CFBundleExecutable</key><string>AgentMeterFloat</string>
  <key>CFBundleIdentifier</key><string>com.agentmeter.float</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>Agent Meter</string>
  <key>CFBundleDisplayName</key><string>Agent Meter</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
EOF
printf '%s\n' "$VERSION" >"$NEW/Contents/Resources/version" || fail "cannot write the version file"

codesign -s - --force "$NEW" >"$WORK/codesign.log" 2>&1 || fail "signing the app did not work: $(head -n 1 "$WORK/codesign.log")"

# Swap. An app that is still open keeps running from the copy it already loaded.
if [ -e "$APP" ]; then
  mv "$APP" "$WORK/old.app" || fail "cannot move the old app out of the way"
fi
if ! mv "$NEW" "$APP"; then
  [ -e "$WORK/old.app" ] && mv "$WORK/old.app" "$APP"
  fail "cannot put the new app in place at $APP"
fi

echo "built $APP"
