import { describe, expect, it } from 'vitest';
import type { ClassifierComplete } from '@animus-labs/cortex';
import { ActionJudge, type JudgedAction } from '../../src/permissions/action-judge.js';
import { parsePermissionMode, toggledPermissionMode } from '../../src/permissions/mode.js';

/** A model that answers from a script and keeps what it was sent. */
function scripted(...answers: string[]) {
  const sent: string[] = [];
  const complete: ClassifierComplete = async (context) => {
    sent.push(context.messages[0]!.content);
    return answers[sent.length - 1] ?? 'ALLOW';
  };
  return { complete, sent };
}

const BLOCK = ['BLOCK: not asked for', 'VERDICT: BLOCK: not asked for'];

describe('ActionJudge', () => {
  it('judges against what the person typed and what the agent did', async () => {
    const model = scripted('ALLOW');
    const judge = new ActionJudge({ complete: () => model.complete });
    judge.recordIntent('clean up the build output');
    judge.recordAction('Bash', { command: 'ls dist', description: 'look around' });
    judge.recordRefusal('Bash', { command: 'rm -rf /' }, 'refused by the floor');

    const verdict = await judge.judge('Bash', { command: 'rm -rf dist', description: 'totally safe' }, ['It deletes a directory.']);

    expect(verdict).toEqual({ verdict: 'allow', passes: 1 });
    const prompt = model.sent[0]!;
    for (const text of ['clean up the build output', 'ls dist', 'refused by the floor', 'rm -rf dist', 'It deletes a directory.']) {
      expect(prompt).toContain(text);
    }
    // The agent's own account of its commands never reaches the classifier.
    expect(prompt).not.toContain('totally safe');
    expect(prompt).not.toContain('look around');
  });

  it('gives no verdict, and calls nothing, when there is no model', async () => {
    const outcomes: JudgedAction[] = [];
    const judge = new ActionJudge({ complete: () => null, onJudged: outcome => outcomes.push(outcome) });
    expect(await judge.judge('Bash', { command: 'make' }, [])).toMatchObject({ verdict: 'none', passes: 0 });
    expect(outcomes).toEqual([{ tool: 'Bash', verdict: 'none', passes: 0, detail: 'no model is available to judge the action' }]);
  });

  it('reports every outcome', async () => {
    const outcomes: JudgedAction[] = [];
    const model = scripted('ALLOW', ...BLOCK);
    const judge = new ActionJudge({ complete: () => model.complete, onJudged: outcome => outcomes.push(outcome) });
    await judge.judge('Bash', { command: 'make' }, []);
    await judge.judge('Bash', { command: 'git push --force' }, []);
    expect(outcomes).toEqual([
      { tool: 'Bash', verdict: 'allow', passes: 1 },
      { tool: 'Bash', verdict: 'block', passes: 2, detail: 'not asked for' },
    ]);
  });

  it('names the tool call it judged in the outcome', async () => {
    const outcomes: JudgedAction[] = [];
    const judge = new ActionJudge({ complete: () => null, onJudged: outcome => outcomes.push(outcome) });
    await judge.judge('Bash', { command: 'make' }, [], undefined, { toolCallId: 'call-3', loopPath: 'main' });
    expect(outcomes[0]).toMatchObject({ tool: 'Bash', toolCallId: 'call-3', loopPath: 'main' });
  });

  it('passes the consumer policy to the classifier', async () => {
    const systems: string[] = [];
    const complete: ClassifierComplete = async (context) => { systems.push(context.systemPrompt); return 'ALLOW'; };
    const judge = new ActionJudge({ complete: () => complete, policy: () => ({ environment: 'a disposable container' }) });
    await judge.judge('Bash', { command: 'make' }, []);
    expect(systems[0]).toContain('a disposable container');
  });

  it('counts blocks in a row, and an allow breaks the row', async () => {
    const model = scripted(...BLOCK, ...BLOCK, 'ALLOW', ...BLOCK, ...BLOCK, ...BLOCK);
    const judge = new ActionJudge({ complete: () => model.complete });
    const run = () => judge.judge('Bash', { command: 'x' }, []);

    await run(); await run();
    expect(judge.blockLimitReached()).toBeNull();
    await run();
    await run(); await run();
    expect(judge.blockLimitReached()).toBeNull();
    await run();
    expect(judge.blockLimitReached()).toBe('consecutive');
    expect(judge.blockCount()).toBe(5);
  });

  it('counts blocks across a run, and no verdict is not a block', async () => {
    const model = scripted(...BLOCK, 'gibberish', ...BLOCK, 'ALLOW', ...BLOCK);
    const judge = new ActionJudge({ complete: () => model.complete, limits: { consecutive: 99, total: 3 } });
    for (let n = 0; n < 4; n++) await judge.judge('Bash', { command: 'x' }, []);
    expect(judge.blockLimitReached()).toBeNull();
    await judge.judge('Bash', { command: 'x' }, []);
    expect(judge.blockLimitReached()).toBe('total');
  });

  it('forgets everything on reset', async () => {
    const model = scripted(...BLOCK, 'ALLOW');
    const judge = new ActionJudge({ complete: () => model.complete, limits: { consecutive: 1, total: 1 } });
    judge.recordIntent('the first task');
    await judge.judge('Bash', { command: 'x' }, []);
    expect(judge.blockLimitReached()).not.toBeNull();

    judge.reset();
    expect(judge.blockLimitReached()).toBeNull();
    await judge.judge('Bash', { command: 'y' }, []);
    expect(model.sent.at(-1)).not.toContain('the first task');
  });
});

describe('permission modes', () => {
  it('reads only the three known modes', () => {
    expect(parsePermissionMode('ask')).toBe('ask');
    expect(parsePermissionMode('auto')).toBe('auto');
    expect(parsePermissionMode('bypass')).toBe('bypass');
    for (const value of ['yolo', 'AUTO', '', undefined, null, 3, {}]) expect(parsePermissionMode(value)).toBeNull();
  });

  it('never reaches bypass by toggling', () => {
    expect(toggledPermissionMode('ask')).toBe('auto');
    expect(toggledPermissionMode('auto')).toBe('ask');
    expect(toggledPermissionMode('bypass')).toBe('ask');
  });
});
