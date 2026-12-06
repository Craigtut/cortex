import { beforeEach, describe, expect, it, vi } from 'vitest';

const requestRenderSpy = vi.fn();
const toolDisposeSpy = vi.fn();

vi.mock('@earendil-works/pi-tui', () => {
  class MockContainer {
    children: unknown[] = [];

    addChild(child: unknown): void {
      this.children.push(child);
    }

    removeChild(child: unknown): void {
      this.children = this.children.filter(item => item !== child);
    }

    clear(): void {
      this.children = [];
    }
  }

  class MockText {
    args: unknown[];
    text: unknown;

    constructor(...args: unknown[]) {
      this.args = args;
      this.text = args[0];
    }

    setText(text: string): void {
      this.text = text;
    }
  }

  class MockMarkdown {
    text = '';

    constructor(text: string, ..._args: unknown[]) {
      this.text = text;
    }

    setText(text: string): void {
      this.text = text;
    }
  }

  class MockSpacer {
    constructor(..._args: unknown[]) {}
  }

  return {
    Container: MockContainer,
    Text: MockText,
    Markdown: MockMarkdown,
    Spacer: MockSpacer,
  };
});

vi.mock('../../src/tui/renderers/read-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/edit-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/write-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/bash-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/grep-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/glob-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/web-fetch-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/sub-agent-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/task-output-renderer.js', () => ({}));
vi.mock('../../src/tui/renderers/work-block.js', () => ({
  WorkBlock: class MockWorkBlock {
    isExpanded = false;
    closed = false;
    starts: Array<[string, string]> = [];
    completeArgs: unknown[][] = [];

    static forTui(): MockWorkBlock {
      return new MockWorkBlock();
    }

    startToolCall(id: string, toolName: string): void {
      this.starts.push([id, toolName]);
    }

    updateToolCall(): void {}

    completeToolCall(...args: unknown[]): void {
      this.completeArgs.push(args);
    }

    failToolCall(): void {}

    close(): void {
      this.closed = true;
    }

    toggleExpand(): void {
      this.isExpanded = !this.isExpanded;
    }

    dispose(): void {
      toolDisposeSpy();
    }
  },
}));

vi.mock('../../src/tui/notice.js', () => ({
  Notice: class MockNotice {
    constructor(public content: Record<string, unknown>) {}
  },
}));

vi.mock('../../src/tui/theme.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/tui/theme.js')>(),
  colors: {
    primary: (text: string) => text,
    primaryMuted: (text: string) => text,
    muted: (text: string) => text,
    accent: (text: string) => text,
    error: (text: string) => text,
    success: (text: string) => text,
    userMessageBg: (text: string) => text,
  },
  markdownTheme: {},
}));

import { Container } from '@earendil-works/pi-tui';
import { TranscriptManager } from '../../src/tui/transcript.js';

describe('TranscriptManager', () => {
  beforeEach(() => {
    requestRenderSpy.mockClear();
    toolDisposeSpy.mockClear();
  });

  it('requests an immediate render when finalizing the assistant message', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startAssistantMessage();
    transcript.finalizeAssistantMessage('done');

    expect(requestRenderSpy).toHaveBeenCalledTimes(1);
  });

  it('routes background subagents to the chat container inline', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startSubAgentCall('task-1', {
      instructions: 'do work',
      background: true,
    });

    // Background sub-agents go inline in the chat, same as foreground
    expect(chat.children).toHaveLength(1);
  });

  it('preserves the streaming assistant bubble when a background subagent finishes', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);
    transcript.startSubAgentCall('task', { instructions: 'Inspect config', background: true });
    transcript.startAssistantMessage();
    transcript.appendAssistantChunk('I am still ');
    const bubble = chat.children.at(-1);

    transcript.completeSubAgentCall('task', 'Config inspected.', 'completed', {});
    transcript.appendAssistantChunk('working.');
    expect(chat.children.at(-1)).toBe(bubble);
    expect(bubble).toMatchObject({ text: 'I am still working.' });
  });

  type Block = { starts: Array<[string, string]>; completeArgs: unknown[][]; closed: boolean };

  it('folds every tool call between two pieces of prose into one work block', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startToolCall('tool-1', 'Grep', { pattern: 'x' });
    transcript.completeToolCall('tool-1', {}, { totalMatches: 3 }, 10);
    transcript.startToolCall('tool-2', 'Bash', { command: 'npm test' });
    transcript.startToolCall('tool-3', 'Read', { file_path: '/tmp/project/src/index.ts' });
    transcript.startToolCall('tool-4', 'mcp__github__search', {});

    expect(chat.children).toHaveLength(1);
    expect((chat.children[0] as Block).starts.map(([, name]) => name)).toEqual(['Grep', 'Bash', 'Read', 'mcp__github__search']);
  });

  it('closes the block at visible prose and starts a new one after it', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startToolCall('tool-1', 'Read', { file_path: '/a.ts' });
    transcript.startAssistantMessage();
    transcript.appendAssistantChunk('Let me check the registry next.');
    transcript.startToolCall('tool-2', 'Bash', { command: 'npm view x' });

    const blocks = chat.children.filter((child): child is Block => Array.isArray((child as Block).starts));
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.closed).toBe(true);
    expect(blocks[1]!.closed).toBe(false);
  });

  it('forwards the tool result (not just details) to the work block', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startToolCall('w-1', 'Write', { file_path: '/etc/hosts' });
    const result = { content: [{ type: 'text', text: 'You must Read this file first.' }] };
    const details = { filePath: '/etc/hosts', isCreate: false, bytesWritten: 0, diff: null };
    transcript.completeToolCall('w-1', result, details, 5);

    // The block must receive (id, result, details, durationMs) so the row can
    // detect a refusal and show the message. Dropping result was a past bug.
    const block = chat.children[0] as Block;
    expect(block.completeArgs).toEqual([['w-1', result, details, 5]]);
  });

  it('keeps one block across hidden assistant turns', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startToolCall('tool-1', 'Glob', { pattern: '**/*.ts' });
    transcript.completeToolCall('tool-1', {}, { totalCount: 3 }, 10);
    transcript.startAssistantMessage();
    transcript.appendAssistantChunk('<working>checking what to read next</working>');
    transcript.startToolCall('tool-2', 'Read', { file_path: '/tmp/project/src/index.ts' });

    expect(chat.children).toHaveLength(1);
  });

  it('does not duplicate streamed assistant text when a tool turn finalizes', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);
    const leakedToolText = '<multi_tool_use.parallel THOOK use across the entire codebase.>';

    transcript.startAssistantMessage();
    transcript.appendAssistantChunk(leakedToolText);
    transcript.startToolCall('tool-1', 'Bash', { command: 'echo ok' });
    transcript.completeToolCall('tool-1', {}, {}, 10);
    transcript.finalizeAssistantMessage(leakedToolText);

    const markdownTexts = chat.children
      .filter((child): child is { text: string } => (
        typeof child === 'object' &&
        child !== null &&
        typeof (child as { text?: unknown }).text === 'string'
      ))
      .map(child => child.text);

    expect(markdownTexts).toEqual([leakedToolText]);
  });

  type NoticeChild = { content: { severity: string; title: string; detail?: string; action?: string; body?: string } };
  const isNotice = (child: unknown): child is NoticeChild => typeof (child as NoticeChild).content === 'object';
  const isSpacer = (child: unknown) => (child as object).constructor.name === 'MockSpacer';

  it('turns a single-line message into one notice row with the message as detail', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.addNotification('Authentication expired', '', {
      severity: 'error',
      action: 'run /login to reconnect',
    });
    transcript.addNotification('MCP', 'Already up to date.');

    // One-line notices stack with no blank line between them.
    expect(chat.children.map((child) => isNotice(child) ? child.content : 'spacer')).toEqual([
      { severity: 'error', title: 'Authentication expired', detail: '', action: 'run /login to reconnect' },
      { severity: 'info', title: 'MCP', detail: 'Already up to date.', action: undefined },
    ]);
  });

  it('does not read a report body as a failure', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.addNotification('Sandbox', 'Rung: workspace\nDenied reads: 16 paths');
    transcript.addNotification('Login Error', 'invalid_grant');

    const notices = chat.children.filter(isNotice).map((child) => child.content.severity);
    expect(notices).toEqual(['info', 'error']);
  });

  it('gives a multi-line message a body, with one blank line around the block', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.addNotification('MCP', 'Already up to date.');
    transcript.addNotification('Available Commands', '  /help  Show help\n  /model  Switch model');
    transcript.addNotification('MCP', 'Already up to date.');

    expect(chat.children.map((child) => (isSpacer(child) ? 'spacer' : (child as NoticeChild).content.title))).toEqual([
      'MCP', 'spacer', 'Available Commands', 'spacer', 'MCP',
    ]);
    // The body keeps its first-line indent so the notice can dedent it evenly.
    expect((chat.children[2] as NoticeChild).content.body).toBe('  /help  Show help\n  /model  Switch model');
  });

  it('shows a single in-place retry status line and updates it in place', () => {
    const chat = new Container();
    const activity = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never, activity as never);

    transcript.setRetryStatus({
      phase: 'waiting',
      attempt: 4,
      maxAttempts: 26,
      category: 'network',
      providerWait: false,
      secondsRemaining: 120,
      detail: 'fetch failed: read ECONNRESET',
    });
    expect(activity.children).toHaveLength(1);
    const line = activity.children[0] as { args: unknown[]; setText?: (t: string) => void };

    // Updating reuses the same node (in place), not a new child.
    transcript.setRetryStatus({
      phase: 'waiting', attempt: 4, maxAttempts: 26, category: 'server_error', providerWait: false, secondsRemaining: 60,
    });
    expect(activity.children).toHaveLength(1);
    expect(activity.children[0]).toBe(line);
    expect((line as { text?: string }).text).toContain('Provider error');

    // The retry line never goes in the transcript flow.
    expect(chat.children).toHaveLength(0);
  });

  it('clears the retry status line', () => {
    const chat = new Container();
    const activity = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never, activity as never);

    transcript.setRetryStatus({ phase: 'failed', attempt: 3, category: 'network', detail: 'read ECONNRESET' });
    expect(activity.children).toHaveLength(1);

    transcript.clearRetryStatus();
    expect(activity.children).toHaveLength(0);
  });

  it('discards a failed response without removing preceding completed work', () => {
    const chat = new Container();
    const transcript = new TranscriptManager(chat as never, { requestRender: requestRenderSpy } as never);
    transcript.startToolCall('tool', 'Read', { path: 'example.txt' });
    const completedWork = [...chat.children];
    transcript.startAssistantMessage();
    transcript.appendAssistantChunk('Partial output');
    expect(chat.children).toHaveLength(completedWork.length + 2);

    transcript.discardAssistantMessage();
    expect(chat.children).toEqual(completedWork);
    transcript.startAssistantMessage();
    transcript.appendAssistantChunk('Recovered answer');
    expect(chat.children.at(-1)).toMatchObject({ text: 'Recovered answer' });
  });

  it('disposes work blocks when clearing', () => {
    const chat = new Container();
    const tui = { requestRender: requestRenderSpy };
    const transcript = new TranscriptManager(chat as never, tui as never);

    transcript.startToolCall('tool-1', 'Read', {});
    transcript.startSubAgentCall('task-1', {
      instructions: 'do work',
      background: true,
    });
    // Both calls landed in one block; clearing disposes it, and it its rows.
    expect(chat.children).toHaveLength(1);
    transcript.clear();

    expect(toolDisposeSpy).toHaveBeenCalledTimes(1);
  });
});
