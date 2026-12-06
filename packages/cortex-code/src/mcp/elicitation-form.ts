/**
 * MCP elicitation forms: the requested JSON Schema turned into fields the
 * TUI can ask one at a time, and the validation each answer passes before it
 * goes back to the server.
 *
 * The spec restricts forms to a flat object of primitives: strings (with an
 * optional format and length bounds), numbers and integers (with bounds),
 * booleans, single-select enums (`enum`, or `oneOf` of const/title) and
 * multi-select arrays (`items.enum`, or `items.anyOf` of const/title).
 * Anything else is reported as unsupported rather than guessed at.
 */

import type { McpFormElicitation } from '@animus-labs/cortex';

export type ElicitationValue = string | number | boolean | string[];

export type StringFormat = 'email' | 'uri' | 'date' | 'date-time';

export interface ElicitationOption {
  value: string;
  label: string;
}

interface FieldBase {
  /** The property name, the key in the returned content. */
  name: string;
  /** What the user sees: the schema's title, else the property name. */
  title: string;
  description?: string;
  required: boolean;
}

export type ElicitationField =
  | (FieldBase & { kind: 'text'; format?: StringFormat; minLength?: number; maxLength?: number; default?: string })
  | (FieldBase & { kind: 'number'; integer: boolean; minimum?: number; maximum?: number; default?: number })
  | (FieldBase & { kind: 'boolean'; default?: boolean })
  | (FieldBase & { kind: 'select'; options: ElicitationOption[]; default?: string })
  | (FieldBase & { kind: 'multiselect'; options: ElicitationOption[]; minItems?: number; maxItems?: number; default?: string[] });

export interface ElicitationFormFields {
  fields: ElicitationField[];
  /** Properties whose schema is not one the spec allows in a form. */
  unsupported: string[];
}

export type FieldParse =
  | { ok: true; value: ElicitationValue | undefined }
  | { ok: false; error: string };

const FORMATS: readonly StringFormat[] = ['email', 'uri', 'date', 'date-time'];

/** Map the requested schema to fields, in the order the server declared them. */
export function fieldsFromSchema(schema: McpFormElicitation['requestedSchema']): ElicitationFormFields {
  const required = new Set(schema.required ?? []);
  const fields: ElicitationField[] = [];
  const unsupported: string[] = [];
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const field = fieldFromProperty(name, property, required.has(name));
    if (field) fields.push(field);
    else unsupported.push(name);
  }
  return { fields, unsupported };
}

function fieldFromProperty(name: string, prop: Record<string, unknown>, required: boolean): ElicitationField | null {
  const base: FieldBase = {
    name,
    title: str(prop['title']) ?? name,
    required,
    ...(str(prop['description']) !== undefined ? { description: str(prop['description'])! } : {}),
  };
  const type = prop['type'];

  if (type === 'string') {
    const options = optionsOf(prop['enum'], prop['oneOf'], prop['enumNames']);
    if (options) {
      const def = str(prop['default']);
      return { ...base, kind: 'select', options, ...(def !== undefined && options.some(o => o.value === def) ? { default: def } : {}) };
    }
    const format = FORMATS.find(f => f === prop['format']);
    const minLength = num(prop['minLength']);
    const maxLength = num(prop['maxLength']);
    const def = str(prop['default']);
    return {
      ...base,
      kind: 'text',
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(def !== undefined ? { default: def } : {}),
    };
  }

  if (type === 'number' || type === 'integer') {
    const minimum = num(prop['minimum']);
    const maximum = num(prop['maximum']);
    const def = num(prop['default']);
    return {
      ...base,
      kind: 'number',
      integer: type === 'integer',
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(def !== undefined ? { default: def } : {}),
    };
  }

  if (type === 'boolean') {
    return { ...base, kind: 'boolean', ...(typeof prop['default'] === 'boolean' ? { default: prop['default'] } : {}) };
  }

  if (type === 'array' && isRecord(prop['items'])) {
    const items = prop['items'];
    const options = optionsOf(items['enum'], items['anyOf'] ?? items['oneOf'], items['enumNames']);
    if (!options) return null;
    const minItems = num(prop['minItems']);
    const maxItems = num(prop['maxItems']);
    const def = Array.isArray(prop['default'])
      ? prop['default'].filter((v): v is string => typeof v === 'string' && options.some(o => o.value === v))
      : undefined;
    return {
      ...base,
      kind: 'multiselect',
      options,
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
      ...(def !== undefined ? { default: def } : {}),
    };
  }

  return null;
}

/** Options from `enum` (labelled by legacy `enumNames` when present) or a const/title list. */
function optionsOf(enumValues: unknown, titled: unknown, enumNames: unknown): ElicitationOption[] | null {
  if (Array.isArray(enumValues) && enumValues.length > 0 && enumValues.every(v => typeof v === 'string')) {
    const names = Array.isArray(enumNames) ? enumNames : [];
    return (enumValues as string[]).map((value, i) => ({
      value,
      label: typeof names[i] === 'string' ? names[i] : value,
    }));
  }
  if (Array.isArray(titled) && titled.length > 0) {
    const options: ElicitationOption[] = [];
    for (const entry of titled) {
      if (!isRecord(entry) || typeof entry['const'] !== 'string') return null;
      options.push({ value: entry['const'], label: str(entry['title']) ?? entry['const'] });
    }
    return options;
  }
  return null;
}

/**
 * Parse and check what the user typed into a text or number field. An empty
 * answer to an optional field is `undefined`: the key is left out.
 */
export function parseTypedValue(field: Extract<ElicitationField, { kind: 'text' | 'number' }>, raw: string): FieldParse {
  if (raw.trim().length === 0) {
    return field.required ? { ok: false, error: 'This field is required.' } : { ok: true, value: undefined };
  }
  if (field.kind === 'number') {
    const value = Number(raw.trim());
    if (!Number.isFinite(value)) return { ok: false, error: 'Enter a number.' };
    if (field.integer && !Number.isInteger(value)) return { ok: false, error: 'Enter a whole number.' };
    if (field.minimum !== undefined && value < field.minimum) return { ok: false, error: `Must be at least ${field.minimum}.` };
    if (field.maximum !== undefined && value > field.maximum) return { ok: false, error: `Must be at most ${field.maximum}.` };
    return { ok: true, value };
  }
  const length = [...raw].length;
  if (field.minLength !== undefined && length < field.minLength) {
    return { ok: false, error: `Must be at least ${field.minLength} characters.` };
  }
  if (field.maxLength !== undefined && length > field.maxLength) {
    return { ok: false, error: `Must be at most ${field.maxLength} characters.` };
  }
  if (field.format && !matchesFormat(field.format, raw.trim())) {
    return { ok: false, error: FORMAT_ERRORS[field.format] };
  }
  return { ok: true, value: field.format ? raw.trim() : raw };
}

/** Check a multi-select answer against its bounds. */
export function checkSelection(field: Extract<ElicitationField, { kind: 'multiselect' }>, values: string[]): FieldParse {
  const min = field.minItems ?? (field.required ? 1 : 0);
  if (values.length < min) return { ok: false, error: min === 1 ? 'Choose at least one.' : `Choose at least ${min}.` };
  if (field.maxItems !== undefined && values.length > field.maxItems) {
    return { ok: false, error: `Choose at most ${field.maxItems}.` };
  }
  if (values.length === 0 && !field.required) return { ok: true, value: undefined };
  return { ok: true, value: values };
}

/** A short line describing what a field accepts, or null when there is nothing to say. */
export function describeConstraints(field: ElicitationField): string | null {
  switch (field.kind) {
    case 'text': {
      const parts: string[] = [];
      if (field.format) parts.push(FORMAT_LABELS[field.format]);
      if (field.minLength !== undefined && field.maxLength !== undefined) parts.push(`${field.minLength} to ${field.maxLength} characters`);
      else if (field.minLength !== undefined) parts.push(`at least ${field.minLength} characters`);
      else if (field.maxLength !== undefined) parts.push(`at most ${field.maxLength} characters`);
      return parts.length > 0 ? parts.join(', ') : null;
    }
    case 'number': {
      const noun = field.integer ? 'whole number' : 'number';
      if (field.minimum !== undefined && field.maximum !== undefined) return `${noun} from ${field.minimum} to ${field.maximum}`;
      if (field.minimum !== undefined) return `${noun}, at least ${field.minimum}`;
      if (field.maximum !== undefined) return `${noun}, at most ${field.maximum}`;
      return noun;
    }
    case 'multiselect': {
      if (field.maxItems !== undefined) return `choose up to ${field.maxItems}`;
      return 'choose any';
    }
    default:
      return null;
  }
}

/** How an answer reads back on the review step. */
export function formatValue(field: ElicitationField, value: ElicitationValue | undefined): string {
  if (value === undefined) return '(empty)';
  if (field.kind === 'boolean') return value ? 'Yes' : 'No';
  const labelOf = (v: string) => ('options' in field ? field.options.find(o => o.value === v)?.label : undefined) ?? v;
  if (Array.isArray(value)) return value.length > 0 ? value.map(labelOf).join(', ') : '(none)';
  if (field.kind === 'select') return labelOf(String(value));
  return String(value);
}

const FORMAT_LABELS: Record<StringFormat, string> = {
  email: 'email address',
  uri: 'URL',
  date: 'date (YYYY-MM-DD)',
  'date-time': 'date and time (ISO 8601, e.g. 2026-01-31T09:00:00Z)',
};

const FORMAT_ERRORS: Record<StringFormat, string> = {
  email: 'Enter an email address.',
  uri: 'Enter a full URL, including the scheme (https://...).',
  date: 'Enter a date as YYYY-MM-DD.',
  'date-time': 'Enter a date and time in ISO 8601, e.g. 2026-01-31T09:00:00Z.',
};

function matchesFormat(format: StringFormat, value: string): boolean {
  switch (format) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
    case 'uri':
      try {
        return /^[a-z][a-z0-9+.-]*:/i.test(value) && new URL(value).protocol.length > 1;
      } catch {
        return false;
      }
    case 'date': {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!match) return false;
      const date = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
    }
    case 'date-time':
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.test(value)
        && !Number.isNaN(Date.parse(value));
  }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
