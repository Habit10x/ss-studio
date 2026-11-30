#!/bin/bash
# Removes SpeakSharp Render from this Mac: stops the helper, tells the website to forget this computer, deletes its files.
set -u
APP="$HOME/Library/Application Support/SpeakSharp Render"
LOGS="$HOME/Library/Logs/SpeakSharp Render"
LABEL="com.speaksharp.render"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || launchctl unload "$PLIST" >/dev/null 2>&1 || true
pkill -f "$APP/node/bin/node" >/dev/null 2>&1 || true

if [ -f "$APP/config.json" ] && [ -x "$APP/node/bin/node" ]; then
  "$APP/node/bin/node" "$APP/app/agent/agent.mjs" --disconnect --config "$APP/config.json" \
    || echo "(Could not tell the website; use Revoke next to this computer there.)"
fi

rm -f "$PLIST"
rm -rf "$LOGS"
cd "$HOME" || exit 1
rm -rf "$APP"
echo "SpeakSharp Render has been removed from this Mac."
