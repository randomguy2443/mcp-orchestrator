/**
 * MCP Orchestrator - Search Tool
 * Discovers available tools across all managed servers without loading them
 *
 * Deep review fixes:
 * - DR4: Word length filter >= 2 to support common abbreviations (db, ui, js, go, py)
 */

import type { ConnectionPool } from '../pool.js';
import type { ToolSummary, ManagedServer } from '../types.js';
import { matchesTrigger } from '../config.js';

export interface SearchResult {
  tools: ToolSummary[];
  totalMatches: number;
  serversSearched: number;
  loadedServersUsed: string[];
}

export async function searchAvailableTools(
  pool: ConnectionPool,
  query: string
): Promise<SearchResult> {
  const results: ToolSummary[] = [];
  const loadedServersUsed: string[] = [];
  const servers = pool.getAllServers();

  for (const server of servers) {
    // Check if query matches server's activation triggers
    const triggersMatch = matchesTrigger(query, server.lazyLoad.activationTriggers);
    const nameMatch = query.toLowerCase().includes(server.name.toLowerCase()) ||
                      server.name.toLowerCase().includes(query.toLowerCase());

    // If server is already loaded, search its cached tools
    const connection = pool.getConnectionInfo(server.name);
    if (connection) {
      loadedServersUsed.push(server.name);
      for (const tool of connection.toolsCache) {
        if (toolMatchesQuery(tool.name, tool.description || '', query)) {
          results.push({
            server: server.name,
            name: tool.name,
            description: tool.description || 'No description',
            estimatedTokens: estimateToolTokens(tool),
            layer: server.lazyLoad.layer,
          });
        }
      }
    } else if (triggersMatch || nameMatch) {
      // Server not loaded but matches query - add placeholder entry
      results.push({
        server: server.name,
        name: `[${server.name}:*]`,
        description: server.lazyLoad.serverInstructions ||
                     `Server "${server.name}" matches query. Invoke a tool to load and discover available tools.`,
        estimatedTokens: server.lazyLoad.estimatedTokens,
        layer: server.lazyLoad.layer,
      });
    }
  }

  // Sort by relevance (exact matches first, then by layer)
  results.sort((a, b) => {
    // Exact name match priority
    const aExact = a.name.toLowerCase() === query.toLowerCase() ? 0 : 1;
    const bExact = b.name.toLowerCase() === query.toLowerCase() ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;

    // Layer priority (lower layers first)
    const layerOrder = { LAYER_0: 0, LAYER_1: 1, LAYER_2: 2, LAYER_3: 3 };
    const aLayer = layerOrder[a.layer as keyof typeof layerOrder] ?? 4;
    const bLayer = layerOrder[b.layer as keyof typeof layerOrder] ?? 4;
    if (aLayer !== bLayer) return aLayer - bLayer;

    // Token cost (lower first)
    return a.estimatedTokens - b.estimatedTokens;
  });

  return {
    tools: results,
    totalMatches: results.length,
    serversSearched: servers.length,
    loadedServersUsed,
  };
}

/** Cache for memoized token estimates, keyed by inputSchema object reference.
 *  WeakMap allows schemas to be garbage collected when tools are evicted. */
const tokenEstimateCache = new WeakMap<Record<string, unknown>, number>();

function toolMatchesQuery(name: string, description: string, query: string): boolean {
  const lowerQuery = query.toLowerCase();
  const lowerName = name.toLowerCase();
  const lowerDesc = description.toLowerCase();

  // Direct substring match (handles single words and exact phrases)
  if (lowerName.includes(lowerQuery) || lowerDesc.includes(lowerQuery)) {
    return true;
  }

  // Split query into words for partial matching
  // Deep review fix: Changed from > 2 to >= 2 to support common abbreviations (db, ui, js, go, py)
  const queryWords = lowerQuery.split(/\s+/).filter(w => w.length >= 2);

  // Multi-word matching: all query words must be present
  if (queryWords.length >= 1) {
    const combined = `${lowerName} ${lowerDesc}`;
    return queryWords.every(word => combined.includes(word));
  }

  return false;
}

/**
 * Estimates token count for a tool definition.
 * Memoized via WeakMap keyed by inputSchema to avoid repeated JSON.stringify calls.
 */
function estimateToolTokens(tool: { name: string; description?: string; inputSchema: Record<string, unknown> }): number {
  // Check cache first
  const cached = tokenEstimateCache.get(tool.inputSchema);
  if (cached !== undefined) {
    return cached;
  }

  // Rough estimate: name + description + schema serialization
  const nameTokens = Math.ceil(tool.name.length / 4);
  const descTokens = Math.ceil((tool.description?.length || 0) / 4);
  const schemaTokens = Math.ceil(JSON.stringify(tool.inputSchema).length / 4);
  const total = nameTokens + descTokens + schemaTokens + 50; // 50 token overhead

  // Cache the result
  tokenEstimateCache.set(tool.inputSchema, total);
  return total;
}

export function getToolsForServer(pool: ConnectionPool, serverName: string): ToolSummary[] {
  const server = pool.getServer(serverName);
  if (!server) return [];

  const connection = pool.getConnectionInfo(serverName);
  if (!connection) {
    return [{
      server: serverName,
      name: `[${serverName}:*]`,
      description: server.lazyLoad.serverInstructions ||
                   `Server not loaded. Call invoke_tool to load.`,
      estimatedTokens: server.lazyLoad.estimatedTokens,
      layer: server.lazyLoad.layer,
    }];
  }

  return connection.toolsCache.map(tool => ({
    server: serverName,
    name: tool.name,
    description: tool.description || 'No description',
    estimatedTokens: estimateToolTokens(tool),
    layer: server.lazyLoad.layer,
  }));
}
