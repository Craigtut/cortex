import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';

const text = z.string().optional();
const payloadSchema = z.looseObject({
  toolCallId: text, taskId: text, childTaskId: text, loopPath: text, name: text,
  text, summary: text, args: text, output: text, reason: text, message: text, error: text,
  status: text, outcome: text, durationMs: z.number().optional(),
  background: z.boolean().optional(), isError: z.boolean().optional(),
  usage: z.looseObject({ toolCalls: z.array(z.looseObject({ name: z.string() })).optional() }).optional(),
});
const recordSchema = z.object({
  version: z.literal(1), sessionId: z.string(), type: z.string(),
  timestamp: z.string(), payload: payloadSchema,
});
export type ReplayRecord = z.infer<typeof recordSchema>;

async function readRecords(path: string, sessionId: string): Promise<ReplayRecord[]> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: ReplayRecord[] = [];
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    try {
      const record = recordSchema.safeParse(JSON.parse(line));
      if (record.success && record.data.sessionId === sessionId) records.push(record.data);
    } catch {
      // A partial line left by a crash does not invalidate the surrounding records.
    }
  }
  return records;
}

export async function readTranscript(sessionId: string): Promise<ReplayRecord[]> {
  const dir = join(homedir(), '.cortex', 'sessions', sessionId);
  const records = await readRecords(join(dir, 'transcript.jsonl'), sessionId);
  for (const { payload } of records) {
    for (const field of ['text', 'summary', 'error', 'message', 'args', 'output']) {
      const ref = payload[`${field}_ref`];
      if (typeof ref !== 'string' || !/^transcript-blobs\/blob-[a-f0-9]{16}\.txt$/.test(ref)) continue;
      try {
        payload[field] = await readFile(join(dir, ref), 'utf8');
      } catch {
        // The writer includes an inline preview for a missing sidecar.
      }
    }
  }
  // Old transcripts omitted child attribution. Activity rotations retain it by call ID.
  const legacyCalls = new Map(records.filter(r => r.type === 'tool_call' && !r.payload.loopPath)
    .map(r => [r.payload.toolCallId, r.payload]));
  if (legacyCalls.size) {
    const activity = join(dir, 'activity');
    const names = await readdir(activity).catch((): string[] => []);
    for (const name of names.filter(n => /^events(?:\.\d+)?\.jsonl$/.test(n))) {
      const events = await readRecords(join(activity, name), sessionId).catch((): ReplayRecord[] => []);
      for (const { type, payload } of events) {
        if (type !== 'tool_call_started' && type !== 'tool_call_ended') continue;
        const call = legacyCalls.get(payload.toolCallId);
        if (call && typeof payload.childTaskId === 'string') call.childTaskId = payload.childTaskId;
      }
    }
  }
  return records;
}
