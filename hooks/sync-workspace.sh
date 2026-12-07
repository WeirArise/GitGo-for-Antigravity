#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Prefer zero-overhead Rust native accelerator when available (~2ms vs ~50ms Node cold start)
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
EXT=""
case "$OS" in
  mingw*|msys*|cygwin*) OS="win32"; EXT=".exe" ;;
esac
ARCH="$(uname -m)"
case "$ARCH" in
  aarch64) ARCH="arm64" ;;
  x86_64)  ARCH="x64" ;;
esac
NATIVE_BIN="$PLUGIN_DIR/bin/native/gitgo-native-${OS}-${ARCH}${EXT}"
if [ -x "$NATIVE_BIN" ]; then
  exec "$NATIVE_BIN" sync-workspace
fi

# Seamless pure Node.js fallback for platforms without a native binary
NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  printf '{}\n'
  exit 0
fi

exec "$NODE_BIN" "$SCRIPT_DIR/sync-workspace.mjs"
