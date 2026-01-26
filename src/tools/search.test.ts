import { describe, it, expect, vi, beforeEach } from 'vitest';
import { searchAvailableTools } from './search.js';
import type { ManagedServer, PooledConnection, ToolInfo } from '../types.js';

/**
 * Mock ConnectionPool for testing search functionality.
 * Only implements methods used by the search module.
 */
function createMockPool(options: {
  servers: ManagedServer[];
  connections?: Map<string, { toolsCache: ToolInfo[] }>;
}) {
  const serverMap = new Map(options.servers.map(s => [s.name, s]));
  const connections = options.connections ?? new Map();

  return {
    getAllServers: () => options.servers,
    getServer: (name: string) => serverMap.get(name),
    getConnectionInfo: (name: string) => connections.get(name) as PooledConnection | undefined,
  };
}

/**
 * Helper to create a ManagedServer with defaults
 */
function createServer(name: string, overrides?: Partial<ManagedServer['lazyLoad']>): ManagedServer {
  return {
    name,
    config: { command: 'node', args: ['server.js'] },
    lazyLoad: {
      enabled: true,
      layer: 'LAYER_2',
      activationTriggers: [name],
      estimatedTokens: 5000,
      cooldownSeconds: 30,
      maxConcurrentCalls: 5,
      ...overrides,
    },
  };
}

/**
 * Helper to create a tool with inputSchema
 */
function createTool(name: string, description: string): ToolInfo {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties: {} },
  };
}

describe('searchAvailableTools', () => {
  describe('unloaded servers (placeholders)', () => {
    it('returns placeholder for unloaded server matching by name', async () => {
      const pool = createMockPool({
        servers: [createServer('snowflake')],
      });

      const result = await searchAvailableTools(pool as any, 'snowflake');

      expect(result.tools).toHaveLength(1);
      expect(result.tools[0].name).toBe('[snowflake:*]');
      expect(result.tools[0].server).toBe('snowflake');
      expect(result.loadedServersUsed).toHaveLength(0);
    });

    it('returns placeholder for unloaded server matching by trigger', async () => {
      const pool = createMockPool({
        servers: [createServer('mydb', { activationTriggers: ['database', 'query'] })],
      });

      const result = await searchAvailableTools(pool as any, 'query data');

      expect(result.tools).toHaveLength(1);
      expect(result.tools[0].name).toBe('[mydb:*]');
    });

    it('uses serverInstructions in placeholder description', async () => {
      const pool = createMockPool({
        servers: [createServer('snowflake', {
          serverInstructions: 'Run Snowflake SQL queries',
        })],
      });

      const result = await searchAvailableTools(pool as any, 'snowflake');

      expect(result.tools[0].description).toBe('Run Snowflake SQL queries');
    });

    it('does not return placeholder for unmatched server', async () => {
      const pool = createMockPool({
        servers: [createServer('snowflake')],
      });

      const result = await searchAvailableTools(pool as any, 'postgres');

      expect(result.tools).toHaveLength(0);
    });
  });

  describe('loaded servers (actual tools)', () => {
    it('returns actual tools for loaded server', async () => {
      const connections = new Map([
        ['snowflake', {
          toolsCache: [
            createTool('run_query', 'Execute SQL query'),
            createTool('list_tables', 'List all tables'),
          ],
        }],
      ]);

      const pool = createMockPool({
        servers: [createServer('snowflake')],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'query');

      expect(result.tools).toHaveLength(1);
      expect(result.tools[0].name).toBe('run_query');
      expect(result.tools[0].description).toBe('Execute SQL query');
      expect(result.loadedServersUsed).toContain('snowflake');
    });

    it('filters tools by query match', async () => {
      const connections = new Map([
        ['snowflake', {
          toolsCache: [
            createTool('run_query', 'Execute SQL query'),
            createTool('list_tables', 'List all tables'),
            createTool('describe_table', 'Get table schema'),
          ],
        }],
      ]);

      const pool = createMockPool({
        servers: [createServer('snowflake')],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'table');

      expect(result.tools).toHaveLength(2);
      expect(result.tools.map(t => t.name)).toContain('list_tables');
      expect(result.tools.map(t => t.name)).toContain('describe_table');
    });
  });

  describe('sorting by relevance', () => {
    it('sorts exact name matches first', async () => {
      const connections = new Map([
        ['server1', {
          toolsCache: [
            createTool('query_helper', 'Helper for queries'),
            createTool('query', 'Run a query'),
          ],
        }],
      ]);

      const pool = createMockPool({
        servers: [createServer('server1')],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'query');

      expect(result.tools[0].name).toBe('query');
    });

    it('sorts by layer (lower layers first)', async () => {
      const connections = new Map([
        ['layer2-server', { toolsCache: [createTool('tool2', 'Layer 2 tool')] }],
        ['layer1-server', { toolsCache: [createTool('tool1', 'Layer 1 tool')] }],
      ]);

      const pool = createMockPool({
        servers: [
          createServer('layer2-server', { layer: 'LAYER_2' }),
          createServer('layer1-server', { layer: 'LAYER_1' }),
        ],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'tool');

      expect(result.tools[0].name).toBe('tool1');
      expect(result.tools[1].name).toBe('tool2');
    });

    it('sorts by token cost (lower first) when layer is equal', async () => {
      const tool1 = createTool('tool_big', 'A');
      tool1.inputSchema = { type: 'object', properties: { a: {}, b: {}, c: {}, d: {} } };

      const tool2 = createTool('tool_small', 'A');
      tool2.inputSchema = { type: 'object' };

      const connections = new Map([
        ['server', { toolsCache: [tool1, tool2] }],
      ]);

      const pool = createMockPool({
        servers: [createServer('server')],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'tool');

      expect(result.tools[0].name).toBe('tool_small');
      expect(result.tools[1].name).toBe('tool_big');
    });
  });

  describe('result metadata', () => {
    it('reports correct serversSearched count', async () => {
      const pool = createMockPool({
        servers: [
          createServer('server1'),
          createServer('server2'),
          createServer('server3'),
        ],
      });

      const result = await searchAvailableTools(pool as any, 'server1');

      expect(result.serversSearched).toBe(3);
    });

    it('tracks loadedServersUsed correctly', async () => {
      const connections = new Map([
        ['loaded', { toolsCache: [createTool('tool', 'A tool')] }],
      ]);

      const pool = createMockPool({
        servers: [
          createServer('loaded'),
          createServer('unloaded'),
        ],
        connections,
      });

      const result = await searchAvailableTools(pool as any, 'tool');

      expect(result.loadedServersUsed).toEqual(['loaded']);
    });
  });
});

// Tests for toolMatchesQuery (via searchAvailableTools behavior)
describe('toolMatchesQuery (via searchAvailableTools)', () => {
  function searchWithTools(tools: ToolInfo[], query: string) {
    const connections = new Map([
      ['test-server', { toolsCache: tools }],
    ]);
    const pool = createMockPool({
      servers: [createServer('test-server')],
      connections,
    });
    return searchAvailableTools(pool as any, query);
  }

  it('matches direct substring in name', async () => {
    const result = await searchWithTools(
      [createTool('run_query', 'Execute something')],
      'query'
    );
    expect(result.tools).toHaveLength(1);
  });

  it('matches direct substring in description', async () => {
    const result = await searchWithTools(
      [createTool('execute', 'Run a SQL query')],
      'SQL'
    );
    expect(result.tools).toHaveLength(1);
  });

  it('matches multi-word query (all words must be present)', async () => {
    const result = await searchWithTools(
      [
        createTool('run_query', 'Execute SQL commands'),
        createTool('list_tables', 'Show database tables'),
      ],
      'run SQL'
    );
    expect(result.tools).toHaveLength(1);
    expect(result.tools[0].name).toBe('run_query');
  });

  it('supports short words (>=2 chars)', async () => {
    const result = await searchWithTools(
      [createTool('database_query', 'Query the db')],
      'db'
    );
    expect(result.tools).toHaveLength(1);
  });

  it('filters out single-char words', async () => {
    // Single char 'x' should be filtered, but 'db' matches
    const result = await searchWithTools(
      [createTool('database_tool', 'Access the db')],
      'x db'
    );
    expect(result.tools).toHaveLength(1);
  });

  it('is case insensitive', async () => {
    const result = await searchWithTools(
      [createTool('RunQuery', 'Execute SQL')],
      'RUNQUERY'
    );
    expect(result.tools).toHaveLength(1);
  });
});

// Tests for estimateToolTokens memoization
describe('estimateToolTokens memoization', () => {
  it('calculates reasonable token estimate', async () => {
    const tool = createTool('test_tool', 'A description');
    const connections = new Map([
      ['server', { toolsCache: [tool] }],
    ]);
    const pool = createMockPool({
      servers: [createServer('server')],
      connections,
    });

    const result = await searchAvailableTools(pool as any, 'test');

    // Should have name tokens + description tokens + schema tokens + 50 overhead
    // name: "test_tool" = 9 chars / 4 = ~3 tokens
    // description: "A description" = 13 chars / 4 = ~4 tokens
    // schema: {"type":"object","properties":{}} ~35 chars / 4 = ~9 tokens
    // + 50 overhead = roughly 66 tokens
    expect(result.tools[0].estimatedTokens).toBeGreaterThan(50);
    expect(result.tools[0].estimatedTokens).toBeLessThan(200);
  });

  it('memoization works (second call returns same result)', async () => {
    // Create a tool with specific inputSchema object reference
    const sharedSchema = { type: 'object', properties: { foo: { type: 'string' } } };
    const tool: ToolInfo = {
      name: 'memoized_tool',
      description: 'Test memoization',
      inputSchema: sharedSchema,
    };

    const connections = new Map([
      ['server', { toolsCache: [tool] }],
    ]);
    const pool = createMockPool({
      servers: [createServer('server')],
      connections,
    });

    // Spy on JSON.stringify to count calls
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    const initialCallCount = stringifySpy.mock.calls.length;

    // First call - should stringify
    const result1 = await searchAvailableTools(pool as any, 'memoized');
    const afterFirstCallCount = stringifySpy.mock.calls.length;

    // Second call with same tool object - should use cache
    const result2 = await searchAvailableTools(pool as any, 'memoized');
    const afterSecondCallCount = stringifySpy.mock.calls.length;

    // Both results should have same token estimate
    expect(result1.tools[0].estimatedTokens).toBe(result2.tools[0].estimatedTokens);

    // JSON.stringify should only be called once for the schema
    // (first call stringifies, second uses WeakMap cache)
    expect(afterSecondCallCount - afterFirstCallCount).toBe(0);

    stringifySpy.mockRestore();
  });
});
