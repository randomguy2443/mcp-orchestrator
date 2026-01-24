/**
 * MCP Orchestrator - Invoke Tool
 * Executes tools on managed servers with lazy-loading
 *
 * Fixed issues:
 * - H1: Content type preservation (passes through raw MCP content)
 * - H2: isError flag preservation
 *
 * Deep review fixes:
 * - DR3: Validate rawResult structure before accessing properties
 * - DR9: Handle empty toolsCache in error message
 * - DR10: Don't log full command in error messages (security)
 */

import type { ConnectionPool } from '../pool.js';
import type { InvokeResult, McpCallToolResult, McpContent } from '../types.js';

export async function invokeTool(
  pool: ConnectionPool,
  serverName: string,
  toolName: string,
  params: Record<string, unknown>
): Promise<InvokeResult> {
  const startTime = Date.now();

  // Validate server exists
  const server = pool.getServer(serverName);
  if (!server) {
    return {
      success: false,
      content: null,
      error: `Unknown server: ${serverName}. Available servers: ${pool.getAllServers().map(s => s.name).join(', ')}`,
      serverName,
      toolName,
      durationMs: Date.now() - startTime,
    };
  }

  // Check if server is enabled
  if (!server.lazyLoad.enabled) {
    return {
      success: false,
      content: null,
      error: `Server "${serverName}" is disabled in configuration`,
      serverName,
      toolName,
      durationMs: Date.now() - startTime,
    };
  }

  try {
    // This will lazy-load the server if not already connected
    const rawResult = await pool.callTool(serverName, toolName, params);

    // Deep review fix: Validate rawResult structure before accessing properties
    if (rawResult === null || rawResult === undefined) {
      return {
        success: false,
        content: null,
        isError: true,
        error: `Tool call returned empty result from server "${serverName}"`,
        serverName,
        toolName,
        durationMs: Date.now() - startTime,
      };
    }

    // H1/H2 fix: Preserve the raw MCP result structure
    const mcpResult = rawResult as McpCallToolResult;

    // Validate content is an array
    if (!Array.isArray(mcpResult.content)) {
      return {
        success: false,
        content: null,
        isError: true,
        error: `Invalid response structure from server "${serverName}": content is not an array`,
        serverName,
        toolName,
        durationMs: Date.now() - startTime,
      };
    }

    return {
      success: !mcpResult.isError,
      content: mcpResult.content as McpContent[],
      isError: mcpResult.isError,
      serverName,
      toolName,
      durationMs: Date.now() - startTime,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);

    // Provide helpful error messages
    let errorMessage = error;
    if (error.includes('ENOENT') || error.includes('spawn')) {
      // DR10 fix: Don't log full command/args (may contain sensitive paths or args)
      errorMessage = `Failed to start server "${serverName}". Check that the command "${server.config.command}" is installed and accessible. Error: ${error}`;
    } else if (error.includes('Unknown tool')) {
      // Try to help by listing available tools
      const connection = pool.getConnectionInfo(serverName);
      if (connection) {
        // DR9 fix: Handle empty toolsCache gracefully
        if (connection.toolsCache.length === 0) {
          errorMessage = `Tool "${toolName}" not found on server "${serverName}". Server has no tools available.`;
        } else {
          const availableTools = connection.toolsCache.map(t => t.name).join(', ');
          errorMessage = `Tool "${toolName}" not found on server "${serverName}". Available tools: ${availableTools}`;
        }
      }
    }

    return {
      success: false,
      content: null,
      isError: true,
      error: errorMessage,
      serverName,
      toolName,
      durationMs: Date.now() - startTime,
    };
  }
}

export async function listServerTools(
  pool: ConnectionPool,
  serverName: string
): Promise<{ name: string; description: string }[]> {
  const server = pool.getServer(serverName);
  if (!server) {
    throw new Error(`Unknown server: ${serverName}`);
  }

  // This will lazy-load the server to get its tools
  const connection = await pool.getConnection(serverName);

  return connection.toolsCache.map(t => ({
    name: t.name,
    description: t.description || 'No description',
  }));
}
