import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@rokbot/protocol/acp': fileURLToPath(new URL('../packages/protocol/src/acp/connection.ts', import.meta.url)),
      '@rokbot/protocol': fileURLToPath(new URL('../packages/protocol/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 15000,
    env: {
      ELECTRON_OVERRIDE_DIST_PATH: '/tmp/rokbot-vitest-electron-noop',
    },
  },
});
