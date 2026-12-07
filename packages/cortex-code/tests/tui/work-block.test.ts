import { describe, expect, it } from 'vitest';
import { WorkBlock } from '../../src/tui/renderers/work-block.js';
import { ToolExecutionComponent } from '../../src/tui/renderers/tool-execution.js';
import { describeAction, tallyParts, toolLabel } from '../../src/tui/renderers/work-tally.js';
// Register the per-tool renderers the rows use.
import '../../src/tui/renderers/bash-renderer.js';
import '../../src/tui/renderers/read-renderer.js';
import '../../src/tui/renderers/grep-renderer.js';
import '../../src/tui/renderers/edit-renderer.js';

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;]*m/g, '');
const plain = (lines: string[]) => lines.map(stripAnsi);

function block(clock = { t: 1_000_000 }) {
  const b = new WorkBlock(
    (toolName) => new ToolExecutionComponent(toolName, undefined, { headerOnlyUntilExpanded: true }),
    () => clock.t,
  );
  return { b, clock };
}

const NPM_ERROR = 'npm error code EACCES\nnpm error Your cache folder contains root-owned files\nnpm error To fix: sudo chown';

/** A stretch like the one that prompted this: reads, a search, and a failing command. */
function busyBlock() {
  const { b, clock } = block();
  b.startToolCall('r1', 'Read', { file_path: '/repo/docs/README.md' });
  b.completeToolCall('r1', 'x', { filePath: '/repo/docs/README.md', totalLines: 10, startLine: 1 }, 5);
  b.startToolCall('g1', 'Grep', { pattern: 'dispose' });
  b.completeToolCall('g1', '', { totalMatches: 4 }, 5);
  b.startToolCall('b1', 'Bash', { command: 'npm view @earendil-works/pi-ai versions' });
  b.completeToolCall('b1', `${NPM_ERROR}\nExit code: 1`, { exitCode: 1, duration: 2100 }, 2100);
  b.startToolCall('r2', 'Read', { file_path: '/repo/src/agent-loop.ts' });
  return { b, clock };
}

const click = (y: number) => ({
  type: 'click' as const, button: 'left' as const, x: 2, y, screenX: 2, screenY: y, width: 100, height: 20,
  shift: false, alt: false, ctrl: false,
});

describe('WorkBlock while working', () => {
  it('is one line: the current action, then the tally', () => {
    const lines = plain(busyBlock().b.render(120));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^⋯ {2}Reading .*agent-loop\.ts/);
    expect(lines[0]).toContain('read 2 files, 1 search, ran 1 command (1 failed)');
  });

  it("never shows a failed command's output", () => {
    const text = plain(busyBlock().b.render(120)).join('\n');
    expect(text).not.toContain('npm error');
  });

  it('gives the tally the room a short action leaves', () => {
    const { b } = busyBlock();
    b.startToolCall('l1', 'Bash', { command: 'ls' });
    // 80 columns: the tally is wider than half the line but fits beside "Running ls".
    const line = plain(b.render(80))[0]!;
    expect(line).toContain('read 2 files, 1 search, ran 2 commands (1 failed)');
  });

  it('names the last action in the past tense between calls', () => {
    const { b } = block();
    b.startToolCall('b1', 'Bash', { command: 'npm test\necho second line' });
    b.completeToolCall('b1', 'ok', { exitCode: 0 }, 5);
    expect(plain(b.render(100))[0]).toMatch(/^⋯ {2}Ran npm test(?!.*second)/);
  });
});

describe('WorkBlock once settled', () => {
  it('is one summary line with the elapsed time', () => {
    const { b, clock } = busyBlock();
    b.completeToolCall('r2', 'x', { filePath: '/repo/src/agent-loop.ts', totalLines: 5, startLine: 1 }, 5);
    clock.t += 93_000;
    b.close();
    const lines = plain(b.render(140));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^● {2}Read 2 files, 1 search, ran 1 command \(1 failed\) {2}1m 33s$/);
  });

  it('folds edits into a changed-files count with diff totals', () => {
    const { b } = block();
    const diff = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] }];
    b.startToolCall('e1', 'Edit', { file_path: '/repo/a.ts' });
    b.completeToolCall('e1', 'ok', { filePath: '/repo/a.ts', replacementCount: 1, diff }, 5);
    b.startToolCall('e2', 'Edit', { file_path: '/repo/a.ts' });
    b.completeToolCall('e2', 'ok', { filePath: '/repo/a.ts', replacementCount: 1, diff }, 5);
    b.startToolCall('e3', 'Edit', { file_path: '/repo/b.ts' });
    // Refused: nothing replaced, no diff. Counts as a failure, adds nothing.
    b.completeToolCall('e3', 'old_string not found', { filePath: '/repo/b.ts', replacementCount: 0, diff: [] }, 5);
    b.close();
    const line = plain(b.render(120))[0]!;
    expect(line).toContain('Changed 2 files +4 -2 (1 failed)');
    expect(line).not.toContain('+b');
  });
});

describe('WorkBlock levels', () => {
  it('expands to one header per call, still without output', () => {
    const { b } = busyBlock();
    b.toggleExpand();
    const lines = plain(b.render(120));
    expect(lines).toHaveLength(5);
    expect(lines[3]).toContain('Ran npm view @earendil-works/pi-ai versions');
    expect(lines.join('\n')).not.toContain('npm error');
  });

  it("a click on an expanded row shows that call's output", () => {
    const { b } = busyBlock();
    b.handleMouse(click(0));
    b.render(120);
    b.handleMouse(click(3));
    expect(plain(b.render(120)).join('\n')).toContain('npm error Your cache folder contains root-owned files');
  });

  it('a click anywhere on a collapsed block expands it', () => {
    const { b } = busyBlock();
    b.render(120);
    expect(b.handleMouse(click(0))).toEqual({ handled: true, render: true });
    expect(b.isExpanded).toBe(true);
    b.handleMouse(click(0));
    expect(b.isExpanded).toBe(false);
  });
});

describe('work tally', () => {
  it('counts distinct files for reads and changes, and calls for the rest', () => {
    const parts = tallyParts([
      { category: 'read', filePath: '/a', failed: false },
      { category: 'read', filePath: '/a', failed: false },
      { category: 'search', failed: false },
      { category: 'search', failed: false },
      { category: 'command', failed: true },
      { category: 'other', failed: false },
    ]);
    expect(parts.map((part) => [part.text, part.failed])).toEqual([
      ['read 1 file', 0],
      ['2 searches', 0],
      ['ran 1 command', 1],
      ['1 other tool', 0],
    ]);
  });

  it('describes an action in the present while running and the past after', () => {
    expect(describeAction('Read', { file_path: 'src/a.ts' }, true)).toBe('Reading src/a.ts');
    expect(describeAction('Grep', { pattern: 'x', path: 'src' }, false)).toBe('Searched /x/ in src');
    expect(describeAction('mcp__github__search_issues', {}, true)).toBe('Using github: search_issues');
    expect(toolLabel('CustomTool')).toBe('customtool');
  });

  it('strips control characters from model-written arguments', () => {
    const described = describeAction('Bash', { command: 'echo \u001b]0;pwned\u0007 hi' }, true);
    expect(described).not.toMatch(/[\u0000-\u001f]/);
    expect(described).toContain('hi');
  });
});
