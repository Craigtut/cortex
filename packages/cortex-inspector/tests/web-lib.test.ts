import { describe, expect, it } from 'vitest';
import { duration, pct, tokens, usd } from '../web/src/lib/format';
import { textOf } from '../web/src/api/client';
import { parseRef, refString } from '../web/src/state/selection';
import { PART_ORDER, PARTS, partFill, partLabel } from '../web/src/theme/parts';
import { plainText } from '../web/src/lib/text';
import { diffLines, foldDiff } from '../src/analysis/text-diff';
import { groupAlerts } from '../src/analysis/alert-groups';
import type { Alert } from '../src/api/types';
import { orderScale, pan, timeTicks, wallScale, zoom } from '../web/src/lib/time-scale';
import { buildEdges, buildLanes, lastActivity } from '../web/src/components/timeline/model';
import type { CallListItem, DuplexLogEntry, LoopSummary, MemoryEventItem, ToolCallItem } from '../src/api/types';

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

  it('labels slots as slots, by name, dropping the reserved underscore', () => {
    expect(partLabel('slot', '_observations')).toBe('slot · observations');
    expect(partLabel('slot', 'memory')).toBe('slot · memory');
    expect(partLabel('stable_injection', 'environment')).toBe('environment');
    expect(partLabel('volatile_injection', 'background-tasks')).toBe('background-tasks');
    expect(partLabel('history')).toBe('history');
  });
});

describe('web text helpers', () => {
  it('strips markdown for previews but keeps the words', () => {
    expect(plainText('## Plan\n\n**Read** the `config.ts` file, see [docs](http://x).')).toBe('Plan\n\nRead the config.ts file, see docs.');
    expect(plainText('- one\n- two')).toBe('· one\n· two');
  });

  it('diffs lines by longest common subsequence', () => {
    const d = diffLines('a\nb\nc', 'a\nx\nc');
    expect(d).toEqual([
      { op: 'same', text: 'a' },
      { op: 'del', text: 'b' },
      { op: 'add', text: 'x' },
      { op: 'same', text: 'c' },
    ]);
  });

  it('folds long unchanged runs but keeps context around changes', () => {
    const before = ['h', '1', '2', '3', '4', '5', '6', 'old'].join('\n');
    const after = ['h', '1', '2', '3', '4', '5', '6', 'new'].join('\n');
    const folded = foldDiff(diffLines(before, after), 2);
    expect(folded[0]).toEqual({ op: 'fold', count: 5 });
    expect(folded.slice(1).map((l) => ('text' in l ? l.text : '#'))).toEqual(['5', '6', 'old', 'new']);
  });
});

describe('alert grouping', () => {
  const alert = (id: string, severity: Alert['severity'], message: string, ts: number): Alert => ({ id, severity, kind: 'cache_break', message, ts, loopPath: 'main', target: { type: 'call', id } });

  it('folds repeats that differ only in numbers and puts the worst first', () => {
    const groups = groupAlerts([
      alert('c3', 'warning', 'Cache break: 12.4k tokens written again', 1),
      alert('c9', 'warning', 'Cache break: 88k tokens written again', 3),
      alert('c5', 'critical', 'Provider error', 2),
    ]);
    expect(groups.map((g) => g.severity)).toEqual(['critical', 'warning']);
    expect(groups[1]!.all).toHaveLength(2);
    expect(groups[1]!.latest.id).toBe('c9');
  });
});

describe('timeline scale', () => {
  it('spaces call starts evenly in call order and interpolates between them', () => {
    const full = { start: 0, end: 1000 };
    const order = orderScale([100, 110, 900], full);
    // Anchors: 0, 100, 110, 900, 1000 -> five evenly spaced stops.
    expect([0, 100, 110, 900, 1000].map(order)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(order(505)).toBeCloseTo(0.625);
    // Wall time keeps the long gap long.
    expect(wallScale(full)(110)).toBeCloseTo(0.11);
  });

  it('zooms around the pointer and never leaves the session', () => {
    const z = zoom({ from: 0, to: 1 }, 0.5, 0.5);
    expect(z).toEqual({ from: 0.25, to: 0.75 });
    expect(zoom({ from: 0, to: 1 }, 0, 0.5)).toEqual({ from: 0, to: 0.5 });
    expect(pan({ from: 0.25, to: 0.75 }, 1)).toEqual({ from: 0.5, to: 1 });
    expect(zoom(z, 0.5, 4)).toEqual({ from: 0, to: 1 });
  });

  it('picks round tick steps', () => {
    expect(timeTicks(0, 60_000)).toEqual([0, 10_000, 20_000, 30_000, 40_000, 50_000, 60_000]);
    expect(timeTicks(1_050, 3_100, 5)).toEqual([1_500, 2_000, 2_500, 3_000]);
  });
});

describe('timeline lanes and edges', () => {
  const call = (callId: string, loopPath: string, startedAt: number, extra: Partial<CallListItem> = {}) =>
    ({ callId, loopPath, purpose: 'turn', startedAt, durationMs: 10, inFlight: false, error: null, verdict: 'hit', sentence: '', usage: { input: 20, output: 1, cacheRead: 60, cacheWrite: 20 }, ...extra }) as CallListItem;
  const tool = (toolCallId: string, loopPath: string, startedAt: number, extra: Partial<ToolCallItem> = {}) =>
    ({ toolCallId, toolName: 'delegate', loopPath, startedAt, durationMs: 5, inFlight: false, permission: null, safety: null, summary: '', ...extra }) as ToolCallItem;
  const loops = [{ loopPath: 'talker', label: 'talker', depth: 0 }, { loopPath: 'reasoner', label: 'reasoner', depth: 0 }] as LoopSummary[];

  it('puts turn calls in their loop lane and other purposes in the side lane, with cache share and unfinished work', () => {
    const lanes = buildLanes({
      loops,
      calls: [call('c1', 'talker', 100), call('c2', 'talker', 120, { purpose: 'webfetch' }), call('c3', 'reasoner', 130, { purpose: 'observer' })],
      tools: [tool('t1', 'talker', 105, { durationMs: null, inFlight: true })],
      memory: [{ id: 'm1', kind: 'observer', loopPath: 'reasoner', ts: 130, endTs: null, outcome: null, sentence: '' } as MemoryEventItem],
      loopFilter: null,
      now: 500,
    });
    expect(lanes.map((l) => l.key)).toEqual(['talker', 'reasoner', '__side']);
    expect(lanes[0]!.calls.map((c) => [c.id, c.cacheShare])).toEqual([['c1', 0.6]]);
    expect(lanes[0]!.tools[0]).toMatchObject({ end: 500, unfinished: true });
    // Observer calls draw as memory runs, not as side calls.
    expect(lanes[1]!.calls).toEqual([]);
    expect(lanes[1]!.memory[0]).toMatchObject({ end: 500, unfinished: true });
    expect(lanes[2]!.calls.map((c) => c.id)).toEqual(['c2']);
    expect(lastActivity([call('c1', 'talker', 100)], [tool('t1', 'talker', 105, { durationMs: null })], [])).toBe(110);
  });

  it('draws a directive from the issuing tool call to the run it started, and a delivery to the call that carried it', () => {
    const calls = [call('c1', 'talker', 100), call('c2', 'reasoner', 140), call('c3', 'talker', 300)];
    const tools = [tool('t1', 'talker', 110)];
    const entry = (seq: number, type: string, ts: number, loopPath: string, extra: Partial<DuplexLogEntry> = {}) =>
      ({ seq, type, ts, loopPath, started: [], delivered: null, issuedBy: null, ...extra }) as DuplexLogEntry;
    const edges = buildEdges(
      [
        entry(2, 'directive', 112, 'talker', { issuedBy: { toolCallId: 't1', toolName: 'delegate' }, started: [{ loopPath: 'reasoner', runId: '1', firstCallId: 'c2' }] }),
        entry(3, 'delivery', 200, 'reasoner', { delivered: { ts: 250, via: 'idle', heldMs: 50, inCallId: 'c3' } }),
        entry(4, 'delivery', 260, 'reasoner'),
      ],
      calls,
      tools,
    );
    expect(edges).toEqual([
      { kind: 'directive', from: { lane: 'talker', ts: 110, row: 'tool' }, to: { lane: 'reasoner', ts: 140 }, label: 'directive #2' },
      { kind: 'delivery', from: { lane: 'reasoner', ts: 200, row: 'call' }, to: { lane: 'talker', ts: 300 }, label: 'delivery #3 · idle' },
    ]);
  });
});
