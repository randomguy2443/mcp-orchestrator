/**
 * MCP Orchestrator - Type Definitions
 * Lazy-loading MCP proxy server for context-efficient tool management
 *
 * Deep review fixes:
 * - DR13: Added LayerType alias for maintainability
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/**
 * Layer classification for server loading behavior:
 * - LAYER_0: Core primitives (always available, built into Claude Code)
 * - LAYER_1: Common tools (loaded quickly, longer cooldown)
 * - LAYER_2: Specialized/heavy (limited concurrency, shorter cooldown)
 * - LAYER_3: One-shot tools (NOT YET IMPLEMENTED - currently behaves like LAYER_2)
 */
export type LayerType = 'LAYER_0' | 'LAYER_1' | 'LAYER_2' | 'LAYER_3';

export interface ServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface LazyLoadConfig {
  enabled: boolean;
  layer: LayerType;
  activationTriggers: string[];
  estimatedTokens: number;
  serverInstructions?: string;
  // ISSUE-3: Removed 'dependencies' field - feature was never implemented
  cooldownSeconds: number;
  maxConcurrentCalls: number;
}

export interface ManagedServer {
  name: string;
  config: ServerConfig;
  lazyLoad: LazyLoadConfig;
}

export interface ToolSummary {
  server: string;
  name: string;
  description: string;
  estimatedTokens: number;
  layer: string;
}

// MCP Content types - H1 fix: preserve all content types
export interface TextContent {
  type: 'text';
  text: string;
}

export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface ResourceContent {
  type: 'resource';
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
}

export type McpContent = TextContent | ImageContent | ResourceContent;

export interface PooledConnection {
  serverName: string;
  client: Client;
  transport: StdioClientTransport;
  connectedAt: Date;
  lastUsedAt: Date;
  toolsCache: ToolInfo[];
  activeCalls: number;
  poisoned: boolean; // Marks connection as invalid (e.g., after timeout)
}

export interface ToolInfo {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

// H1/H2 fix: Updated InvokeResult to preserve MCP content and isError
export interface InvokeResult {
  success: boolean;
  content: McpContent[] | null;
  isError?: boolean;
  error?: string;
  serverName: string;
  toolName: string;
  durationMs: number;
}

// Raw MCP CallToolResult structure
export interface McpCallToolResult {
  content: McpContent[];
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface OrchestratorStatus {
  loadedServers: string[];
  totalTokensEstimated: number;
  connectionPool: {
    serverName: string;
    connectedAt: string;
    lastUsedAt: string;
    activeCalls: number;
    cooldownRemaining?: number;
  }[];
  availableServers: string[];
  config: {
    maxConcurrentLayer2Servers: number;
    contextThresholdPercent: number;
  };
}

export interface OrchestratorConfig {
  globalEnabled: boolean;
  contextThresholdPercent: number;
  maxConcurrentLayer2Servers: number;
  // ISSUE-3: Removed dead config knobs that were never implemented:
  // - toolSearchEnabled: was never checked
  // - cacheSchemas: no caching logic exists
  // - schemaCacheTTLSeconds: no cache expiration logic exists
}

export interface ConfigFile {
  mcpServers: Record<string, {
    command: string;
    args: string[];
    env?: Record<string, string>;
    lazyLoad?: LazyLoadConfig;
  }>;
  lazyLoadConfig?: OrchestratorConfig;
}
