import { describe, it, expect } from 'vitest';
import { parseExecArgs } from '../../src/exec/args.js';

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
  it('defaults to plain output, deny-asks, config-decided mode and sandbox', () => {
    expect(args(['fix it'])).toMatchObject({
      prompt: 'fix it',
      json: false,
      yolo: false,
      duplex: undefined,
      sandbox: undefined,
      maxCostUsd: undefined,
      includeReasoning: false,
    });
  });

  it('reads every flag', () => {
    expect(args([
      '--json', '-o', 'out.txt', '--model', 'm', '--provider', 'p', '--effort', 'high',
      '--duplex', '--yolo', '--sandbox', 'off', '--max-cost', '2.5', '--resume', 'abc',
      '-C', '/work', '--include-reasoning', 'go',
    ])).toEqual({
      prompt: 'go',
      json: true,
      output: 'out.txt',
      model: 'm',
      provider: 'p',
      effort: 'high',
      duplex: true,
      yolo: true,
      sandbox: 'off',
      maxCostUsd: 2.5,
      resume: 'abc',
      continueLast: false,
      cd: '/work',
      includeReasoning: true,
    });
    expect(args(['--no-duplex', '--continue', '--output', 'x', '--cd', 'd']))
      .toMatchObject({ duplex: false, continueLast: true, output: 'x', cd: 'd', prompt: undefined });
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

  it('asks for help', () => {
    expect(parseExecArgs(['--help']).kind).toBe('help');
    expect(parseExecArgs(['-h', 'x']).kind).toBe('help');
  });
});
