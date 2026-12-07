import { describe, it, expect } from 'vitest';
import { execUsageText, parseExecArgs } from '../../src/exec/args.js';

function args(argv: string[]) {
  const result = parseExecArgs(argv);
  if (result.kind !== 'run') throw new Error(`expected a run, got ${JSON.stringify(result)}`);
  return result.args;
}

function error(argv: string[]): string {
  const result = parseExecArgs(argv);
  if (result.kind !== 'error') throw new Error(`expected an error, got ${result.kind}`);
  return result.message;
}

describe('parseExecArgs', () => {
  it('defaults to plain output and leaves the permission mode, agent mode and sandbox to the run', () => {
    expect(args(['fix it'])).toMatchObject({
      prompt: 'fix it',
      json: false,
      permissionMode: undefined,
      duplex: undefined,
      sandbox: undefined,
      noWebFetch: false,
      maxCostUsd: undefined,
      includeReasoning: false,
    });
  });

  it('reads every flag', () => {
    expect(args([
      '--json', '-o', 'out.txt', '--model', 'm', '--provider', 'p', '--effort', 'high',
      '--duplex', '--permission-mode', 'auto', '--sandbox', 'off', '--no-web-fetch', '--max-cost', '2.5', '--resume', 'abc',
      '-C', '/work', '--include-reasoning', 'go',
    ])).toEqual({
      prompt: 'go',
      json: true,
      output: 'out.txt',
      model: 'm',
      provider: 'p',
      effort: 'high',
      duplex: true,
      permissionMode: 'auto',
      sandbox: 'off',
      noWebFetch: true,
      maxCostUsd: 2.5,
      resume: 'abc',
      continueLast: false,
      cd: '/work',
      includeReasoning: true,
    });
    expect(args(['--no-duplex', '--continue', '--output', 'x', '--cd', 'd']))
      .toMatchObject({ duplex: false, continueLast: true, output: 'x', cd: 'd', prompt: undefined });
  });

  it('accepts xhigh and max and lists them in exec help', () => {
    expect(args(['--effort', 'xhigh']).effort).toBe('xhigh');
    expect(args(['--effort', 'max']).effort).toBe('max');
    expect(execUsageText('test')).toContain('off, minimal, low, medium, high, xhigh, max');
  });

  it('treats a missing prompt and "-" as stdin', () => {
    expect(args([]).prompt).toBeUndefined();
    expect(args(['-']).prompt).toBe('-');
  });

  it('rejects bad values and conflicting flags', () => {
    expect(error(['--effort', 'extreme'])).toContain('--effort must be one of');
    expect(error(['--sandbox', 'jail'])).toContain('--sandbox must be one of');
    expect(error(['--max-cost', '-1'])).toContain('positive number');
    expect(error(['--max-cost', 'lots'])).toContain('positive number');
    expect(error(['--model'])).toBe('--model needs a value');
    expect(error(['--model', '--json'])).toBe('--model needs a value');
    expect(error(['--resume', 'a', '--continue'])).toContain('cannot be used together');
    expect(error(['two', 'prompts'])).toContain('one argument');
    expect(error(['--nope'])).toBe('Unknown option: --nope');
  });

  it('reads the permission mode flags', () => {
    expect(args(['--permission-mode', 'ask']).permissionMode).toBe('ask');
    expect(args(['--permission-mode', 'bypass']).permissionMode).toBe('bypass');
    expect(args(['--permission-mode', 'auto']).permissionMode).toBe('auto');
    expect(args(['--permission-mode', 'auto', '--permission-mode', 'auto']).permissionMode).toBe('auto');
  });

  it('rejects an unknown mode and two different modes', () => {
    expect(error(['--permission-mode', 'yes'])).toContain('--permission-mode must be one of ask, auto, bypass');
    expect(error(['--permission-mode'])).toBe('--permission-mode needs a value');
    expect(error(['--permission-mode', 'auto', '--permission-mode', 'bypass'])).toContain('Conflicting permission modes');
  });

  it('fails on a retired mode flag with one line naming what replaced it', () => {
    expect(error(['--yolo', 'go'])).toBe('--yolo was replaced by --permission-mode bypass.');
    expect(error(['--dangerously-bypass-permissions'])).toBe('--dangerously-bypass-permissions was replaced by --permission-mode bypass.');
    expect(error(['--auto'])).toBe('--auto was replaced by --permission-mode auto.');
  });

  it('asks for help', () => {
    expect(parseExecArgs(['--help']).kind).toBe('help');
    expect(parseExecArgs(['-h', 'x']).kind).toBe('help');
  });
});
