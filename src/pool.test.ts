import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConnectionPool } from './pool.js';
import type { ManagedServer, OrchestratorConfig, PooledConnection } from './types.js';

// Mock Client class
class MockClient {
  connect = vi.fn().mockResolvedValue(undefined);
  listTools = vi.fn().mockResolvedValue({ tools: [] });
  callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'result' }] });
  close = vi.fn().mockResolvedValue(undefined);
}

// Mock StdioClientTransport class
class MockStdioClientTransport {
  close = vi.fn();
}

// Shared mock instances for tests to configure
let mockClient: MockClient;
let mockTransport: MockStdioClientTransport;

// Mock the MCP SDK modules
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: vi.fn().mockImplementation(function() {
    return mockClient;
  }),
}));

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn().mockImplementation(function() {
    return mockTransport;
  }),
}));

// Import mocked modules
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Helper to create a mock server config
function createMockServer(
  name: string,
  layer: 'LAYER_0' | 'LAYER_1' | 'LAYER_2' | 'LAYER_3' = 'LAYER_1',
  overrides: Partial<ManagedServer['lazyLoad']> = {}
): ManagedServer {
  return {
    name,
    config: {
      command: 'node',
      args: ['server.js'],
      env: { TEST_VAR: 'test-value' },
    },
    lazyLoad: {
      enabled: true,
      layer,
      activationTriggers: [name],
      estimatedTokens: 100,
      cooldownSeconds: 60,
      maxConcurrentCalls: 5,
      ...overrides,
    },
  };
}

// Default orchestrator config
const defaultConfig: OrchestratorConfig = {
  globalEnabled: true,
  contextThresholdPercent: 80,
  maxConcurrentLayer2Servers: 2,
};

describe('ConnectionPool', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // Create fresh mock instances for each test
    mockClient = new MockClient();
    mockTransport = new MockStdioClientTransport();

    vi.clearAllMocks();
    vi.useFakeTimers();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    consoleErrorSpy.mockRestore();
  });

  describe('Connection lifecycle', () => {
    it('creates new connection when none exists', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      const connection = await pool.getConnection('test-server');

      expect(connection).toBeDefined();
      expect(connection.serverName).toBe('test-server');
      expect(Client).toHaveBeenCalledOnce();
      expect(StdioClientTransport).toHaveBeenCalledOnce();
    });

    it('returns existing connection if already connected', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      const conn1 = await pool.getConnection('test-server');
      const conn2 = await pool.getConnection('test-server');

      expect(conn1).toBe(conn2);
      expect(Client).toHaveBeenCalledOnce(); // Should not create second client
    });

    it('deduplicates pending connections (no duplicate spawns)', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      // Create a delayed connect to simulate slow connection
      mockClient.connect.mockImplementation(() => new Promise(resolve => setTimeout(resolve, 100)));

      // Start two concurrent connection requests
      const promise1 = pool.getConnection('test-server');
      const promise2 = pool.getConnection('test-server');

      // Advance timers to complete the connection
      await vi.advanceTimersByTimeAsync(100);

      const [conn1, conn2] = await Promise.all([promise1, promise2]);

      expect(conn1).toBe(conn2);
      expect(Client).toHaveBeenCalledOnce(); // Only one client should be created
    });

    it('throws error for unknown server', async () => {
      const pool = new ConnectionPool([], defaultConfig);

      await expect(pool.getConnection('unknown-server')).rejects.toThrow('Unknown server: unknown-server');
    });

    it('updates lastUsedAt when returning existing connection', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      const conn1 = await pool.getConnection('test-server');
      const initialTime = conn1.lastUsedAt.getTime();

      // Advance time
      vi.advanceTimersByTime(1000);

      const conn2 = await pool.getConnection('test-server');
      expect(conn2.lastUsedAt.getTime()).toBeGreaterThan(initialTime);
    });
  });

  describe('Eviction lock behavior', () => {
    it('blocks eviction when lock is held', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 1 });
      const pool = new ConnectionPool([server], defaultConfig);

      // Create a slow tool call
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ content: [] }), 2000)));

      // Start a tool call (acquires lock)
      const callPromise = pool.callTool('test-server', 'test-tool', {});

      // Trigger eviction timer (1 second cooldown)
      await vi.advanceTimersByTimeAsync(1100);

      // Eviction should be skipped (logged warning)
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Skipping eviction of test-server')
      );

      // Connection should still exist
      expect(pool.getConnectionInfo('test-server')).toBeDefined();

      // Complete the tool call
      await vi.advanceTimersByTimeAsync(1000);
      await callPromise;
    });

    it('increments/decrements refcount correctly for concurrent calls', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 10, maxConcurrentCalls: 5 });
      const pool = new ConnectionPool([server], defaultConfig);

      // Create slow tool calls
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ content: [] }), 100)));

      // Start multiple concurrent calls
      const call1 = pool.callTool('test-server', 'test-tool', {});
      const call2 = pool.callTool('test-server', 'test-tool', {});
      const call3 = pool.callTool('test-server', 'test-tool', {});

      // Wait a tick to ensure all calls have acquired locks
      await vi.advanceTimersByTimeAsync(0);

      // Try to evict - should be blocked by all 3 locks
      await pool.evict('test-server');
      expect(pool.getConnectionInfo('test-server')).toBeDefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Skipping eviction of test-server (3 active lock(s))')
      );

      // Complete calls
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all([call1, call2, call3]);

      // Now eviction should succeed (all locks released)
      await pool.evict('test-server');
      expect(pool.getConnectionInfo('test-server')).toBeUndefined();
    });

    it('releases lock even on error (try/finally)', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 10 });
      const pool = new ConnectionPool([server], defaultConfig);

      // Create a client that fails on tool call
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockRejectedValue(new Error('Tool call failed'));

      // Try to call tool - should fail
      await expect(pool.callTool('test-server', 'test-tool', {})).rejects.toThrow('Tool call failed');

      // Lock should be released, eviction should work
      await pool.evict('test-server');
      expect(pool.getConnectionInfo('test-server')).toBeUndefined();
    });
  });

  describe('Poisoned connection recovery', () => {
    it('marks connection as poisoned on timeout', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      // Create very slow tool call that will timeout
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      // Use a promise that never resolves - the withTimeout wrapper will handle the rejection
      mockClient.callTool.mockImplementation(() => new Promise(() => {}));

      // Start a tool call and set up rejection expectation BEFORE advancing timers
      // This ensures the rejection is caught immediately when timers fire
      const callPromise = pool.callTool('test-server', 'test-tool', {});
      const expectation = expect(callPromise).rejects.toThrow('timed out');

      // Advance past timeout (120 seconds)
      await vi.advanceTimersByTimeAsync(121000);

      // Wait for the rejection expectation to complete
      await expectation;

      // Connection should have been force-evicted
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('poisoning connection')
      );

      // Cleanup to prevent unhandled rejection warnings
      await pool.shutdown();
    });

    it('triggers forceEvict + retry for poisoned connection', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      let callCount = 0;
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // First call times out - use never-resolving promise
          return new Promise(() => {});
        }
        // Second call succeeds
        return Promise.resolve({ content: [{ type: 'text', text: 'success' }] });
      });

      // First call - will timeout. Set up expectation before advancing timers.
      const call1Promise = pool.callTool('test-server', 'test-tool', {});
      const expectation = expect(call1Promise).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(121000);
      await expectation;

      // Second call should create new connection and succeed
      const result = await pool.callTool('test-server', 'test-tool', {});
      expect(result).toEqual({ content: [{ type: 'text', text: 'success' }] });

      // Cleanup to prevent unhandled rejection warnings
      await pool.shutdown();
    });

    it('enforces retry limit (3) with clear error', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      // Track connection count
      let connectionCount = 0;

      // Mock listTools to track connections and poison them after creation
      mockClient.listTools.mockImplementation(async () => {
        connectionCount++;
        return { tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] };
      });

      // Mock callTool to never be called (we should hit retry limit before actual call)
      mockClient.callTool.mockImplementation(async () => {
        throw new Error('callTool should not be called - retry limit should be hit first');
      });

      // Get initial connection
      await pool.getConnection('test-server');

      // Manually poison the initial connection
      const conn1 = pool.getConnectionInfo('test-server')!;
      conn1.poisoned = true;

      // To properly test this, we need to monkey-patch getConnection to poison
      // connections immediately after they're created
      const originalGetConnection = pool.getConnection.bind(pool);
      let getConnectionCallCount = 0;
      pool.getConnection = async (serverName: string) => {
        const connection = await originalGetConnection(serverName);
        getConnectionCallCount++;
        // Poison every connection after the first (which is already poisoned)
        // This simulates a server that consistently returns corrupted connections
        if (getConnectionCallCount > 1) {
          connection.poisoned = true;
        }
        return connection;
      };

      // This should fail after 3 retries (retryCount reaches MAX_POISONED_RETRIES=3)
      await expect(pool.callTool('test-server', 'test-tool', {})).rejects.toThrow(
        /exceeded maximum poisoned connection retries \(3\)/
      );

      // Should have called getConnection 4 times: 1 initial + 3 retries
      expect(getConnectionCallCount).toBe(4);
    });
  });

  describe('Layer 2 limits', () => {
    it('evicts oldest idle Layer 2 connection when at limit', async () => {
      const server1 = createMockServer('layer2-server-1', 'LAYER_2');
      const server2 = createMockServer('layer2-server-2', 'LAYER_2');
      const server3 = createMockServer('layer2-server-3', 'LAYER_2');

      const config: OrchestratorConfig = {
        ...defaultConfig,
        maxConcurrentLayer2Servers: 2,
      };
      const pool = new ConnectionPool([server1, server2, server3], config);

      // Connect to first two servers
      await pool.getConnection('layer2-server-1');
      vi.advanceTimersByTime(100);
      await pool.getConnection('layer2-server-2');

      expect(pool.getLoadedServers()).toHaveLength(2);

      // Connect to third server - should evict the oldest (server-1)
      await pool.getConnection('layer2-server-3');

      const loaded = pool.getLoadedServers();
      expect(loaded).toHaveLength(2);
      expect(loaded).not.toContain('layer2-server-1');
      expect(loaded).toContain('layer2-server-2');
      expect(loaded).toContain('layer2-server-3');
    });

    it('logs warning when all Layer 2 connections are busy (soft overflow)', async () => {
      const server1 = createMockServer('layer2-server-1', 'LAYER_2', { cooldownSeconds: 60 });
      const server2 = createMockServer('layer2-server-2', 'LAYER_2', { cooldownSeconds: 60 });
      const server3 = createMockServer('layer2-server-3', 'LAYER_2', { cooldownSeconds: 60 });

      const config: OrchestratorConfig = {
        ...defaultConfig,
        maxConcurrentLayer2Servers: 2,
      };
      const pool = new ConnectionPool([server1, server2, server3], config);

      // Create client that has long-running calls
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ content: [] }), 5000)));

      // Connect to first two servers
      await pool.getConnection('layer2-server-1');
      await pool.getConnection('layer2-server-2');

      // Start long-running calls on both (acquires eviction locks)
      pool.callTool('layer2-server-1', 'test-tool', {});
      pool.callTool('layer2-server-2', 'test-tool', {});

      // Try to connect to third server - should allow with warning
      await pool.getConnection('layer2-server-3');

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Layer 2 limit')
      );
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Allowing temporary overflow')
      );
    });

    it('does not evict locked Layer 2 connections', async () => {
      const server1 = createMockServer('layer2-server-1', 'LAYER_2', { cooldownSeconds: 60 });
      const server2 = createMockServer('layer2-server-2', 'LAYER_2', { cooldownSeconds: 60 });
      const server3 = createMockServer('layer2-server-3', 'LAYER_2', { cooldownSeconds: 60 });

      const config: OrchestratorConfig = {
        ...defaultConfig,
        maxConcurrentLayer2Servers: 2,
      };
      const pool = new ConnectionPool([server1, server2, server3], config);

      // Create client with slow calls
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ content: [] }), 10000)));

      // Connect to server 1 first (will be oldest)
      await pool.getConnection('layer2-server-1');

      // Add delay to make server 1 older
      vi.advanceTimersByTime(100);

      // Connect to server 2 (newer)
      await pool.getConnection('layer2-server-2');

      // Now start a call on server 1 to lock it
      const call1 = pool.callTool('layer2-server-1', 'test-tool', {});

      // Allow the call to start (acquires lock)
      await vi.advanceTimersByTimeAsync(1);

      // Verify server 1 is locked by attempting manual eviction
      await pool.evict('layer2-server-1');
      expect(pool.getConnectionInfo('layer2-server-1')).toBeDefined(); // Still there (locked)

      // Try to connect to server 3 - should evict server 2 (not server 1 which is locked)
      await pool.getConnection('layer2-server-3');

      const loaded = pool.getLoadedServers();
      expect(loaded).toContain('layer2-server-1'); // Still connected (locked)
      expect(loaded).not.toContain('layer2-server-2'); // Evicted
      expect(loaded).toContain('layer2-server-3'); // Newly connected

      // Cleanup
      await vi.advanceTimersByTimeAsync(10000);
      await call1;
    });
  });

  describe('Concurrent call limit', () => {
    it('enforces maxConcurrentCalls limit with error', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { maxConcurrentCalls: 2 });
      const pool = new ConnectionPool([server], defaultConfig);

      // Create client with slow calls
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve({ content: [] }), 5000)));

      // Start two calls (at limit)
      const call1 = pool.callTool('test-server', 'test-tool', {});
      const call2 = pool.callTool('test-server', 'test-tool', {});

      // Third call should fail
      await expect(pool.callTool('test-server', 'test-tool', {})).rejects.toThrow(
        /reached its concurrent call limit \(2\)/
      );

      // Cleanup
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all([call1, call2]);
    });

    it('allows new calls after previous calls complete', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { maxConcurrentCalls: 1 });
      const pool = new ConnectionPool([server], defaultConfig);

      let callCount = 0;
      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockImplementation(() => {
        callCount++;
        return new Promise(resolve => setTimeout(() => resolve({ content: [{ type: 'text', text: `call-${callCount}` }] }), 100));
      });

      // First call
      const call1 = pool.callTool('test-server', 'test-tool', {});
      await vi.advanceTimersByTimeAsync(100);
      await call1;

      // Second call should succeed now
      const call2 = pool.callTool('test-server', 'test-tool', {});
      await vi.advanceTimersByTimeAsync(100);
      const result = await call2;

      expect(result).toEqual({ content: [{ type: 'text', text: 'call-2' }] });
    });
  });

  describe('Eviction timer', () => {
    it('evicts connection after cooldown period', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 5 });
      const pool = new ConnectionPool([server], defaultConfig);

      await pool.getConnection('test-server');
      expect(pool.getConnectionInfo('test-server')).toBeDefined();

      // Advance past cooldown
      await vi.advanceTimersByTimeAsync(6000);

      expect(pool.getConnectionInfo('test-server')).toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Evicting test-server'));
    });

    it('resets timer when connection is used', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 5 });
      const pool = new ConnectionPool([server], defaultConfig);

      mockClient.listTools.mockResolvedValue({ tools: [{ name: 'test-tool', description: 'test', inputSchema: {} }] });
      mockClient.callTool.mockResolvedValue({ content: [] });

      await pool.getConnection('test-server');

      // Advance 3 seconds
      await vi.advanceTimersByTimeAsync(3000);

      // Use the connection
      await pool.callTool('test-server', 'test-tool', {});

      // Advance 3 more seconds (would be past original cooldown)
      await vi.advanceTimersByTimeAsync(3000);

      // Connection should still exist (timer was reset)
      expect(pool.getConnectionInfo('test-server')).toBeDefined();

      // Advance past the new cooldown
      await vi.advanceTimersByTimeAsync(3000);

      expect(pool.getConnectionInfo('test-server')).toBeUndefined();
    });

    it('validates cooldown and uses minimum for invalid values', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 0 });
      const pool = new ConnectionPool([server], defaultConfig);

      await pool.getConnection('test-server');

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Invalid cooldown')
      );
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('using minimum')
      );
    });

    it('does not evict connection with active calls', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 1 });
      const pool = new ConnectionPool([server], defaultConfig);

      await pool.getConnection('test-server');
      const conn = pool.getConnectionInfo('test-server')!;
      conn.activeCalls = 1; // Simulate active call

      // Advance past cooldown
      await vi.advanceTimersByTimeAsync(2000);

      // Connection should still exist
      expect(pool.getConnectionInfo('test-server')).toBeDefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Skipping eviction')
      );
    });
  });

  describe('Shutdown', () => {
    it('closes all connections on shutdown', async () => {
      const server1 = createMockServer('server-1');
      const server2 = createMockServer('server-2');
      const pool = new ConnectionPool([server1, server2], defaultConfig);

      await pool.getConnection('server-1');
      await pool.getConnection('server-2');

      await pool.shutdown();

      expect(mockClient.close).toHaveBeenCalled();
      expect(mockTransport.close).toHaveBeenCalled();
      expect(pool.getLoadedServers()).toHaveLength(0);
    });

    it('waits for pending connections before shutdown', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      let connectResolved = false;
      mockClient.connect.mockImplementation(() => new Promise(resolve => setTimeout(() => {
        connectResolved = true;
        resolve(undefined);
      }, 1000)));

      // Start a connection
      pool.getConnection('test-server');

      // Start shutdown before connection completes
      const shutdownPromise = pool.shutdown();

      // Advance time to complete connection
      await vi.advanceTimersByTimeAsync(1000);
      await shutdownPromise;

      expect(connectResolved).toBe(true);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Waiting for')
      );
    });

    it('clears eviction timers on shutdown', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 60 });
      const pool = new ConnectionPool([server], defaultConfig);

      await pool.getConnection('test-server');
      await pool.shutdown();

      // Advance past cooldown - no eviction should happen
      await vi.advanceTimersByTimeAsync(70000);

      // The "Evicting" message should not appear after shutdown
      const evictCalls = consoleErrorSpy.mock.calls.filter(
        (call: unknown[]) => typeof call[0] === 'string' && (call[0] as string).includes('Evicting test-server')
      );
      expect(evictCalls).toHaveLength(0);
    });
  });

  describe('Server and connection info', () => {
    it('returns undefined for unknown server', () => {
      const pool = new ConnectionPool([], defaultConfig);
      expect(pool.getServer('unknown')).toBeUndefined();
    });

    it('returns server config', () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      expect(pool.getServer('test-server')).toBe(server);
    });

    it('lists all servers', () => {
      const server1 = createMockServer('server-1');
      const server2 = createMockServer('server-2');
      const pool = new ConnectionPool([server1, server2], defaultConfig);

      const servers = pool.getAllServers();
      expect(servers).toHaveLength(2);
      expect(servers.map(s => s.name)).toEqual(['server-1', 'server-2']);
    });

    it('calculates cooldown remaining', async () => {
      const server = createMockServer('test-server', 'LAYER_1', { cooldownSeconds: 60 });
      const pool = new ConnectionPool([server], defaultConfig);

      await pool.getConnection('test-server');

      // Initial cooldown
      expect(pool.getCooldownRemaining('test-server')).toBe(60);

      // After 30 seconds
      vi.advanceTimersByTime(30000);
      expect(pool.getCooldownRemaining('test-server')).toBe(30);
    });

    it('returns undefined cooldown for unconnected server', () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      expect(pool.getCooldownRemaining('test-server')).toBeUndefined();
    });
  });

  describe('Environment variable expansion', () => {
    it('expands environment variables in server config', async () => {
      const server: ManagedServer = {
        name: 'test-server',
        config: {
          command: 'node',
          args: ['server.js'],
          env: {
            API_KEY: '${TEST_API_KEY}',
            STATIC_VAR: 'static-value',
          },
        },
        lazyLoad: {
          enabled: true,
          layer: 'LAYER_1',
          activationTriggers: ['test'],
          estimatedTokens: 100,
          cooldownSeconds: 60,
          maxConcurrentCalls: 5,
        },
      };

      // Mock environment variable
      process.env.TEST_API_KEY = 'secret-key-123';

      const pool = new ConnectionPool([server], defaultConfig);
      await pool.getConnection('test-server');

      // Check that StdioClientTransport was called with expanded env
      expect(StdioClientTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          env: expect.objectContaining({
            API_KEY: 'secret-key-123',
            STATIC_VAR: 'static-value',
          }),
        })
      );

      // Cleanup
      delete process.env.TEST_API_KEY;
    });
  });

  describe('Connection error handling', () => {
    it('closes client and transport on connection error', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      mockClient.connect.mockRejectedValue(new Error('Connection failed'));

      await expect(pool.getConnection('test-server')).rejects.toThrow('Connection failed');

      // Both should be cleaned up
      expect(mockClient.close).toHaveBeenCalled();
      expect(mockTransport.close).toHaveBeenCalled();
    });

    it('handles connection timeout', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      // Use a promise that never resolves - the withTimeout wrapper will handle the rejection
      mockClient.connect.mockImplementation(() => new Promise(() => {}));

      // Set up expectation before advancing timers to catch rejection immediately
      const connectionPromise = pool.getConnection('test-server');
      const expectation = expect(connectionPromise).rejects.toThrow('timed out');

      // Advance past timeout (30 seconds)
      await vi.advanceTimersByTimeAsync(31000);

      await expectation;

      // Cleanup
      await pool.shutdown();
    });

    it('handles listTools timeout', async () => {
      const server = createMockServer('test-server');
      const pool = new ConnectionPool([server], defaultConfig);

      // Use a promise that never resolves - the withTimeout wrapper will handle the rejection
      mockClient.listTools.mockImplementation(() => new Promise(() => {}));

      // Set up expectation before advancing timers to catch rejection immediately
      const connectionPromise = pool.getConnection('test-server');
      const expectation = expect(connectionPromise).rejects.toThrow('timed out');

      // Advance past timeout (30 seconds)
      await vi.advanceTimersByTimeAsync(31000);

      await expectation;

      // Cleanup
      await pool.shutdown();
    });
  });
});
