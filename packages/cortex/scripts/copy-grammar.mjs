// Copies the bash grammar into dist, beside the module that loads it
// (src/tools/bash/parse/grammar.ts). tsc only emits TypeScript, and the
// grammar's own package is a dev dependency: it carries a native addon and an
// install script that the published package must not pull in.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const grammar = createRequire(import.meta.url).resolve('tree-sitter-bash/tree-sitter-bash.wasm');
const target = join(packageRoot, 'dist', 'tools', 'bash', 'parse', 'tree-sitter-bash.wasm');

mkdirSync(dirname(target), { recursive: true });
copyFileSync(grammar, target);
// The grammar is MIT licensed; its notice travels with the copy.
copyFileSync(join(dirname(grammar), 'LICENSE'), `${target}.LICENSE`);
