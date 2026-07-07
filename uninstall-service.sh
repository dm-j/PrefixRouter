#!/usr/bin/env bash
set -e
LABEL="com.prefixrouter.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl unload "$PLIST" 2>/dev/null || true
rm -f "$PLIST"
echo "Removed $LABEL"
