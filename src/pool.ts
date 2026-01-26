/**
 * MCP Orchestrator - Connection Pool
 * Manages lazy-loaded MCP server connections with TTL eviction
 *
 * Fixed issues:
 * - C1: Environment variable expansion
 * - C2: Connection race condition (pendingConnections)
 * - C3: Connection timeout
 * - H4: Process leak on close error
 * - H6: Eviction during active call race (evictionLocks)
 * - ISSUE-1: Timeout semantics - poison and force-evict on timeout to prevent state corruption
 * - ISSUE-2: Eviction lock race - refcount locks to support concurrent calls
 *
 * Deep review fixes:
 * - DR1: Shutdown waits for pending connections before closing
 * - DR2: Layer 2 limit logs warning when eviction fails (all busy)
 * - DR5: Re-check lastUsedAt freshness in evict() to prevent timer/use race
 * - DR6: Enforce maxConcurrentCalls limit in callTool()
 * - DR7: Validate cooldownSeconds in resetEvictionTimer
 * - DR8: Added JSDoc to timeout constants
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { PooledConnection, ManagedServer, ToolInfo, OrchestratorConfig } from './types.js';
import { expandEnvVars } from './config.js';

/**
 * Timeout for establishing a connection to an MCP server (30 seconds).
 * Includes time for process spawn, handshake, and initial tool listing.
 */
const CONNECT_TIMEOUT_MS = 30000;

/**
 * Timeout for individual tool calls (2 minutes).
 * Some tools (e.g., browser automation, database queries) may take longer.
 */
const TOOL_CALL_TIMEOUT_MS = 120000;

/**
 * Minimum valid cooldown in milliseconds (1 second).
 * Prevents misconfiguration from causing rapid eviction/reconnection cycles.
 */
const MIN_COOLDOWN_MS = 1000;

/**
 * Maximum retries when recovering from a poisoned connection.
 * Prevents infinite recursion if a server consistently produces poisoned connections.
 */
const MAX_POISONED_RETRIES = 3;

/**
 * Wraps a promise with a timeout
 */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  errorMessage: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(errorMessage));
    }, timeoutMs);

    promise
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export class ConnectionPool {
  private connections: Map<string, PooledConnection> = new Map();
  private pendingConnections: Map<string, Promise<PooledConnection>> = new Map();
  private servers: Map<string, ManagedServer> = new Map();
  private config: OrchestratorConfig;
  private evictionTimers: Map<string, NodeJS.Timeout> = new Map();
  // ISSUE-2 fix: Use refcount Map instead of Set to handle concurrent calls correctly
  private evictionLocks: Map<string, number> = new Map();

  constructor(servers: ManagedServer[], config: OrchestratorConfig) {
    this.config = config;
    for (const server of servers) {
      this.servers.set(server.name, server);
    }
  }

  /**
   * ISSUE-2 fix: Acquire eviction lock (increment reference count)
   */
  private acquireEvictionLock(serverName: string): void {
    const current = this.evictionLocks.get(serverName) || 0;
    this.evictionLocks.set(serverName, current + 1);
  }

  /**
   * ISSUE-2 fix: Release eviction lock (decrement reference count, delete at zero)
   */
  private releaseEvictionLock(serverName: string): void {
    const current = this.evictionLocks.get(serverName) || 0;
    if (current <= 1) {
      this.evictionLocks.delete(serverName);
    } else {
      this.evictionLocks.set(serverName, current - 1);
    }
  }

  /**
   * ISSUE-2 fix: Check if eviction lock is held (refcount > 0)
   */
  private hasEvictionLock(serverName: string): boolean {
    return (this.evictionLocks.get(serverName) || 0) > 0;
  }

  async getConnection(serverName: string): Promise<PooledConnection> {
    // Return existing connection if available
    const existing = this.connections.get(serverName);
    if (existing) {
      existing.lastUsedAt = new Date();
      this.resetEvictionTimer(serverName);
      return existing;
    }

    // Check if connection is already in progress (C2 fix: prevent duplicate spawns)
    const pending = this.pendingConnections.get(serverName);
    if (pending) {
      return pending;
    }

    // Validate server exists
    const server = this.servers.get(serverName);
    if (!server) {
      throw new Error(`Unknown server: ${serverName}`);
    }

    // Check concurrent Layer 2 limit
    if (server.lazyLoad.layer === 'LAYER_2') {
      const layer2Count = Array.from(this.connections.values())
        .filter(c => this.servers.get(c.serverName)?.lazyLoad.layer === 'LAYER_2')
        .length;

      if (layer2Count >= this.config.maxConcurrentLayer2Servers) {
        // Deep review fix: Check if eviction succeeded before proceeding
        const evicted = await this.evictOldestLayer2();
        if (!evicted) {
          // All Layer 2 connections are busy (locked or have active calls)
          // Log warning but proceed anyway - limit is soft when all connections are active
          console.error(
            `[pool] Warning: Layer 2 limit (${this.config.maxConcurrentLayer2Servers}) exceeded. ` +
            `All existing Layer 2 connections are busy. Allowing temporary overflow for ${serverName}.`
          );
        }
      }
    }

    // Create new connection with pending tracking (C2 fix)
    const connectionPromise = this.connect(serverName);
    this.pendingConnections.set(serverName, connectionPromise);

    try {
      const connection = await connectionPromise;
      return connection;
    } finally {
      this.pendingConnections.delete(serverName);
    }
  }

  private async connect(serverName: string): Promise<PooledConnection> {
    const server = this.servers.get(serverName);
    if (!server) {
      throw new Error(`Unknown server: ${serverName}`);
    }

    console.error(`[pool] Connecting to ${serverName}...`);
    const startTime = Date.now();

    const client = new Client({
      name: 'mcp-orchestrator',
      version: '1.0.0',
    });

    // C1 fix: Expand environment variables
    const expandedEnv = expandEnvVars(server.config.env);

    const transport = new StdioClientTransport({
      command: server.config.command,
      args: server.config.args,
      env: expandedEnv,
    });

    try {
      // C3 fix: Add timeout to connection
      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        `Connection to ${serverName} timed out after ${CONNECT_TIMEOUT_MS}ms`
      );

      // C3 fix: Add timeout to listTools
      const toolsResult = await withTimeout(
        client.listTools(),
        CONNECT_TIMEOUT_MS,
        `Listing tools for ${serverName} timed out after ${CONNECT_TIMEOUT_MS}ms`
      );

      const toolsCache: ToolInfo[] = toolsResult.tools.map(t => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema as Record<string, unknown>,
      }));

      const connection: PooledConnection = {
        serverName,
        client,
        transport,
        connectedAt: new Date(),
        lastUsedAt: new Date(),
        toolsCache,
        activeCalls: 0,
        poisoned: false,
      };

      this.connections.set(serverName, connection);
      this.resetEvictionTimer(serverName);

      const elapsed = Date.now() - startTime;
      console.error(`[pool] Connected to ${serverName} in ${elapsed}ms (${toolsCache.length} tools)`);

      return connection;
    } catch (err) {
      // H4 fix: Ensure transport is closed on error
      try {
        await client.close();
      } catch {
        // Ignore close errors during cleanup
      }
      try {
        transport.close?.();
      } catch {
        // Ignore transport close errors
      }
      throw err;
    }
  }

  private resetEvictionTimer(serverName: string): void {
    const existing = this.evictionTimers.get(serverName);
    if (existing) {
      clearTimeout(existing);
    }

    const server = this.servers.get(serverName);
    if (!server) return;

    // DR7 fix: Validate cooldownSeconds and enforce minimum
    let cooldownMs = server.lazyLoad.cooldownSeconds * 1000;
    if (!Number.isFinite(cooldownMs) || cooldownMs < MIN_COOLDOWN_MS) {
      console.error(`[pool] Warning: Invalid cooldown for ${serverName} (${server.lazyLoad.cooldownSeconds}s), using minimum ${MIN_COOLDOWN_MS / 1000}s`);
      cooldownMs = MIN_COOLDOWN_MS;
    }

    // Record when the timer was set for freshness check in evict()
    const timerSetAt = Date.now();

    const timer = setTimeout(() => {
      this.evict(serverName, timerSetAt).catch(err => {
        console.error(`[pool] Error evicting ${serverName}:`, err);
      });
    }, cooldownMs);

    this.evictionTimers.set(serverName, timer);
  }

  private async evictOldestLayer2(): Promise<boolean> {
    let oldest: PooledConnection | null = null;
    let oldestTime = Date.now();

    for (const conn of this.connections.values()) {
      const server = this.servers.get(conn.serverName);
      if (server?.lazyLoad.layer === 'LAYER_2') {
        // H6/ISSUE-2 fix: Skip if eviction lock is held
        if (this.hasEvictionLock(conn.serverName)) {
          continue;
        }
        if (conn.activeCalls === 0 && conn.lastUsedAt.getTime() < oldestTime) {
          oldest = conn;
          oldestTime = conn.lastUsedAt.getTime();
        }
      }
    }

    if (oldest) {
      await this.evict(oldest.serverName);
      return true;
    }

    // Deep review fix: Return false if no eviction was possible
    return false;
  }

  async evict(serverName: string, timerSetAt?: number): Promise<void> {
    const connection = this.connections.get(serverName);
    if (!connection) return;

    // H6/ISSUE-2 fix: Check eviction lock (refcounted for concurrent calls)
    if (this.hasEvictionLock(serverName)) {
      const lockCount = this.evictionLocks.get(serverName) || 0;
      console.error(`[pool] Skipping eviction of ${serverName} (${lockCount} active lock(s))`);
      return;
    }

    // Don't evict if there are active calls
    if (connection.activeCalls > 0) {
      console.error(`[pool] Skipping eviction of ${serverName} (${connection.activeCalls} active calls)`);
      this.resetEvictionTimer(serverName);
      return;
    }

    // DR5 fix: Re-check lastUsedAt freshness to prevent race condition
    // If the connection was used after the eviction timer was set, don't evict
    if (timerSetAt !== undefined && connection.lastUsedAt.getTime() > timerSetAt) {
      console.error(`[pool] Skipping eviction of ${serverName} (used after timer was set)`);
      // Timer will be reset by the code that used the connection
      return;
    }

    console.error(`[pool] Evicting ${serverName}...`);

    // Clear timer first
    const timer = this.evictionTimers.get(serverName);
    if (timer) {
      clearTimeout(timer);
      this.evictionTimers.delete(serverName);
    }

    // Remove from connections map before closing (prevents races)
    this.connections.delete(serverName);

    // H4 fix: Forcefully close client and transport
    try {
      await withTimeout(
        connection.client.close(),
        5000,
        `Close timeout for ${serverName}`
      );
    } catch (err) {
      console.error(`[pool] Error closing client for ${serverName}:`, err);
    }

    // H4 fix: Also close transport directly to ensure process is killed
    try {
      connection.transport.close?.();
    } catch (err) {
      console.error(`[pool] Error closing transport for ${serverName}:`, err);
    }
  }

  /**
   * Force-evict a connection regardless of active calls.
   * Used when connection is poisoned/corrupt (e.g., after timeout).
   * ISSUE-1 fix: Prevents state corruption from late-arriving responses.
   */
  private async forceEvict(serverName: string): Promise<void> {
    const connection = this.connections.get(serverName);
    if (!connection) return;

    console.error(`[pool] Force-evicting ${serverName} (poisoned)`);

    // Clear timer first
    const timer = this.evictionTimers.get(serverName);
    if (timer) {
      clearTimeout(timer);
      this.evictionTimers.delete(serverName);
    }

    // Remove from pool FIRST (prevents races with late responses)
    this.connections.delete(serverName);

    // Then close (may hang if underlying call is still running, hence the timeout)
    try {
      await withTimeout(connection.client.close(), 5000, 'Force close timeout');
    } catch {
      // Expected if underlying call is still running
    }

    // Kill the child process directly
    try {
      connection.transport.close?.();
    } catch {
      // Best effort
    }
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown>, retryCount = 0): Promise<unknown> {
    // H6/ISSUE-2 fix: Acquire eviction lock before getting connection (refcounted)
    this.acquireEvictionLock(serverName);

    try {
      const connection = await this.getConnection(serverName);

      // ISSUE-1 fix: Check if connection was poisoned (e.g., from previous timeout)
      if (connection.poisoned) {
        // Check retry limit to prevent infinite recursion
        if (retryCount >= MAX_POISONED_RETRIES) {
          throw new Error(
            `Server "${serverName}" has exceeded maximum poisoned connection retries (${MAX_POISONED_RETRIES}). ` +
            `The server may be unstable or unresponsive.`
          );
        }
        await this.forceEvict(serverName);
        // Retry with fresh connection (recursive call will get new lock)
        this.releaseEvictionLock(serverName);
        return this.callTool(serverName, toolName, args, retryCount + 1);
      }

      // DR6 fix: Enforce maxConcurrentCalls limit
      const server = this.servers.get(serverName);
      if (server && connection.activeCalls >= server.lazyLoad.maxConcurrentCalls) {
        throw new Error(
          `Server "${serverName}" has reached its concurrent call limit ` +
          `(${server.lazyLoad.maxConcurrentCalls}). Please wait for existing calls to complete.`
        );
      }

      connection.activeCalls++;
      try {
        const result = await withTimeout(
          connection.client.callTool({
            name: toolName,
            arguments: args,
          }),
          TOOL_CALL_TIMEOUT_MS,
          `Tool call ${toolName} on ${serverName} timed out after ${TOOL_CALL_TIMEOUT_MS}ms`
        );
        connection.lastUsedAt = new Date();
        this.resetEvictionTimer(serverName);
        return result;
      } catch (err) {
        // ISSUE-1 fix: On timeout, poison and destroy the connection
        // This prevents state corruption from late-arriving responses
        if (err instanceof Error && err.message.includes('timed out')) {
          console.error(`[pool] Timeout on ${serverName}, poisoning connection`);
          connection.poisoned = true;
          await this.forceEvict(serverName);
        }
        throw err;
      } finally {
        // ISSUE-1 fix: Only decrement if connection still exists and isn't poisoned
        const conn = this.connections.get(serverName);
        if (conn && !conn.poisoned) {
          conn.activeCalls--;
        }
      }
    } finally {
      // H6/ISSUE-2 fix: Release eviction lock (refcounted)
      this.releaseEvictionLock(serverName);
    }
  }

  getServer(name: string): ManagedServer | undefined {
    return this.servers.get(name);
  }

  getAllServers(): ManagedServer[] {
    return Array.from(this.servers.values());
  }

  getLoadedServers(): string[] {
    return Array.from(this.connections.keys());
  }

  getConnectionInfo(serverName: string): PooledConnection | undefined {
    return this.connections.get(serverName);
  }

  getCooldownRemaining(serverName: string): number | undefined {
    const connection = this.connections.get(serverName);
    const server = this.servers.get(serverName);
    if (!connection || !server) return undefined;

    const elapsed = Date.now() - connection.lastUsedAt.getTime();
    const cooldownMs = server.lazyLoad.cooldownSeconds * 1000;
    const remaining = Math.max(0, cooldownMs - elapsed);
    return Math.ceil(remaining / 1000);
  }

  async shutdown(): Promise<void> {
    console.error('[pool] Shutting down all connections...');

    // Clear all eviction timers first to prevent new evictions during shutdown
    for (const timer of this.evictionTimers.values()) {
      clearTimeout(timer);
    }
    this.evictionTimers.clear();

    // Deep review fix: Wait for pending connections to complete before closing
    // This prevents orphaned connection attempts that could leak resources
    if (this.pendingConnections.size > 0) {
      console.error(`[pool] Waiting for ${this.pendingConnections.size} pending connection(s)...`);
      const pendingPromises = Array.from(this.pendingConnections.entries()).map(
        async ([name, promise]) => {
          try {
            await withTimeout(promise, 5000, `Pending connection timeout for ${name} during shutdown`);
          } catch (err) {
            console.error(`[pool] Pending connection ${name} failed during shutdown:`, err);
          }
        }
      );
      await Promise.all(pendingPromises);
    }

    // Close all connections with timeout
    const closePromises = Array.from(this.connections.entries()).map(
      async ([name, connection]) => {
        try {
          await withTimeout(
            connection.client.close(),
            5000,
            `Shutdown close timeout for ${name}`
          );
          console.error(`[pool] Closed ${name}`);
        } catch (err) {
          console.error(`[pool] Error closing ${name}:`, err);
        }
        // H4 fix: Also close transport
        try {
          connection.transport.close?.();
        } catch {
          // Ignore
        }
      }
    );

    await Promise.all(closePromises);
    this.connections.clear();
    this.pendingConnections.clear();
    this.evictionLocks.clear();
  }
}
