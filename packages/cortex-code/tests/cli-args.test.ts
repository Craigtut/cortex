/**
 * The CLI's flags. `--compaction` chose between observational memory and
 * classic summarization; classic is gone, so the flag is an unknown
 * argument, not one that silently does nothing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { parseArgs } from '../src/cli-args.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function exitCodeOf(argv: string[]): { code: number | undefined; error: string } {
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((message: unknown) => { errors.push(String(message)); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let code: number | undefined;
  vi.spyOn(process, 'exit').mockImplementation(((exitCode?: number) => {
    code = exitCode;
    throw new Error('exit');
  }) as never);
  try {
    parseArgs(['node', 'cortex', ...argv], '0.0.0-test');
  } catch {
    // process.exit, stubbed
  }
  return { code, error: errors.join('\n') };
}

describe('parseArgs', () => {
  it('rejects --compaction as an unknown argument', () => {
    expect(exitCodeOf(['--compaction', 'observational'])).toEqual({
      code: 1,
      error: 'Unknown argument: --compaction',
    });
  });

  it('accepts the flags it still has', () => {
    // Precondition for the rejection above: parsing itself works.
    expect(exitCodeOf(['--dangerously-bypass-permissions', '--no-update-check']).code).toBeUndefined();
  });
});

describe('parseArgs permission flags', () => {
  const parse = (...argv: string[]) => parseArgs(['node', 'cortex', ...argv], '0.0.0-test');

  it('leaves the mode to config when no flag is passed', () => {
    expect(parse().permissionMode).toBeUndefined();
  });

  it('reads --permission-mode and --dangerously-bypass-permissions', () => {
    expect(parse('--permission-mode', 'ask').permissionMode).toBe('ask');
    expect(parse('--permission-mode', 'auto').permissionMode).toBe('auto');
    expect(parse('--permission-mode', 'bypass').permissionMode).toBe('bypass');
    expect(parse('--dangerously-bypass-permissions').permissionMode).toBe('bypass');
    expect(parse('--dangerously-bypass-permissions', '--permission-mode', 'bypass').permissionMode).toBe('bypass');
  });

  it('rejects an unknown mode, and two different modes', () => {
    expect(exitCodeOf(['--permission-mode', 'yes']).code).toBe(1);
    expect(exitCodeOf(['--permission-mode']).code).toBe(1);
    const conflict = exitCodeOf(['--permission-mode', 'ask', '--dangerously-bypass-permissions']);
    expect(conflict.code).toBe(1);
    expect(conflict.error).toContain('Conflicting permission modes');
  });

  it('fails on --yolo with one line naming the flag that replaced it', () => {
    const result = exitCodeOf(['--yolo']);
    expect(result.code).toBe(1);
    expect(result.error).toBe('--yolo was replaced by --dangerously-bypass-permissions.');
  });
});

describe('parseArgs display flags', () => {
  it('leaves the display mode to config when no flag is passed', () => {
    expect(parseArgs(['node', 'cortex'], '0.0.0-test').display).toBeUndefined();
  });

  it('reads --fullscreen and --inline', () => {
    expect(parseArgs(['node', 'cortex', '--fullscreen'], '0.0.0-test').display).toBe('fullscreen');
    expect(parseArgs(['node', 'cortex', '--inline'], '0.0.0-test').display).toBe('inline');
  });
});
