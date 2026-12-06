import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BashParams } from '../../src/tools/bash/index.js';
import { parametersForPi, zodToolParameters } from '../../src/tool-schema.js';

describe('tool argument preparation', () => {
  it('preserves model argument coercion for built-ins without changing the transcript', () => {
    const tool = { name: 'Bash', parameters: BashParams, description: '', execute: async () => '' };
    const { parameters, prepareArguments } = parametersForPi(tool);
    expect(parameters).toMatchObject({ type: 'object', required: ['command'] });
    const raw = { command: 'pwd', background: 'false', timeout: '42', description: null };
    expect(prepareArguments!(raw)).toEqual({ command: 'pwd', background: false, timeout: 42 });
    expect(raw).toEqual({ command: 'pwd', background: 'false', timeout: '42', description: null });
  });

  it('advertises defaulted inputs as optional and preserves same-shape transforms', () => {
    const schema = z.object({ name: z.string().transform(s => s.toUpperCase()), count: z.number().default(2) });
    const tool = { name: 'probe', parameters: schema, description: '', execute: async () => '' };
    const { parameters, prepareArguments } = parametersForPi(tool);
    expect(parameters?.required).toEqual(['name']);
    expect(prepareArguments!({ name: 'one' })).toEqual({ name: 'ONE', count: 2 });
    const wrongShape = parametersForPi({ ...tool, parameters: z.object({ name: z.string().transform(Number) }) });
    expect(() => wrongShape.prepareArguments!({ name: '12' })).toThrow('declared input schema');
  });

  it('normalizes before approval, rejects invalid refinements and executes the approved value', async () => {
    const { runToolCall } = await import('@earendil-works/pi-agent-core');
    const schema = z.object({ name: z.string().trim().refine(text => text === 'approved') });
    const approved: unknown[] = [];
    const executed: unknown[] = [];
    const tools = [
      { name: 'zod', ...zodToolParameters(schema) },
      { name: 'native', ...parametersForPi({ name: 'native', parameters: schema, description: '', execute: async () => '' }) },
    ].map(tool => ({
      ...tool, description: '', label: tool.name,
      execute: async (_id: string, args: unknown) => {
        executed.push(args);
        return { content: [], details: {} };
      },
    }));
    const call = (name: string, value: string) => runToolCall({
      type: 'toolCall', id: name, name, arguments: { name: value },
    }, {
      tools: tools as Parameters<typeof runToolCall>[1]['tools'],
      assistantMessage: {} as Parameters<typeof runToolCall>[1]['assistantMessage'],
      context: { messages: [], tools: [] },
      beforeToolCall: async ({ args }) => { approved.push(args); return undefined; },
    });
    expect((await call('native', 'invalid')).isError).toBe(true);
    expect((await call('zod', 'invalid')).isError).toBe(true);
    expect((await call('zod', ' approved ')).isError).toBe(false);
    expect((await call('native', ' approved ')).isError).toBe(false);
    expect(approved).toEqual([{ name: 'approved' }, { name: 'approved' }]);
    expect(executed).toEqual(approved);
  });
});
