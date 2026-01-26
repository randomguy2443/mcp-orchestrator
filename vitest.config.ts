import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Test file pattern
    include: ['src/**/*.test.ts'],

    // Environment
    environment: 'node',

    // Coverage configuration
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: [
        'node_modules/',
        'dist/',
        '**/*.test.ts',
        'vitest.config.ts',
      ],
    },

    // TypeScript support via esbuild (built into Vitest)
    // No additional config needed for ESM + TypeScript
  },
});
