import { describe, expect, it } from 'vitest';
import { AgentLoop } from '../../../src/agent-loop.js';
import { ProviderManager } from '../../../src/provider-manager.js';
import { hashCanonical } from '../../../src/inspector/protocol/canonical.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import { ollamaServer } from '../../helpers/ollama.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

describe('blob integrity', () => {
  it('re-hashes a message the loop stamps in place after it was recorded', async () => {
    const hub = await inspectorHub();
    const server = ollamaServer();
    const model = await new ProviderManager().createOllamaModel({ modelId: 'test', fetch: server.fetch });
    const loop = await AgentLoop.create({ model, ...bareLoopOptions });
    addCleanup(() => loop.destroy());
    await loop.prompt('warm up');
    await attachHub(hub);
    // A message without a timestamp in the transcript (as a consumer's provider can produce):
    // recorded unstamped by the next request, then stamped in place at that turn's end.
    const transcript = (loop as unknown as { agent: { state: { messages: unknown[] } } }).agent.state.messages;
    transcript.push({ role: 'user', content: 'RESTORED-UNSTAMPED' });
    await loop.prompt('first');
    await loop.prompt('second');
    const turns = () => ofKind(hub, 'llm.request').filter((r) => r.data.purpose === 'turn');
    await hub.waitFor(() => turns().length === 2);

    const restored = (ref: string): boolean => (hub.blobs.get(ref) ?? '').includes('RESTORED-UNSTAMPED');
    // Precondition: the first request sent it unstamped.
    const before = turns()[0]!.data.messages.find(restored)!;
    expect(JSON.parse(hub.blobs.get(before)!).timestamp).toBeUndefined();
    // The second request names the stamped message, under the hash of its content as sent.
    const after = turns()[1]!.data.messages.find(restored)!;
    expect(after).not.toBe(before);
    expect(hashCanonical(hub.blobs.get(after)!)).toBe(after);
    expect(typeof JSON.parse(hub.blobs.get(after)!).timestamp).toBe('number');
  });
});
