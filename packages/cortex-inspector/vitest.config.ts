import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Tests run against Cortex source, like cortex-code's suite, so a protocol
// change is seen here without a rebuild.
const inspectorSource = fileURLToPath(new URL('../cortex/src/inspector/index.ts', import.meta.url));

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 10000,
  },
  resolve: {
    alias: [{ find: /^@animus-labs\/cortex\/inspector$/, replacement: inspectorSource }],
  },
});
