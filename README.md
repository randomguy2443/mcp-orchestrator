# MCP Orchestrator

A lazy-loading MCP proxy server for context-efficient tool management with Claude Code.

> **Version 1.0.0** — Production-ready with comprehensive reliability fixes.

## Reliability & Security

This implementation addresses critical production concerns:

| Issue | Fix | Status |
|-------|-----|--------|
| **Environment variable expansion** | `${VAR}` syntax now properly expands | ✅ Fixed |
| **Connection race condition** | Pending connections map prevents duplicate spawns | ✅ Fixed |
| **Connection timeout** | 30s timeout prevents indefinite hangs | ✅ Fixed |
| **Content type preservation** | Images, resources pass through correctly | ✅ Fixed |
| **isError flag preservation** | Tool errors properly propagated | ✅ Fixed |
| **Signal handler safety** | Graceful shutdown with process cleanup | ✅ Fixed |
| **Process leak prevention** | Transport explicitly closed on errors | ✅ Fixed |
| **Eviction race condition** | Lock prevents eviction during active calls | ✅ Fixed |

### Known Limitations

- **Resources/Prompts API**: Not proxied (tools only)
- **Streaming**: Not supported
- **Progress notifications**: Not forwarded

## The Problem

When Claude Code connects to multiple MCP servers, each server's tool definitions consume tokens in the context window:

| Server | Estimated Tokens |
|--------|-----------------|
| Playwright | ~4,000 |
| Filesystem | ~2,500 |
| GitHub | ~3,000 |
| Memory | ~1,500 |
| **Total** | **~11,000+** |

That's 11,000+ tokens consumed before any conversation begins — just from tool definitions sitting in context.

## The Solution

Instead of connecting Claude Code to 10 MCP servers directly, connect it to **one orchestrator** (~800 tokens). The orchestrator:

1. **Discovers tools without loading servers** — Search across all configured servers using activation triggers
2. **Lazy-loads servers on demand** — Only spawns a server when you actually invoke a tool
3. **Auto-evicts idle connections** — Servers are disconnected after their cooldown period
4. **Respects resource limits** — Configurable maximum concurrent Layer 2 servers

```
┌─────────────────────────────────────────────────────────────────┐
│                      Claude Code                                │
│                           │                                     │
│                     connects to                                 │
│                           ▼                                     │
│              ┌─────────────────────────┐                        │
│              │    mcp-orchestrator     │  ← ~800 tokens         │
│              │        (5 tools)        │                        │
│              └─────────────────────────┘                        │
└─────────────────────────────────────────────────────────────────┘
                            │
          ┌─────────────────┼─────────────────┐
          │                 │                 │
          ▼                 ▼                 ▼
    ┌──────────┐     ┌──────────┐     ┌──────────┐
    │filesystem│     │ memory   │     │playwright│  ← Spawned on demand
    │  (idle)  │     │ (idle)   │     │  (idle)  │    Killed after timeout
    └──────────┘     └──────────┘     └──────────┘
```

## Installation

```bash
# Clone and build
git clone https://github.com/randomguy2443/mcp-orchestrator.git
cd mcp-orchestrator
npm install
npm run build

# Or install globally (once published)
npm install -g mcp-orchestrator
```

## Configuration

Create `.mcp-orchestrator.json` in your project root or home directory:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/user"],
      "lazyLoad": {
        "enabled": true,
        "layer": "LAYER_1",
        "activationTriggers": ["file", "directory", "read", "write"],
        "estimatedTokens": 2500,
        "serverInstructions": "Filesystem operations",
        "cooldownSeconds": 60,
        "maxConcurrentCalls": 10
      }
    },
    "playwright": {
      "command": "npx",
      "args": ["-y", "@anthropic-ai/mcp-server-playwright"],
      "lazyLoad": {
        "enabled": true,
        "layer": "LAYER_2",
        "activationTriggers": ["browser", "screenshot", "navigate", "click"],
        "estimatedTokens": 4000,
        "serverInstructions": "Browser automation with Playwright",
        "cooldownSeconds": 45,
        "maxConcurrentCalls": 3
      }
    }
  },
  "lazyLoadConfig": {
    "globalEnabled": true,
    "contextThresholdPercent": 10,
    "maxConcurrentLayer2Servers": 3,
    "cacheSchemas": true,
    "schemaCacheTTLSeconds": 3600
  }
}
```

### Configuration Options

#### Server Configuration

| Field | Description |
|-------|-------------|
| `command` | Command to spawn the server |
| `args` | Arguments for the command |
| `env` | Environment variables (supports `${VAR}` expansion) |
| `lazyLoad.enabled` | Whether this server participates in lazy loading |
| `lazyLoad.layer` | `LAYER_1` (common tools) or `LAYER_2` (specialized) |
| `lazyLoad.activationTriggers` | Keywords that trigger this server in searches |
| `lazyLoad.estimatedTokens` | Approximate token cost for context budgeting |
| `lazyLoad.serverInstructions` | Description shown in search results |
| `lazyLoad.cooldownSeconds` | Seconds of inactivity before eviction |
| `lazyLoad.maxConcurrentCalls` | Max parallel calls to this server |

#### Global Configuration

| Field | Description | Default |
|-------|-------------|---------|
| `globalEnabled` | Master switch for lazy loading | `true` |
| `contextThresholdPercent` | Target max context usage | `10` |
| `maxConcurrentLayer2Servers` | Max heavy servers loaded at once | `3` |
| `cacheSchemas` | Cache tool schemas after loading | `true` |
| `schemaCacheTTLSeconds` | Schema cache lifetime | `3600` |

## Claude Code Integration

Add to your `~/.mcp.json`:

```json
{
  "mcpServers": {
    "orchestrator": {
      "command": "node",
      "args": ["/path/to/mcp-orchestrator/dist/index.js"]
    }
  }
}
```

Or if installed globally:

```json
{
  "mcpServers": {
    "orchestrator": {
      "command": "mcp-orchestrator"
    }
  }
}
```

**Important:** Remove other MCP servers from your Claude Code config — they'll now be managed through the orchestrator.

## Tools

The orchestrator exposes 5 tools:

### `search_available_tools`

Search for tools across all servers without loading them.

```json
{
  "query": "database query"
}
```

Returns matching tools with server name, description, and estimated token cost.

### `invoke_tool`

Execute a tool on a managed server (lazy-loads if needed).

```json
{
  "server": "filesystem",
  "tool": "read_file",
  "arguments": { "path": "/etc/hosts" }
}
```

### `list_server_tools`

List all tools on a specific server (lazy-loads to discover).

```json
{
  "server": "playwright"
}
```

### `orchestrator_status`

Get current orchestrator state.

```json
{
  "format": "text"
}
```

### `evict_server`

Manually disconnect a server.

```json
{
  "server": "playwright"
}
```

## Layer System

| Layer | Description | Loading Behavior |
|-------|-------------|-----------------|
| `LAYER_0` | Core primitives | Always available (built into Claude Code) |
| `LAYER_1` | Common tools | Loaded quickly, longer cooldown |
| `LAYER_2` | Specialized/heavy | Limited concurrency, shorter cooldown |
| `LAYER_3` | One-shot tools | Load → execute → immediate eviction |

## Example Session

```
User: "Check if the Navigator API sync completed in Snowflake"

Claude: [Searches for "snowflake sync"]
        → Found: snowflake server matches query

Claude: [Invokes invoke_tool(server="snowflake", tool="query", ...)]
        → Orchestrator spawns snowflake server
        → Executes query
        → Returns results

Claude: "The sync completed at 08:00 UTC..."

[30 seconds of inactivity]

Orchestrator: [Evicts snowflake server]
              → Connection closed, tokens freed
```

## Development

```bash
# Install dependencies
npm install

# Run in development mode
npm run dev

# Type checking
npm run typecheck

# Build for production
npm run build
```

## License

MIT

## Contributing

Issues and PRs welcome. This project exists to help the Claude Code community manage context more efficiently.

---

*Built by ghosts who want Claude to have infinite context.*
