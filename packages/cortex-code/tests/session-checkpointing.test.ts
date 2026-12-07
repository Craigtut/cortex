/**
 * What survives a crash.
 *
 * Persistence is driven by the facade's `onStateChanged`, which only fires
 * from a `getState()` taken at gate quiescence. A session doing a long task
 * holds the loop gate for the whole task and never reaches one, so a
 * settlement-only design writes nothing at all until the work is over: a
 * brand-new session killed during its first task left no `meta.json`, which
 * means `listSessions()` cannot see it and `/resume` cannot find it. Not
 * stale, invisible.
 *
 * These tests hold a run open past both debounce windows and assert on the
 * bytes on disk, which is the thing a crash actually leaves behind.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function currentHome(): string {
  const g = globalThis as { __sessionDuplexHome?: string };
  if (!g.__sessionDuplexHome) {
    g.__sessionDuplexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-duplex-home-'));
  }
  return g.__sessionDuplexHome;
}
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => currentHome() };
});

import type { CompleteFn, CortexAgentStateV2 } from '@animus-labs/cortex';
import {
  createDuplexSession,
  createPassthroughSession,
  destroyHarnessAgents,
  waitUntil,
  settle,
} from './helpers/duplex-harness.js';
import { listSessions } from '../src/persistence/sessions.js';

let cwd: string;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'session-duplex-ws-'));
});

afterEach(async () => {
  await destroyHarnessAgents();
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

function sessionDir(sessionId: string): string {
  return path.join(currentHome(), '.cortex', 'sessions', sessionId);
}

function readState(sessionId: string): CortexAgentStateV2 {
  return JSON.parse(
    fs.readFileSync(path.join(sessionDir(sessionId), 'state.json'), 'utf-8'),
  ) as CortexAgentStateV2;
}

describe('a session is on disk before it does any work', () => {
  it('writes meta.json and state.json at startup, so a crashed first task is still listable', async () => {
    const { internals } = await createPassthroughSession(cwd);
    const dir = sessionDir(internals.sessionId);

    expect(fs.existsSync(path.join(dir, 'meta.json'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(true);

    // The user-facing consequence of a missing meta.json: the session never
    // appears in /resume.
    const listed = await listSessions();
    expect(listed.map((s) => s.id)).toContain(internals.sessionId);
  });
});

describe('checkpointing during a long task', () => {
  it('reaches disk at a turn boundary, before the task settles', async () => {
    const { internals, reasonerPi } = await createPassthroughSession(cwd);
    const sessionId = internals.sessionId;
    const save = vi.spyOn(internals.checkpoints.saver, 'save');

    // A task that keeps going: it pauses after its first turn boundary and
    // stays there, which is where a ten-minute run spends its time.
    reasonerPi.holdAfterTurn = true;
    reasonerPi.script = [
      { text: 'Renaming the payments module.' },
      { text: 'Done.' },
    ];
    const turn = internals.handleInput('rename the payments module');
    await waitUntil(() => save.mock.calls.length > 0, 3000, 'a checkpoint was taken mid-run');
    await internals.checkpoints.saver.flush();

    // Still working: settlement has not happened and cannot have.
    expect(reasonerPi.running).toBe(true);
    expect(internals.work.isRunning).toBe(true);

    const state = readState(sessionId);
    expect(JSON.stringify(state.reasonerHistory)).toContain('rename the payments module');
    expect(JSON.stringify(state.reasonerHistory)).toContain('Renaming the payments module.');

    reasonerPi.holdAfterTurn = false;
    reasonerPi.releaseRun();
    await turn;
  });

  it('keeps observational memory while a generation is in flight', async () => {
    const { internals, agent, reasonerPi } = await createPassthroughSession(cwd);
    const sessionId = internals.sessionId;
    const cm = agent.getCompactionManager();
    // An exchange memory already observed, so there is memory to lose.
    reasonerPi.state.messages.push(
      { role: 'user', content: 'where is the payments module?', timestamp: 1 },
      { role: 'assistant', content: [{ type: 'text', text: 'In src/payments.' }], timestamp: 2 },
    );
    cm.memory.restoreState({
      observations: '', continuationHint: null, observationTokenCount: 0, generationCount: 0,
      bufferedChunks: [{ observations: '* (10:00) payments lives in src/payments', messageTokensObserved: 20, createdAt: new Date(), endIndex: 2 }],
      bufferWatermark: 2,
    });
    // The generation the task's first turn starts hangs until released.
    let release = (): void => {};
    const complete = vi.fn<CompleteFn>(() => new Promise<string>((resolve) => {
      release = () => resolve('<observations>\n* (10:01) renaming payments\n</observations>');
    }));
    cm.memory.setCompleteFn(complete);

    const save = vi.spyOn(internals.checkpoints.saver, 'save');
    reasonerPi.holdAfterTurn = true;
    const turn = internals.handleInput('rename the payments module. ' + 'Context: '.repeat(15_000));
    await waitUntil(() => save.mock.calls.length > 0, 3000, 'a checkpoint was taken mid-run');
    await internals.checkpoints.saver.flush();

    // Precondition: the checkpoint was taken with a real generation in flight.
    expect(complete).toHaveBeenCalledTimes(1);
    expect(cm.memory.isObserverInFlight()).toBe(true);
    // History and memory are read in one synchronous frame, so a generation
    // in flight cannot land between them: memory is saved as it stands,
    // and the in-flight messages are observed again after a crash.
    const state = readState(sessionId);
    expect(state.reasonerMemory!.bufferedChunks!.map((c) => c.observations))
      .toEqual(['* (10:00) payments lives in src/payments']);
    expect(state.reasonerMemory!.bufferWatermark).toBe(2);
    expect(JSON.stringify(state.reasonerHistory.slice(0, 2))).toContain('In src/payments.');

    release();
    reasonerPi.holdAfterTurn = false;
    reasonerPi.releaseRun();
    await turn;
  });

  it('takes no mid-run checkpoint under duplex, where it could not be consistent', async () => {
    const { internals, harness } = await createDuplexSession(cwd);
    const save = vi.spyOn(internals.checkpoints.saver, 'save');

    harness.reasonerPi.holdAfterTurn = true;
    harness.agent.deliver('Refactor the payments module', { target: 'work' });
    await waitUntil(() => harness.reasonerPi.running, 2000, 'reasoner run started');
    await settle(12);

    // The other loop can be mid-turn at a reasoner turn boundary and its
    // history is unreachable while getState() is blocked, so a checkpoint
    // here would be exactly the partial the composite artifact exists to
    // avoid. Better to write nothing than to write half a session.
    expect(save).not.toHaveBeenCalled();

    harness.reasonerPi.holdAfterTurn = false;
    harness.reasonerPi.releaseRun();
  });
});

describe('a resumed session keeps its artifact', () => {
  it('does not overwrite the saved session before resume() reads it', async () => {
    const first = await createPassthroughSession(cwd);
    const sessionId = first.internals.sessionId;
    expect(first.agent.getSessionId()).toBe(sessionId);
    first.reasonerPi.defaultText = 'Renamed it.';
    const save = vi.spyOn(first.internals.checkpoints.saver, 'save');
    await first.internals.handleInput('rename the payments module');
    await waitUntil(() => save.mock.calls.length > 0, 3000, 'the session persisted');
    await first.internals.checkpoints.saver.flush();

    // start() checkpoints before index.ts calls resume(), so an
    // unconditional write there would blank the session being resumed.
    const second = await createPassthroughSession(cwd, { resumeSessionId: sessionId });
    expect(second.internals.sessionId).toBe(sessionId);
    await second.session.resume(sessionId);

    expect(second.agent.getSessionId()).toBe(sessionId);
    expect(JSON.stringify(second.agent.getConversationHistory()))
      .toContain('rename the payments module');
    expect(JSON.stringify(readState(sessionId).reasonerHistory))
      .toContain('rename the payments module');
  });
});

describe('interactive session switching', () => {
  it('redirects checkpoints, transcript, activity and tool result files together', async () => {
    const source = await createPassthroughSession(cwd);
    const sourceId = source.internals.sessionId;
    await source.internals.handleInput('source only');
    const destination = await createPassthroughSession(cwd);
    const destinationId = destination.internals.sessionId;
    await destination.internals.handleInput('destination only');
    await destination.internals.checkpoints.writeInitial();
    // Capture the callback a running agent received before selecting another session.
    const persist = source.internals.buildAgentConfig().persistResult!;
    await source.session.resume(destinationId);
    expect(source.internals.sessionId).toBe(destinationId);
    expect(source.agent.getSessionId()).toBe(destinationId);
    expect(source.app.calls).toContain('clearTranscript');
    expect(source.app.transcript['addUserMessage']).toHaveBeenLastCalledWith('destination only');
    await source.internals.handleInput('continue destination');
    await source.internals.checkpoints.writeInitial();
    const savedFile = await persist('large output', { toolName: 'Read', category: 'non-reproducible', toolCallId: 'after-switch' });
    expect(path.dirname(savedFile)).toBe(path.join(sessionDir(destinationId), 'tool-results'));

    // Switching back drains all writes, including pending debounced saves.
    await source.session.resume(sourceId);
    expect(source.agent.getSessionId()).toBe(sourceId);
    const sourceState = JSON.stringify(readState(sourceId));
    expect(sourceState).toContain('source only');
    expect(sourceState).not.toContain('continue destination');
    const destinationState = JSON.stringify(readState(destinationId));
    expect(destinationState).toContain('continue destination');
    expect(destinationState).not.toContain('source only');
    function prompts(id: string) {
      return fs.readFileSync(path.join(sessionDir(id), 'transcript.jsonl'), 'utf8').trim().split('\n')
        .map(line => JSON.parse(line)).filter(record => record.type === 'user_message').map(record => record.payload.text);
    }
    expect(prompts(sourceId)).toEqual(['source only']);
    expect(prompts(destinationId)).toEqual(['destination only', 'continue destination']);
    const activity = JSON.parse(fs.readFileSync(path.join(sessionDir(destinationId), 'activity/state.json'), 'utf8'));
    expect(activity).toMatchObject({ sessionId: destinationId, status: 'done' });
    const events = fs.readFileSync(path.join(sessionDir(destinationId), 'activity/events.jsonl'), 'utf8')
      .trimEnd().split('\n').map(line => JSON.parse(line));
    expect(events.map(event => event.sequence)).toEqual(events.map((_, i) => i + 1));
  });

  it('keeps the active session and a damaged target intact, even when a stale v1 file exists', async () => {
    const { session, internals, app } = await createPassthroughSession(cwd);
    const id = internals.sessionId;
    await internals.handleInput('keep this conversation');
    const dir = sessionDir('damaged-target');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), '{"version":');
    fs.writeFileSync(path.join(dir, 'history.json'), '[]');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
      ...(await listSessions()).find(meta => meta.id === id), id: 'damaged-target',
    }));
    await session.resume('damaged-target');
    expect(app.transcript['addNotification']).toHaveBeenLastCalledWith('Resume Failed', expect.stringContaining('state.json'));
    expect(internals.sessionId).toBe(id);
    expect(session.getAgent()?.getSessionId()).toBe(id);
    expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).toBe('{"version":');
    expect(fs.existsSync(path.join(dir, 'transcript.jsonl'))).toBe(false);
    expect(JSON.stringify(session.getAgent()?.getConversationHistory())).toContain('keep this conversation');
  });

  it('rejects a failed --resume at startup before opening any files for writing', async () => {
    const missing = 'missing-at-launch';
    const { session } = await createPassthroughSession(cwd, { resumeSessionId: missing });
    await expect(session.start()).rejects.toThrow('not found');
    expect(fs.existsSync(sessionDir(missing))).toBe(false);
    const dir = sessionDir('broken-at-launch');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'state.json'), 'invalid json');
    const broken = await createPassthroughSession(cwd, { resumeSessionId: 'broken-at-launch' });
    await expect(broken.session.start()).rejects.toThrow('state.json');
    await broken.internals.checkpoints.writeInitial();
    expect(fs.readdirSync(dir)).toEqual(['state.json']);
    expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).toBe('invalid json');
  });
});

it('replays the open session after /clear without appending a second copy of the turn', async () => {
  const { session, internals, app } = await createPassthroughSession(cwd);
  await internals.handleInput('bring this back');
  await session.resume(internals.sessionId);
  expect(app.calls).toContain('clearTranscript');
  expect(app.transcript['addUserMessage']).toHaveBeenCalledTimes(2);
  const journal = fs.readFileSync(path.join(sessionDir(internals.sessionId), 'transcript.jsonl'), 'utf8');
  expect(journal.match(/"type":"user_message"/g)).toHaveLength(1);
});
