import { describe, expect, it } from 'vitest';
import {
  checkSelection,
  describeConstraints,
  fieldsFromSchema,
  formatValue,
  parseTypedValue,
  type ElicitationField,
} from '../../src/mcp/elicitation-form.js';

type Of<K extends ElicitationField['kind']> = Extract<ElicitationField, { kind: K }>;

function only(properties: Record<string, Record<string, unknown>>, required: string[] = []): ElicitationField {
  const { fields } = fieldsFromSchema({ type: 'object', properties, required });
  expect(fields).toHaveLength(1);
  return fields[0]!;
}

describe('fieldsFromSchema', () => {
  it('maps strings with title, description, format, bounds and default', () => {
    const field = only({
      email: { type: 'string', title: 'Email', description: 'Where to reach you', format: 'email', minLength: 3, maxLength: 80, default: 'a@b.co' },
    }, ['email']);
    expect(field).toEqual({
      name: 'email', title: 'Email', description: 'Where to reach you', required: true,
      kind: 'text', format: 'email', minLength: 3, maxLength: 80, default: 'a@b.co',
    });
  });

  it('falls back to the property name for the title and ignores unknown formats', () => {
    const field = only({ nickname: { type: 'string', format: 'hostname' } });
    expect(field).toEqual({ name: 'nickname', title: 'nickname', required: false, kind: 'text' });
  });

  it('maps numbers and integers with bounds', () => {
    expect(only({ n: { type: 'number', minimum: 0.5, maximum: 9, default: 1 } })).toMatchObject({
      kind: 'number', integer: false, minimum: 0.5, maximum: 9, default: 1,
    });
    expect(only({ n: { type: 'integer' } })).toMatchObject({ kind: 'number', integer: true });
  });

  it('maps booleans with a default', () => {
    expect(only({ ok: { type: 'boolean', default: true } })).toMatchObject({ kind: 'boolean', default: true });
  });

  it('maps a single-select from enum, labelled by legacy enumNames', () => {
    const field = only({ color: { type: 'string', enum: ['r', 'g'], enumNames: ['Red', 'Green'], default: 'g' } }) as Of<'select'>;
    expect(field.kind).toBe('select');
    expect(field.options).toEqual([{ value: 'r', label: 'Red' }, { value: 'g', label: 'Green' }]);
    expect(field.default).toBe('g');
  });

  it('maps a single-select from oneOf const/title and drops a default that is not an option', () => {
    const field = only({
      size: { type: 'string', oneOf: [{ const: 's', title: 'Small' }, { const: 'l', title: 'Large' }], default: 'xl' },
    }) as Of<'select'>;
    expect(field.options).toEqual([{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }]);
    expect(field.default).toBeUndefined();
  });

  it('maps multi-selects from items.enum and items.anyOf', () => {
    const plain = only({ tags: { type: 'array', items: { type: 'string', enum: ['a', 'b', 'c'] }, minItems: 1, maxItems: 2, default: ['b', 'zz'] } }) as Of<'multiselect'>;
    expect(plain).toMatchObject({ kind: 'multiselect', minItems: 1, maxItems: 2, default: ['b'] });
    expect(plain.options.map(o => o.value)).toEqual(['a', 'b', 'c']);

    const titled = only({ tags: { type: 'array', items: { anyOf: [{ const: 'x', title: 'Ex' }] } } }) as Of<'multiselect'>;
    expect(titled.options).toEqual([{ value: 'x', label: 'Ex' }]);
  });

  it('reports what a form cannot hold instead of guessing', () => {
    const { fields, unsupported } = fieldsFromSchema({
      type: 'object',
      properties: {
        ok: { type: 'string' },
        nested: { type: 'object', properties: {} },
        list: { type: 'array', items: { type: 'string' } },
        untyped: {},
      },
    });
    expect(fields.map(f => f.name)).toEqual(['ok']);
    expect(unsupported).toEqual(['nested', 'list', 'untyped']);
  });
});

describe('parseTypedValue', () => {
  const text = (extra: Partial<Of<'text'>> = {}): Of<'text'> => ({ name: 't', title: 'T', required: false, kind: 'text', ...extra });
  const number = (extra: Partial<Of<'number'>> = {}): Of<'number'> => ({ name: 'n', title: 'N', required: false, kind: 'number', integer: false, ...extra });

  it('requires an answer for a required field and omits an empty optional one', () => {
    expect(parseTypedValue(text({ required: true }), '  ')).toEqual({ ok: false, error: 'This field is required.' });
    expect(parseTypedValue(text(), '')).toEqual({ ok: true, value: undefined });
    expect(parseTypedValue(number(), '')).toEqual({ ok: true, value: undefined });
  });

  it('checks string length', () => {
    expect(parseTypedValue(text({ minLength: 3 }), 'ab').ok).toBe(false);
    expect(parseTypedValue(text({ maxLength: 3 }), 'abcd').ok).toBe(false);
    expect(parseTypedValue(text({ minLength: 2, maxLength: 3 }), 'abc')).toEqual({ ok: true, value: 'abc' });
  });

  it('checks each string format', () => {
    expect(parseTypedValue(text({ format: 'email' }), 'me@example.com')).toEqual({ ok: true, value: 'me@example.com' });
    expect(parseTypedValue(text({ format: 'email' }), 'not an email').ok).toBe(false);
    expect(parseTypedValue(text({ format: 'uri' }), 'https://example.com/x').ok).toBe(true);
    expect(parseTypedValue(text({ format: 'uri' }), 'example.com').ok).toBe(false);
    expect(parseTypedValue(text({ format: 'date' }), '2026-02-28').ok).toBe(true);
    expect(parseTypedValue(text({ format: 'date' }), '2026-02-30').ok).toBe(false);
    expect(parseTypedValue(text({ format: 'date-time' }), '2026-01-31T09:00:00Z').ok).toBe(true);
    expect(parseTypedValue(text({ format: 'date-time' }), '2026-01-31 09:00').ok).toBe(false);
  });

  it('parses numbers and checks integer and bounds', () => {
    expect(parseTypedValue(number(), ' 2.5 ')).toEqual({ ok: true, value: 2.5 });
    expect(parseTypedValue(number(), 'abc')).toEqual({ ok: false, error: 'Enter a number.' });
    expect(parseTypedValue(number({ integer: true }), '2.5')).toEqual({ ok: false, error: 'Enter a whole number.' });
    expect(parseTypedValue(number({ minimum: 1 }), '0')).toEqual({ ok: false, error: 'Must be at least 1.' });
    expect(parseTypedValue(number({ maximum: 10 }), '11')).toEqual({ ok: false, error: 'Must be at most 10.' });
    expect(parseTypedValue(number({ integer: true, minimum: 1, maximum: 10 }), '10')).toEqual({ ok: true, value: 10 });
  });
});

describe('checkSelection', () => {
  const multi = (extra: Partial<Of<'multiselect'>> = {}): Of<'multiselect'> => ({
    name: 'm', title: 'M', required: false, kind: 'multiselect', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], ...extra,
  });

  it('needs one choice when required, and none when optional', () => {
    expect(checkSelection(multi({ required: true }), [])).toEqual({ ok: false, error: 'Choose at least one.' });
    expect(checkSelection(multi(), [])).toEqual({ ok: true, value: undefined });
    expect(checkSelection(multi(), ['a'])).toEqual({ ok: true, value: ['a'] });
  });

  it('honors minItems and maxItems', () => {
    expect(checkSelection(multi({ minItems: 2 }), ['a']).ok).toBe(false);
    expect(checkSelection(multi({ maxItems: 1 }), ['a', 'b'])).toEqual({ ok: false, error: 'Choose at most 1.' });
  });
});

describe('describing fields', () => {
  it('describes constraints and reads values back with labels', () => {
    expect(describeConstraints({ name: 'n', title: 'N', required: true, kind: 'number', integer: true, minimum: 1, maximum: 5 }))
      .toBe('whole number from 1 to 5');
    expect(describeConstraints({ name: 'b', title: 'B', required: true, kind: 'boolean' })).toBeNull();
    const select: ElicitationField = { name: 's', title: 'S', required: true, kind: 'select', options: [{ value: 'r', label: 'Red' }] };
    expect(formatValue(select, 'r')).toBe('Red');
    expect(formatValue({ name: 'b', title: 'B', required: true, kind: 'boolean' }, false)).toBe('No');
    expect(formatValue(select, undefined)).toBe('(empty)');
  });
});
