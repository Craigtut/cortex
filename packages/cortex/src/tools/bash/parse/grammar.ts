/**
 * Loads the tree-sitter runtime and the shell grammars. All are WebAssembly,
 * so nothing is compiled on install and every platform runs the same parsers.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Language, Parser } from 'web-tree-sitter';

interface Grammar {
  /** The dev dependency the grammar is copied from. */
  package: string;
  file: string;
}

const BASH: Grammar = { package: 'tree-sitter-bash', file: 'tree-sitter-bash.wasm' };
const POWERSHELL: Grammar = { package: 'tree-sitter-powershell', file: 'tree-sitter-powershell.wasm' };

function grammarPath(grammar: Grammar): string {
  // The build copies each grammar beside this module (scripts/copy-grammar.mjs).
  const beside = fileURLToPath(new URL(`./${grammar.file}`, import.meta.url));
  if (existsSync(beside)) return beside;
  // Running from source: read it from the dev dependency it is copied from.
  return createRequire(import.meta.url).resolve(`${grammar.package}/${grammar.file}`);
}

const loading = new Map<Grammar, Promise<Parser>>();

/**
 * One shared parser per grammar. Parsing is synchronous once this resolves. A
 * failed load rejects and is retried on the next call; callers must treat a
 * rejection as "cannot analyse", never as "safe".
 */
function load(grammar: Grammar): Promise<Parser> {
  let pending = loading.get(grammar);
  if (!pending) {
    pending = (async () => {
      await Parser.init();
      const parser = new Parser();
      parser.setLanguage(await Language.load(grammarPath(grammar)));
      return parser;
    })().catch((error: unknown) => {
      loading.delete(grammar);
      throw error;
    });
    loading.set(grammar, pending);
  }
  return pending;
}

/** The shared bash parser. */
export function loadBashGrammar(): Promise<Parser> {
  return load(BASH);
}

/** The shared PowerShell parser. */
export function loadPowerShellGrammar(): Promise<Parser> {
  return load(POWERSHELL);
}
