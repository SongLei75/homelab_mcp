#!/usr/bin/env bash
set -euo pipefail

UNIT_NAME=homelab_mcp_tunnel.service
UNIT_DIR="$HOME/.config/systemd/user"
[[ -r "$HOME/.config/homelab_mcp/openai-tunnel.env" ]]
[[ -r "$HOME/.config/tunnel-client/homelab-http.yaml" ]]
[[ -r "$HOME/.config/homelab_mcp/homelab_mcp.env" ]]
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/$UNIT_NAME" <<UNIT
[Unit]
Description=Homelab MCP secure tunnel
After=network-online.target homelab_mcp.service
Wants=network-online.target homelab_mcp.service

[Service]
Type=simple
WorkingDirectory=%h
EnvironmentFile=%h/.config/homelab_mcp/openai-tunnel.env
EnvironmentFile=%h/.config/homelab_mcp/homelab_mcp.env
ExecStart=%h/.local/bin/tunnel-client run --profile homelab-http --health.listen-addr 127.0.0.1:18080 --health.url-file /tmp/homelab-openai-tunnel-health.url --log.file /tmp/homelab-openai-tunnel.log
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now "$UNIT_NAME"
for _ in {1..20}; do
  if curl -fsS --max-time 2 http://127.0.0.1:18080/ >/dev/null; then
    echo "$UNIT_NAME healthy"
    exit 0
  fi
  sleep 0.5
done
systemctl --user is-active --quiet "$UNIT_NAME"
