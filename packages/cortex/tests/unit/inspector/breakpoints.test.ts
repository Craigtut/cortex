/**
 * The manifest's API breakpoint indices name the messages the sent payload
 * actually stamps. Runs a real Anthropic request through pi-ai against a
 * local server, so the indices are checked against the bytes on the wire.
 */
import { describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentLoop } from '../../../src/agent-loop.js';
import { wrapModel } from '../../../src/model-wrapper.js';
import type { AnyRecord, RecordKind } from '../../../src/inspector/protocol/records.js';
import type { FakeHub } from '../../helpers/inspector-hub.js';
import { attachHub, bareLoopOptions, inspectorHub, useInspectorCleanup } from '../../helpers/inspector-session.js';

const addCleanup = useInspectorCleanup();

const ofKind = <K extends RecordKind>(hub: FakeHub, kind: K): Array<Extract<AnyRecord, { kind: K }>> =>
  hub.records().filter((r): r is Extract<AnyRecord, { kind: K }> => r.kind === kind);

/** A minimal Anthropic Messages endpoint: records each body, answers with one text block. */
async function fakeAnthropic(): Promise<{ baseUrl: string; bodies: Array<Record<string, unknown>> }> {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    req.on('end', () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (event: string, data: unknown): void => { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
      send('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } });
      send('content_block_stop', { type: 'content_block_stop', index: 0 });
      send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
      send('message_stop', { type: 'message_stop' });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  addCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bodies };
}

type ApiMessage = { content: string | Array<Record<string, unknown>> };
const stampedIndices = (messages: ApiMessage[]): number[] =>
  messages.flatMap((message, index) =>
    Array.isArray(message.content) && message.content.some((block) => block['cache_control'] !== undefined) ? [index] : []);

describe('manifest breakpoints', () => {
  it('names the API messages the sent request stamps', async () => {
    const hub = await inspectorHub();
    const anthropic = await fakeAnthropic();
    const model = wrapModel({
      id: 'claude-test', name: 'Claude Test', api: 'anthropic-messages', provider: 'anthropic',
      baseUrl: anthropic.baseUrl, reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1_000,
    }, 'anthropic', 'claude-test', 200_000);
    const loop = await AgentLoop.create({ model, ...bareLoopOptions, slots: ['notes'], getApiKey: async () => 'test-key' } as never);
    addCleanup(() => loop.destroy());
    loop.getContextManager().setSlot('notes', 'SLOT-NOTES');
    await loop.prompt('first');
    await attachHub(hub);
    await loop.prompt('second');
    await loop.prompt('third');
    await hub.waitFor(() => ofKind(hub, 'context.manifest').length === 2);

    const manifest = ofKind(hub, 'context.manifest')[1]!.data;
    const sent = anthropic.bodies.at(-1)!['messages'] as ApiMessage[];
    // Precondition: the request is long enough to carry both message breakpoints.
    expect(manifest.breakpoints.api).toBeDefined();
    expect(manifest.breakpoints.api!.bp2).toBeGreaterThanOrEqual(0);
    expect(manifest.breakpoints.api!.bp3).toBeGreaterThan(manifest.breakpoints.api!.bp2);
    // BP2 and BP3 where the manifest says; pi-ai's own BP4 on the last message.
    expect(manifest.breakpoints.api!.bp3).toBeLessThan(sent.length - 1);
    expect(stampedIndices(sent)).toEqual([manifest.breakpoints.api!.bp2, manifest.breakpoints.api!.bp3, sent.length - 1]);
    // The recorded payload is the one that went out.
    const payload = ofKind(hub, 'llm.payload').find((r) => r.data.callId === ofKind(hub, 'context.manifest')[1]!.data.callId)!;
    expect(JSON.parse(hub.blobs.get(payload.data.payload)!)['messages']).toEqual(sent);
  });
});
