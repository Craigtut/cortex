/**
 * Loads the tree-sitter runtime and the bash grammar. Both are WebAssembly, so
 * nothing is compiled on install and every platform runs the same parser.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';

const GRAMMAR_FILE = 'tree-sitter-bash.wasm';

function grammarPath(): string {
  // The build copies the grammar beside this module (scripts/copy-grammar.mjs).
  const beside = fileURLToPath(new URL(`./${GRAMMAR_FILE}`, import.meta.url));
  if (existsSync(beside)) return beside;
  // Running from source: read it from the dev dependency it is copied from.
  return createRequire(import.meta.url).resolve(`tree-sitter-bash/${GRAMMAR_FILE}`);
}

let loading: Promise<Parser> | null = null;

/**
 * The shared bash parser. Parsing is synchronous once this resolves. A failed
 * load rejects and is retried on the next call; callers must treat a rejection
 * as "cannot analyse", never as "safe".
 */
export function loadBashGrammar(): Promise<Parser> {
  loading ??= (async () => {
    await Parser.init();
    const parser = new Parser();
    parser.setLanguage(await Language.load(grammarPath()));
    return parser;
  })().catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}
