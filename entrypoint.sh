#!/bin/sh
set -e

echo "┌────────────────────────────────────────┐"
echo "│   opencode-phone production startup    │"
echo "└────────────────────────────────────────┘"

echo "Workspace: ${WORKSPACE_DIR:-/workspace}"
echo "Starting proxy server on port ${PORT:-3000}..."

# opencode run is invoked per-command by the proxy server
# with cwd set to WORKSPACE_DIR — no opencode serve needed
exec node dist/index.js

