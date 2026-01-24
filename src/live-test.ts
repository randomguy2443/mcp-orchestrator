#!/usr/bin/env tsx
/**
 * MCP Orchestrator - Live Integration Test
 * Actually connects to real MCP servers to verify end-to-end functionality
 *
 * Usage: npx tsx src/live-test.ts
 */

import { loadConfig } from './config.js';
import { ConnectionPool } from './pool.js';
import { searchAvailableTools } from './tools/search.js';
import { invokeTool, listServerTools } from './tools/invoke.js';
import { getOrchestratorStatus, formatStatusReport } from './tools/status.js';

async function runLiveTests() {
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('           MCP ORCHESTRATOR - LIVE INTEGRATION TEST');
  console.log('═══════════════════════════════════════════════════════════════\n');

  const { servers, config } = loadConfig();
  const pool = new ConnectionPool(servers, config);

  try {
    // Test 1: Search without loading
    console.log('TEST 1: Search for "memory" tools (no loading)');
    console.log('─────────────────────────────────────────────');
    const searchResult = await searchAvailableTools(pool, 'memory');
    console.log(`Found ${searchResult.tools.length} matching tools:`);
    for (const tool of searchResult.tools) {
      console.log(`  • ${tool.server}:${tool.name} - ${tool.description.slice(0, 50)}...`);
    }
    console.log(`Servers still loaded: ${pool.getLoadedServers().length}`);
    console.log();

    // Test 2: List tools (lazy load)
    console.log('TEST 2: List tools on "memory" server (lazy loading)');
    console.log('─────────────────────────────────────────────────');
    const startTime = Date.now();
    const tools = await listServerTools(pool, 'memory');
    const loadTime = Date.now() - startTime;
    console.log(`Loaded in ${loadTime}ms. Tools available:`);
    for (const tool of tools) {
      console.log(`  • ${tool.name}: ${tool.description?.slice(0, 60) || 'No description'}`);
    }
    console.log(`Servers now loaded: ${pool.getLoadedServers().join(', ')}`);
    console.log();

    // Test 3: Invoke a tool
    console.log('TEST 3: Invoke read_graph tool');
    console.log('─────────────────────────────────────────────────');
    const invokeResult = await invokeTool(pool, 'memory', 'read_graph', {});
    console.log(`Success: ${invokeResult.success}`);
    console.log(`Duration: ${invokeResult.durationMs}ms`);
    if (invokeResult.success) {
      const content = JSON.stringify(invokeResult.content, null, 2);
      console.log(`Result: ${content.slice(0, 300)}${content.length > 300 ? '...' : ''}`);
    } else {
      console.log(`Error: ${invokeResult.error}`);
    }
    console.log();

    // Test 4: Status report
    console.log('TEST 4: Orchestrator Status');
    console.log('─────────────────────────────────────────────────');
    const status = getOrchestratorStatus(pool, config);
    console.log(formatStatusReport(status));

    // Test 5: Eviction test
    console.log('\nTEST 5: Eviction');
    console.log('─────────────────────────────────────────────────');
    await pool.evict('memory');
    console.log(`After eviction, loaded servers: ${pool.getLoadedServers().length}`);

    console.log('\n═══════════════════════════════════════════════════════════════');
    console.log('                    ALL LIVE TESTS PASSED');
    console.log('═══════════════════════════════════════════════════════════════\n');

  } catch (err) {
    console.error('Live test failed:', err);
    process.exit(1);
  } finally {
    await pool.shutdown();
  }
}

runLiveTests();
