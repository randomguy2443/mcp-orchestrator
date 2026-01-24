#!/bin/bash
# MCP Orchestrator Deactivation Script
# Restores original direct MCP connections

set -e

MCP_CONFIG="$HOME/.mcp.json"
MCP_BACKUP="$HOME/.mcp.json.backup"

if [ ! -f "$MCP_BACKUP" ]; then
    echo "ERROR: No backup found at $MCP_BACKUP"
    exit 1
fi

cp "$MCP_BACKUP" "$MCP_CONFIG"
echo "✓ Restored original MCP config from backup"
echo "Claude Code will now use direct MCP connections."
