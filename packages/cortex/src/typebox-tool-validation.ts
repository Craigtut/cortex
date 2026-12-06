import { type JsonObject, validateToolArguments } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import type { CortexTool } from './tool-contract.js';

/** TypeBox stores refinements and codecs outside the JSON Schema Pi sees. */
function needsTypeBoxCheck(value: unknown, seen: Set<object>): boolean {
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  if (Type.IsRefine(value) || Type.IsCodec(value) || ('~kind' in value && 'format' in value)) return true;
  return Object.values(value).some(child => needsTypeBoxCheck(child, seen));
}

/** Preserve runtime checks for legacy tools before the permission hook sees the arguments. */
export function withTypeBoxValidation(tool: CortexTool): CortexTool {
  const schema = tool.parameters;
  if (tool.isMcp || !Type.IsSchema(schema) || !needsTypeBoxCheck(schema, new Set())) return tool;
  const declaration = { name: tool.name, description: tool.description, parameters: schema };
  return {
    ...tool,
    execute: (params, context) => tool.execute(params, context),
    prepareArguments(raw) {
      const args = tool.prepareArguments ? tool.prepareArguments(raw) : raw;
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(`Expected an object for ${tool.name}`);
      const parsed = validateToolArguments(declaration, {
        id: '', type: 'toolCall', name: tool.name, arguments: args as JsonObject,
      });
      if (!Value.Check(schema, parsed)) throw new Error(`Arguments failed TypeBox validation for ${tool.name}`);
      return parsed;
    },
  };
}
