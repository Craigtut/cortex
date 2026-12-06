import type { CortexAgentStateV1, CortexAgentStateV2 } from '@animus-labs/cortex';
import type { TranscriptManager } from '../tui/transcript.js';
import { buildToolDisplayArgs } from '../tui/tool-display-args.js';
import { replayHistoryToTranscript, type ReplayTranscript } from '../utils/replay-history.js';
import type { SessionMeta } from './sessions.js';
import { inheritedTranscript } from './inherited-transcript.js';
import { readTranscript, type ReplayRecord } from './transcript-reader.js';

type State = CortexAgentStateV1 | CortexAgentStateV2;
type View = ReplayTranscript & Pick<TranscriptManager, 'addNotification' | 'startSubAgentCall' | 'completeSubAgentCall' | 'failSubAgentCall'>;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function argsOf(payload: Fields): Fields {
  try { return fields(JSON.parse(String(payload['args']))); } catch { return {}; }
}

/** Preserve the talker's dialogue and interleave the reasoner's tool activity by time. */
function fallbackHistory(state: State): Fields[] {
  if (state.version === 1) return state.history.map(fields);
  if (state.mode !== 'duplex' && !state.talkerHistory.length) return state.reasonerHistory.map(fields);
  const dialogue = state.talkerHistory.map(fields).flatMap(message => {
    if (message['role'] === 'toolResult') return [];
    if (message['role'] !== 'assistant' || !Array.isArray(message['content'])) return [message];
    return [{ ...message, content: message['content'].filter(block => fields(block)['type'] === 'text') }];
  });
  const work = state.reasonerHistory.map(fields).flatMap(message => {
    if (message['role'] === 'toolResult') return [message];
    if (message['role'] !== 'assistant' || !Array.isArray(message['content'])) return [];
    return [{ ...message, content: message['content'].filter(block => fields(block)['type'] === 'toolCall') }];
  });
  return [...dialogue, ...work].sort((a, b) => Number(a['timestamp'] ?? 0) - Number(b['timestamp'] ?? 0));
}

export async function replaySavedTranscript(meta: SessionMeta, state: State, view: View): Promise<void> {
  let records: ReplayRecord[];
  try {
    records = await readTranscript(meta.id);
  } catch {
    view.addNotification('Transcript unavailable', 'Showing the conversation retained in the checkpoint.');
    records = [];
  }
  const header = records.find(record => record.type === 'session_meta');
  const since = header ? Date.parse(header.timestamp) : NaN;
  const hasTurns = records.some(record => ['user_message', 'assistant_message', 'tool_call', 'sub_agent'].includes(record.type));
  // A copied session (and a v1 session first continued by a newer build) has a transcript
  // beginning AFTER the inherited history. Replay that prefix before the local continuation.
  const prefix = fallbackHistory(state).filter(message => !hasTurns || Number(message['timestamp'] ?? 0) < since);
  const inherited = prefix.length && state.version === 2 && Number.isFinite(since)
    ? await inheritedTranscript(meta, state, since) : null;
  if (inherited) {
    records = [...inherited, ...records];
  } else {
    const utterances = new Set<string>();
    const loggedSpawns = new Map<string, string>();
    for (const entry of state.version === 2 ? state.log : []) {
      if (entry.type === 'utterance') utterances.add(entry.content);
      const data = entry.data;
      if (data?.['event'] === 'sub_agent_spawned' && data['background'] && typeof data['taskId'] === 'string') {
        loggedSpawns.set(data['taskId'], String(data['instructions'] ?? ''));
      }
    }
    replayHistoryToTranscript(prefix, view, utterances, loggedSpawns);
  }

  const talkerCalls = new Set<string>();
  if (state.version === 2) {
    for (const message of state.talkerHistory) {
      if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (block.type === 'toolCall') talkerCalls.add(block.id);
      }
    }
  }
  replayRecords(records, talkerCalls, view);
}

function replayRecords(records: ReplayRecord[], talkerCalls: Set<string>, view: View): void {
  const pending = new Set<string>();
  const tasks = new Map<string, { name: string }[]>();
  // Successful SubAgent spawns get a lifecycle row keyed by task ID. A rejected
  // spawn has only an ordinary tool row. Match the recorded request at spawn time.
  const requests = new Map<string, string>();
  const lifecycleCalls = new Set<string>();
  for (const { type, payload } of records) {
    if (type === 'tool_call' && payload.name === 'SubAgent' && payload.toolCallId) {
      requests.set(payload.toolCallId, String(argsOf(payload)['instructions'] ?? ''));
    } else if (type === 'tool_result' && payload.toolCallId) {
      requests.delete(payload.toolCallId);
    } else if (type === 'sub_agent' && payload.status === 'spawned') {
      for (const [id, instructions] of requests) {
        if (instructions !== payload.summary) continue;
        lifecycleCalls.add(id);
        requests.delete(id);
        break;
      }
    }
  }

  for (const { type, payload } of records) {
    const id = String(payload.toolCallId ?? '');
    const task = String(payload.taskId ?? '');
    if (type === 'user_message' && typeof payload.text === 'string') {
      view.addUserMessage(payload.text);
    } else if (type === 'assistant_message' && typeof payload.text === 'string') {
      view.startAssistantMessage();
      view.finalizeAssistantMessage(payload.text);
    } else if (type === 'tool_call' && id && typeof payload.name === 'string') {
      if (typeof payload.childTaskId === 'string' && tasks.has(payload.childTaskId)) {
        tasks.get(payload.childTaskId)!.push({ name: payload.name });
      } else if (payload.loopPath !== 'talker' && !talkerCalls.has(id) && !lifecycleCalls.has(id)) {
        view.startToolCall(id, payload.name, buildToolDisplayArgs(payload.name, argsOf(payload)));
        pending.add(id);
      }
    } else if (type === 'tool_result' && pending.delete(id)) {
      const output = String(payload.output ?? '');
      const duration = Number(payload.durationMs ?? 0);
      if (payload.isError) view.failToolCall(id, output || 'Tool error.', duration);
      else view.completeToolCall(id, output, undefined, duration);
    } else if (type === 'sub_agent' && task) {
      if (payload.status === 'spawned') {
        tasks.set(task, []);
        view.startSubAgentCall(task, { instructions: payload.summary, background: payload.background });
      } else if (payload.status === 'completed' || payload.status === 'failed') {
        if (!tasks.has(task)) view.startSubAgentCall(task, {});
        const usage = payload.usage;
        if (payload.status === 'failed') view.failSubAgentCall(task, String(payload.error ?? 'Sub-agent failed.'));
        else view.completeSubAgentCall(task, String(payload.summary ?? ''), String(payload.outcome ?? 'completed'), {
          ...usage, toolCalls: usage?.toolCalls ?? tasks.get(task),
        });
        tasks.delete(task);
      }
    } else if (type === 'error') {
      view.addNotification('Error', String(payload.message ?? ''));
    } else if (type === 'compaction') {
      view.addNotification('Context compacted', String(payload.reason ?? ''));
    }
  }
  for (const id of pending) view.failToolCall(id, 'Interrupted before the tool completed.', 0);
  for (const id of tasks.keys()) view.failSubAgentCall(id, 'Interrupted before the sub-agent completed.');
}
