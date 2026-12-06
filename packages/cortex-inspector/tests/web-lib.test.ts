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
import { catalog, fuzzyScore, hitTarget, rank } from '../web/src/lib/palette';
import { foldTools, handoffTrail } from '../web/src/lib/handoffs';
import { filterLogs } from '../web/src/lib/logs';
import { loopState } from '../web/src/lib/loop-state';
import type { CallListItem, DuplexLogEntry, Exchange, LogLine, LoopSummary, MemoryEventItem, SearchHit, StateSnapshot, ToolCallItem } from '../src/api/types';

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

describe('command palette', () => {
  const calls = ['c4', 'c40', 'c41', 'c14', 'c104', 'c5', 'c6', 'c7', 'c8'].map((callId) => ({ callId, purpose: 'turn', loopPath: 'main', modelId: 'm', sentence: callId === 'c5' ? 'Microcompaction trimmed a result' : 'a call' }) as CallListItem);
  const items = catalog({
    loops: [{ loopPath: 'main', label: 'Main', role: 'main', modelId: 'm' } as LoopSummary],
    exchanges: [{ id: 'x1', userText: 'where is the needle' } as Exchange],
    calls,
    tools: [{ toolCallId: 'toolu_1', toolName: 'Bash', isError: false } as ToolCallItem],
  });

  it('ranks exact over prefix over substring over a scattered match, and rejects out-of-order letters', () => {
    const scores = ['c4', 'c40', 'xc4', 'c_x_4'].map((t) => fuzzyScore('c4', t)!);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(new Set(scores).size).toBe(4);
    expect(fuzzyScore('4c', 'c4')).toBeNull();
    // Tighter scattered matches win.
    expect(fuzzyScore('c4', 'cx4')!).toBeGreaterThan(fuzzyScore('c4', 'cxxxx4')!);
  });

  it('puts the exact id first, caps a section, and matches details only as substrings', () => {
    const { strong, weak } = rank(items, 'c4', 3);
    expect(strong[0]!.title).toBe('c4');
    expect([...strong, ...weak].filter((i) => i.section === 'calls')).toHaveLength(3);
    // "micro" is in c5's sentence; scattered letters in other details don't count.
    expect([...rank(items, 'micro').strong, ...rank(items, 'micro').weak].map((i) => i.title)).toEqual(['c5']);
    expect(rank(items, 'needle').weak.map((i) => i.title)).toEqual(['x1']);
    // t…m…c is scattered through every call's detail ("turn · main · a call"), but no title has it in order.
    expect(rank(items, 'tmc')).toEqual({ strong: [], weak: [] });
    // No query: only views and actions.
    expect(new Set(rank(items, '').strong.map((i) => i.section))).toEqual(new Set(['go to', 'actions']));
  });

  it('opens each kind of text hit at the entity that holds it', () => {
    const hit = (kind: SearchHit['kind'], extra: Partial<SearchHit>) => ({ kind, agentId: null, ref: 'r', callId: null, index: null, toolCallId: null, logSeq: null, memoryEventId: null, loopPath: null, ts: 0, snippet: '', ...extra }) as SearchHit;
    expect(hitTarget(hit('message', { callId: 'c3', index: 2 }), 'q')).toEqual({ kind: 'select', ref: { type: 'call', id: 'c3' } });
    expect(hitTarget(hit('tool_result', { toolCallId: 't1', callId: 'c3' }), 'q')).toEqual({ kind: 'select', ref: { type: 'tool', id: 't1' } });
    expect(hitTarget(hit('observations', { memoryEventId: 'm1' }), 'q')).toEqual({ kind: 'select', ref: { type: 'memory', id: 'm1' } });
    expect(hitTarget(hit('console', { logSeq: 9 }), 'dead letter')).toEqual({ kind: 'log', text: 'dead letter' });
    const exchangeOf = (agentId: string | null, seq: number) => (agentId === 'a2' && seq === 4 ? 'x4.a2' : null);
    expect(hitTarget(hit('log', { logSeq: 4, agentId: 'a2' }), 'q', exchangeOf)).toEqual({ kind: 'select', ref: { type: 'exchange', id: 'x4.a2' } });
    expect(hitTarget(hit('log', { logSeq: 4, agentId: 'a1' }), 'q', exchangeOf)).toBeNull();
  });
});

describe('exchange panel', () => {
  const entry = (seq: number, type: string, extra: Partial<DuplexLogEntry> = {}) =>
    ({ seq, agentId: null, ts: seq * 10, type, loopPath: 'talker', text: null, textRef: null, data: null, exchangeId: 'x1', causedBy: null, causes: [], writtenIn: null, started: [], delivered: null, issuedBy: null, ...extra }) as DuplexLogEntry;

  it('lists an exchange\'s handoffs in order with their causes and where each led', () => {
    const trail = handoffTrail(
      [
        entry(3, 'delivery', { loopPath: 'reasoner', causedBy: 2, delivered: { ts: 40, via: 'idle', heldMs: 12, inCallId: 'c9' } }),
        entry(1, 'utterance', { started: [{ loopPath: 'talker', runId: '1', firstCallId: 'c1' }] }),
        entry(2, 'directive', { causedBy: 1, issuedBy: { toolCallId: 't1', toolName: 'delegate' }, started: [{ loopPath: 'reasoner', runId: '1', firstCallId: 'c2' }] }),
        entry(4, 'delivery', { causedBy: 99 }),
        entry(5, 'utterance', { exchangeId: 'x2' }),
      ],
      'x1',
    );
    expect(trail.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(trail[1]).toMatchObject({ causedBy: 1, outcome: 'woke reasoner', links: [{ label: 'issued by delegate', ref: { type: 'tool', id: 't1' } }, { label: 'started reasoner · c2', ref: { type: 'call', id: 'c2' } }] });
    expect(trail[2]).toMatchObject({ causedBy: 2, outcome: 'delivered via idle, held 12 ms', links: [{ ref: { type: 'call', id: 'c9' } }] });
    // A cause outside the exchange isn't linked; an undelivered delivery says so.
    expect(trail[3]).toMatchObject({ causedBy: null, outcome: 'not delivered yet', links: [] });
  });

  it('folds tool calls by name and outcome in order of first use', () => {
    const t = (id: string, name: string, isError = false, blocked = false) => ({ toolCallId: id, callId: null, name, isError, blocked });
    const groups = foldTools([t('1', 'Bash'), t('2', 'Read'), t('3', 'Bash'), t('4', 'Bash', true), t('5', 'Bash', false, true)]);
    expect(groups.map((g) => [g.name, g.failed, g.tools.map((x) => x.toolCallId)])).toEqual([
      ['Bash', null, ['1', '3']],
      ['Read', null, ['2']],
      ['Bash', 'failed', ['4']],
      ['Bash', 'blocked', ['5']],
    ]);
  });
});

describe('console filter', () => {
  const line = (seq: number, level: LogLine['level'], loopPath: string | null, message: string) => ({ seq, ts: seq, level, loopPath, message }) as LogLine;
  const lines = [line(1, 'debug', 'main', 'noise'), line(2, 'warn', 'main', 'Background result DEAD-lettered'), line(3, 'info', null, 'process started'), line(4, 'error', 'sub', 'dead letter in sub')];

  it('applies the level floor, the loop filter (process lines always show) and case-insensitive text', () => {
    expect(filterLogs(lines, { min: 'info', loop: null, text: '' }).map((l) => l.seq)).toEqual([2, 3, 4]);
    expect(filterLogs(lines, { min: 'debug', loop: 'main', text: '' }).map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(filterLogs(lines, { min: 'debug', loop: null, text: ' dead-letter ' }).map((l) => l.seq)).toEqual([2]);
    expect(filterLogs(lines, { min: 'debug', loop: null, text: 'sub' }).map((l) => l.seq)).toEqual([4]);
  });
});

describe('loop state', () => {
  const snap = (domain: string, loopPath: string | null, data: unknown, ts = 100, agentId: string | null = 'a1') => ({ domain, loopPath, data, ts, agentId }) as StateSnapshot;

  it('picks this loop\'s domains and its agent\'s notes, dates them by the oldest, and drops mistyped fields', () => {
    const s = loopState(
      [
        // Another agent's loop with the same path, listed first so only the agent filter keeps it out.
        snap('budget', 'main', { turns: 77 }, 100, 'a2'),
        snap('resolution', null, { notes: [{ code: 'other-agent' }] }, 80, 'a2'),
        snap('budget', 'main', { turns: 4, costUsd: 1.5, maxTurns: null, maxCostUsd: 10, breached: false }, 120),
        snap('budget', 'main/sub', { turns: 99 }),
        snap('mcp', 'main', { servers: [{ serverName: 'files', connected: false, reconnectAttempts: 3, tools: ['read', 7] }, 'junk'] }, 90),
        snap('queues', 'main', { parked: [{}], silent: [], piNext: null, background: [], deadLetters: [{ kind: 'subagent', taskId: 't', attempts: 3, lastError: 'boom', deadLetteredAt: 5 }] }, 110),
        snap('resolution', null, { notes: [{ code: 'duplex-cost-cap-unset', severity: 'info', summary: 's', remedy: 'r' }] }, 80),
      ],
      'main',
      'a1',
    );
    expect(s.budget).toEqual({ turns: 4, costUsd: 1.5, maxTurns: null, maxCostUsd: 10, breached: false });
    expect(s.mcp).toEqual([{ serverName: 'files', connected: false, reconnectAttempts: 3, tools: ['read'] }]);
    expect(s.queues).toMatchObject({ parked: 1, piNext: null, deadLetters: [{ lastError: 'boom', at: 5 }] });
    expect(s.resolution!.map((n) => n.code)).toEqual(['duplex-cost-cap-unset']);
    expect(s.asOf).toBe(80);
    expect(s.skills).toBeNull();
  });

  it('reports fields an older probe left out as unknown, not zero', () => {
    const s = loopState([snap('context', 'main', { slots: [{ name: 'notes', content: 'ref' }], currentContextTokens: 2100 })], 'main', 'a1');
    expect(s.context).toEqual({ slots: [{ name: 'notes', content: 'ref' }], ephemeral: null, toolNames: null, messages: null, tokens: 2100, thinkingLevel: null });
    const full = loopState([snap('context', 'main', { slots: [], toolNames: ['Read'], messages: ['m1', 'm2'] })], 'main', 'a1');
    expect(full.context).toMatchObject({ toolNames: ['Read'], messages: 2 });
  });
});
