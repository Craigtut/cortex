import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CortexAgentStateV1, CortexAgentStateV2 } from '@animus-labs/cortex';
import { TranscriptWriter } from '../../src/persistence/transcript-writer.js';
import { replaySavedTranscript } from '../../src/persistence/transcript-replay.js';

const home = vi.hoisted(() => ({ path: '' }));
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  home.path = await fs.mkdtemp(path.join(actual.tmpdir(), 'cortex-replay-'));
  return { ...actual, homedir: () => home.path };
});

const meta = { id: 'test', createdAt: 0, updatedAt: 2000, cwd: '/project', model: 'test', mode: 'test', provider: 'test', contextTokenCount: 0 };

async function recording() {
  const dir = join(home.path, '.cortex', 'sessions', 'test');
  const writer = new TranscriptWriter('test', '/project', { now: () => new Date(1000), sessionsDir: join(home.path, '.cortex', 'sessions') });
  await writer.initialize();
  const view = {
    startToolCall: vi.fn(), failToolCall: vi.fn(), completeToolCall: vi.fn(),
    startSubAgentCall: vi.fn(), failSubAgentCall: vi.fn(), completeSubAgentCall: vi.fn(),
    addUserMessage: vi.fn(), startAssistantMessage: vi.fn(), finalizeAssistantMessage: vi.fn(),
    appendAssistantChunk: vi.fn(), addNotification: vi.fn(),
  };
  return { dir, writer, view };
}
afterEach(async () => { await rm(join(home.path, '.cortex'), { recursive: true, force: true }); });
afterAll(async () => { await rm(home.path, { recursive: true, force: true }); });

it('restores durable dialogue, tool outcomes, and nested work even when context has compacted', async () => {
  const { dir, writer, view } = await recording();
  const report = 'long result '.repeat(2000);
  writer.addUserMessage('run the job');
  writer.addToolCall('send', 'spawn_task', {}, { loopPath: 'talker' });
  writer.addToolResult('send', false, 'ok');
  writer.addToolCall('parent', 'SubAgent', { instructions: 'research', background: true });
  writer.addSubAgent('task', 'spawned', { summary: 'research', background: true });
  writer.addToolResult('parent', false, 'started');
  writer.addToolCall('child-old', 'Read', {});
  writer.addToolResult('child-old', false, 'old result');
  writer.addToolCall('child-new', 'Grep', {}, { loopPath: 'reasoner/task', childTaskId: 'task' });
  writer.addToolResult('child-new', false, 'new result');
  writer.addSubAgent('task', 'completed', { summary: report });
  writer.addToolCall('broken', 'Bash', { command: 'missing' });
  writer.addToolResult('broken', true, 'command missing', 100);
  writer.addToolCall('pending', 'Read', {});
  writer.addAssistantMessage('I finished.');
  await writer.flush();
  await mkdir(join(dir, 'activity'));
  await writeFile(join(dir, 'activity', 'events.1.jsonl'), JSON.stringify({
    version: 1, sessionId: 'test', timestamp: new Date().toISOString(), type: 'tool_call_started',
    payload: { childTaskId: 'task', toolCallId: 'child-old' },
  }));
  await replaySavedTranscript(meta, { version: 1, history: [] }, view);
  expect(view.addUserMessage.mock.calls).toEqual([['run the job']]);
  expect(view.finalizeAssistantMessage.mock.calls).toEqual([['I finished.']]);
  expect(view.startToolCall.mock.calls.map(args => args[0])).toEqual(['broken', 'pending']);
  expect(view.failToolCall.mock.calls).toEqual([['broken', 'command missing', 100], ['pending', expect.stringMatching(/interrupted/i), 0]]);
  expect(view.completeSubAgentCall).toHaveBeenCalledWith('task', report, 'completed', { toolCalls: [{ name: 'Read' }, { name: 'Grep' }] });
});

it('replays the inherited native history of a split copy exactly once before its local continuation', async () => {
  const { writer, view } = await recording();
  writer.addUserMessage('continue');
  writer.addAssistantMessage('continued');
  await writer.flush();
  const state: CortexAgentStateV1 = { version: 1, history: [
    { role: 'user', content: 'start', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'parent', name: 'SubAgent', arguments: {} }], timestamp: 2 },
    { role: 'toolResult', toolCallId: 'parent', toolName: 'SubAgent', content: [{ type: 'text', text: 'Sub-agent spawned in background. Task ID: job\nYou will be notified.' }], timestamp: 3 },
    { role: 'user', content: '[Background sub-agent job completed] (2 turns, $0.0100, 1.0s)\n\nresearch result', timestamp: 4 },
    { role: 'assistant', content: [{ type: 'text', text: 'first answer' }], timestamp: 5 },
    { role: 'user', content: 'continue', timestamp: 1100 },
    { role: 'assistant', content: [{ type: 'text', text: 'continued' }], timestamp: 1200 },
  ] as CortexAgentStateV1['history'] };
  await replaySavedTranscript(meta, state, view);
  expect(view.addUserMessage.mock.calls).toEqual([['start'], ['continue']]);
  expect(view.finalizeAssistantMessage.mock.calls).toEqual([['first answer'], ['continued']]);
  expect(view.startToolCall).toHaveBeenCalledTimes(1);
  expect(view.completeToolCall).toHaveBeenLastCalledWith('parent', 'research result', { status: 'completed' }, 0);
});

function composite(reasoner: unknown[], talker: unknown[] = []): CortexAgentStateV2 {
  const usage = { totalCost: 0, totalTurns: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  return {
    version: 2, mode: talker.length ? 'duplex' : 'passthrough', log: [],
    reasonerHistory: reasoner as CortexAgentStateV2['reasonerHistory'],
    talkerHistory: talker as CortexAgentStateV2['talkerHistory'],
    reasonerMemory: null, talkerMemory: null, usage: { total: usage, perLoop: { reasoner: usage, talker: null } },
  };
}

it('recovers child activity from an exact original and rejects a sibling with different history', async () => {
  const { writer, view } = await recording();
  const state = composite([
    { role: 'user', content: 'original request', timestamp: 20 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'delegate', name: 'SubAgent', arguments: { instructions: 'inspect' } }], timestamp: 30 },
  ]);
  const sessionsDir = join(home.path, '.cortex/sessions');
  const original = new TranscriptWriter('original', meta.cwd, { sessionsDir, now: () => new Date(10) });
  original.addUserMessage('original request');
  original.addToolCall('delegate', 'SubAgent', { instructions: 'inspect' });
  original.addSubAgent('job', 'spawned', { summary: 'inspect', background: true });
  original.addToolCall('nested', 'Read', {}, { loopPath: 'reasoner/job', childTaskId: 'job' });
  original.addSubAgent('job', 'completed', { summary: 'original result' });
  await original.flush();
  const directory = join(sessionsDir, 'original');
  await writeFile(join(directory, 'meta.json'), JSON.stringify({ ...meta, id: 'original', updatedAt: 900 }));
  await writeFile(join(directory, 'state.json'), JSON.stringify(state));
  writer.addUserMessage('local continuation');
  await writer.flush();

  await replaySavedTranscript(meta, state, view);
  expect(view.addUserMessage.mock.calls).toEqual([['original request'], ['local continuation']]);
  expect(view.completeSubAgentCall).toHaveBeenCalledWith('job', 'original result', 'completed', { toolCalls: [{ name: 'Read' }] });
  vi.clearAllMocks();
  state.reasonerHistory[0] = { role: 'user', content: 'unrelated request', timestamp: 20 };
  await replaySavedTranscript(meta, state, view);
  expect(view.completeSubAgentCall).not.toHaveBeenCalled();
  expect(view.addUserMessage.mock.calls).toEqual([['unrelated request'], ['local continuation']]);
});

it('interleaves reasoner tools with talker dialogue when a duplex checkpoint has no transcript', async () => {
  const { view } = await recording();
  const state = composite([
    { role: 'user', content: 'internal dispatch', timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'private prose' }, { type: 'toolCall', id: 'read', name: 'Read', arguments: { file_path: 'x' } }], timestamp: 3 },
    { role: 'toolResult', toolName: 'Read', toolCallId: 'read', content: [{ type: 'text', text: 'data' }], timestamp: 4 },
  ], [
    { role: 'user', content: 'question', timestamp: 1 },
    { role: 'assistant', content: [{ type: 'toolCall', id: 'control', name: 'spawn_task', arguments: {} }], timestamp: 2 },
    { role: 'assistant', content: [{ type: 'text', text: 'answer' }], timestamp: 5 },
  ]);
  await replaySavedTranscript(meta, state, view);
  expect(view.addUserMessage.mock.calls).toEqual([['question']]);
  expect(view.startToolCall.mock.calls).toEqual([['read', 'Read', { file_path: 'x' }]]);
  expect(view.completeToolCall).toHaveBeenCalledWith('read', 'data', undefined, 0);
  expect(view.finalizeAssistantMessage.mock.calls).toEqual([['answer']]);
  expect(view.startToolCall.mock.invocationCallOrder[0]).toBeLessThan(view.finalizeAssistantMessage.mock.invocationCallOrder[0]!);
});

it('uses recorded task provenance when compaction removed the spawn from history', async () => {
  const { view } = await recording();
  const delivery = '[Background sub-agent job completed] (2 turns, $0.0100, 1.0s)\n\nsummary';
  const state = composite([{ role: 'user', content: delivery, timestamp: 4 }]);
  state.log.push({ type: 'lifecycle', seq: 1, timestamp: 1, loopPath: 'reasoner', content: 'spawned',
    data: { event: 'sub_agent_spawned', taskId: 'job', instructions: 'investigate', background: true } });
  await replaySavedTranscript(meta, state, view);
  expect(view.addUserMessage).not.toHaveBeenCalled();
  expect(view.completeToolCall).toHaveBeenCalledWith('job', 'summary', { status: 'completed' }, 0);
  // A human can paste this exact text as well.
  state.log.push({ type: 'utterance', seq: 2, timestamp: 4, loopPath: 'reasoner', content: delivery });
  await replaySavedTranscript(meta, state, view);
  expect(view.addUserMessage).toHaveBeenCalledWith(delivery);
});
