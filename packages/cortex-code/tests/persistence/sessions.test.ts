import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createDebouncedSaver,
  createToolResultPersistor,
  generateSessionId,
  loadSession,
  sanitizeHistoryForSave,
  saveSession,
} from '../../src/persistence/sessions.js';
import type { SessionMeta } from '../../src/persistence/sessions.js';

const home = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  home.path = await fs.mkdtemp(path.join(actual.tmpdir(), 'cortex-sessions-'));
  return { ...actual, homedir: () => home.path };
});

if (!home.path) throw new Error('Temporary session home was not initialized');
const sessionsDir = join(home.path, '.cortex', 'sessions');

afterEach(async () => {
  vi.useRealTimers();
  await rm(sessionsDir, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(home.path, { recursive: true, force: true });
});

describe('generateSessionId', () => {
  it('returns a UUID string', () => {
    const id = generateSessionId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('generates unique IDs', () => {
    const ids = new Set(Array.from({ length: 100 }, () => generateSessionId()));
    expect(ids.size).toBe(100);
  });
});

describe('createDebouncedSaver', () => {
  const mockMeta: SessionMeta = {
    id: 'test',
    mode: 'build',
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    cwd: '/test',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    contextTokenCount: 1000,
  };

  it('batches rapid saves', async () => {
    vi.useFakeTimers();
    const saver = createDebouncedSaver('test', 500);

    saver.save([{ msg: 1 }], mockMeta);
    saver.save([{ msg: 2 }], mockMeta);
    saver.save([{ msg: 3 }], mockMeta);

    expect(vi.getTimerCount()).toBe(1);
    await saver.flush();
    const history = JSON.parse(await readFile(join(sessionsDir, 'test', 'history.json'), 'utf-8'));
    expect(history).toEqual([{ msg: 3 }]);
  });

  it('flush saves immediately', async () => {
    vi.useFakeTimers();
    const saver = createDebouncedSaver('test', 500);
    saver.save([{ msg: 'test' }], mockMeta);

    await saver.flush();
    const history = JSON.parse(await readFile(join(sessionsDir, 'test', 'history.json'), 'utf-8'));
    expect(history).toEqual([{ msg: 'test' }]);
  });

  describe('atomic observational state save', () => {
    it('writes observations.json alongside history.json in the same flush', async () => {
      const id = `__test__-${generateSessionId()}`;
      const dir = join(sessionsDir, id);

      const saver = createDebouncedSaver(id, 500);
      const omState = { observations: 'remembered', bufferWatermark: 3, bufferedChunks: [] };
      saver.save([{ msg: 1 }], { ...mockMeta, id }, omState);
      await saver.flush();

      const history = JSON.parse(await readFile(join(dir, 'history.json'), 'utf-8'));
      const observations = JSON.parse(await readFile(join(dir, 'observations.json'), 'utf-8'));
      expect(history).toEqual([{ msg: 1 }]);
      expect(observations).toEqual(omState);
    });

    it('does not write observations.json when no omState is provided', async () => {
      const id = `__test__-${generateSessionId()}`;
      const dir = join(sessionsDir, id);

      const saver = createDebouncedSaver(id, 500);
      saver.save([{ msg: 1 }], { ...mockMeta, id });
      await saver.flush();

      await expect(readFile(join(dir, 'history.json'), 'utf-8')).resolves.toBeDefined();
      await expect(stat(join(dir, 'observations.json'))).rejects.toThrow();
    });
  });
});

describe('createToolResultPersistor', () => {
  function uniqueSession(): { id: string; dir: string; toolResultsDir: string } {
    const id = `__test__-${generateSessionId()}`;
    const dir = join(sessionsDir, id);
    const toolResultsDir = join(dir, 'tool-results');
    return { id, dir, toolResultsDir };
  }

  it('writes content to tool-results and returns an absolute path', async () => {
    const { id, toolResultsDir } = uniqueSession();
    const persist = createToolResultPersistor(id);

    const content = 'x'.repeat(50_000);
    const path = await persist(content, {
      toolName: 'Bash',
      category: 'non-reproducible',
      toolCallId: 'call-abc123',
    });

    expect(path.startsWith('/')).toBe(true);
    expect(path).toBe(join(toolResultsDir, 'Bash-call-abc123.md'));
    const roundTripped = await readFile(path, 'utf-8');
    expect(roundTripped).toBe(content);
  });

  it('uses toolCallId naming when provided (proactive path)', async () => {
    const { id, toolResultsDir } = uniqueSession();
    const persist = createToolResultPersistor(id);

    const path = await persist('hello', {
      toolName: 'SubAgent',
      category: 'non-reproducible',
      toolCallId: 'tc-42',
    });

    expect(path).toBe(join(toolResultsDir, 'SubAgent-tc-42.md'));
  });

  it('uses messageIndex + content hash when toolCallId is absent (reactive path)', async () => {
    const { id, toolResultsDir } = uniqueSession();
    const persist = createToolResultPersistor(id);

    const pathA = await persist('content-a', {
      toolName: 'Grep',
      category: 'computational',
      messageIndex: 7,
    });
    const pathB = await persist('content-b', {
      toolName: 'Grep',
      category: 'computational',
      messageIndex: 7,
    });

    expect(pathA).toMatch(new RegExp(`${toolResultsDir}/Grep-msg7-[0-9a-f]{8}\\.md$`));
    expect(pathB).toMatch(new RegExp(`${toolResultsDir}/Grep-msg7-[0-9a-f]{8}\\.md$`));
    expect(pathA).not.toBe(pathB);
  });

  it('is idempotent for the same toolCallId (overwrites with same path)', async () => {
    const { id } = uniqueSession();
    const persist = createToolResultPersistor(id);

    const path1 = await persist('first', {
      toolName: 'Bash',
      category: 'non-reproducible',
      toolCallId: 'same-id',
    });
    const path2 = await persist('second', {
      toolName: 'Bash',
      category: 'non-reproducible',
      toolCallId: 'same-id',
    });

    expect(path1).toBe(path2);
    expect(await readFile(path1, 'utf-8')).toBe('second');
  });

  it('sanitizes MCP-style tool names into filename-safe segments', async () => {
    const { id, toolResultsDir } = uniqueSession();
    const persist = createToolResultPersistor(id);

    const path = await persist('payload', {
      toolName: 'mcp__playwright__browser_snapshot',
      category: 'ephemeral',
      toolCallId: 'tc-1',
    });

    expect(path).toBe(join(toolResultsDir, 'mcp__playwright__browser_snapshot-tc-1.md'));
  });

  it('lazily creates the tool-results directory on first call', async () => {
    const { id, toolResultsDir } = uniqueSession();
    const persist = createToolResultPersistor(id);

    await expect(stat(toolResultsDir)).rejects.toThrow();

    await persist('payload', {
      toolName: 'Bash',
      category: 'non-reproducible',
      toolCallId: 'tc-1',
    });

    const info = await stat(toolResultsDir);
    expect(info.isDirectory()).toBe(true);
  });

  it('preserves persisted previews in history while keeping full content on disk across save/load', async () => {
    const { id, dir } = uniqueSession();
    const persist = createToolResultPersistor(id);
    const rawContent = 'x'.repeat(50_000);
    const persistedPath = await persist(rawContent, {
      toolName: 'Bash',
      category: 'non-reproducible',
      toolCallId: 'tc-history',
    });
    const previewText = [
      `[Result persisted: ${persistedPath} (${rawContent.length.toLocaleString()} chars, ~12,500 tokens)]`,
      '',
      'HEAD',
      '',
      '... [~11,750 tokens trimmed] ...',
      '',
      'TAIL',
      '',
      'Use the Read tool with offset/limit to examine specific sections.',
    ].join('\n');
    const history = [
      {
        role: 'toolResult',
        toolName: 'Bash',
        toolCallId: 'tc-history',
        details: {
          stdout: rawContent,
        },
        content: [{ type: 'text', text: previewText }],
      },
    ];
    const meta: SessionMeta = {
      id,
      mode: 'build',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      cwd: '/test',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      contextTokenCount: 1000,
    };

    await saveSession(id, history, meta);

    const savedHistoryRaw = await readFile(join(dir, 'history.json'), 'utf-8');
    expect(savedHistoryRaw).toContain(persistedPath);
    expect(savedHistoryRaw).toContain('Use the Read tool with offset/limit');
    expect(savedHistoryRaw).not.toContain(rawContent.slice(0, 1000));
    expect(await readFile(persistedPath, 'utf-8')).toBe(rawContent);

    const loaded = await loadSession(id);
    expect(loaded).not.toBeNull();
    expect(loaded!.history).toEqual([
      {
        role: 'toolResult',
        toolName: 'Bash',
        toolCallId: 'tc-history',
        content: [{ type: 'text', text: previewText }],
      },
    ]);
  });
});

describe('sanitizeHistoryForSave', () => {
  it('strips bulky tool result details while preserving message content', () => {
    const history = [
      {
        role: 'toolResult',
        toolName: 'Edit',
        toolCallId: 'call-1',
        details: {
          filePath: '/tmp/file.ts',
          diff: [{ lines: ['-old', '+new'] }],
          originalContent: 'old',
        },
        content: [{ type: 'text', text: 'Made 1 replacement in /tmp/file.ts' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
      },
    ];

    const sanitized = sanitizeHistoryForSave(history);

    expect(sanitized).toEqual([
      {
        role: 'toolResult',
        toolName: 'Edit',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'Made 1 replacement in /tmp/file.ts' }],
      },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
      },
    ]);
    expect((history[0] as { details: unknown }).details).toBeDefined();
  });
});
