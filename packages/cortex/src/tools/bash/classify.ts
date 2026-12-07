/**
 * Command classification: a coarse label (read, write, create, network,
 * safe-stdin, unknown) for a command, read from its text by program name,
 * git subcommand and output redirects.
 */

import { isAllowedExternalWriteTarget } from '../shared/critical-paths.js';
import { extractRedirectionWritePaths, splitOnShellOperators, tokenizeShellWords } from './shell-text.js';

export type CommandClassification =
  | 'read'
  | 'write'
  | 'create'
  | 'network'
  | 'safe-stdin'
  | 'unknown';

const UNIX_READ_COMMANDS = new Set([
  'cd', 'ls', 'find', 'cat', 'head', 'tail', 'sort', 'wc', 'diff',
  'grep', 'echo', 'pwd', 'env', 'which', 'file', 'stat', 'strings',
  'hexdump', 'less', 'more', 'tree', 'df', 'du',
]);

const UNIX_WRITE_COMMANDS = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'chmod', 'chown',
]);

const UNIX_CREATE_COMMANDS = new Set([
  'mkdir', 'touch', 'tee',
]);

const UNIX_NETWORK_COMMANDS = new Set([
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'nc', 'nmap',
]);

const UNIX_SAFE_STDIN_COMMANDS = new Set([
  'jq', 'cut', 'uniq', 'head', 'tail', 'tr', 'wc',
]);

const PS_READ_COMMANDS = new Set([
  'get-content', 'get-childitem', 'get-item', 'get-location',
  'select-string', 'compare-object', 'test-path', 'get-process',
  'dir', 'type', 'where',
]);

const PS_WRITE_COMMANDS = new Set([
  'remove-item', 'move-item', 'copy-item', 'set-content',
  'rename-item', 'set-itemproperty',
]);

const PS_CREATE_COMMANDS = new Set([
  'new-item', 'out-file', 'add-content',
]);

const PS_NETWORK_COMMANDS = new Set([
  'invoke-webrequest', 'invoke-restmethod', 'test-netconnection', 'ssh',
]);

/**
 * Git subcommands that are read-only.
 */
const GIT_READ_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'tag', 'remote', 'stash',
  'blame', 'shortlog', 'describe', 'rev-parse', 'ls-files', 'ls-tree',
]);

/**
 * Safe-stdin denied flags per binary.
 */
const SAFE_STDIN_DENIED_FLAGS: Record<string, Set<string>> = {
  grep: new Set(['-r', '-R', '-d', '-f', '--recursive', '--dereference-recursive', '--directories', '--file', '--exclude-from']),
  jq: new Set(['-f', '-L', '--from-file', '--library-path', '--argfile', '--rawfile', '--slurpfile']),
  sort: new Set(['-o', '-T', '--output', '--temporary-directory', '--compress-program', '--files0-from', '--random-source']),
  wc: new Set(['--files0-from']),
};

/**
 * Extract the command name from a single (non-compound) command string.
 */
function extractCommandName(singleCommand: string): string {
  const trimmed = singleCommand.trim();
  // Handle 'sed -i' specifically
  if (/^sed\s+.*-i/.test(trimmed)) return 'sed-i';

  // Get the first token (the command name)
  const tokens = trimmed.split(/\s+/);
  return (tokens[0] ?? '').toLowerCase();
}

/**
 * Risk ordering from lowest to highest. Used to pick the most dangerous
 * classification when a compound command contains multiple sub-commands.
 */
const CLASSIFICATION_RISK_ORDER: readonly CommandClassification[] = [
  'read',
  'safe-stdin',
  'create',
  'write',
  'network',
  'unknown',
];

/**
 * Return the higher-risk classification of two values.
 */
function higherRisk(a: CommandClassification, b: CommandClassification): CommandClassification {
  const aIdx = CLASSIFICATION_RISK_ORDER.indexOf(a);
  const bIdx = CLASSIFICATION_RISK_ORDER.indexOf(b);
  return aIdx >= bIdx ? a : b;
}

/**
 * Classify a single (non-compound) command by its potential impact.
 */
export function classifySingleCommand(singleCommand: string): CommandClassification {
  const tokens = tokenizeShellWords(singleCommand);
  // Discarding output (`2>/dev/null`) writes nothing, so it leaves a read a read.
  if (extractRedirectionWritePaths(tokens).some(target => !isAllowedExternalWriteTarget(target))) return 'write';

  const cmdName = extractCommandName(singleCommand);
  const isWindows = process.platform === 'win32';

  if (isWindows) {
    const psCmd = cmdName.toLowerCase();
    if (PS_READ_COMMANDS.has(psCmd)) return 'read';
    if (PS_WRITE_COMMANDS.has(psCmd)) return 'write';
    if (PS_CREATE_COMMANDS.has(psCmd)) return 'create';
    if (PS_NETWORK_COMMANDS.has(psCmd)) return 'network';
    // Handle PS aliases
    if (psCmd === 'curl' || psCmd === 'wget') return 'network';
    return 'unknown';
  }

  // Unix
  // Handle git subcommands
  if (cmdName === 'git') {
    const parts = singleCommand.trim().split(/\s+/);
    const subcommand = parts[1]?.toLowerCase();
    if (subcommand && GIT_READ_SUBCOMMANDS.has(subcommand)) return 'read';
    return 'unknown';
  }

  // Handle sed -i (write)
  if (cmdName === 'sed-i') return 'write';

  if (UNIX_READ_COMMANDS.has(cmdName)) return 'read';
  if (UNIX_WRITE_COMMANDS.has(cmdName)) return 'write';
  if (UNIX_CREATE_COMMANDS.has(cmdName)) return 'create';
  if (UNIX_NETWORK_COMMANDS.has(cmdName)) return 'network';

  // Check safe-stdin
  if (UNIX_SAFE_STDIN_COMMANDS.has(cmdName)) {
    // Verify no denied flags and no file args
    const tokens = singleCommand.trim().split(/\s+/);
    const deniedFlags = SAFE_STDIN_DENIED_FLAGS[cmdName];
    if (deniedFlags) {
      for (const token of tokens.slice(1)) {
        if (deniedFlags.has(token)) return 'unknown';
      }
    }
    // Check for path-like positional arguments (simple heuristic)
    const args = tokens.slice(1).filter((t) => !t.startsWith('-'));
    const hasPathArgs = args.some((a) => a.includes('/') || a.includes('.'));
    if (hasPathArgs) return 'unknown';

    return 'safe-stdin';
  }

  return 'unknown';
}

/**
 * Classify a command (potentially compound) by its potential impact.
 * For compound commands, returns the highest-risk classification
 * among all sub-commands.
 */
export function classifyCommand(command: string): CommandClassification {
  const subCommands = splitOnShellOperators(command);
  if (subCommands.length === 0) return 'unknown';

  let result: CommandClassification = classifySingleCommand(subCommands[0]!);
  for (let i = 1; i < subCommands.length; i++) {
    result = higherRisk(result, classifySingleCommand(subCommands[i]!));
  }
  return result;
}
