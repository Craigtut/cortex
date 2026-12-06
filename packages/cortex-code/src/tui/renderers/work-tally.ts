/**
 * The words a work block uses: which kind of work a tool call is, how to say
 * what it is doing ("Running npm test", "Read agent-loop.ts"), and the tally
 * of a whole stretch ("read 7 files, 6 searches, ran 4 commands (2 failed)").
 *
 * Pure functions over tool names, arguments, and details, so the phrasing is
 * tested without rendering anything.
 */

import type { DiffHunk } from '@animus-labs/cortex';
import { shortenPath } from './path-utils.js';
import { sanitizeTerminalLine } from './sanitize-terminal.js';

export type WorkCategory = 'read' | 'search' | 'command' | 'web' | 'change' | 'agent' | 'other';

const CATEGORY_OF: Record<string, WorkCategory> = {
  Read: 'read',
  Grep: 'search',
  Glob: 'search',
  Bash: 'command',
  WebFetch: 'web',
  Edit: 'change',
  Write: 'change',
  UndoEdit: 'change',
  SubAgent: 'agent',
};

export function categoryOf(toolName: string): WorkCategory {
  return CATEGORY_OF[toolName] ?? 'other';
}

/** One finished or running call, as the tally sees it. */
export interface TallyEntry {
  category: WorkCategory;
  /** The file a read or change touched, so repeats count once. */
  filePath?: string | undefined;
  failed: boolean;
  additions?: number | undefined;
  removals?: number | undefined;
}

/** The summary order: what the agent looked at, then what it did. */
const ORDER: readonly WorkCategory[] = ['read', 'search', 'command', 'web', 'change', 'agent', 'other'];

export interface TallyPart {
  text: string;
  failed: number;
  /** "+40 -12" for changes, rendered in diff colors by the caller. */
  additions?: number;
  removals?: number;
}

/**
 * The tally, one part per kind of work in a fixed order. Reads and changes
 * count distinct files; everything else counts calls.
 */
export function tallyParts(entries: readonly TallyEntry[]): TallyPart[] {
  const parts: TallyPart[] = [];
  for (const category of ORDER) {
    const inCategory = entries.filter((entry) => entry.category === category);
    if (inCategory.length === 0) continue;
    const failed = inCategory.filter((entry) => entry.failed).length;
    const count = category === 'read' || category === 'change'
      ? new Set(inCategory.map((entry, index) => entry.filePath ?? `#${index}`)).size
      : inCategory.length;
    const part: TallyPart = { text: phrase(category, count), failed };
    if (category === 'change') {
      part.additions = inCategory.reduce((sum, entry) => sum + (entry.additions ?? 0), 0);
      part.removals = inCategory.reduce((sum, entry) => sum + (entry.removals ?? 0), 0);
    }
    parts.push(part);
  }
  return parts;
}

function phrase(category: WorkCategory, n: number): string {
  switch (category) {
    case 'read': return `read ${n} ${plural('file', n)}`;
    case 'search': return `${n} ${plural('search', n, 'searches')}`;
    case 'command': return `ran ${n} ${plural('command', n)}`;
    case 'web': return `fetched ${n} ${plural('page', n)}`;
    case 'change': return `changed ${n} ${plural('file', n)}`;
    case 'agent': return `${n} ${plural('agent', n)}`;
    case 'other': return `${n} other ${plural('tool', n)}`;
  }
}

function plural(noun: string, n: number, pluralForm = `${noun}s`): string {
  return n === 1 ? noun : pluralForm;
}

/**
 * What a call does, in the present tense while it runs and the past once it
 * is done. Arguments are model-written, so the text is sanitized here.
 */
export function describeAction(toolName: string, args: Record<string, unknown>, running: boolean): string {
  const [present, past, target] = actionWords(toolName, args);
  const verb = running ? present : past;
  return sanitizeTerminalLine(target ? `${verb} ${target}` : verb);
}

function actionWords(toolName: string, args: Record<string, unknown>): [string, string, string] {
  const path = (key = 'file_path') => shortenPath(String(args[key] ?? args['path'] ?? ''));
  switch (toolName) {
    case 'Read': return ['Reading', 'Read', path()];
    case 'Grep': {
      const where = args['path'] ? ` in ${shortenPath(String(args['path']))}` : '';
      return ['Searching', 'Searched', `/${String(args['pattern'] ?? '')}/${where}`];
    }
    case 'Glob': return ['Finding', 'Found', String(args['pattern'] ?? '')];
    case 'Bash': return ['Running', 'Ran', firstLine(String(args['command'] ?? ''))];
    case 'WebFetch': return ['Fetching', 'Fetched', domainOf(String(args['url'] ?? ''))];
    case 'Edit': return ['Editing', 'Edited', path()];
    case 'Write': return ['Writing', 'Wrote', path()];
    case 'UndoEdit': return ['Undoing an edit to', 'Undid an edit to', path()];
    case 'SubAgent': return ['Delegating', 'Delegated', String(args['description'] ?? '')];
    case 'TaskOutput': return ['Checking', 'Checked', 'background task output'];
    default: return ['Using', 'Used', toolLabel(toolName)];
  }
}

/** "server: tool" for an MCP tool, the lowercased name otherwise. */
export function toolLabel(name: string): string {
  const bare = name.startsWith('mcp__') ? name.slice(5) : name;
  if (bare.includes('__')) {
    const [server, ...rest] = bare.split('__');
    return `${server}: ${rest.join('_')}`;
  }
  return bare.toLowerCase();
}

function firstLine(text: string): string {
  return text.split('\n')[0]!.trim();
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, 60);
  }
}

/** Lines added and removed in an Edit or Write diff. */
export function diffCounts(diff: readonly DiffHunk[] | null | undefined): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;
  for (const hunk of diff ?? []) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) additions += 1;
      else if (line.startsWith('-')) removals += 1;
    }
  }
  return { additions, removals };
}
