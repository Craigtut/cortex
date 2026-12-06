import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { z } from 'zod';
import { unwrapModel, type CortexModel } from './model-wrapper.js';
import { forcedToolChoiceFor } from './tool-choice.js';

/** Providers receive the JSON input shape. Zod refinements and transforms run locally on the reply. */
export function structuredCompletionRequest(model: CortexModel, schema: unknown, tool: unknown) {
  if (isRecord(schema) && typeof schema['safeParse'] === 'function' && !(schema instanceof z.ZodType)) {
    throw new TypeError('Structured completion requires a Zod 4 schema or plain JSON Schema.');
  }
  const parameters = schema instanceof z.ZodType
    ? z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
    : schema;
  if (model.capabilities?.structuredOutput === 'json-schema') {
    return { context: {}, options: { jsonSchema: parameters } };
  }
  if (!isRecord(tool)) throw new TypeError('Structured completion requires a tool declaration.');
  return {
    context: { tools: [{ ...tool, parameters }] },
    options: { toolChoice: forcedToolChoiceFor(unwrapModel(model)) },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The same parser serves native JSON replies, forced tool arguments and the CLI text fallback. */
export function parseStructuredOutput(value: unknown, schema: unknown): Record<string, unknown> {
  if (schema instanceof z.ZodType) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new Error('Structured completion does not match the requested JSON schema', { cause: parsed.error });
    if (isRecord(parsed.data)) return parsed.data;
  } else if (isRecord(value) && (isRecord(schema) || typeof schema === 'boolean') && compile(schema, { formats }).check(value)) {
    return value;
  }
  throw new Error('Structured completion does not match the requested JSON schema');
}

export function parseSchemaCompletion(result: unknown, schema: unknown): Record<string, unknown> {
  const message = result as { stopReason?: string; content?: Array<{ type: string; text?: string }> };
  if (message.stopReason === 'length') throw new Error('Structured completion reached its output limit');
  const text = message.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('') ?? '';
  return parseStructuredOutput(JSON.parse(text), schema);
}
