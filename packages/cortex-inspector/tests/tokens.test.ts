import { describe, expect, it } from 'vitest';
import { calibrate, messageSize } from '../src/analysis/tokens.js';

describe('calibrate', () => {
  const system = messageSize(JSON.stringify({ role: 'system', content: 'x'.repeat(300), toolsAdded: [{ name: 'Read', description: 'y'.repeat(600) }] }));
  const user = messageSize(JSON.stringify({ role: 'user', content: 'z'.repeat(1000) }));

  it('scales estimates to the measured input and splits tool declarations out of the system head', () => {
    const result = calibrate({
      system: null,
      messages: [system, user],
      segments: [
        { kind: 'system', range: [0, 1], estTokens: 100 },
        { kind: 'tick', range: [1, 2], estTokens: 200 },
      ],
      usage: { input: 1000, output: 5, cacheRead: 2000, cacheWrite: 0 },
    });
    expect(result.measured).toBe(true);
    expect(result.total).toBe(3000);
    const sum = result.parts.reduce((n, p) => n + p.tokens, 0);
    expect(Math.abs(sum - 3000)).toBeLessThanOrEqual(2);
    const tools = result.parts.find((p) => p.kind === 'tools')!;
    const sys = result.parts.find((p) => p.kind === 'system')!;
    expect(tools.tokens).toBeGreaterThan(sys.tokens);
  });

  it('falls back to the manifest total before a response arrives', () => {
    const result = calibrate({ system: null, messages: [user], segments: [{ kind: 'tick', range: [0, 1], estTokens: 250 }], usage: null });
    expect(result.measured).toBe(false);
    expect(result.total).toBe(250);
  });
});

describe('messageSize', () => {
  it("gives two messages differing only in pi's timestamp the same content key", () => {
    const a = messageSize(JSON.stringify({ role: 'user', content: 'same', timestamp: 1 }));
    const b = messageSize(JSON.stringify({ role: 'user', content: 'same', timestamp: 2 }));
    const c = messageSize(JSON.stringify({ role: 'user', content: 'different', timestamp: 2 }));
    expect(a.contentKey).toBe(b.contentKey);
    expect(c.contentKey).not.toBe(a.contentKey);
  });
});
