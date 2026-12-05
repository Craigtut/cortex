import { describe, expect, it } from 'vitest';
import { buildManifest } from '../../../src/agent-loop/manifest.js';
import type { AgentMessage } from '../../../src/context-manager.js';

const user = (content: string): AgentMessage => ({ role: 'user', content, timestamp: 0 });
const custom = (): AgentMessage => ({ role: 'cortex_note', content: 'not sent', timestamp: 0 } as unknown as AgentMessage);

describe('buildManifest', () => {
  it('maps compaction effects and segments to provider-request indices', () => {
    const system = { role: 'system', content: '', timestamp: 0 } as unknown as AgentMessage;
    const trimmed = user('TRIMMED');
    const note = user('[older messages hidden]');
    const injected = user('EPHEMERAL');
    // A non-LLM message pi's convertToLlm drops sits in history, so request indices shift past it.
    const messages = [system, user('slot'), note, custom(), trimmed, injected, user('tick')];

    const manifest = buildManifest({
      messages,
      historyStart: 2,
      slotNames: ['notes'],
      injections: { messages: [injected], stableLabels: ['ephemeral'], volatileLabels: [], headline: false },
      breakpoints: { slotEnd: 2, boundary: 5 },
      preTransformCount: 9,
      compaction: { trimmed: [{ message: trimmed, action: 'bookend', savedTokens: 40 }], cacheCold: true, hidden: { count: 3, note } },
    });

    expect(manifest.messageCount).toBe(6);
    expect(manifest.segments.map((s) => [s.kind, s.range])).toEqual([
      ['system', [0, 1]],
      ['slot', [1, 2]],
      ['history', [2, 4]],
      ['stable_injection', [4, 5]],
      ['tick', [5, 6]],
    ]);
    expect(manifest.removed).toEqual({
      microcompacted: [{ index: 3, action: 'bookend', savedTokens: 40 }],
      failsafe: { noteIndex: 2, hiddenCount: 3 },
    });
    expect(manifest.breakpoints).toEqual({ slotEnd: 2, boundary: 4 });
  });

  it('lists nothing removed without a pass report', () => {
    const manifest = buildManifest({
      messages: [user('a')],
      historyStart: 1,
      slotNames: [],
      injections: null,
      breakpoints: { slotEnd: 1, boundary: 1 },
      preTransformCount: 1,
      compaction: null,
    });
    expect(manifest.removed).toEqual({ microcompacted: [] });
  });
});
