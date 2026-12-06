import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { zodToTypebox } from '../../src/schema-converter.js';

describe('zodToTypebox', () => {
  it('converts a Zod object schema to a TypeBox schema with correct JSON Schema', async () => {
    const zodSchema = z.object({
      name: z.string(),
      age: z.number(),
    });

    const result = await zodToTypebox(zodSchema);

    expect(result).toBeDefined();
    expect(result.type).toBe('object');
    expect(result.properties).toBeDefined();
    expect(result.properties.name).toEqual({ type: 'string' });
    expect(result.properties.age).toEqual({ type: 'number' });
    expect(result.required).toContain('name');
    expect(result.required).toContain('age');
  });

  it('converts a Zod string schema', async () => {
    const zodSchema = z.string();
    const result = await zodToTypebox(zodSchema);
    expect(result.type).toBe('string');
  });

  it('converts a Zod v3 schema via zod-to-json-schema', async () => {
    const zodSchema = z3.object({
      legacy: z3.string(),
      count: z3.number(),
    });

    const result = await zodToTypebox(zodSchema);

    expect(result.type).toBe('object');
    expect(result.properties.legacy).toEqual({ type: 'string' });
    expect(result.properties.count).toEqual({ type: 'number' });
    expect(result.required).toEqual(expect.arrayContaining(['legacy', 'count']));
  });

  it('converts a Zod number schema', async () => {
    const zodSchema = z.number();
    const result = await zodToTypebox(zodSchema);
    expect(result.type).toBe('number');
  });

  it('converts a Zod schema with optional fields', async () => {
    const zodSchema = z.object({
      required: z.string(),
      optional: z.string().optional(),
    });

    const result = await zodToTypebox(zodSchema);

    expect(result.type).toBe('object');
    expect(result.required).toContain('required');
    if (result.required) {
      expect(result.required).not.toContain('optional');
    }
  });

  it('converts a Zod schema with nested objects', async () => {
    const zodSchema = z.object({
      user: z.object({
        name: z.string(),
        email: z.string(),
      }),
    });

    const result = await zodToTypebox(zodSchema);

    expect(result.type).toBe('object');
    expect(result.properties.user).toBeDefined();
    expect(result.properties.user.type).toBe('object');
    expect(result.properties.user.properties.name).toEqual({ type: 'string' });
    expect(result.properties.user.properties.email).toEqual({ type: 'string' });
  });

  it('converts a Zod array schema', async () => {
    const zodSchema = z.array(z.string());
    const result = await zodToTypebox(zodSchema);

    expect(result.type).toBe('array');
    expect(result.items).toEqual({ type: 'string' });
  });

  it('produces valid JSON Schema intermediate representation', async () => {
    const zodSchema = z.object({
      id: z.string(),
      count: z.number(),
      tags: z.array(z.string()),
      active: z.boolean(),
    });

    const result = await zodToTypebox(zodSchema);

    expect(result.type).toBe('object');
    expect(result.properties.id.type).toBe('string');
    expect(result.properties.count.type).toBe('number');
    expect(result.properties.tags.type).toBe('array');
    expect(result.properties.active.type).toBe('boolean');
    expect(result.required).toEqual(
      expect.arrayContaining(['id', 'count', 'tags', 'active']),
    );
  });
});

describe('tool argument preparation', () => {
  it('normalizes before approval, rejects invalid refinements and executes the approved value', async () => {
    const { runToolCall } = await import('@earendil-works/pi-agent-core');
    const { Type } = await import('typebox');
    const { zodToolParameters } = await import('../../src/schema-converter.js');
    const { withTypeBoxValidation } = await import('../../src/typebox-tool-validation.js');
    const schema = z.object({ name: z.string().trim().refine(text => text === 'approved') });
    const legacy = withTypeBoxValidation({
      name: 'legacy', description: '', parameters: Type.Object({ name: Type.Refine(Type.String(), text => text === 'approved') }),
      execute: async () => '',
    });
    const approved: unknown[] = [];
    const executed: unknown[] = [];
    const tools = [
      { name: 'zod', ...zodToolParameters(schema) }, legacy,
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
    expect((await call('legacy', 'invalid')).isError).toBe(true);
    expect((await call('zod', 'invalid')).isError).toBe(true);
    expect((await call('zod', ' approved ')).isError).toBe(false);
    expect(approved).toEqual([{ name: 'approved' }]);
    expect(executed).toEqual(approved);
  });
});
