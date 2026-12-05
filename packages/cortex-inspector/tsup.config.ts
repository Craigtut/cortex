import { defineConfig } from 'tsup';

// The hub is a CLI application. Every bare import stays an installed
// dependency; only the hub's own source is bundled.
export default defineConfig({
  entry: ['src/cli.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node24',
  external: [/^[^.]/],
  sourcemap: true,
  splitting: false,
  clean: false,
  // node:sqlite has no bare-name form, so the node: prefix must survive bundling.
  removeNodeProtocol: false,
});
