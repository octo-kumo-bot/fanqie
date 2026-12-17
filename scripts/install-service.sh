#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/fanqie"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/fanqie"
BUN_BIN="${BUN:-$(command -v bun || true)}"
if [ -z "$BUN_BIN" ] || [ ! -x "$BUN_BIN" ]; then
  if [ -x "$HOME/.bun/bin/bun" ]; then
    BUN_BIN="$HOME/.bun/bin/bun"
  else
    echo "bun executable not found; install Bun or set BUN=/path/to/bun" >&2
    exit 1
  fi
fi

mkdir -p "$UNIT_DIR" "$DATA_DIR" "$CONFIG_DIR"
chmod 700 "$DATA_DIR" "$CONFIG_DIR"

sed -e "s|@ROOT@|$ROOT|g" -e "s|@BUN@|$BUN_BIN|g" \
  "$ROOT/deploy/fanqie.service.in" > "$UNIT_DIR/fanqie.service"
chmod 0644 "$UNIT_DIR/fanqie.service"

echo "Installed $UNIT_DIR/fanqie.service"
systemctl --user daemon-reload
systemctl --user enable --now fanqie.service
systemctl --user --no-pager --full status fanqie.service || true
