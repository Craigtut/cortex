// Copies the shell grammars into dist, beside the module that loads them
// (src/tools/bash/parse/grammar.ts). tsc only emits TypeScript, and each
// grammar's own package is a dev dependency: it carries a native addon and an
// install script that the published package must not pull in.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const targetDirectory = join(packageRoot, 'dist', 'tools', 'bash', 'parse');
const require = createRequire(import.meta.url);

// Both grammars are MIT licensed (tree-sitter-bash: Max Brunsfeld;
// tree-sitter-powershell: Airbus CERT). Each notice travels with its copy.
const grammars = [
  { package: 'tree-sitter-bash', file: 'tree-sitter-bash.wasm' },
  { package: 'tree-sitter-powershell', file: 'tree-sitter-powershell.wasm' },
];

mkdirSync(targetDirectory, { recursive: true });
for (const grammar of grammars) {
  const source = require.resolve(`${grammar.package}/${grammar.file}`);
  const target = join(targetDirectory, grammar.file);
  copyFileSync(source, target);
  copyFileSync(join(dirname(source), 'LICENSE'), `${target}.LICENSE`);
}
