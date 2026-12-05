import { describe, expect, it } from 'vitest';
import { duration, pct, tokens, usd } from '../web/src/lib/format';
import { textOf } from '../web/src/api/client';
import { parseRef, refString } from '../web/src/state/selection';
import { PART_ORDER, PARTS, partFill, partLabel } from '../web/src/theme/parts';

describe('web formatting', () => {
  it('formats token counts as readouts', () => {
    expect(tokens(950)).toBe('950');
    expect(tokens(12_860)).toBe('12.9k');
    expect(tokens(1_000)).toBe('1k');
    expect(tokens(2_400_000)).toBe('2.4M');
    expect(tokens(null)).toBe('·');
  });

  it('formats durations, money and shares', () => {
    expect(duration(939)).toBe('939 ms');
    expect(duration(5_835)).toBe('5.8 s');
    expect(duration(77_000)).toBe('1m 17s');
    expect(usd(0.0004)).toBe('$0.0004');
    expect(usd(0.9612)).toBe('$0.96');
    expect(pct(0.727)).toBe('73%');
  });
});

describe('textOf', () => {
  it('reads every shape the probe stores text in', () => {
    expect(textOf('plain')).toBe('plain');
    expect(textOf({ text: 'reply' })).toBe('reply');
    expect(textOf({ content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('a\nb');
    expect(textOf({ content: [{ type: 'toolCall', name: 'Bash' }] })).toBeNull();
    expect(textOf(undefined)).toBeNull();
  });
});

describe('selection refs', () => {
  it('round-trips entity refs, including ids that contain colons', () => {
    expect(parseRef('call:c19')).toEqual({ type: 'call', id: 'c19' });
    expect(parseRef('memory:reasoner:m5')).toEqual({ type: 'memory', id: 'reasoner:m5' });
    expect(refString({ type: 'tool', id: 'toolu_1' })).toBe('tool:toolu_1');
  });

  it('rejects unknown types and malformed values', () => {
    expect(parseRef('bogus:1')).toBeNull();
    expect(parseRef('call')).toBeNull();
    expect(parseRef(undefined)).toBeNull();
  });
});

describe('part palette', () => {
  it('styles every part kind, in request order', () => {
    expect(PART_ORDER).toHaveLength(Object.keys(PARTS).length);
    for (const kind of PART_ORDER) expect(PARTS[kind].color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('hatches only volatile injections', () => {
    expect(partFill('volatile_injection')).toContain('repeating-linear-gradient');
    expect(partFill('stable_injection')).toBe(PARTS.stable_injection.color);
  });

  it('labels slots and injections by name, dropping the reserved underscore', () => {
    expect(partLabel('slot', '_observations')).toBe('observations');
    expect(partLabel('slot', 'memory')).toBe('memory');
    expect(partLabel('volatile_injection', 'background-tasks')).toBe('background-tasks');
    expect(partLabel('history')).toBe('history');
  });
});
