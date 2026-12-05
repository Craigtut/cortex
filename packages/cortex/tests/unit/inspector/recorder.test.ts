import { describe, it, expect } from 'vitest';
import { Recorder, type SinkEntry } from '../../../src/inspector/recorder.js';

function collectingSink(): { entries: SinkEntry[]; write(entry: SinkEntry): void } {
  const entries: SinkEntry[] = [];
  return { entries, write: (entry) => entries.push(entry) };
}

describe('Recorder', () => {
  it('stamps monotonic seqs and the protocol version', () => {
    const recorder = new Recorder({ now: () => 1000 });
    const sink = collectingSink();
    recorder.addSink(sink);
    recorder.emit('log.line', { agentId: 'a1' }, { level: 'info', message: 'one' });
    recorder.emit('log.line', { agentId: 'a1' }, { level: 'info', message: 'two' });
    expect(sink.entries.map((e) => e.record.seq)).toEqual([1, 2]);
    expect(sink.entries[0]!.record).toMatchObject({ v: 1, ts: 1000, kind: 'log.line', scope: { agentId: 'a1' } });
  });

  it('does not run builders when there are no sinks', () => {
    const recorder = new Recorder();
    let built = false;
    recorder.emit('log.line', { agentId: null }, () => {
      built = true;
      return { level: 'info', message: 'x' };
    });
    expect(built).toBe(false);

    // Positive precondition: with a sink the same builder runs.
    recorder.addSink(collectingSink());
    recorder.emit('log.line', { agentId: null }, () => {
      built = true;
      return { level: 'info', message: 'x' };
    });
    expect(built).toBe(true);
  });

  it('hands a record and the blobs it refers to over as one entry, deduplicated', () => {
    const recorder = new Recorder();
    const sink = collectingSink();
    recorder.addSink(sink);
    const message = { role: 'user', content: 'hello' };
    recorder.emit('tool.call_end', { agentId: 'a1' }, (blob) => ({
      toolCallId: 't1',
      toolName: 'Read',
      result: blob(message),
      isError: false,
    }));
    const entry = sink.entries[0]!;
    expect(entry.blobs).toHaveLength(1);
    expect(entry.record.data).toMatchObject({ result: entry.blobs[0]!.hash });
    expect(JSON.parse(entry.blobs[0]!.json())).toEqual(message);

    // The same object twice in one record yields one blob.
    recorder.emit('llm.request', { agentId: 'a1' }, (blob) => ({
      callId: 'c1', purpose: 'turn', provider: 'p', api: 'a', modelId: 'm',
      messages: [blob(message), blob(message)], tools: [],
    }));
    expect(sink.entries[1]!.blobs).toHaveLength(1);
  });

  it('reuses the cached hash for an unchanged object and recomputes after invalidate', () => {
    const recorder = new Recorder();
    const sink = collectingSink();
    recorder.addSink(sink);
    const message = { role: 'user', content: 'v1' };
    const emit = (): string => {
      recorder.emit('tool.call_end', { agentId: null }, (blob) => ({ toolCallId: 't', toolName: 'x', result: blob(message), isError: false }));
      return (sink.entries.at(-1)!.record.data as { result: string }).result;
    };
    const first = emit();
    message.content = 'v2';
    expect(emit()).toBe(first); // stale by design until invalidated
    recorder.invalidate(message);
    expect(emit()).not.toBe(first);
  });

  it('applies the redactor to record data and blob content', () => {
    const recorder = new Recorder({
      redact: (value) => JSON.parse(JSON.stringify(value).replaceAll('secret', '[redacted]')),
    });
    const sink = collectingSink();
    recorder.addSink(sink);
    recorder.emit('tool.call_end', { agentId: null }, (blob) => ({
      toolCallId: 'secret-id', toolName: 'x', result: blob({ text: 'the secret' }), isError: false,
    }));
    const entry = sink.entries[0]!;
    expect(JSON.stringify(entry.record.data)).not.toContain('secret');
    expect(entry.blobs[0]!.json()).toContain('[redacted]');
  });

  it('never throws to the caller when a builder or sink fails', () => {
    const errors: string[] = [];
    const recorder = new Recorder({ onError: (site) => errors.push(site) });
    recorder.addSink({ write: () => { throw new Error('sink broke'); } });
    expect(() => recorder.emit('log.line', { agentId: null }, () => { throw new Error('builder broke'); })).not.toThrow();
    expect(() => recorder.emit('log.line', { agentId: null }, { level: 'info', message: 'x' })).not.toThrow();
    expect(errors).toEqual(['emit:log.line', 'sink.write']);
  });
});
