#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/Users/phantienduy/jun-automation"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/com.jun.automation.ui.plist"
LOG_FILE="$APP_DIR/logs/ui-service.log"
NODE_BIN="$(which node)"

if [ -z "$NODE_BIN" ]; then
  echo "[ui:service] Khong tim thay binary node trong PATH."
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
mkdir -p "$PLIST_DIR" "$APP_DIR/logs"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.jun.automation.ui</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>src/index.js</string>
    <string>ui</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$APP_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_FILE</string>
  <key>StandardErrorPath</key>
  <string>$LOG_FILE</string>
</dict>
</plist>
EOF

launchctl unload "$PLIST_PATH" 2>/dev/null || true
launchctl load "$PLIST_PATH"

echo "[ui:service] Da cai dat va khoi chay LaunchAgent: $PLIST_PATH"
echo "[ui:service] Log dich vu: $LOG_FILE"
