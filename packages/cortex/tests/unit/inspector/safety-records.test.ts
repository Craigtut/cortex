import { describe, expect, it } from 'vitest';
import { Type } from 'typebox';
import { AgentLoop } from '../../../src/agent-loop.js';
import { PendingAskRegistry, type AskLifecycleEvent } from '../../../src/agent-loop/permissions.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { TOOL_NAMES } from '../../../src/tools/index.js';
import { runSafetyChecks } from '../../../src/tools/bash/safety.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

const toolCall = (id: string, name: string, args: Record<string, unknown>) =>
  [{ message: { tool_calls: [{ id, function: { name, arguments: args } }] }, done: true }];

async function loopWith(server: ReturnType<typeof ollamaServer>, extra: Record<string, unknown>): Promise<AgentLoop> {
  const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
  const loop = await AgentLoop.create({ model, ...bareLoopOptions, ...extra } as never);
  addCleanup(() => loop.destroy());
  return loop;
}

describe('safety and permission records', () => {
  it('names the layer that blocked a command', async () => {
    expect((await runSafetyChecks('rm -rf /', process.cwd(), process.cwd())).layer).toBe('catastrophic');
    expect((await runSafetyChecks('echo hi', process.cwd(), process.cwd())).layer).toBeUndefined();
  });

  it('records each Bash safety verdict with its tool call', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const loop = await loopWith(server, {
      disableTools: Object.values(TOOL_NAMES).filter((name) => name !== TOOL_NAMES.Bash),
    });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-block', 'Bash', { command: 'rm -rf /', description: 'wipe' }));
    server.replies.push(toolCall('call-allow', 'Bash', { command: 'echo SAFE-ECHO', description: 'echo' }));
    await loop.prompt('run things');
    await hub.waitFor(() => ofKind(hub, 'safety.bash').length >= 2);

    const [blocked, allowed] = ofKind(hub, 'safety.bash');
    expect(blocked!.data).toMatchObject({ toolCallId: 'call-block', decision: 'block', layer: 'catastrophic' });
    expect(blocked!.data.reason).toBeTruthy();
    expect(allowed!.data).toMatchObject({ toolCallId: 'call-allow', decision: 'allow', command: 'echo SAFE-ECHO' });
    expect(allowed!.scope.loopPath).toBe('main');
  });

  it('records resolver decisions with the ask lifecycle, wait time, and exempt tools', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const execute = async () => ({ content: [{ type: 'text', text: 'ok' }] });
    const loop = await loopWith(server, {
      tools: [
        { name: 'guarded', description: 'Guarded', parameters: Type.Object({}), execute },
        { name: 'helper', description: 'Helper', parameters: Type.Object({}), execute, permissionExempt: true },
      ],
      resolvePermission: async (name: string) => (name === 'guarded' ? { decision: 'deny', reason: 'NOT-TODAY' } : true),
    });
    await loop.prompt('warm up');
    await attachHub(hub);
    server.replies.push(toolCall('call-g', 'guarded', {}));
    server.replies.push(toolCall('call-h', 'helper', {}));
    await loop.prompt('call them');
    await hub.waitFor(() => ofKind(hub, 'permission.decision').length >= 2);

    const decisions = ofKind(hub, 'permission.decision').map((r) => r.data);
    const denied = decisions.find((d) => d.toolName === 'guarded')!;
    expect(denied).toMatchObject({ toolCallId: 'call-g', decision: 'deny', decidedBy: 'hook', reason: 'NOT-TODAY' });
    expect(denied.waitMs).toBeGreaterThanOrEqual(0);
    expect(decisions.find((d) => d.toolName === 'helper')).toMatchObject({ decision: 'allow', decidedBy: 'auto' });

    const asks = ofKind(hub, 'permission.ask').map((r) => r.data);
    expect(asks).toEqual([
      { askId: denied.askId, kind: 'guarded', state: 'opened' },
      { askId: denied.askId, kind: 'guarded', state: 'settled' },
    ]);
  });

  it('reports an ask as voiced once', () => {
    const events: AskLifecycleEvent[] = [];
    const registry = new PendingAskRegistry((event) => events.push(event));
    registry.register({ askId: 'a', loopPath: 'main', toolName: 'Bash', renderedRequest: 'r', requestedAt: 0, voiced: false });
    expect(registry.markVoiced('a')).toBe(true);
    expect(registry.markVoiced('a')).toBe(true);
    registry.settle('a');
    registry.settle('a');
    expect(events.map((e) => e.state)).toEqual(['opened', 'voiced', 'settled']);
  });
});
