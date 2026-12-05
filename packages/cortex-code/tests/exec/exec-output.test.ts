import { describe, it, expect } from 'vitest';
import type { SessionStreamEvent } from '@animus-labs/cortex';
import { createJsonSink, createPlainSink, type ExecCompletedInfo, type OutputStream } from '../../src/exec/output.js';

function stream(isTTY = false): OutputStream & { text: () => string } {
  const chunks: string[] = [];
  return { isTTY, write: (chunk) => { chunks.push(chunk); return true; }, text: () => chunks.join('') };
}

function reply(seq: number, content: string): SessionStreamEvent {
  return {
    v: 1, type: 'log.entry', ts: 0,
    entry: { seq, type: 'reply', timestamp: 0, loopPath: 'talker', content, causedBy: null } as never,
  };
}

const completed: ExecCompletedInfo = {
  status: 'completed',
  exitCode: 0,
  finalReply: 'Done.',
  durationMs: 1500,
  usage: {
    total: { costUsd: 0.25, turns: 3, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    perLoop: {},
    utility: {},
  },
};

describe('JSON sink', () => {
  it('writes one object per line on stdout, framed by exec.started and exec.completed', () => {
    const stdout = stream();
    const stderr = stream();
    const sink = createJsonSink({ stdout, stderr });
    sink.started({
      cliVersion: '1', cwd: '/w', sessionId: 's', resumed: false,
      permissions: 'deny-asks', sandbox: { rung: 'off', status: null }, maxCostUsd: null,
    });
    sink.event(reply(1, 'hi'));
    sink.notice('a diagnostic');
    sink.completed(completed);

    const lines = stdout.text().trimEnd().split('\n').map((line) => JSON.parse(line) as { type: string; v: number });
    expect(lines.map((line) => line.type)).toEqual(['exec.started', 'log.entry', 'exec.completed']);
    expect(lines.every((line) => line.v === 1)).toBe(true);
    // Diagnostics never reach the reader of stdout.
    expect(stdout.text()).not.toContain('a diagnostic');
    expect(stderr.text()).toBe('a diagnostic\n');
  });
});

describe('plain sink', () => {
  it('puts the final reply on stdout and everything else on stderr', () => {
    const stdout = stream();
    const stderr = stream();
    const sink = createPlainSink({ stdout, stderr });
    sink.event(reply(1, 'On it.'));
    sink.event({ v: 1, type: 'tool.call_start', ts: 0, loopPath: 'reasoner', toolCallId: 't', toolName: 'Bash', args: { command: 'npm test' } });
    sink.event({
      v: 1, type: 'tool.call_end', ts: 0, loopPath: 'reasoner', toolCallId: 't', toolName: 'Bash',
      isError: true, error: 'exit 1', durationMs: 5, output: '', outputChars: 0,
    });
    sink.event(reply(2, 'Done.'));
    sink.completed(completed);

    expect(stdout.text()).toBe('Done.\n');
    const progress = stderr.text();
    expect(progress).toContain('On it.');
    expect(progress).toContain('> Bash npm test');
    expect(progress).toContain('Bash failed: exit 1');
    expect(progress).toContain('completed in 1.5s, 3 turns, $0.25');
  });

  it('does not repeat the answer when stdout and stderr are the same terminal', () => {
    const stdout = stream(true);
    const stderr = stream(true);
    const sink = createPlainSink({ stdout, stderr });
    sink.event(reply(1, 'Done.'));
    sink.completed(completed);
    expect(stdout.text()).toBe('');
    expect(stderr.text()).toContain('Done.');
  });

  it('still writes the answer to a terminal stdout when stderr goes elsewhere', () => {
    const stdout = stream(true);
    const sink = createPlainSink({ stdout, stderr: stream(false) });
    sink.event(reply(1, 'Done.'));
    sink.completed(completed);
    expect(stdout.text()).toBe('Done.\n');
  });

  it('reports a failure and its cause', () => {
    const stderr = stream();
    const sink = createPlainSink({ stdout: stream(), stderr });
    sink.completed({ ...completed, status: 'failed', exitCode: 1, finalReply: null, error: { category: 'budget', message: 'Cost limit of $1 reached' } });
    expect(stderr.text()).toContain('failed in 1.5s');
    expect(stderr.text()).toContain('budget: Cost limit of $1 reached');
  });
});
