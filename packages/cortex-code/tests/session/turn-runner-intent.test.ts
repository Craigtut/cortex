/**
 * What the person typed is the only text the action classifier treats as
 * what they asked for. The turn runner records it, as typed, on both paths a
 * message can take.
 */
import { describe, expect, it } from 'vitest';
import { TurnRunner, type TurnRunnerDeps } from '../../src/session/turn-runner.js';

function makeRunner(options: { idle: boolean; agent?: boolean }) {
  const intents: string[] = [];
  const prompted: string[] = [];
  const steered: string[] = [];
  const agent = {
    conversationIdle: options.idle,
    state: 'active',
    steer: (text: string) => { steered.push(text); },
    prompt: async (text: string) => { prompted.push(text); },
  };
  const deps: TurnRunnerDeps = {
    getAgent: () => (options.agent === false ? null : agent) as never,
    getApp: () => null,
    getTitleManager: () => null,
    activity: { recordWorking: async () => {}, recordError: async () => {} } as never,
    transcriptWriter: { addUserMessage: () => {} } as never,
    retry: { clearFailure: () => {} },
    status: { refreshEnvironment: async () => {} },
    work: { promptInFlight: false, beginPrompt: () => {}, endPrompt: () => {}, watchForSettled: () => {} } as never,
    recordIntent: text => { intents.push(text); },
    applyPreTurnHooks: async text => `${text}\n\n[added by a hook]`,
  };
  return { runner: new TurnRunner(deps), intents, prompted, steered };
}

describe('TurnRunner and what the person asked for', () => {
  it('records a new prompt as typed, without what hooks add for the agent', async () => {
    const { runner, intents, prompted } = makeRunner({ idle: true });
    await runner.submit('fix the failing test');
    expect(intents).toEqual(['fix the failing test']);
    // Precondition: the agent did get the hook's addition, so the two differ.
    expect(prompted).toEqual(['fix the failing test\n\n[added by a hook]']);
  });

  it('records a message that steers a running turn', async () => {
    const { runner, intents, steered } = makeRunner({ idle: false });
    await runner.submit('also update the changelog');
    expect(steered).toEqual(['also update the changelog']);
    expect(intents).toEqual(['also update the changelog']);
  });

  it('records nothing when there is no agent to hear it', async () => {
    const { runner, intents } = makeRunner({ idle: true, agent: false });
    expect(await runner.submit('hello')).toEqual({ kind: 'no_agent' });
    expect(intents).toEqual([]);
  });
});
