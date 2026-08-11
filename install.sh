#!/usr/bin/env bash
# Idempotent installer for opencode-remote-control-and-notifications.
#
# What it does:
#   1. Creates config.env from the example if missing
#   2. Generates a private ntfy topic (~/.config/opencode/ntfy-topic) if missing
#   3. Symlinks plugins/ntfy-notify.js into ~/.config/opencode/plugins/
#   4. Registers the plugin in ~/.config/opencode/opencode.json (with backup)
#   5. Installs qrencode (for QR codes) if brew is available
#   6. Verifies opencode + tailscale are usable
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OC_CONFIG_DIR="$HOME/.config/opencode"
PLUGIN_SRC="$REPO_DIR/plugins/ntfy-notify.js"
PLUGIN_DST="$OC_CONFIG_DIR/plugins/ntfy-notify.js"
TOPIC_FILE="$OC_CONFIG_DIR/ntfy-topic"
OC_JSON="$OC_CONFIG_DIR/opencode.json"

ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }

echo "installing opencode-remote-control-and-notifications"

# 1. config.env
if [ ! -f "$REPO_DIR/config.env" ]; then
  cp "$REPO_DIR/config.env.example" "$REPO_DIR/config.env"
  ok "created config.env from example"
else
  ok "config.env exists"
fi

# 2. ntfy topic
mkdir -p "$OC_CONFIG_DIR"
if [ ! -f "$TOPIC_FILE" ]; then
  TOPIC="opencode-$(whoami)-$(openssl rand -hex 6)"
  printf '%s\n' "$TOPIC" > "$TOPIC_FILE"
  chmod 600 "$TOPIC_FILE"
  ok "generated ntfy topic: $TOPIC"
  warn "subscribe to it in the ntfy app on your phone (server: ntfy.sh)"
  warn "the topic name is effectively a password — do not share or commit it"
else
  ok "ntfy topic exists: $(cat "$TOPIC_FILE")"
fi

# 3. plugin symlink
mkdir -p "$OC_CONFIG_DIR/plugins"
if [ -L "$PLUGIN_DST" ] && [ "$(readlink "$PLUGIN_DST")" = "$PLUGIN_SRC" ]; then
  ok "plugin symlink up to date"
else
  [ -e "$PLUGIN_DST" ] && mv "$PLUGIN_DST" "$PLUGIN_DST.pre-install.bak"
  ln -s "$PLUGIN_SRC" "$PLUGIN_DST"
  ok "symlinked plugin -> $PLUGIN_DST"
fi

# 4. register plugin in opencode.json
if [ -f "$OC_JSON" ]; then
  python3 - "$OC_JSON" <<'EOF'
import json, shutil, sys
path = sys.argv[1]
entry = "./plugins/ntfy-notify.js"
with open(path) as f:
    cfg = json.load(f)
plugins = cfg.setdefault("plugin", [])
if entry not in plugins:
    shutil.copy(path, path + ".bak-ntfy-install")
    plugins.append(entry)
    with open(path, "w") as f:
        json.dump(cfg, f, indent=2)
        f.write("\n")
    print("  \033[32m✓\033[0m registered plugin in opencode.json (backup written)")
else:
    print("  \033[32m✓\033[0m plugin already registered in opencode.json")
EOF
else
  cat > "$OC_JSON" <<'EOF'
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["./plugins/ntfy-notify.js"]
}
EOF
  ok "created opencode.json with plugin registration"
fi

# 5. qrencode
if command -v qrencode >/dev/null 2>&1; then
  ok "qrencode installed"
elif command -v brew >/dev/null 2>&1; then
  brew install qrencode >/dev/null 2>&1 && ok "installed qrencode" || warn "could not install qrencode (QR codes disabled)"
else
  warn "qrencode not available and no brew — QR codes disabled"
fi

# 6. sanity checks
command -v opencode >/dev/null 2>&1 && ok "opencode: $(opencode --version)" || warn "opencode not found on PATH"
if command -v tailscale >/dev/null 2>&1; then
  TS_IP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
  [ -n "$TS_IP" ] && ok "tailscale up: $TS_IP" || warn "tailscale installed but not connected"
else
  warn "tailscale CLI not found — install: brew install --cask tailscale"
fi

echo
echo "done. add the CLI to your PATH:"
echo "  echo 'export PATH=\"$REPO_DIR/bin:\$PATH\"' >> ~/.zshrc"
echo
echo "then:"
echo "  oc-remote --help                       # list all commands"
echo "  oc-remote web                         # start the web server"
echo "  oc-remote link <project-dir>           # phone bookmark + QR"
echo "  oc-remote notify-test                  # verify push notifications"
echo "  oc-remote topic [--url|--qr]           # reveal your ntfy topic"
