/**
 * MCP Orchestrator - Status Tool
 * Reports orchestrator state and resource usage
 *
 * Deep review fixes:
 * - DR14: Truncate long server names in status table to prevent layout breakage
 */

import type { ConnectionPool } from '../pool.js';
import type { OrchestratorStatus, OrchestratorConfig } from '../types.js';

/**
 * DR14 fix: Truncate string to maxLen with ellipsis if too long
 */
function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  if (maxLen <= 3) return str.substring(0, maxLen);
  return str.substring(0, maxLen - 2) + '..';
}

export function getOrchestratorStatus(
  pool: ConnectionPool,
  config: OrchestratorConfig
): OrchestratorStatus {
  const loadedServers = pool.getLoadedServers();
  const allServers = pool.getAllServers();

  // Calculate estimated token usage
  let totalTokensEstimated = 0;
  const connectionPool: OrchestratorStatus['connectionPool'] = [];

  for (const serverName of loadedServers) {
    const server = pool.getServer(serverName);
    const connection = pool.getConnectionInfo(serverName);

    if (server && connection) {
      totalTokensEstimated += server.lazyLoad.estimatedTokens;
      connectionPool.push({
        serverName,
        connectedAt: connection.connectedAt.toISOString(),
        lastUsedAt: connection.lastUsedAt.toISOString(),
        activeCalls: connection.activeCalls,
        cooldownRemaining: pool.getCooldownRemaining(serverName),
      });
    }
  }

  // Sort by last used (most recent first)
  connectionPool.sort((a, b) =>
    new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime()
  );

  return {
    loadedServers,
    totalTokensEstimated,
    connectionPool,
    availableServers: allServers.map(s => s.name),
    config: {
      maxConcurrentLayer2Servers: config.maxConcurrentLayer2Servers,
      contextThresholdPercent: config.contextThresholdPercent,
    },
  };
}

export function formatStatusReport(status: OrchestratorStatus): string {
  const lines: string[] = [
    '═══════════════════════════════════════════════════════════════',
    '                MCP ORCHESTRATOR STATUS',
    '═══════════════════════════════════════════════════════════════',
    '',
    `Loaded Servers: ${status.loadedServers.length}/${status.availableServers.length}`,
    `Estimated Token Usage: ${status.totalTokensEstimated.toLocaleString()} tokens`,
    '',
  ];

  if (status.connectionPool.length > 0) {
    lines.push('Active Connections:');
    lines.push('┌─────────────────┬─────────────────────┬─────────────┬──────────┐');
    lines.push('│ Server          │ Last Used           │ Active      │ Cooldown │');
    lines.push('├─────────────────┼─────────────────────┼─────────────┼──────────┤');

    for (const conn of status.connectionPool) {
      const lastUsed = new Date(conn.lastUsedAt).toLocaleTimeString();
      const cooldown = conn.cooldownRemaining !== undefined
        ? `${conn.cooldownRemaining}s`
        : '-';
      // DR14 fix: Truncate server names that exceed column width
      const displayName = truncate(conn.serverName, 15);
      lines.push(
        `│ ${displayName.padEnd(15)} │ ${lastUsed.padEnd(19)} │ ${String(conn.activeCalls).padEnd(11)} │ ${cooldown.padEnd(8)} │`
      );
    }
    lines.push('└─────────────────┴─────────────────────┴─────────────┴──────────┘');
  } else {
    lines.push('No active connections.');
  }

  lines.push('');
  lines.push('Available Servers:');
  for (const server of status.availableServers) {
    const loaded = status.loadedServers.includes(server) ? '●' : '○';
    lines.push(`  ${loaded} ${server}`);
  }

  lines.push('');
  lines.push('═══════════════════════════════════════════════════════════════');

  return lines.join('\n');
}
