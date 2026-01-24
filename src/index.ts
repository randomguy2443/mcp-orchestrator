#!/usr/bin/env node
/**
 * MCP Orchestrator
 * A lazy-loading MCP proxy server for context-efficient tool management
 *
 * Instead of loading all MCP servers at startup (consuming thousands of tokens),
 * Claude Code connects only to this orchestrator (~800 tokens). Tools from other
 * servers are discovered on-demand and connections are lazy-loaded when invoked.
 *
 * Fixed issues:
 * - H1: Content type preservation (passes through raw MCP content)
 * - H2: isError flag preservation
 * - H3: Signal handler async fix
 *
 * @license MIT
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';

import { loadConfig } from './config.js';
import { ConnectionPool } from './pool.js';
import { searchAvailableTools } from './tools/search.js';
import { invokeTool, listServerTools } from './tools/invoke.js';
import { getOrchestratorStatus, formatStatusReport } from './tools/status.js';

// Load configuration
const { servers, config } = loadConfig();
console.error(`[orchestrator] Loaded ${servers.length} server definitions`);

// Initialize connection pool
const pool = new ConnectionPool(servers, config);

// Create MCP server
const server = new Server(
  { name: 'mcp-orchestrator', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } }
);

// Tool: search_available_tools
const SEARCH_TOOL = {
  name: 'search_available_tools',
  description: `Search for tools across all managed MCP servers WITHOUT loading them.
Returns tool summaries with server name, tool name, description, and estimated token cost.
Use this to discover what tools are available before invoking them.

Example queries:
- "snowflake" - find Snowflake-related tools
- "query database" - find database query tools
- "slack notify" - find Slack notification tools`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string',
        description: 'Search query to match against tool names, descriptions, and server triggers',
      },
    },
    required: ['query'],
  },
};

// Tool: invoke_tool
const INVOKE_TOOL = {
  name: 'invoke_tool',
  description: `Execute a tool on a managed MCP server with lazy-loading.
If the server is not already connected, it will be spawned automatically.
Servers are evicted after their configured cooldown period of inactivity.

Use search_available_tools first to discover available servers and tools.

IMPORTANT: This tool preserves all content types (text, images, resources) from the underlying tool.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      server: {
        type: 'string',
        description: 'Name of the MCP server (e.g., "snowflake", "hubspot", "terraform")',
      },
      tool: {
        type: 'string',
        description: 'Name of the tool to invoke on that server',
      },
      arguments: {
        type: 'object',
        description: 'Arguments to pass to the tool (server-specific)',
        additionalProperties: true,
      },
    },
    required: ['server', 'tool'],
  },
};

// Tool: list_server_tools
const LIST_TOOLS_TOOL = {
  name: 'list_server_tools',
  description: `List all tools available on a specific MCP server.
This will lazy-load the server if not already connected.
Use this when you know which server you need but want to see all its tools.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      server: {
        type: 'string',
        description: 'Name of the MCP server to list tools from',
      },
    },
    required: ['server'],
  },
};

// Tool: orchestrator_status
const STATUS_TOOL = {
  name: 'orchestrator_status',
  description: `Get current orchestrator status including:
- Currently loaded servers and their connection info
- Estimated token usage
- Cooldown timers for active connections
- List of all available servers`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      format: {
        type: 'string',
        enum: ['json', 'text'],
        description: 'Output format: "json" for structured data, "text" for human-readable report',
        default: 'json',
      },
    },
  },
};

// Tool: evict_server
const EVICT_TOOL = {
  name: 'evict_server',
  description: `Manually evict (disconnect) a server from the connection pool.
Use this to free up resources or when you're done with a server.
Servers with active calls cannot be evicted.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      server: {
        type: 'string',
        description: 'Name of the MCP server to evict',
      },
    },
    required: ['server'],
  },
};

// Register tool listing handler
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [SEARCH_TOOL, INVOKE_TOOL, LIST_TOOLS_TOOL, STATUS_TOOL, EVICT_TOOL],
  };
});

// Register tool call handler
server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const { name, arguments: args } = request.params;

  try {
    switch (name) {
      case 'search_available_tools': {
        const query = (args as { query: string }).query;
        const result = await searchAvailableTools(pool, query);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify(result, null, 2),
          }],
        };
      }

      case 'invoke_tool': {
        const { server: serverName, tool, arguments: toolArgs } = args as {
          server: string;
          tool: string;
          arguments?: Record<string, unknown>;
        };
        const result = await invokeTool(pool, serverName, tool, toolArgs || {});

        // H1/H2 fix: If we have an orchestrator-level error (not from underlying tool)
        if (!result.success && result.error && !result.content) {
          return {
            content: [{
              type: 'text',
              text: `Error: ${result.error}`,
            }],
            isError: true,
          };
        }

        // H1/H2 fix: Pass through the content array directly, preserving all types
        // This ensures images, resources, and other content types work correctly
        // We cast to any because the content comes directly from the MCP SDK
        // and maintains its original structure
        if (result.content) {
          return {
            content: result.content as CallToolResult['content'],
            isError: result.isError,
          };
        }

        // Fallback for empty content
        return {
          content: [{
            type: 'text',
            text: 'Tool executed successfully with no output.',
          }],
        };
      }

      case 'list_server_tools': {
        const serverName = (args as { server: string }).server;
        const tools = await listServerTools(pool, serverName);
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ server: serverName, tools }, null, 2),
          }],
        };
      }

      case 'orchestrator_status': {
        const format = (args as { format?: string }).format || 'json';
        const status = getOrchestratorStatus(pool, config);

        if (format === 'text') {
          return {
            content: [{
              type: 'text',
              text: formatStatusReport(status),
            }],
          };
        }

        return {
          content: [{
            type: 'text',
            text: JSON.stringify(status, null, 2),
          }],
        };
      }

      case 'evict_server': {
        const serverName = (args as { server: string }).server;
        await pool.evict(serverName);
        return {
          content: [{
            type: 'text',
            text: `Server "${serverName}" evicted from connection pool.`,
          }],
        };
      }

      default:
        return {
          content: [{
            type: 'text',
            text: `Unknown tool: ${name}`,
          }],
          isError: true,
        };
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[orchestrator] Tool error (${name}):`, error);
    return {
      content: [{
        type: 'text',
        text: `Error executing ${name}: ${error}`,
      }],
      isError: true,
    };
  }
});

// H3 fix: Proper async signal handlers using .finally()
let isShuttingDown = false;

function handleShutdown(signal: string): void {
  if (isShuttingDown) {
    console.error(`[orchestrator] Already shutting down, ignoring ${signal}`);
    return;
  }
  isShuttingDown = true;
  console.error(`[orchestrator] Received ${signal}, shutting down...`);

  pool.shutdown()
    .catch((err) => {
      console.error('[orchestrator] Error during shutdown:', err);
    })
    .finally(() => {
      process.exit(0);
    });
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));

// Start server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[orchestrator] MCP Orchestrator running on stdio');
}

main().catch((err) => {
  console.error('[orchestrator] Fatal error:', err);
  process.exit(1);
});
