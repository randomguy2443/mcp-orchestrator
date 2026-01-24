#!/usr/bin/env tsx
/**
 * MCP Orchestrator - Integration Tests
 *
 * Usage: npx tsx src/test.ts
 */

import { loadConfig, matchesTrigger } from './config.js';
import { ConnectionPool } from './pool.js';
import { searchAvailableTools } from './tools/search.js';
import { getOrchestratorStatus, formatStatusReport } from './tools/status.js';

async function runTests() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('           MCP ORCHESTRATOR - INTEGRATION TESTS');
  console.log('═══════════════════════════════════════════════════════════════\n');

  let passed = 0;
  let failed = 0;

  function test(name: string, fn: () => boolean | Promise<boolean>) {
    return (async () => {
      try {
        const result = await fn();
        if (result) {
          console.log(`  ✓ ${name}`);
          passed++;
        } else {
          console.log(`  ✗ ${name} (assertion failed)`);
          failed++;
        }
      } catch (err) {
        console.log(`  ✗ ${name}`);
        console.log(`    Error: ${err}`);
        failed++;
      }
    })();
  }

  // Test: Configuration Loading
  console.log('Configuration Loading:');

  await test('loads config from file', () => {
    const { servers, config } = loadConfig();
    return servers.length > 0 && config.globalEnabled === true;
  });

  await test('servers have required fields', () => {
    const { servers } = loadConfig();
    return servers.every(s =>
      s.name &&
      s.config.command &&
      s.lazyLoad.layer &&
      s.lazyLoad.activationTriggers.length > 0
    );
  });

  // Test: Trigger Matching
  console.log('\nTrigger Matching:');

  await test('exact match works', () => {
    return matchesTrigger('filesystem', ['filesystem', 'file']);
  });

  await test('substring match works', () => {
    return matchesTrigger('read the file', ['file', 'read']);
  });

  await test('glob pattern works', () => {
    return matchesTrigger('navigator sync status', ['navigator.*sync']);
  });

  await test('case insensitive', () => {
    return matchesTrigger('SNOWFLAKE warehouse', ['snowflake']);
  });

  await test('no false positives', () => {
    return !matchesTrigger('hello world', ['github', 'database']);
  });

  // Test: Connection Pool
  console.log('\nConnection Pool:');

  const { servers, config } = loadConfig();
  const pool = new ConnectionPool(servers, config);

  await test('pool initializes with servers', () => {
    return pool.getAllServers().length > 0;
  });

  await test('no connections initially', () => {
    return pool.getLoadedServers().length === 0;
  });

  await test('getServer returns correct server', () => {
    const allServers = pool.getAllServers();
    if (allServers.length === 0) return true;
    const server = pool.getServer(allServers[0].name);
    return server?.name === allServers[0].name;
  });

  // Test: Search (without loading servers)
  console.log('\nSearch (No Loading):');

  await test('search returns results for matching query', async () => {
    const result = await searchAvailableTools(pool, 'file');
    return result.tools.length > 0;
  });

  await test('search returns empty for non-matching query', async () => {
    const result = await searchAvailableTools(pool, 'xyznonexistent123');
    return result.tools.length === 0;
  });

  await test('search does not load servers', async () => {
    await searchAvailableTools(pool, 'filesystem');
    return pool.getLoadedServers().length === 0;
  });

  // Test: Status Reporting
  console.log('\nStatus Reporting:');

  await test('status reports available servers', () => {
    const status = getOrchestratorStatus(pool, config);
    return status.availableServers.length > 0;
  });

  await test('status shows no loaded servers initially', () => {
    const status = getOrchestratorStatus(pool, config);
    return status.loadedServers.length === 0;
  });

  await test('formatStatusReport produces output', () => {
    const status = getOrchestratorStatus(pool, config);
    const report = formatStatusReport(status);
    return report.includes('MCP ORCHESTRATOR STATUS');
  });

  // Summary
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`  Results: ${passed} passed, ${failed} failed`);
  console.log('═══════════════════════════════════════════════════════════════\n');

  // Cleanup
  await pool.shutdown();

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('Test runner error:', err);
  process.exit(1);
});
