#!/bin/bash
# MCP Orchestrator Activation Script
# Switches Claude Code from direct MCP connections to orchestrated lazy-loading

set -e

echo "═══════════════════════════════════════════════════════════════"
echo "           MCP ORCHESTRATOR ACTIVATION"
echo "═══════════════════════════════════════════════════════════════"
echo

# Paths
MCP_CONFIG="$HOME/.mcp.json"
MCP_BACKUP="$HOME/.mcp.json.backup"
ORCHESTRATOR_CONFIG="$HOME/.mcp.orchestrated.json"
LAZY_LOAD_CONFIG="$HOME/.mcp-orchestrator.json"

# Check prerequisites
if [ ! -f "$LAZY_LOAD_CONFIG" ]; then
    echo "ERROR: Missing $LAZY_LOAD_CONFIG"
    echo "Run: npx tsx scripts/migrate-mcp-config.ts"
    exit 1
fi

if [ ! -f "$(dirname "$0")/../dist/index.js" ]; then
    echo "ERROR: Orchestrator not built. Run: npm run build"
    exit 1
fi

# Backup current config if not already backed up
if [ -f "$MCP_CONFIG" ] && [ ! -f "$MCP_BACKUP" ]; then
    cp "$MCP_CONFIG" "$MCP_BACKUP"
    echo "✓ Backed up $MCP_CONFIG to $MCP_BACKUP"
fi

# Create orchestrator config if not exists
if [ ! -f "$ORCHESTRATOR_CONFIG" ]; then
    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
    cat > "$ORCHESTRATOR_CONFIG" << EOF
{
  "mcpServers": {
    "orchestrator": {
      "command": "node",
      "args": ["$SCRIPT_DIR/../dist/index.js"]
    }
  }
}
EOF
    echo "✓ Created $ORCHESTRATOR_CONFIG"
fi

# Activate
cp "$ORCHESTRATOR_CONFIG" "$MCP_CONFIG"
echo "✓ Activated orchestrator mode"
echo
echo "Claude Code will now use lazy-loading MCP orchestration."
echo "Your original config is saved at: $MCP_BACKUP"
echo
echo "To deactivate:"
echo "  cp ~/.mcp.json.backup ~/.mcp.json"
echo
echo "═══════════════════════════════════════════════════════════════"
