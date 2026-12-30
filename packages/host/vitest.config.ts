import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  resolve: {
    alias: [
      { find: '@rokbot/protocol/acp', replacement: fileURLToPath(new URL('../protocol/src/acp/connection.ts', import.meta.url)) },
      { find: '@rokbot/protocol', replacement: fileURLToPath(new URL('../protocol/src/index.ts', import.meta.url)) },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
    pool: 'forks',
  },
});
