import { describe, expect, it } from 'vitest';
import { Notice } from '../../src/tui/notice.js';

const plain = (lines: string[]) => lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ''));

describe('Notice', () => {
  it('is one row for a short notice: glyph, title, detail, action', () => {
    const lines = plain(new Notice({ severity: 'error', title: 'anthropic login expired', detail: '', action: 'run /login to reconnect' }).render(100));
    expect(lines).toEqual(['✕  anthropic login expired · run /login to reconnect']);
  });

  it('wraps long detail under the text, not under the glyph, with no padding rows', () => {
    const detail = 'The memory model did not answer within 60000 ms. Recent messages stay in context until memory records them.';
    const lines = plain(new Notice({ severity: 'warning', title: 'Memory model failing', detail }).render(60));
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^⚠  Memory model failing · /);
    for (const line of lines.slice(1)) expect(line).toMatch(/^ {3}\S/);
    expect(lines.every((line) => line.trim() !== '')).toBe(true);
  });

  it('puts a body under the title at the text column, keeping its own layout', () => {
    const body = '  /help    Show help\n  /model   Switch model\n    --fast  nested option';
    const lines = plain(new Notice({ severity: 'info', title: 'Available Commands', body }).render(80));
    expect(lines).toEqual([
      '•  Available Commands',
      '   /help    Show help',
      '   /model   Switch model',
      '     --fast  nested option',
    ]);
  });

  it('never renders wider than the terminal', () => {
    const lines = new Notice({ severity: 'info', title: 'x'.repeat(30), body: 'y'.repeat(200) }).render(20);
    const { visibleWidth } = require('@earendil-works/pi-tui') as typeof import('@earendil-works/pi-tui');
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(20);
  });
});
