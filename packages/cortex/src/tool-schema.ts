import { compile } from '@earendil-works/pi-schema';
import { formats } from '@earendil-works/pi-schema/formats';
import { z } from 'zod';
import type { CortexTool } from './tool-contract.js';

/** Explicit Pi declaration for callers that need to parse raw arguments before Pi coerces them. */
export function zodToolParameters<T extends z.ZodObject>(schema: T) {
  return {
    parameters: z.toJSONSchema(schema, { target: 'draft-7' }),
    prepareArguments: (args: unknown): z.output<T> => schema.parse(args),
  };
}

const declarations = new WeakMap<z.ZodObject, ReturnType<typeof zodToolParameters>>();

/** Preserve Pi's wire coercions, then run Zod before either permission checks or execution. */
export function parametersForPi(tool: CortexTool) {
  const schema = tool.parameters;
  if (!(schema instanceof z.ZodObject)) {
    if (schema && typeof schema === 'object' && 'safeParse' in schema && typeof schema.safeParse === 'function') {
      throw new TypeError(`Tool "${tool.name}" requires a Zod 4 object schema or plain JSON Schema.`);
    }
    return {};
  }

  let declaration = declarations.get(schema);
  if (!declaration) {
    const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
    const validator = compile(parameters, { formats, coerce: true, unresolvedRefs: 'reject' });
    declaration = {
      parameters,
      prepareArguments(raw) {
        const parsed = schema.parse(validator.coerce(raw));
        // Pi validates this value again before approval. A transform that changes the wire
        // type must fail here rather than have Pi silently coerce the result back.
        if (!validator.check(parsed)) throw new Error('Parsed tool arguments do not match the declared input schema');
        return parsed;
      },
    };
    declarations.set(schema, declaration);
  }

  const prepareRaw = tool.prepareArguments;
  if (!prepareRaw) return declaration;
  const { parameters, prepareArguments } = declaration;
  return { parameters, prepareArguments: (raw: unknown) => prepareArguments(prepareRaw(raw)) };
}
