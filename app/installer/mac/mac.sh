#!/bin/bash
# SpeakSharp Render for macOS: renders your Studio website's videos on this Mac.
#   curl -fsSL __SITE__/install/mac.sh | bash -s -- <connection code>
# Installs only into your own folders (no sudo, no password). Run it again to repair or update.
# Remove it with:  bash "$HOME/Library/Application Support/SpeakSharp Render/uninstall.sh"
set -euo pipefail

SITE="__SITE__"
CODE="${1:-}"
NODE_VERSION="v22.23.5"
FFMPEG_STATIC="5.2.0"
FFPROBE_STATIC="3.1.0"
APP="$HOME/Library/Application Support/SpeakSharp Render"
LOGS="$HOME/Library/Logs/SpeakSharp Render"
LABEL="com.speaksharp.render"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "This installer is for macOS."
case "$(uname -m)" in
  arm64) NODE_ARCH="arm64" ;;
  x86_64) NODE_ARCH="x64" ;;
  *) die "Unsupported processor: $(uname -m)" ;;
esac
MAJOR="$(sw_vers -productVersion | cut -d. -f1)"
[ "$MAJOR" -ge 12 ] || die "macOS 12 or newer is required (this Mac has $(sw_vers -productVersion))."
case "$CODE" in
  ssc1.*) ;;
  *) die "Paste the connection code after the command. Get it on the website: Render locally > Connect this computer." ;;
esac
for tool in curl tar shasum; do command -v "$tool" >/dev/null 2>&1 || die "$tool was not found on this Mac."; done

mkdir -p "$APP" "$LOGS" "$HOME/Library/LaunchAgents"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# stop a helper that is already installed (an update)
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true

say "Downloading Node.js $NODE_VERSION"
NODE_TGZ="node-$NODE_VERSION-darwin-$NODE_ARCH.tar.gz"
curl -fL --progress-bar -o "$TMP/$NODE_TGZ" "https://nodejs.org/dist/$NODE_VERSION/$NODE_TGZ"
curl -fsSL -o "$TMP/SHASUMS256.txt" "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt"
( cd "$TMP" && grep " $NODE_TGZ\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null ) || die "The Node.js download did not match its published checksum."
rm -rf "$APP/node"
mkdir -p "$APP/node"
tar -xzf "$TMP/$NODE_TGZ" -C "$APP/node" --strip-components=1
NODE="$APP/node/bin/node"
NPM_CLI="$APP/node/lib/node_modules/npm/bin/npm-cli.js"

say "Downloading the SpeakSharp Render helper"
rm -rf "$APP/app"
mkdir -p "$APP/app"
curl -fL --progress-bar "$SITE/install/agent.tgz" | tar -xz -C "$APP/app"
[ -f "$APP/app/agent/launch.mjs" ] || die "The helper download from $SITE was incomplete."

say "Downloading FFmpeg"
mkdir -p "$APP/tools"
( cd "$APP/tools" \
  && { [ -f package.json ] || echo '{"name":"tools","private":true}' > package.json; } \
  && PATH="$APP/node/bin:$PATH" "$NODE" "$NPM_CLI" install --no-audit --no-fund --loglevel=error "ffmpeg-static@$FFMPEG_STATIC" "ffprobe-static@$FFPROBE_STATIC" )
FFMPEG="$("$NODE" -e "console.log(require(process.argv[1]))" "$APP/tools/node_modules/ffmpeg-static")"
FFPROBE="$("$NODE" -e "console.log(require(process.argv[1]).path)" "$APP/tools/node_modules/ffprobe-static")"
chmod +x "$FFMPEG" "$FFPROBE" 2>/dev/null || true
"$FFMPEG" -version >/dev/null 2>&1 || die "The downloaded FFmpeg does not run on this Mac."
"$FFPROBE" -version >/dev/null 2>&1 || die "The downloaded ffprobe does not run on this Mac."

say "Downloading the browser used to draw the frames (about 100 MB)"
PLAYWRIGHT_BROWSERS_PATH="$APP/browsers" "$NODE" "$APP/app/node_modules/playwright-core/cli.js" install chromium-headless-shell

say "Checking that this Mac can render"
if ! PLAYWRIGHT_BROWSERS_PATH="$APP/browsers" FFMPEG_PATH="$FFMPEG" FFPROBE_PATH="$FFPROBE" "$NODE" "$APP/app/agent/agent.mjs" --selftest; then
  die "This Mac cannot render yet (see the FAIL lines above). Nothing was connected and your connection code was not used. Send those lines to your administrator."
fi

say "Connecting this Mac to your Studio"
( umask 077; printf '%s' "$CODE" > "$APP/pairing.txt" )
if ! "$NODE" "$APP/app/agent/setup.mjs" --code-file "$APP/pairing.txt" --config "$APP/config.json"; then
  rm -f "$APP/pairing.txt"
  die "Could not connect. Create a new connection on the website and run the command again with the new code."
fi
rm -f "$APP/pairing.txt"

curl -fsSL "$SITE/install/mac-uninstall.sh" -o "$APP/uninstall.sh"
chmod +x "$APP/uninstall.sh"

say "Starting the helper (it also starts whenever you log in)"
cat > "$APP/run-helper.sh" <<EOF
#!/bin/bash
export PLAYWRIGHT_BROWSERS_PATH="$APP/browsers"
export FFMPEG_PATH="$FFMPEG"
export FFPROBE_PATH="$FFPROBE"
exec "$NODE" "$APP/app/agent/launch.mjs"
EOF
chmod +x "$APP/run-helper.sh"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$APP/run-helper.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>Crashed</key><true/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <!-- Standard, not Background: Background work is limited to the slow efficiency cores on Apple Silicon. Nice 5 keeps the Mac responsive. -->
  <key>ProcessType</key><string>Standard</string>
  <key>Nice</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOGS/helper.out.log</string>
  <key>StandardErrorPath</key><string>$LOGS/helper.err.log</string>
</dict>
</plist>
EOF

launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null || launchctl load -w "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true

say "Done. This Mac should now show as online on your Studio website."
echo "  Log:       $APP/logs/agent.log"
echo "  Remove it: bash \"$APP/uninstall.sh\""
