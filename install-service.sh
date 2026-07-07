#!/usr/bin/env bash
# Installs PrefixRouter as a macOS launchd LaunchAgent: starts at login,
# restarts automatically if it crashes or is killed.
set -e

DIR="$(cd "$(dirname "$(readlink -f "$0" 2>/dev/null || greadlink -f "$0")")" && pwd)"
LABEL="com.prefixrouter.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
NODE_BIN="$(command -v node)"

mkdir -p "$HOME/Library/LaunchAgents"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>--use-env-proxy</string>
    <string>$DIR/cli.js</string>
    <string>serve</string>
  </array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HTTPS_PROXY</key><string>${HTTPS_PROXY:-http://127.0.0.1:10254}</string>
    <key>NODE_NO_WARNINGS</key><string>1</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DIR/prefixrouter.log</string>
  <key>StandardErrorPath</key><string>$DIR/prefixrouter.log</string>
</dict>
</plist>
EOF

launchctl unload "$PLIST" 2>/dev/null || true
launchctl load "$PLIST"

echo "Installed and started $LABEL (logs: $DIR/prefixrouter.log)"
echo "Manage with: launchctl unload/load $PLIST"
echo
echo "Note: launchd does not inherit your shell environment, so ANTHROPIC_API_KEY /"
echo "OPENAI_API_KEY etc. are NOT available to the service unless added to the"
echo "EnvironmentVariables block above. Prefer setting apiKey/apiKeyEnv-with-a-value"
echo "directly in config.json (or re-run this script after exporting the keys you want baked in)."
