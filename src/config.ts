/**
 * MCP Orchestrator - Configuration Loader
 * Loads and validates orchestrator configuration from .mcp-orchestrator.json
 *
 * Deep review fixes:
 * - DR11: Redact env var names in warning logs (security)
 * - DR12: Validate cooldownSeconds during config load
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import type { ConfigFile, OrchestratorConfig, ManagedServer, LazyLoadConfig } from './types.js';

/**
 * Expands environment variables in the format ${VAR_NAME}
 * Returns undefined if the referenced variable doesn't exist (security: don't pass empty strings)
 */
export function expandEnvVars(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;

  const expanded: Record<string, string> = {};
  const envVarPattern = /\$\{([^}]+)\}/g;

  for (const [key, value] of Object.entries(env)) {
    let expandedValue = value;
    let match: RegExpExecArray | null;

    // Reset regex state
    envVarPattern.lastIndex = 0;

    while ((match = envVarPattern.exec(value)) !== null) {
      const varName = match[1];
      const envValue = process.env[varName];

      if (envValue === undefined) {
        // DR11 fix: Redact full env var name to avoid leaking credential names in logs
        const redactedName = varName.length > 4
          ? `${varName.substring(0, 2)}...${varName.substring(varName.length - 2)}`
          : '****';
        console.error(`[config] Warning: Environment variable ${redactedName} is not set`);
        // Skip this env var entirely if the referenced variable doesn't exist
        // This prevents passing empty credentials which could cause confusing auth errors
        continue;
      }

      expandedValue = expandedValue.replace(match[0], envValue);
    }

    // Only include if we successfully expanded (or no expansion needed)
    if (!value.includes('${') || !expandedValue.includes('${')) {
      expanded[key] = expandedValue;
    }
  }

  return Object.keys(expanded).length > 0 ? expanded : undefined;
}

const DEFAULT_CONFIG: OrchestratorConfig = {
  globalEnabled: true,
  contextThresholdPercent: 10,
  maxConcurrentLayer2Servers: 3,
  // ISSUE-3: Removed dead config knobs (toolSearchEnabled, cacheSchemas, schemaCacheTTLSeconds)
};

const DEFAULT_LAZY_LOAD: LazyLoadConfig = {
  enabled: true,
  layer: 'LAYER_2',
  activationTriggers: [],
  estimatedTokens: 5000,
  cooldownSeconds: 30,
  maxConcurrentCalls: 5,
};

export function loadConfig(): { servers: ManagedServer[]; config: OrchestratorConfig } {
  const configPaths = [
    join(process.cwd(), '.mcp-orchestrator.json'),
    join(homedir(), '.mcp-orchestrator.json'),
    join(homedir(), '.config', 'mcp-orchestrator', 'config.json'),
  ];

  let configFile: ConfigFile | null = null;

  for (const configPath of configPaths) {
    if (existsSync(configPath)) {
      try {
        const content = readFileSync(configPath, 'utf-8');
        configFile = JSON.parse(content) as ConfigFile;
        console.error(`[orchestrator] Loaded config from ${configPath}`);
        break;
      } catch (err) {
        console.error(`[orchestrator] Failed to parse ${configPath}:`, err);
      }
    }
  }

  if (!configFile) {
    console.error('[orchestrator] No config file found, using defaults');
    return { servers: [], config: DEFAULT_CONFIG };
  }

  const servers: ManagedServer[] = [];

  for (const [name, serverDef] of Object.entries(configFile.mcpServers || {})) {
    // DR12 fix: Validate cooldownSeconds
    const cooldownSeconds = serverDef.lazyLoad?.cooldownSeconds ?? DEFAULT_LAZY_LOAD.cooldownSeconds;
    if (typeof cooldownSeconds !== 'number' || cooldownSeconds < 0 || !Number.isFinite(cooldownSeconds)) {
      console.error(`[config] Warning: Invalid cooldownSeconds for "${name}" (${cooldownSeconds}), using default ${DEFAULT_LAZY_LOAD.cooldownSeconds}`);
    }

    // DR12 fix: Validate maxConcurrentCalls
    const maxConcurrentCalls = serverDef.lazyLoad?.maxConcurrentCalls ?? DEFAULT_LAZY_LOAD.maxConcurrentCalls;
    if (typeof maxConcurrentCalls !== 'number' || maxConcurrentCalls < 1 || !Number.isFinite(maxConcurrentCalls)) {
      console.error(`[config] Warning: Invalid maxConcurrentCalls for "${name}" (${maxConcurrentCalls}), using default ${DEFAULT_LAZY_LOAD.maxConcurrentCalls}`);
    }

    servers.push({
      name,
      config: {
        command: serverDef.command,
        args: serverDef.args,
        env: serverDef.env,
      },
      lazyLoad: {
        ...DEFAULT_LAZY_LOAD,
        ...serverDef.lazyLoad,
        activationTriggers: serverDef.lazyLoad?.activationTriggers || [name],
        // Use validated values (fall back to defaults if invalid)
        cooldownSeconds: (typeof cooldownSeconds === 'number' && cooldownSeconds >= 0 && Number.isFinite(cooldownSeconds))
          ? cooldownSeconds
          : DEFAULT_LAZY_LOAD.cooldownSeconds,
        maxConcurrentCalls: (typeof maxConcurrentCalls === 'number' && maxConcurrentCalls >= 1 && Number.isFinite(maxConcurrentCalls))
          ? maxConcurrentCalls
          : DEFAULT_LAZY_LOAD.maxConcurrentCalls,
      },
    });
  }

  const config: OrchestratorConfig = {
    ...DEFAULT_CONFIG,
    ...configFile.lazyLoadConfig,
  };

  return { servers, config };
}

export function matchesTrigger(query: string, triggers: string[]): boolean {
  const lowerQuery = query.toLowerCase();

  for (const trigger of triggers) {
    // Support simple glob patterns with .*
    if (trigger.includes('.*')) {
      const parts = trigger.toLowerCase().split('.*');
      let lastIndex = 0;
      let matches = true;

      for (const part of parts) {
        if (part === '') continue;
        const index = lowerQuery.indexOf(part, lastIndex);
        if (index === -1) {
          matches = false;
          break;
        }
        lastIndex = index + part.length;
      }

      if (matches) return true;
    } else {
      // Exact substring match
      if (lowerQuery.includes(trigger.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}
