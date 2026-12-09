#!/usr/bin/env bash
set -euo pipefail
UNIT=homelab_mcp_tunnel.service
systemctl --user disable --now "$UNIT" || true
rm -f "$HOME/.config/systemd/user/$UNIT"
systemctl --user daemon-reload
