import { isDeepStrictEqual } from 'node:util';
import type { CortexAgentStateV2 } from '@animus-labs/cortex';
import { listSessions, loadSessionState, type SessionMeta } from './sessions.js';
import { readTranscript, type ReplayRecord } from './transcript-reader.js';

/**
 * Older /resume builds copied the checkpoint and its creation time to a different ID,
 * leaving the original tool and child events behind. Only borrow a transcript when
 * both loop histories match the entire inherited prefix, including a real call ID.
 */
export async function inheritedTranscript(
  meta: SessionMeta, state: CortexAgentStateV2, boundary: number,
): Promise<ReplayRecord[] | null> {
  const before = (messages: CortexAgentStateV2['reasonerHistory']) =>
    messages.filter(message => 'timestamp' in message && typeof message.timestamp === 'number' && message.timestamp < boundary);
  const reasoner = before(state.reasonerHistory);
  const callIds = reasoner.flatMap(message =>
    message.role === 'assistant' && Array.isArray(message.content)
      ? message.content.flatMap(block => block.type === 'toolCall' ? [block.id] : []) : []);
  if (!callIds.length) return null;
  const talker = before(state.talkerHistory);
  const candidates = (await listSessions()).filter(other =>
    other.id !== meta.id && other.cwd === meta.cwd && other.createdAt === meta.createdAt && other.updatedAt < boundary);
  for (const candidate of candidates) {
    try {
      const saved = await loadSessionState(candidate.id);
      if (!saved || !isDeepStrictEqual(reasoner, saved.state.reasonerHistory)
        || !isDeepStrictEqual(talker, saved.state.talkerHistory)) continue;
      const records = await readTranscript(candidate.id);
      const recorded = new Set(records.filter(r => r.type === 'tool_call').map(r => r.payload.toolCallId));
      if (callIds.every(id => recorded.has(id)) && records.every(r => Date.parse(r.timestamp) < boundary)) return records;
    } catch {
      // The original is optional. An unreadable sibling cannot prevent resuming this copy.
    }
  }
  return null;
}
