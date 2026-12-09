#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${GITGO_REPO:-https://github.com/WeirArise/GitGo-for-Antigravity.git}"
PLUGIN_DIR="${GITGO_PLUGIN_DIR:-$HOME/.gemini/config/plugins/git-control}"
RELEASE_BASE="${GITGO_RELEASE_BASE:-https://github.com/WeirArise/GitGo-for-Antigravity/releases/latest/download}"

echo "==> Installing GitGo for Antigravity into: $PLUGIN_DIR"

if ! command -v git >/dev/null 2>&1; then
  echo "Error: git is required." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Error: Node.js (>= 18) and npm are required." >&2
  exit 1
fi

mkdir -p "$(dirname "$PLUGIN_DIR")"
if [ -d "$PLUGIN_DIR/.git" ]; then
  echo "==> Updating existing installation..."
  git -C "$PLUGIN_DIR" pull --ff-only
elif [ -d "$PLUGIN_DIR" ]; then
  echo "Warning: $PLUGIN_DIR exists and is not a git repo; syncing files in place..."
  TMP_CLONE="$(mktemp -d)"
  trap 'rm -rf "$TMP_CLONE"' EXIT
  git clone --depth 1 "$REPO_URL" "$TMP_CLONE"
  # Root-anchored excludes: never strip nested dist/ or node_modules/ subpaths recursively
  rsync -a --exclude '/.git' --exclude '/node_modules' --exclude '/.data' "$TMP_CLONE/" "$PLUGIN_DIR/"
else
  git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
fi

cd "$PLUGIN_DIR"
chmod +x bin/git-control-server hooks/sync-workspace.sh tools/build-native.mjs tools/test-parity.mjs tools/sync-plugin.mjs 2>/dev/null || true

if [ -f "panel/graph.html" ]; then
  echo "==> Installing runtime dependencies..."
  npm install --omit=dev --no-audit --no-fund
else
  echo "==> Installing dependencies and building UI bundle..."
  npm install --no-audit --no-fund
  npm run build
fi

# Verify MCP runtime dependencies and real JSON-RPC initialize handshake
if [ ! -f "$PLUGIN_DIR/node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js" ]; then
  echo "Error: @modelcontextprotocol/sdk runtime files are missing after npm install." >&2
  exit 1
fi
if [ -f "$PLUGIN_DIR/tools/sync-plugin.mjs" ]; then
  echo "==> Verifying MCP server handshake..."
  node "$PLUGIN_DIR/tools/sync-plugin.mjs" --check-only --target="$PLUGIN_DIR"
fi

if command -v agy >/dev/null 2>&1; then
  agy plugin validate "$PLUGIN_DIR" || true
  agy plugin enable git-control || true
fi

# Optional Rust native accelerator (falls back seamlessly to pure Node.js if unavailable)
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  aarch64) ARCH="arm64" ;;
  x86_64)  ARCH="x64" ;;
esac
NATIVE_NAME="gitgo-native-${OS}-${ARCH}"
NATIVE_PATH="$PLUGIN_DIR/bin/native/$NATIVE_NAME"

if command -v cargo >/dev/null 2>&1; then
  echo "==> Rust toolchain detected — building zero-dependency native accelerator..."
  npm run build:native || true
elif command -v curl >/dev/null 2>&1; then
  echo "==> Checking for prebuilt native accelerator ($NATIVE_NAME)..."
  mkdir -p "$PLUGIN_DIR/bin/native"
  if curl -fsSL "$RELEASE_BASE/$NATIVE_NAME" -o "$NATIVE_PATH.tmp" 2>/dev/null; then
    chmod +x "$NATIVE_PATH.tmp"
    mv "$NATIVE_PATH.tmp" "$NATIVE_PATH"
    echo "==> Installed prebuilt native accelerator: $NATIVE_PATH"
  else
    rm -f "$NATIVE_PATH.tmp"
    echo "==> No prebuilt binary found for $NATIVE_NAME — using pure Node.js mode (zero setup needed)."
  fi
fi

echo ""
echo "GitGo for Antigravity installed successfully!"
echo "Open Antigravity (no restart needed):"
echo "  1. Side pane '+' menu -> Git 管理"
echo "  2. Left sidebar -> Git 管理 (full-page view)"
echo "  3. Or ask in chat: 打开 Git 管理"
