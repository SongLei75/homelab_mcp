#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST=/opt/homelab_mcp
UNIT_NAME=homelab_mcp.service
UNIT_FILE="$HOME/.config/systemd/user/$UNIT_NAME"
ENV_FILE="$HOME/.config/homelab_mcp/homelab_mcp.env"

[[ -r "$ENV_FILE" ]] || { echo "Missing $ENV_FILE" >&2; exit 1; }
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/homelab_mcp.XXXXXXXX")"
trap 'rm -rf -- "$BUILD_DIR"' EXIT
cp -a "$REPO_ROOT/src" "$REPO_ROOT/package.json" "$REPO_ROOT/package-lock.json" "$REPO_ROOT/tsconfig.json" "$REPO_ROOT/tsconfig.build.json" "$BUILD_DIR/"
(
  cd "$BUILD_DIR"
  npm ci --include=dev --prefer-offline --no-audit --no-fund
  npm run build
  npm prune --omit=dev --prefer-offline --no-audit --no-fund
  node --check dist/index.js
)
mkdir "$BUILD_DIR/runtime"
cp -a "$BUILD_DIR/dist" "$BUILD_DIR/node_modules" "$BUILD_DIR/package.json" "$BUILD_DIR/package-lock.json" "$BUILD_DIR/runtime/"
sudo install -d -m 0755 -o root -g root "$DEST"
sudo rsync -a --delete --chown=root:root "$BUILD_DIR/runtime/" "$DEST/"
mkdir -p "$(dirname "$UNIT_FILE")"
install -m 0644 "$REPO_ROOT/examples/systemd/$UNIT_NAME" "$UNIT_FILE"
systemctl --user daemon-reload
systemctl --user enable "$UNIT_NAME"
if [[ "${HOMELAB_MCP_STAGE_ONLY:-0}" == "1" ]]; then
  echo "Installed $DEST and unit file; service was not restarted."
  exit 0
fi
systemctl --user restart "$UNIT_NAME"
for _ in {1..20}; do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/healthz | grep -q '"name":"homelab_mcp"'; then
    echo "$UNIT_NAME healthy from $DEST"
    exit 0
  fi
  sleep 0.5
done
echo "homelab_mcp health check failed" >&2
exit 1
