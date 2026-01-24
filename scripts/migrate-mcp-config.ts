#!/usr/bin/env tsx
/**
 * Migration helper: Convert existing ~/.mcp.json to .mcp-orchestrator.json
 *
 * Usage: npx tsx scripts/migrate-mcp-config.ts [input] [output]
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

interface ExistingMcpConfig {
  mcpServers: Record<string, {
    command: string;
    args: string[];
    env?: Record<string, string>;
  }>;
}

interface OrchestratorConfig {
  mcpServers: Record<string, {
    command: string;
    args: string[];
    env?: Record<string, string>;
    lazyLoad: {
      enabled: boolean;
      layer: string;
      activationTriggers: string[];
      estimatedTokens: number;
      serverInstructions: string;
      cooldownSeconds: number;
      maxConcurrentCalls: number;
    };
  }>;
  lazyLoadConfig: {
    globalEnabled: boolean;
    contextThresholdPercent: number;
    maxConcurrentLayer2Servers: number;
    toolSearchEnabled: boolean;
    cacheSchemas: boolean;
    schemaCacheTTLSeconds: number;
  };
}

// Heuristics for estimating token costs and layers
const SERVER_HEURISTICS: Record<string, { tokens: number; layer: string; triggers: string[] }> = {
  'filesystem': { tokens: 2500, layer: 'LAYER_1', triggers: ['file', 'directory', 'read', 'write', 'list', 'tree'] },
  'memory': { tokens: 1500, layer: 'LAYER_1', triggers: ['memory', 'remember', 'knowledge', 'entity', 'relation'] },
  'sequential-thinking': { tokens: 500, layer: 'LAYER_1', triggers: ['think', 'reason', 'analyze', 'step'] },
  'git': { tokens: 2000, layer: 'LAYER_1', triggers: ['git', 'commit', 'branch', 'diff', 'log'] },
  'github': { tokens: 3000, layer: 'LAYER_2', triggers: ['github', 'pr', 'pull request', 'issue', 'repo'] },
  'playwright': { tokens: 4000, layer: 'LAYER_2', triggers: ['browser', 'screenshot', 'navigate', 'click', 'page'] },
  'puppeteer': { tokens: 3500, layer: 'LAYER_2', triggers: ['browser', 'puppeteer', 'screenshot', 'chrome'] },
  'postgres': { tokens: 2500, layer: 'LAYER_2', triggers: ['postgres', 'sql', 'database', 'query'] },
  'sqlite': { tokens: 2000, layer: 'LAYER_2', triggers: ['sqlite', 'sql', 'database'] },
  'slack': { tokens: 2000, layer: 'LAYER_2', triggers: ['slack', 'message', 'channel', 'notify'] },
  'fetch': { tokens: 1000, layer: 'LAYER_1', triggers: ['fetch', 'http', 'url', 'request'] },
  'time': { tokens: 500, layer: 'LAYER_1', triggers: ['time', 'timezone', 'date'] },
  'sentry': { tokens: 2500, layer: 'LAYER_2', triggers: ['sentry', 'error', 'exception', 'trace'] },
  'linear': { tokens: 2000, layer: 'LAYER_2', triggers: ['linear', 'issue', 'ticket', 'sprint'] },
  'jira': { tokens: 3000, layer: 'LAYER_2', triggers: ['jira', 'issue', 'ticket', 'sprint', 'atlassian'] },
  'confluence': { tokens: 2500, layer: 'LAYER_2', triggers: ['confluence', 'wiki', 'page', 'document'] },
  'snowflake': { tokens: 8000, layer: 'LAYER_2', triggers: ['snowflake', 'warehouse', 'data'] },
  'bigquery': { tokens: 6000, layer: 'LAYER_2', triggers: ['bigquery', 'bq', 'google', 'warehouse'] },
  'terraform': { tokens: 12000, layer: 'LAYER_2', triggers: ['terraform', 'infrastructure', 'provision', 'iac'] },
  'aws': { tokens: 15000, layer: 'LAYER_2', triggers: ['aws', 'amazon', 's3', 'ec2', 'lambda'] },
};

function inferServerHeuristics(name: string, command: string, args: string[]): { tokens: number; layer: string; triggers: string[] } {
  // Check for known server patterns
  const fullCommand = `${command} ${args.join(' ')}`.toLowerCase();

  for (const [key, value] of Object.entries(SERVER_HEURISTICS)) {
    if (name.toLowerCase().includes(key) || fullCommand.includes(key)) {
      return value;
    }
  }

  // Default heuristics
  return {
    tokens: 3000,
    layer: 'LAYER_2',
    triggers: [name.toLowerCase()],
  };
}

function migrate(inputPath: string, outputPath: string): void {
  console.log(`Reading from: ${inputPath}`);

  if (!existsSync(inputPath)) {
    console.error(`Error: Input file not found: ${inputPath}`);
    process.exit(1);
  }

  const input: ExistingMcpConfig = JSON.parse(readFileSync(inputPath, 'utf-8'));

  const output: OrchestratorConfig = {
    mcpServers: {},
    lazyLoadConfig: {
      globalEnabled: true,
      contextThresholdPercent: 10,
      maxConcurrentLayer2Servers: 3,
      toolSearchEnabled: true,
      cacheSchemas: true,
      schemaCacheTTLSeconds: 3600,
    },
  };

  let totalEstimatedTokens = 0;

  for (const [name, server] of Object.entries(input.mcpServers || {})) {
    const heuristics = inferServerHeuristics(name, server.command, server.args);
    totalEstimatedTokens += heuristics.tokens;

    output.mcpServers[name] = {
      command: server.command,
      args: server.args,
      env: server.env,
      lazyLoad: {
        enabled: true,
        layer: heuristics.layer,
        activationTriggers: heuristics.triggers,
        estimatedTokens: heuristics.tokens,
        serverInstructions: `${name} MCP server`,
        cooldownSeconds: heuristics.layer === 'LAYER_1' ? 60 : 30,
        maxConcurrentCalls: 5,
      },
    };

    console.log(`  ✓ ${name}: ${heuristics.layer}, ~${heuristics.tokens} tokens`);
  }

  writeFileSync(outputPath, JSON.stringify(output, null, 2));

  console.log(`\nMigration complete!`);
  console.log(`  Servers migrated: ${Object.keys(output.mcpServers).length}`);
  console.log(`  Total estimated tokens (if all loaded): ${totalEstimatedTokens.toLocaleString()}`);
  console.log(`  With orchestrator: ~800 tokens + lazy loading`);
  console.log(`\nOutput written to: ${outputPath}`);
  console.log(`\nNext steps:`);
  console.log(`  1. Review and customize ${outputPath}`);
  console.log(`  2. Update activation triggers for your workflow`);
  console.log(`  3. Add serverInstructions for better discoverability`);
  console.log(`  4. Configure Claude Code to use the orchestrator`);
}

// CLI
const args = process.argv.slice(2);
const inputPath = args[0] || join(homedir(), '.mcp.json');
const outputPath = args[1] || join(process.cwd(), '.mcp-orchestrator.json');

migrate(inputPath, outputPath);
